import { afterEach, describe, expect, test } from "bun:test";
import { AuthError, collectStream, InvalidRequestError, RateLimitError, type Request, TransientError } from "@galdor/core/provider";
import { ContentType, imagePartURL, messageText, textPart, thinkingPart } from "@galdor/core/schema";
import { API, newOpenAI } from "./index.ts";
import { buildResponsesRequest, type RespContent, type RespResponse, reasons, responseFromResponses } from "./responses.ts";

let server: { stop(): void } | undefined;

afterEach(() => {
  server?.stop();
  server = undefined;
});

function serve(handler: (req: globalThis.Request) => Response | Promise<Response>): string {
  const s = Bun.serve({ port: 0, fetch: handler });
  server = { stop: () => s.stop(true) };
  return `http://localhost:${s.port}`;
}

function responsesProvider(url: string) {
  return newOpenAI({ apiKey: "test-key", baseURL: url, api: API.Responses });
}

const hi: Request = { model: "m", messages: [{ role: "user", content: [textPart("hi")] }] };

describe("Config.api", () => {
  test("rejects an unknown API and defaults to chat completions", async () => {
    expect(() => newOpenAI({ apiKey: "x", api: "assistants" as API })).toThrow(/unknown API/);
    let path = "";
    const url = serve((req) => {
      path = new URL(req.url).pathname;
      return Response.json({ model: "m", choices: [{ index: 0, message: { role: "assistant", content: "ok" } }] });
    });
    await newOpenAI({ apiKey: "x", baseURL: url }).generate(hi);
    expect(path).toBe("/chat/completions");
  });
});

describe("buildResponsesRequest", () => {
  test("maps history, tools, reasoning and metadata", () => {
    const signed = { ...thinkingPart("I should call the tool."), signature: "enc-1" };
    const w = buildResponsesRequest(
      {
        model: "gpt-6-luna",
        maxTokens: 256,
        temperature: 0.3,
        messages: [
          { role: "system", content: [textPart("Be brief.")] },
          { role: "user", content: [textPart("Weather in Lima?")] },
          {
            role: "assistant",
            content: [signed, thinkingPart("unsigned, dropped"), textPart("Checking.")],
            toolCalls: [{ id: "call_1", name: "weather", arguments: { city: "Lima" } }],
          },
          { role: "tool", toolCallId: "call_1", content: [textPart("22C")] },
        ],
        tools: [{ name: "weather", description: "d", schema: { type: "object" } }],
        toolChoice: "required",
        reasoning: { enabled: true, effort: "high" },
        metadata: { user_id: "u1" },
      },
      false,
    );
    const got = JSON.parse(JSON.stringify(w));

    expect(got.store).toBe(false);
    expect(got.max_output_tokens).toBe(256);
    expect("temperature" in got).toBe(false); // dropped when reasoning is on
    expect(got.reasoning).toEqual({ effort: "high", summary: "auto" });
    expect(got.include).toEqual(["reasoning.encrypted_content"]);
    expect(got.tool_choice).toBe("required");
    expect(got.user).toBe("u1");
    expect(got.tools[0]).toMatchObject({ type: "function", name: "weather" });

    const kinds = got.input.map((it: { type?: string; role?: string }) => it.type ?? it.role);
    expect(kinds.join(" ")).toBe("system user reasoning assistant function_call function_call_output");
    expect(got.input[2].encrypted_content).toBe("enc-1");
    expect("id" in got.input[2]).toBe(false); // replayed without an id
    expect(got.input[3]).toEqual({ role: "assistant", content: "Checking." });
    expect(got.input[4]).toMatchObject({ call_id: "call_1", arguments: '{"city":"Lima"}' });
    expect(got.input[5]).toMatchObject({ call_id: "call_1", output: "22C" });
  });

  test("structured output and an image input", () => {
    const w = buildResponsesRequest(
      {
        model: "m",
        messages: [{ role: "user", content: [textPart("What is it?"), imagePartURL("https://x/y.png")] }],
        responseFormat: { type: "json_schema", schema: { type: "object" } },
      },
      false,
    );
    expect(w.text?.format).toMatchObject({ type: "json_schema", name: "response", strict: true });
    const parts = w.input[0]?.content as RespContent[];
    expect(parts).toEqual([
      { type: "input_text", text: "What is it?" },
      { type: "input_image", image_url: "https://x/y.png" },
    ]);
  });

  test("rejects stop sequences", () => {
    expect(() => buildResponsesRequest({ ...hi, stopSequences: ["x"] }, false)).toThrow(InvalidRequestError);
  });
});

describe("Responses API generate", () => {
  test("decodes signed reasoning, tool calls, usage and the response ID", async () => {
    let path = "";
    let received: { store?: boolean } = {};
    const url = serve(async (req) => {
      path = new URL(req.url).pathname;
      received = (await req.json()) as { store?: boolean };
      return Response.json({
        id: "resp_1",
        model: "gpt-6-luna",
        status: "completed",
        output: [
          {
            type: "reasoning",
            id: "rs_1",
            summary: [{ type: "summary_text", text: "Need the tool." }],
            encrypted_content: "enc-1",
          },
          { type: "reasoning", id: "rs_2", summary: [], encrypted_content: "enc-2" },
          { type: "function_call", id: "fc_1", call_id: "call_1", name: "weather", arguments: '{"city":"Lima"}' },
        ],
        usage: {
          input_tokens: 50,
          output_tokens: 20,
          input_tokens_details: { cached_tokens: 10, cache_write_tokens: 5 },
          output_tokens_details: { reasoning_tokens: 12 },
        },
      });
    });

    const resp = await responsesProvider(url).generate({ ...hi, model: "gpt-6-luna" });
    expect(path).toBe("/responses");
    expect(received.store).toBe(false);
    expect(resp.stopReason).toBe("tool_use");
    expect(resp.id).toBe("resp_1");
    expect(resp.model).toBe("gpt-6-luna");
    expect(resp.message.content).toEqual([
      { type: ContentType.Thinking, text: "Need the tool.", signature: "enc-1" },
      { type: ContentType.Thinking, text: "", signature: "enc-2" },
    ]);
    expect(resp.message.toolCalls).toEqual([{ id: "call_1", name: "weather", arguments: { city: "Lima" } }]);
    expect(resp.usage).toEqual({
      inputTokens: 50,
      outputTokens: 20,
      cacheReadTokens: 10,
      cacheCreationTokens: 5,
      reasoningTokens: 12,
    });
    expect(resp.providerRaw).toBeInstanceOf(Uint8Array);
  });

  test("stop reasons", () => {
    const cases: [RespResponse, string, string][] = [
      [{ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "Hi" }] }] }, "end_turn", "Hi"],
      [
        {
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
          output: [{ type: "message", content: [{ type: "output_text", text: "Once" }] }],
        },
        "max_tokens",
        "Once",
      ],
      [{ status: "completed", output: [{ type: "message", content: [{ type: "refusal", refusal: "No." }] }] }, "refusal", "No."],
    ];
    for (const [body, stop, text] of cases) {
      const resp = responseFromResponses(body);
      expect(resp.stopReason).toBe(stop as never);
      expect(messageText(resp.message)).toBe(text);
    }
  });

  test("a failed status is a typed error", async () => {
    const url = serve(() => Response.json({ status: "failed", error: { code: "rate_limit_exceeded", message: "slow down" }, output: [] }));
    const err = await responsesProvider(url)
      .generate(hi)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect((err as Error).message).toContain("slow down");
  });

  test("a bad API key is an auth error", async () => {
    const url = serve(
      () =>
        new Response(JSON.stringify({ error: { type: "invalid_request_error", code: "invalid_api_key", message: "bad key" } }), {
          status: 401,
        }),
    );
    const err = await responsesProvider(url)
      .generate(hi)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AuthError);
  });
});

/** Render events the way the Responses API streams them. */
function sseEvents(...events: object[]): string {
  return events.map((e) => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
}

function serveSSE(body: string): string {
  return serve(() => new Response(body, { headers: { "content-type": "text/event-stream" } }));
}

describe("Responses API stream", () => {
  test("reassembles text, signed reasoning, tool calls, usage and the response ID", async () => {
    const url = serveSSE(
      sseEvents(
        { type: "response.created", response: { id: "resp_1", model: "gpt-6-luna", status: "in_progress", output: [] } },
        {
          type: "response.in_progress",
          response: { id: "resp_1", model: "gpt-6-luna", status: "in_progress", output: [] },
        },
        { type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_1" } },
        { type: "response.reasoning_summary_text.delta", output_index: 0, delta: "Thinking" },
        {
          type: "response.output_item.done",
          output_index: 0,
          item: {
            type: "reasoning",
            id: "rs_1",
            summary: [{ type: "summary_text", text: "Thinking" }],
            encrypted_content: "enc-1",
          },
        },
        {
          type: "response.output_item.added",
          output_index: 1,
          item: { type: "message", role: "assistant", content: [] },
        },
        { type: "response.output_text.delta", output_index: 1, delta: "Let me " },
        { type: "response.output_text.delta", output_index: 1, delta: "check." },
        {
          type: "response.output_item.added",
          output_index: 2,
          item: { type: "function_call", call_id: "call_1", name: "weather", arguments: "" },
        },
        { type: "response.function_call_arguments.delta", output_index: 2, delta: '{"city":' },
        { type: "response.function_call_arguments.delta", output_index: 2, delta: '"Lima"}' },
        {
          type: "response.output_item.done",
          output_index: 2,
          item: { type: "function_call", call_id: "call_1", name: "weather", arguments: '{"city":"Lima"}' },
        },
        {
          type: "response.output_item.added",
          output_index: 3,
          item: { type: "function_call", call_id: "call_2", name: "time", arguments: "" },
        },
        {
          type: "response.output_item.done",
          output_index: 3,
          item: { type: "function_call", call_id: "call_2", name: "time", arguments: "{}" },
        },
        {
          type: "response.completed",
          response: {
            id: "resp_1",
            model: "gpt-6-luna",
            status: "completed",
            output: [],
            usage: { input_tokens: 40, output_tokens: 12, output_tokens_details: { reasoning_tokens: 7 } },
          },
        },
      ),
    );

    const resp = await collectStream(responsesProvider(url).stream({ ...hi, model: "gpt-6-luna" }));
    expect(resp.model).toBe("gpt-6-luna");
    expect(resp.id).toBe("resp_1");
    expect(resp.stopReason).toBe("tool_use");
    expect(messageText(resp.message)).toBe("Let me check.");
    const thinking = resp.message.content.filter((p) => p.type === ContentType.Thinking);
    expect(thinking).toEqual([{ type: ContentType.Thinking, text: "Thinking", signature: "enc-1" }]);
    expect(resp.message.toolCalls).toEqual([
      { id: "call_1", name: "weather", arguments: { city: "Lima" } },
      { id: "call_2", name: "time", arguments: {} },
    ]);
    expect(resp.usage).toEqual({
      inputTokens: 40,
      outputTokens: 12,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      reasoningTokens: 7,
    });
  });

  test("an error event is a typed error", async () => {
    const url = serveSSE(
      sseEvents(
        { type: "response.created", response: { model: "m", output: [] } },
        { type: "error", code: "rate_limit_exceeded", message: "slow down" },
      ),
    );
    const err = await collectStream(responsesProvider(url).stream(hi)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitError);
  });

  test("a failed response is a typed error", async () => {
    const url = serveSSE(
      sseEvents({
        type: "response.failed",
        response: { status: "failed", output: [], error: { code: "server_error", message: "boom" } },
      }),
    );
    const err = await collectStream(responsesProvider(url).stream(hi)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TransientError);
    expect((err as Error).message).toContain("boom");
  });

  test("a stream that ends before the response completed fails", async () => {
    const url = serveSSE(
      sseEvents(
        { type: "response.created", response: { model: "m", output: [] } },
        { type: "response.output_text.delta", output_index: 0, delta: "Hal" },
      ),
    );
    const err = await collectStream(responsesProvider(url).stream(hi)).catch((e: unknown) => e);
    expect((err as Error).message).toContain("before the response completed");
  });

  test("rejects stop sequences before sending", () => {
    const p = responsesProvider("http://localhost:1");
    expect(() => p.stream({ ...hi, stopSequences: ["x"] })).toThrow(InvalidRequestError);
  });
});

describe("encrypted reasoning", () => {
  test("is asked for only from models that reason", () => {
    const cases: [string, boolean][] = [
      ["gpt-6-luna", true],
      ["gpt-5.4-nano", true],
      ["o4-mini", true],
      ["some-future-model", true],
      ["gpt-4.1-mini", false],
      ["gpt-4o", false],
      ["GPT-4-turbo", false],
      ["gpt-3.5-turbo", false],
      ["chatgpt-4o-latest", false],
      ["openai/gpt-4.1-mini", false],
      ["openai/gpt-6-luna", true],
    ];
    for (const [model, want] of cases) {
      expect([model, reasons(model)]).toEqual([model, want]);
      const w = buildResponsesRequest({ ...hi, model }, false);
      expect([model, (w.include ?? []).includes("reasoning.encrypted_content")]).toEqual([model, want]);
    }
  });
});

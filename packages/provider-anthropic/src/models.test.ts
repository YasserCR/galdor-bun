import { afterEach, describe, expect, test } from "bun:test";
import { collectStream } from "@galdor/core/provider";
import { ContentType, type Message, type ToolDef, userMessage } from "@galdor/core/schema";
import { buildRequest, type MessageResponse, responseFromWire } from "./convert.ts";
import { newAnthropic } from "./index.ts";
import { budgetThinkingOnly, forcedToolChoiceUnsupported, parseModel } from "./models.ts";

function tool(name: string): ToolDef {
  return { name, description: "", schema: { type: "object", properties: {} } };
}

describe("parseModel", () => {
  test.each([
    ["claude-opus-5-5", { family: "opus", major: 5, minor: 5, legacy: false, ok: true }],
    ["claude-haiku-4-5-20251001", { family: "haiku", major: 4, minor: 5, legacy: false, ok: true }],
    ["claude-sonnet-4-20250514", { family: "sonnet", major: 4, minor: 0, legacy: false, ok: true }],
    ["claude-sonnet-5", { family: "sonnet", major: 5, minor: 0, legacy: false, ok: true }],
    ["claude-3-5-haiku-20241022", { family: "", major: 0, minor: 0, legacy: true, ok: true }],
    ["anthropic/claude-fable-5-2", { family: "fable", major: 5, minor: 2, legacy: false, ok: true }],
    ["claude-mythos-preview", { family: "", major: 0, minor: 0, legacy: false, ok: false }],
    ["gpt-4o", { family: "", major: 0, minor: 0, legacy: false, ok: false }],
    ["m", { family: "", major: 0, minor: 0, legacy: false, ok: false }],
  ])("%s", (id, want) => {
    expect(parseModel(id)).toEqual(want);
  });
});

describe("model families", () => {
  test("budgetThinkingOnly: models before 4.6 take a budget; later and unknown IDs are adaptive", () => {
    for (const m of ["claude-haiku-4-5", "claude-opus-4-5-20251101", "claude-sonnet-4-20250514", "claude-3-7-sonnet-20250219"]) {
      expect(budgetThinkingOnly(m)).toBe(true);
    }
    for (const m of [
      "claude-sonnet-4-6",
      "claude-opus-4-7",
      "claude-sonnet-5",
      "claude-haiku-5-5",
      "claude-opus-5-5",
      "claude-fable-5-2",
      "some-future-model",
    ]) {
      expect(budgetThinkingOnly(m)).toBe(false);
    }
  });

  test("forcedToolChoiceUnsupported: Opus/Sonnet from 5.5, Fable/Mythos from 5.1", () => {
    for (const m of [
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "claude-fable-5-1",
      "claude-fable-5-2",
      "claude-mythos-5-2",
      "claude-opus-6",
    ]) {
      expect(forcedToolChoiceUnsupported(m)).toBe(true);
    }
    for (const m of [
      "claude-haiku-5-5",
      "claude-opus-5",
      "claude-sonnet-5",
      "claude-fable-5",
      "claude-opus-4-8",
      "claude-haiku-4-5",
      "claude-3-5-haiku-20241022",
      "m",
    ]) {
      expect(forcedToolChoiceUnsupported(m)).toBe(false);
    }
  });
});

describe("buildRequest: reasoning", () => {
  test("off: sampling params are preserved and no thinking is sent", () => {
    const got = buildRequest({ model: "claude-haiku-4-5", messages: [userMessage("hi")], temperature: 0.7, topP: 0.9 }, false);
    expect(got.thinking).toBeUndefined();
    expect(got.temperature).toBe(0.7);
    expect(got.top_p).toBe(0.9);
  });

  test("budget-only model: floor to 1024, max_tokens grown, temperature/top_p dropped, effort ignored", () => {
    const got = buildRequest(
      {
        model: "claude-haiku-4-5",
        messages: [userMessage("hi")],
        maxTokens: 512,
        temperature: 0.7,
        topP: 0.9,
        reasoning: { enabled: true, effort: "high" },
      },
      false,
    );
    expect(got.thinking).toEqual({ type: "enabled", budget_tokens: 1024 });
    expect(got.max_tokens).toBe(1024 + 512);
    expect(got.temperature).toBeUndefined();
    expect(got.top_p).toBeUndefined();
    expect(got.output_config).toBeUndefined();

    const explicit = buildRequest(
      { model: "claude-haiku-4-5", messages: [userMessage("hi")], reasoning: { enabled: true, budget: 8000 } },
      false,
    );
    expect(explicit.thinking?.budget_tokens).toBe(8000);
  });

  test("adaptive model: adaptive/summarized thinking, effort in output_config, no budget", () => {
    const got = buildRequest(
      {
        model: "claude-sonnet-5-5",
        messages: [userMessage("hi")],
        temperature: 0.5,
        reasoning: { enabled: true, budget: 8000, effort: "low" },
      },
      false,
    );
    expect(got.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(got.output_config).toEqual({ effort: "low" });
    expect(got.temperature).toBeUndefined();
    const wire = JSON.parse(JSON.stringify(got));
    expect(wire.thinking.budget_tokens).toBeUndefined();

    // No effort: output_config stays out of the request.
    const plain = buildRequest({ model: "claude-opus-5-5", messages: [userMessage("hi")], reasoning: { enabled: true } }, false);
    expect(plain.output_config).toBeUndefined();
  });
});

describe("buildRequest: forced tool choice", () => {
  test.each([
    ["claude-opus-5-5", "auto"],
    ["claude-haiku-5-5", "any"],
  ])("%s sends required as %s", (model, want) => {
    const got = buildRequest({ model, messages: [userMessage("hi")], tools: [tool("get_weather")], toolChoice: "required" }, false);
    expect(got.tool_choice?.type).toBe(want);
  });
});

describe("buildRequest: structured output", () => {
  const schema = {
    type: "object",
    properties: { name: { type: "string" } },
    required: ["name"],
    additionalProperties: false,
  };

  test("models that reject a forced tool take the schema natively, with tools and reasoning", () => {
    const got = buildRequest(
      {
        model: "claude-sonnet-5-5",
        messages: [userMessage("hi")],
        tools: [tool("lookup")],
        responseFormat: { type: "json_schema", name: "person", schema },
        reasoning: { enabled: true, effort: "high" },
      },
      false,
    );
    expect(got.output_config).toEqual({ effort: "high", format: { type: "json_schema", schema } });
    expect(got.tools?.map((t) => t.name)).toEqual(["lookup"]);
    expect(got.tool_choice).toBeUndefined();
  });

  test("models that accept a forced tool keep the synthetic-tool path", () => {
    const got = buildRequest(
      { model: "claude-haiku-4-5", messages: [userMessage("hi")], responseFormat: { type: "json_schema", name: "person", schema } },
      false,
    );
    expect(got.output_config).toBeUndefined();
    expect(got.tool_choice).toEqual({ type: "tool", name: "person" });
  });
});

describe("thinking round trip", () => {
  test("responseFromWire keeps a signed thinking block with empty text and drops an unsigned empty one", () => {
    const resp = responseFromWire({
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-haiku-5-5",
      stop_reason: "end_turn",
      usage: { input_tokens: 1, output_tokens: 1 },
      content: [
        { type: "thinking", thinking: "", signature: "sig" },
        { type: "thinking", thinking: "", signature: "" },
        { type: "text", text: "hi" },
      ],
    } satisfies MessageResponse);
    expect(resp.message.content).toEqual([
      { type: ContentType.Thinking, text: "", signature: "sig" },
      { type: ContentType.Text, text: "hi" },
    ]);
    expect(resp.id).toBe("msg_1");
  });

  test("an empty signed thinking block goes back with its thinking field", () => {
    const assistant: Message = {
      role: "assistant",
      content: [{ type: ContentType.Thinking, signature: "sig-omitted" }],
      toolCalls: [{ id: "tu_1", name: "weather", arguments: { city: "Quito" } }],
    };
    const got = buildRequest({ model: "claude-haiku-5-5", messages: [userMessage("hi"), assistant] }, false);
    const raw = JSON.stringify(got.messages[1]);
    const block = JSON.parse(raw).content[0];
    expect(block).toEqual({ type: "thinking", thinking: "", signature: "sig-omitted" });
    expect(raw.split('"thinking":').length - 1).toBe(1);
  });
});

describe("streamed thinking blocks", () => {
  let stop: (() => void) | undefined;
  afterEach(() => {
    stop?.();
    stop = undefined;
  });

  // Interleaved thinking blocks stay separate parts with their own signatures
  // (the API verifies each one on the next turn), a signed block with empty
  // text is kept, and a redacted_thinking block survives, all in wire order.
  test("each block is kept with its own signature, in order", async () => {
    const frames = [
      [
        "message_start",
        { type: "message_start", message: { id: "msg_s", model: "claude-opus-5-5", usage: { input_tokens: 1, output_tokens: 0 } } },
      ],
      ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } }],
      ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "first" } }],
      ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sigA" } }],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      ["content_block_start", { type: "content_block_start", index: 1, content_block: { type: "redacted_thinking", data: "blob" } }],
      ["content_block_stop", { type: "content_block_stop", index: 1 }],
      ["content_block_start", { type: "content_block_start", index: 2, content_block: { type: "thinking", thinking: "", signature: "" } }],
      ["content_block_delta", { type: "content_block_delta", index: 2, delta: { type: "signature_delta", signature: "sigB" } }],
      ["content_block_stop", { type: "content_block_stop", index: 2 }],
      ["content_block_start", { type: "content_block_start", index: 3, content_block: { type: "text", text: "" } }],
      ["content_block_delta", { type: "content_block_delta", index: 3, delta: { type: "text_delta", text: "answer" } }],
      ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }],
      ["message_stop", { type: "message_stop" }],
    ] as const;
    const body = frames.map(([ev, data]) => `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`).join("");
    const s = Bun.serve({ port: 0, fetch: () => new Response(body, { headers: { "content-type": "text/event-stream" } }) });
    stop = () => s.stop(true);

    const p = newAnthropic({ apiKey: "sk-test", baseURL: `http://localhost:${s.port}` });
    const resp = await collectStream(p.stream({ model: "claude-opus-5-5", messages: [userMessage("hi")] }));
    expect(resp.message.content).toEqual([
      { type: ContentType.Thinking, text: "first", signature: "sigA" },
      { type: ContentType.RedactedThinking, signature: "blob" },
      { type: ContentType.Thinking, text: "", signature: "sigB" },
      { type: ContentType.Text, text: "answer" },
    ]);
    expect(resp.id).toBe("msg_s");
  });
});

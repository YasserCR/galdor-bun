import { afterEach, describe, expect, test } from "bun:test";
import { collectStream, type Event, EventType } from "@galdor/core/provider";
import { messageText, userMessage } from "@galdor/core/schema";
import { buildRequest, responseFromWire, toolAwareStop, usageFromWire } from "./convert.ts";
import { newGoogle } from "./index.ts";

let server: { stop(): void; url: string } | undefined;

afterEach(() => {
  server?.stop();
  server = undefined;
});

function serve(handler: (req: Request) => Response | Promise<Response>): string {
  const s = Bun.serve({ port: 0, fetch: handler });
  server = { stop: () => s.stop(true), url: `http://localhost:${s.port}` };
  return server.url;
}

const sse = (frames: unknown[]): string => frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("");

describe("schemas", () => {
  // The OpenAPI-subset fields ("parameters", "responseSchema") reject
  // additionalProperties, which zod-derived schemas carry.
  test("are sent as parametersJsonSchema and responseJsonSchema", () => {
    const schema = {
      type: "object",
      properties: { a: { type: "integer" } },
      additionalProperties: false,
    };
    const w = buildRequest({
      model: "gemini-3.8-flash",
      messages: [userMessage("hi")],
      tools: [{ name: "t", description: "", schema }],
      responseFormat: { type: "json_schema", name: "out", schema },
    });
    const raw = JSON.stringify(w);
    expect(raw).toContain('"parametersJsonSchema":{');
    expect(raw).toContain('"responseJsonSchema":{');
    expect(raw).not.toContain('"parameters":');
    expect(raw).not.toContain('"responseSchema":');
    expect(w.tools?.[0]?.functionDeclarations?.[0]?.parametersJsonSchema).toEqual(schema);
    expect(w.generationConfig?.responseJsonSchema).toEqual(schema);
    expect(w.generationConfig?.responseMimeType).toBe("application/json");
  });
});

describe("reasoning", () => {
  test("a budget without effort becomes thinkingBudget", () => {
    const w = buildRequest({
      model: "m",
      messages: [userMessage("hi")],
      reasoning: { enabled: true, budget: 2048 },
    });
    expect(w.generationConfig?.thinkingConfig).toEqual({ includeThoughts: true, thinkingBudget: 2048 });
  });

  test("effort becomes thinkingLevel and wins over a budget", () => {
    const w = buildRequest({
      model: "m",
      messages: [userMessage("hi")],
      reasoning: { enabled: true, budget: 2048, effort: "low" },
    });
    expect(w.generationConfig?.thinkingConfig).toEqual({ includeThoughts: true, thinkingLevel: "low" });
  });

  test("xhigh passes through as is", () => {
    const w = buildRequest({ model: "m", messages: [userMessage("hi")], reasoning: { enabled: true, effort: "xhigh" } });
    expect(w.generationConfig?.thinkingConfig?.thinkingLevel).toBe("xhigh");
  });

  test("enabled:false is treated as off", () => {
    const w = buildRequest({ model: "m", messages: [userMessage("hi")], reasoning: { enabled: false, effort: "high" } });
    expect(w.generationConfig).toBeUndefined();
  });
});

describe("usage", () => {
  test("thought tokens count as output and are reported as reasoning tokens", () => {
    const u = usageFromWire({ promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: 7 });
    expect(u).toEqual({ inputTokens: 10, outputTokens: 12, cacheCreationTokens: 0, cacheReadTokens: 0, reasoningTokens: 7 });
  });

  test("no thought tokens leaves reasoningTokens unset", () => {
    expect(usageFromWire({ promptTokenCount: 1, candidatesTokenCount: 1 }).reasoningTokens).toBeUndefined();
  });
});

describe("stop reason", () => {
  test("toolAwareStop turns end_turn into tool_use only when tools were called", () => {
    expect(toolAwareStop("end_turn", true)).toBe("tool_use");
    expect(toolAwareStop("end_turn", false)).toBe("end_turn");
    expect(toolAwareStop("max_tokens", true)).toBe("max_tokens");
  });

  test("a final answer with STOP stays end_turn", () => {
    const r = responseFromWire({
      candidates: [{ content: { role: "model", parts: [{ text: "done" }] }, finishReason: "STOP" }],
    });
    expect(r.stopReason).toBe("end_turn");
  });
});

describe("response ID", () => {
  test("responseId becomes Response.id", () => {
    const r = responseFromWire({
      candidates: [{ content: { role: "model", parts: [{ text: "x" }] }, finishReason: "STOP" }],
      responseId: "resp-123",
    });
    expect(r.id).toBe("resp-123");
  });

  test("an absent responseId leaves Response.id unset", () => {
    const r = responseFromWire({ candidates: [] });
    expect(r.id).toBeUndefined();
  });
});

describe("stream", () => {
  test("a streamed tool call ends with tool_use and carries the response ID", async () => {
    const body = sse([
      {
        candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "weather", args: { city: "Quito" } } }] }, index: 0 }],
        modelVersion: "gemini-3.8-flash",
        responseId: "resp-stream",
      },
      {
        candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP", index: 0 }],
        usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, thoughtsTokenCount: 4 },
        responseId: "resp-stream",
      },
    ]);
    const url = serve(() => new Response(body, { headers: { "content-type": "text/event-stream" } }));
    const p = newGoogle({ apiKey: "AIza-test", baseURL: url });

    const events: Event[] = [];
    for await (const ev of p.stream({ model: "gemini-3.8-flash", messages: [userMessage("hi")] })) events.push(ev);
    expect(events[0]?.type).toBe(EventType.MessageStart);
    expect(events[0]?.responseId).toBe("resp-stream");
    const stop = events.at(-1);
    expect(stop?.type).toBe(EventType.MessageStop);
    expect(stop?.stopReason).toBe("tool_use");
    expect(stop?.usage?.reasoningTokens).toBe(4);
  });

  test("collectStream keeps the response ID and the tool_use stop reason", async () => {
    const body = sse([
      {
        candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "weather", args: { city: "Quito" } } }] } }],
        responseId: "resp-c",
      },
      { candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP" }] },
    ]);
    const url = serve(() => new Response(body, { headers: { "content-type": "text/event-stream" } }));
    const p = newGoogle({ apiKey: "AIza-test", baseURL: url });
    const resp = await collectStream(p.stream({ model: "gemini-3.8-flash", messages: [userMessage("hi")] }));
    expect(resp.id).toBe("resp-c");
    expect(resp.stopReason).toBe("tool_use");
    expect(resp.message.toolCalls?.[0]?.arguments).toEqual({ city: "Quito" });
  });

  test("a streamed text answer stays end_turn", async () => {
    const body = sse([{ candidates: [{ content: { role: "model", parts: [{ text: "hi" }] }, finishReason: "STOP" }] }]);
    const url = serve(() => new Response(body, { headers: { "content-type": "text/event-stream" } }));
    const p = newGoogle({ apiKey: "AIza-test", baseURL: url });
    const resp = await collectStream(p.stream({ model: "gemini-3.8-flash", messages: [userMessage("hi")] }));
    expect(messageText(resp.message)).toBe("hi");
    expect(resp.stopReason).toBe("end_turn");
    expect(resp.id).toBeUndefined();
  });
});

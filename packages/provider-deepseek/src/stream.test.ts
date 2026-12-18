import { describe, expect, test } from "bun:test";
import { APIError, collectStream, type Event, EventType, type Response } from "@galdor/core/provider";
import { ContentType, messageText, userMessage } from "@galdor/core/schema";
import { messageToWire } from "./convert.ts";
import { newDeepSeek } from "./index.ts";
import { serve, server, sse, type Wire } from "./testutil.test.ts";

function streamOf(body: string, got?: (b: Wire) => void): Promise<Response> {
  const p = server(200, body, got);
  return collectStream(p.stream({ model: "deepseek-flash", messages: [userMessage("q")] }));
}

describe("DeepSeekProvider.stream", () => {
  test("streams text, keeps thinking for the terminal event, reports cache hits", async () => {
    let got: Wire;
    const resp = await streamOf(
      sse(
        `{"id":"r","model":"deepseek-flash","choices":[{"delta":{"role":"assistant","reasoning_content":"Think"}}],"usage":null}`,
        `{"id":"r","model":"deepseek-flash","choices":[{"delta":{"reasoning_content":"ing."}}],"usage":null}`,
        `{"id":"r","model":"deepseek-flash","choices":[{"delta":{"content":"Hel"}}],"usage":null}`,
        `{"id":"r","model":"deepseek-flash","choices":[{"delta":{"content":"lo"},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":3,"prompt_cache_hit_tokens":4}}`,
        "[DONE]",
      ),
      (b) => {
        got = b;
      },
    );
    expect(got.stream).toBe(true);
    expect(got.stream_options).toEqual({ include_usage: true });
    expect(resp.message.content).toEqual([
      { type: ContentType.Thinking, text: "Thinking." },
      { type: ContentType.Text, text: "Hello" },
    ]);
    expect(resp.usage.cacheReadTokens).toBe(4);
    expect(resp.stopReason).toBe("end_turn");
    expect(resp.id).toBe("r");
    expect(resp.model).toBe("deepseek-flash");
  });

  test("puts the web tool steps and cited text on the terminal event, and streams function calls", async () => {
    const steps = `[{"index":0,"calls":[{"index":0,"id":"srvtoolu_s_00","type":"deepseek_web_search","kind":"search","action":{"type":"search","queries":["go"]},"status":"completed","sources":[{"url":"https://go.dev","title":"Go"}]}]}]`;
    const notes = `[{"type":"url_citation","url_citation":{"url":"https://go.dev","title":"Go","start_index":0,"end_index":5}}]`;
    const body = sse(
      `{"id":"r","model":"deepseek-flash","choices":[{"delta":{"role":"assistant"},"server_tool_event":{"type":"call_started","step":0,"call":0}}]}`,
      `{"id":"r","choices":[{"delta":{"content":"Año: "}}]}`,
      `{"id":"r","choices":[{"delta":{"content":"2026."}}]}`,
      `{"id":"r","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_9","type":"function","function":{"name":"f","arguments":"{\\"a\\""}}]}}]}`,
      `{"id":"r","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":":1}"}}]}}]}`,
      `{"id":"r","choices":[{"delta":{"server_tool_calls":${steps},"annotations":${notes}},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":9,"completion_tokens":4,"server_tool_use":{"tool_search":1}}}`,
      "[DONE]",
    );

    // The terminal event holds the whole content in order.
    const p = server(200, body);
    const events: Event[] = [];
    for await (const ev of p.stream({ model: "deepseek-flash", messages: [userMessage("q")] })) events.push(ev);
    const stop = events[events.length - 1]!;
    expect(stop.type).toBe(EventType.MessageStop);
    expect(stop.message?.content.map((c) => c.type)).toEqual([ContentType.ProviderToolCall, ContentType.Text]);

    const resp = await streamOf(body);
    const c = resp.message.content;
    expect(c).toHaveLength(2);
    expect(c[0]!.type).toBe(ContentType.ProviderToolCall);
    expect(c[0]!.providerTool!.id).toBe("srvtoolu_s_00");
    expect(c[1]!.text).toBe("Año: 2026.");
    expect(c[1]!.text!.slice(0, c[1]!.grounding!.citations[0]!.end)).toBe("Año: ");
    expect(resp.message.toolCalls).toEqual([{ id: "call_9", name: "f", arguments: { a: 1 } }]);
    expect(resp.stopReason).toBe("tool_use");
    expect(resp.usage.webSearches).toBe(1);

    const wms = messageToWire(resp.message);
    expect(wms).toHaveLength(1);
    expect(wms[0]!.server_tool_calls).toEqual(JSON.parse(steps));
  });

  test("an error chunk after the stream began ends it with a server error", async () => {
    const err = await streamOf(
      sse(
        `{"id":"r","choices":[{"delta":{"content":"par"}}]}`,
        `{"choices":[],"error":{"message":"generation failed","type":"server_error"}}`,
      ),
    ).catch((e) => e);
    expect(err).toBeInstanceOf(APIError);
    expect(err.kind).toBe("server");
    expect(err.message).toContain("generation failed");
  });

  test("a stream that closes without [DONE] ends with what came", async () => {
    const resp = await streamOf(sse(`{"id":"r","choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}`));
    expect(messageText(resp.message)).toBe("ok");
    expect(resp.stopReason).toBe("end_turn");
  });

  test("a 2xx body that is not a stream fails with the body", async () => {
    const err = await streamOf(`{"error":{"message":"nope"}}`).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain("without a stream");
    expect(err.message).toContain("nope");
  });

  test("a non-2xx response fails while iterating with a classified error", async () => {
    const err = await collectStream(
      server(401, '{"error":{"message":"bad key"}}').stream({ model: "m", messages: [userMessage("q")] }),
    ).catch((e) => e);
    expect(err).toBeInstanceOf(APIError);
    expect(err.kind).toBe("auth");
  });

  test("CRLF framing and a function call without an id", async () => {
    const url = serve(
      () =>
        new Response(
          'data: {"id":"r","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"f","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\r\n\r\ndata: [DONE]\r\n\r\n',
        ),
    );
    const resp = await collectStream(newDeepSeek({ apiKey: "k", baseURL: url }).stream({ model: "m", messages: [userMessage("q")] }));
    expect(resp.message.toolCalls).toEqual([{ id: "call_0", name: "f", arguments: {} }]);
    expect(resp.stopReason).toBe("tool_use");
  });
});

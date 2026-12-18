import { describe, expect, test } from "bun:test";
import { APIError, collectStream, EventType, InvalidRequestError, type Request } from "@galdor/core/provider";
import { ContentType, messageText, ProviderToolKind, toolResultMessage, userMessage } from "@galdor/core/schema";
import { buildRequest, messageToWire } from "./convert.ts";
import { MAX_SEARCH_ROUNDS, SEARCH_FUNC_NAME } from "./delegate.ts";
import { DeepSeekProvider } from "./index.ts";
import { serve, sse, type Wire } from "./testutil.test.ts";
import type { WireMessage } from "./wire.ts";

const searchReply = `{"role":"assistant","content":"Go 1.27.5 is the latest.","annotations":[{"type":"url_citation","url_citation":{"url":"https://go.dev/doc/devel/release","title":"Release History","start_index":0,"end_index":24}}]}`;

/** The chunks DeepSeek streams for an assistant message. */
function streamed(msg: string, usage: string): string {
  const m = JSON.parse(msg) as WireMessage;
  const frames: string[] = [];
  if (typeof m.content === "string" && m.content !== "") {
    frames.push(`{"id":"r","model":"deepseek-flash","choices":[{"delta":{"content":${JSON.stringify(m.content)}}}]}`);
  }
  (m.tool_calls ?? []).forEach((tc, i) => {
    frames.push(
      `{"id":"r","model":"deepseek-flash","choices":[{"delta":{"tool_calls":[{"index":${i},"id":${JSON.stringify(tc.id)},"type":"function","function":{"name":${JSON.stringify(tc.function?.name)},"arguments":""}}]}}]}`,
      `{"id":"r","model":"deepseek-flash","choices":[{"delta":{"tool_calls":[{"index":${i},"function":{"arguments":${JSON.stringify(tc.function?.arguments)}}}]}}]}`,
    );
  });
  const finish = (m.tool_calls?.length ?? 0) > 0 ? "tool_calls" : "stop";
  frames.push(`{"id":"r","model":"deepseek-flash","choices":[{"delta":{},"finish_reason":"${finish}"}],"usage":${usage}}`, "[DONE]");
  return sse(...frames);
}

function declares(req: Wire, type: string): boolean {
  return (req.tools ?? []).some((t: Wire) => t.type === type);
}

function functionNames(req: Wire): string[] {
  return (req.tools ?? []).filter((t: Wire) => t.function).map((t: Wire) => t.function.name);
}

/**
 * A fake DeepSeek for a search-through-a-function exchange. A request declaring
 * deepseek_web_search is a search request; any other is a model turn, answered
 * from `turns` in order (the last one repeats). It streams when the request
 * asks to.
 */
function fakeDeepSeek(turns: string[]) {
  const main: Wire[] = [];
  const searches: Wire[] = [];
  const url = serve(async (r) => {
    const req = (await r.json()) as Wire;
    let msg: string;
    let usage = `{"prompt_tokens":10,"completion_tokens":2}`;
    if (declares(req, "deepseek_web_search")) {
      searches.push(req);
      msg = searchReply;
      usage = `{"prompt_tokens":100,"completion_tokens":5,"server_tool_use":{"tool_search":2}}`;
    } else {
      main.push(req);
      msg = turns[Math.min(main.length - 1, turns.length - 1)]!;
    }
    if (req.stream === true) return new Response(streamed(msg, usage));
    return new Response(
      `{"id":"r","model":"deepseek-flash","choices":[{"index":0,"message":${msg},"finish_reason":"stop"}],"usage":${usage}}`,
    );
  });
  return { provider: new DeepSeekProvider({ apiKey: "k", baseURL: url }), main, searches };
}

const turnSearch = `{"role":"assistant","content":"","tool_calls":[{"id":"call_s","type":"function","function":{"name":"web_search","arguments":"{\\"query\\":\\"latest go release\\"}"}}]}`;
const turnMixed = `{"role":"assistant","content":"","tool_calls":[{"id":"call_t","type":"function","function":{"name":"local_time","arguments":"{\\"city\\":\\"Lima\\"}"}},{"id":"call_s","type":"function","function":{"name":"web_search","arguments":"{\\"query\\":\\"latest go release\\"}"}}]}`;
const turnAnswer = `{"role":"assistant","content":"Go 1.27.5 is out."}`;
const turnAnswerAlt = `{"role":"assistant","content":"Done."}`;

function mixedRequest(): Request {
  return {
    model: "deepseek-flash",
    messages: [userMessage("time in Lima and the latest Go release")],
    tools: [{ name: "local_time", description: "", schema: { type: "object" } }],
    providerTools: [{ kind: ProviderToolKind.WebSearch }, { kind: ProviderToolKind.WebFetch }],
  };
}

describe("web search with function tools", () => {
  test("runs each search as its own request and shows it as provider tool parts", async () => {
    const f = fakeDeepSeek([turnSearch, turnAnswer]);
    const resp = await f.provider.generate(mixedRequest());

    // The model turns declare the search as a function next to the caller's,
    // keep URL reading native, and do not turn thinking on.
    expect(f.main).toHaveLength(2);
    expect(f.searches).toHaveLength(1);
    const first = f.main[0];
    expect(functionNames(first)).toEqual(["local_time", "web_search"]);
    expect(declares(first, "deepseek_web_search")).toBe(false);
    expect(declares(first, "deepseek_read_url")).toBe(true);
    expect(first.thinking).toEqual({ type: "disabled" });

    // The search request holds only web search and asks to search.
    const s = f.searches[0];
    expect(s.tools).toHaveLength(1);
    expect(s.messages[0].content.startsWith("Search the web for: latest go release")).toBe(true);
    expect(s.thinking).toEqual({ type: "disabled" });

    // The second turn has the search call and its result.
    const hist = f.main[1].messages;
    expect(hist).toHaveLength(3);
    const result = hist[2];
    expect(result.role).toBe("tool");
    expect(result.tool_call_id).toBe("call_s");
    expect(result.content).toContain(`"answer":"Go 1.27.5 is the latest."`);
    expect(result.content).toContain("https://go.dev/doc/devel/release");

    // The caller sees the search as provider tool parts, then the answer.
    const c = resp.message.content;
    expect(c.map((p) => p.type)).toEqual([ContentType.ProviderToolCall, ContentType.ProviderToolResult, ContentType.Text]);
    expect(c[0]!.providerTool!.input).toEqual({ query: "latest go release" });
    expect(c[0]!.providerTool!.kind).toBe(ProviderToolKind.WebSearch);
    expect(c[0]!.providerTool!.name).toBe(SEARCH_FUNC_NAME);
    expect(c[1]!.providerTool!.sources).toEqual([{ url: "https://go.dev/doc/devel/release", title: "Release History" }]);
    expect(messageText(resp.message)).toBe("Go 1.27.5 is out.");
    expect(resp.message.toolCalls).toBeUndefined();
    expect(resp.stopReason).toBe("end_turn");
    expect(resp.usage.inputTokens).toBe(120); // the turns and the search added
    expect(resp.usage.outputTokens).toBe(9);
    expect(resp.usage.webSearches).toBe(2);

    // The reply goes back as it ran: the search turn, its result, then the
    // answer.
    const wms = messageToWire(resp.message);
    expect(wms).toHaveLength(3);
    expect(JSON.parse(JSON.stringify(wms[0]))).toEqual(hist[1]);
    expect(JSON.parse(JSON.stringify(wms[1]))).toEqual(hist[2]);
    expect(wms[2]).toEqual({ role: "assistant", content: "Go 1.27.5 is out." });
  });

  test("a turn that also calls the caller's function ends the reply after its searches", async () => {
    const f = fakeDeepSeek([turnMixed]);
    const resp = await f.provider.generate(mixedRequest());
    expect(f.main).toHaveLength(1);
    expect(f.searches).toHaveLength(1);
    expect(resp.stopReason).toBe("tool_use");
    expect(resp.message.toolCalls).toEqual([{ id: "call_t", name: "local_time", arguments: { city: "Lima" } }]);
    expect(resp.message.content).toHaveLength(2);

    // Back in the history: the turn with both calls and the search result,
    // then the caller's function result.
    const next = mixedRequest();
    next.messages.push(resp.message, toolResultMessage("call_t", `{"time":"14:05"}`));
    const w = buildRequest(next, false);
    expect(w.messages).toHaveLength(4);
    const [a, r1, r2] = [w.messages[1]!, w.messages[2]!, w.messages[3]!];
    expect(a.role).toBe("assistant");
    expect(a.tool_calls).toHaveLength(2);
    expect(r1.tool_call_id).toBe("call_s");
    expect(r2.tool_call_id).toBe("call_t");
  });

  test("streams one reply across the turns, without the search function's calls", async () => {
    const f = fakeDeepSeek([turnSearch, turnAnswer]);
    let starts = 0;
    let stops = 0;
    let text = "";
    let last: Wire;
    for await (const ev of f.provider.stream(mixedRequest())) {
      switch (ev.type) {
        case EventType.MessageStart:
          starts++;
          break;
        case EventType.MessageStop:
          stops++;
          last = ev;
          break;
        case EventType.ContentDelta:
          text += ev.contentDelta;
          break;
        case EventType.ToolCallDelta:
          throw new Error(`search function call reached the caller: ${JSON.stringify(ev.toolCallDelta)}`);
      }
    }
    expect(starts).toBe(1);
    expect(stops).toBe(1);
    expect(text).toBe("Go 1.27.5 is out.");
    expect(last.message.content).toHaveLength(3);
    expect(last.stopReason).toBe("end_turn");
    expect(last.usage.inputTokens).toBe(120);
    expect(last.usage.webSearches).toBe(2);
    expect(f.main[1].messages).toHaveLength(3);

    // Collected, the reply is the same as a non-streamed one.
    const g = fakeDeepSeek([turnSearch, turnAnswer]);
    const collected = await collectStream(g.provider.stream(mixedRequest()));
    const h = fakeDeepSeek([turnSearch, turnAnswer]);
    const generated = await h.provider.generate(mixedRequest());
    expect(collected.message).toEqual(generated.message);
  });

  test("a streamed turn that also calls the caller's function ends the reply", async () => {
    const f = fakeDeepSeek([turnMixed]);
    const resp = await collectStream(f.provider.stream(mixedRequest()));
    expect(resp.stopReason).toBe("tool_use");
    expect(resp.message.toolCalls).toEqual([{ id: "call_t", name: "local_time", arguments: { city: "Lima" } }]);
    expect(resp.message.content).toHaveLength(2);
  });

  test("past the round limit the model is told to answer, then the reply fails", async () => {
    const f = fakeDeepSeek([turnSearch]);
    const err = await f.provider.generate(mixedRequest()).catch((e) => e);
    expect(err).toBeInstanceOf(APIError);
    expect(err.kind).toBe("server");
    expect(f.searches).toHaveLength(MAX_SEARCH_ROUNDS);
    const hist = f.main[f.main.length - 1].messages;
    expect(hist[hist.length - 1].content).toContain("search_limit_reached");
  });

  test("a required tool choice is met by the search call; the next turn may answer", async () => {
    const f = fakeDeepSeek([turnSearch, turnAnswerAlt]);
    await f.provider.generate({ ...mixedRequest(), toolChoice: "required" });
    expect(f.main[0].tool_choice).toBe("required");
    expect(f.main[1].tool_choice).toBe("auto");
  });

  test("a function named like the search function is rejected", () => {
    const req = mixedRequest();
    req.tools!.push({ name: SEARCH_FUNC_NAME, description: "", schema: { type: "object" } });
    expect(() => buildRequest(req, false)).toThrow(InvalidRequestError);
  });

  test("web search alone stays native", () => {
    const req = mixedRequest();
    delete req.tools;
    const w = buildRequest(req, false);
    expect(declares(w, "deepseek_web_search")).toBe(true);
    expect(functionNames(w)).toEqual([]);
  });

  test("a search call without a query is answered as missing, without a search", async () => {
    const turn = `{"role":"assistant","content":"","tool_calls":[{"id":"call_s","type":"function","function":{"name":"web_search","arguments":"{}"}}]}`;
    const f = fakeDeepSeek([turn, turnAnswer]);
    const resp = await f.provider.generate(mixedRequest());
    expect(f.searches).toHaveLength(0);
    expect(f.main[1].messages[2].content).toBe('{"error":"missing_query"}');
    expect(resp.message.content[1]!.providerTool!.error).toBe("missing_query");
  });
});

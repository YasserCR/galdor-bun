import { describe, expect, test } from "bun:test";
import { END, Graph, START } from "../graph/index.ts";
import { instrumentProvider, setupTracing, traceHooks } from "../observability/index.ts";
import { type Capabilities, collectStream, type Event, type Provider, type Request, type Response } from "../provider/index.ts";
import {
  assistantMessage,
  type ContentPart,
  type Message,
  type ProviderTool,
  ProviderToolKind,
  providerToolCallPart,
  providerToolResultPart,
  Role,
  StopReason,
  systemMessage,
  textPart,
  userMessage,
} from "../schema/index.ts";
import { fingerprint, loadFromStore, type RecordedCall, ReplayProvider } from "./index.ts";

const usage = { inputTokens: 1, outputTokens: 2, cacheCreationTokens: 0, cacheReadTokens: 0 };

function fingerprintedCall(): RecordedCall {
  return {
    model: "m",
    prompt: [systemMessage("Be brief."), userMessage("latest Go?")],
    tools: [{ name: "add", description: "Add", schema: { type: "object" } }],
    toolChoice: "auto",
    response: { message: assistantMessage("x"), stopReason: StopReason.EndTurn, usage, model: "m" },
  };
}

const webSearch: ProviderTool[] = [{ kind: ProviderToolKind.WebSearch }];

describe("replay — provider tools", () => {
  // Pins the fingerprint of a call without provider tools to the value
  // computed before provider tools existed, so fixtures recorded then keep
  // matching.
  test("the fingerprint is unchanged without provider tools", () => {
    const before = "cb293608635bbb2b8f064aaae5a9af99648c30dad66982821f31a667a6b045fc";
    expect(fingerprint(fingerprintedCall())).toBe(before);
    expect(fingerprint({ ...fingerprintedCall(), providerTools: [] })).toBe(before);
  });

  // The provider tools a request declares take part in matching, on both the
  // recorded and the incoming side.
  test("the fingerprint folds in provider tools", async () => {
    const plain = fingerprintedCall();
    const withSearch: RecordedCall = { ...fingerprintedCall(), providerTools: webSearch };
    expect(fingerprint(withSearch)).not.toBe(fingerprint(plain));

    const p = new ReplayProvider([withSearch], "lenient");
    const req: Request = {
      model: "m",
      messages: withSearch.prompt,
      tools: withSearch.tools!,
      toolChoice: "auto",
      providerTools: webSearch,
    };
    expect(messageTextOf(await p.generate(req))).toBe("x");
    const { providerTools: _, ...withoutProviderTools } = req;
    await expect(new ReplayProvider([withSearch], "lenient").generate(withoutProviderTools)).rejects.toThrow();
  });

  // A run with provider tools, recorded through instrumentProvider, loads back
  // with its provider tools, its parts and citations and its web search count,
  // and replays against the same requests.
  test("a recorded run with provider tools replays", async () => {
    const tracing = setupTracing(":memory:", { checkpointIntervalMs: 0 });
    const cited: ContentPart = {
      ...textPart("Go 1.27 is out."),
      grounding: { citations: [{ url: "https://go.dev/doc/go1.27", title: "Go 1.27", start: 0, end: 15 }], provider: "anthropic" },
    };
    const reply: Message = {
      role: Role.Assistant,
      content: [
        providerToolCallPart({
          id: "s1",
          kind: ProviderToolKind.WebSearch,
          name: "web_search",
          input: { query: "go" },
          provider: "anthropic",
        }),
        providerToolResultPart({
          id: "s1",
          kind: ProviderToolKind.WebSearch,
          sources: [{ url: "https://go.dev/doc/go1.27" }],
          provider: "anthropic",
          raw: { type: "web_search_tool_result", content: [{ encrypted_content: "abc" }] },
        }),
        cited,
      ],
    };
    let turn = 0;
    const live: Provider = {
      name: () => "anthropic",
      capabilities: () => ({ providerTools: true }) as Capabilities,
      async generate(): Promise<Response> {
        turn++;
        if (turn === 1) return { message: reply, stopReason: StopReason.PauseTurn, usage: { ...usage, webSearches: 1 }, model: "m" };
        return { message: assistantMessage("done"), stopReason: StopReason.EndTurn, usage, model: "m" };
      },
      async *stream(): AsyncIterable<Event> {
        throw new Error("no streaming");
      },
    };
    const traced = instrumentProvider(live, tracing.tracer, { captureContent: true });
    const first: Request = { model: "m", messages: [userMessage("latest Go?")], providerTools: webSearch };
    const second: Request = { ...first, messages: [...first.messages, reply] };
    const g = new Graph<{ n: number }>()
      .addNode("calls", async (st, ctx) => {
        await traced.generate(first, ctx);
        await Bun.sleep(3);
        await traced.generate(second, ctx);
        return st;
      })
      .addEdge(START, "calls")
      .addEdge("calls", END)
      .compile();
    await g.invoke({ n: 0 }, { runId: "run-pt", hooks: traceHooks(tracing.tracer) });

    const rec = loadFromStore(tracing.store, "run-pt");
    await tracing.shutdown();
    expect(rec.calls).toHaveLength(2);
    expect(rec.calls[0]!.providerTools).toEqual(webSearch);
    expect(rec.calls[0]!.response.usage.webSearches).toBe(1);
    expect(rec.calls[0]!.response.stopReason).toBe(StopReason.PauseTurn);

    const p = new ReplayProvider(rec.calls, "strict");
    const r1 = await p.generate(first);
    expect(r1.message).toEqual(reply);
    // A streamed replay keeps the parts as recorded.
    const p2 = new ReplayProvider(rec.calls, "strict");
    const streamed = await collectStream(p2.stream(first));
    expect(streamed.message.content).toEqual(reply.content);
    expect(messageTextOf(await p.generate(second))).toBe("done");
  });
});

function messageTextOf(r: Response): string {
  return r.message.content.map((p) => p.text ?? "").join("");
}

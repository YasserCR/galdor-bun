import { describe, expect, test } from "bun:test";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { type Capabilities, collectStream, type Event, EventType, type Provider, type Request, type Response } from "../provider/index.ts";
import {
  type ContentPart,
  type Message,
  type ProviderTool,
  ProviderToolKind,
  providerToolCallPart,
  providerToolResultPart,
  Role,
  StopReason,
  textPart,
  userMessage,
} from "../schema/index.ts";
import {
  AttrGaldorProviderTools,
  AttrGaldorUsageWebSearches,
  AttrGenAIInputMessages,
  AttrGenAIOutputMessages,
  decodeInputMessages,
  decodeOutputMessages,
  instrumentProvider,
} from "./index.ts";

function memoryTracer() {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  return { tracer: provider.getTracer("test"), spans: () => exporter.getFinishedSpans() };
}

const caps: Capabilities = {
  streaming: true,
  toolCalling: true,
  structuredOutput: false,
  promptCaching: false,
  visionInput: false,
  reasoning: false,
  providerTools: true,
  maxContextTokens: 8192,
};

function fixed(resp: Response): Provider {
  return {
    name: () => "fake",
    capabilities: () => caps,
    generate: (_req: Request) => Promise.resolve(resp),
    async *stream(): AsyncIterable<Event> {
      throw new Error("no streaming");
    },
  };
}

const cited: ContentPart = {
  ...textPart("Go 1.27 is out."),
  grounding: {
    citations: [{ url: "https://go.dev/doc/go1.27", title: "Go 1.27", citedText: "Go 1.27 is released", start: 0, end: 15 }],
  },
};

const reply: Message = {
  role: Role.Assistant,
  content: [
    providerToolCallPart({
      id: "s1",
      kind: ProviderToolKind.WebSearch,
      name: "web_search",
      input: { query: "go release" },
      provider: "anthropic",
      raw: { type: "server_tool_use" },
    }),
    providerToolResultPart({
      id: "s1",
      kind: ProviderToolKind.WebSearch,
      sources: [{ url: "https://go.dev/doc/go1.27", title: "Go 1.27" }],
    }),
    cited,
  ],
};

describe("instrumentProvider — provider tools", () => {
  // A captured span keeps the request's provider tools, the reply's provider
  // tool parts and citations, and the web search count, and the recorded
  // messages decode back unchanged.
  test("round-trips provider tools, their parts and citations", async () => {
    const { tracer, spans } = memoryTracer();
    const p = instrumentProvider(
      fixed({
        message: reply,
        stopReason: StopReason.EndTurn,
        usage: { inputTokens: 10, outputTokens: 5, cacheCreationTokens: 0, cacheReadTokens: 0, webSearches: 2 },
        model: "m",
      }),
      tracer,
      { captureContent: true },
    );
    const tools: ProviderTool[] = [
      { kind: ProviderToolKind.WebSearch, native: { type: "web_search_20250305", name: "web_search", max_uses: 3 } },
    ];
    await p.generate({ model: "m", messages: [userMessage("latest Go?"), reply], providerTools: tools });
    const a = spans()[0]!.attributes;
    expect(a[AttrGaldorUsageWebSearches]).toBe(2);
    expect(JSON.parse(a[AttrGaldorProviderTools] as string)).toEqual(tools);

    const out = decodeOutputMessages(a[AttrGenAIOutputMessages] as string);
    expect(out).toEqual([reply]);
    const input = decodeInputMessages(a[AttrGenAIInputMessages] as string);
    expect(input[1]).toEqual(reply);
    // The citation's passage is written with the Go library's key.
    expect(a[AttrGenAIOutputMessages] as string).toContain(`"cited_text":"Go 1.27 is released"`);
    expect(a[AttrGenAIOutputMessages] as string).toContain(`{"type":"galdor.provider_tool_call","provider_tool":{"id":"s1"`);
  });

  // A streamed reply whose terminal message the adapter assembled (provider
  // tool parts, citations) carries its function calls only in the deltas, as
  // collectStream reads them: the span records them with the message.
  test("streamed reply keeps function calls from the deltas", async () => {
    const { tracer, spans } = memoryTracer();
    const terminal: Message = { role: Role.Assistant, content: reply.content };
    const inner: Provider = {
      ...fixed({
        message: reply,
        stopReason: StopReason.EndTurn,
        usage: { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 },
        model: "m",
      }),
      async *stream(): AsyncIterable<Event> {
        yield { type: EventType.MessageStart, model: "m" };
        yield { type: EventType.ContentDelta, contentDelta: "Go 1.27 is out." };
        yield { type: EventType.ToolCallDelta, toolCallDelta: { id: "c1", name: "days_between", argumentsDelta: "" } };
        yield { type: EventType.ToolCallDelta, toolCallDelta: { id: "c1", name: "", argumentsDelta: '{"from":"2026-12-17"}' } };
        yield { type: EventType.MessageStop, stopReason: StopReason.ToolUse, message: terminal };
      },
    };
    const p = instrumentProvider(inner, tracer, { captureContent: true });
    const got = await collectStream(p.stream({ model: "m", messages: [userMessage("q")] }));
    const want: Message = { ...terminal, toolCalls: [{ id: "c1", name: "days_between", arguments: { from: "2026-12-17" } }] };
    expect(got.message).toEqual(want);
    const out = decodeOutputMessages(spans()[0]!.attributes[AttrGenAIOutputMessages] as string);
    expect(out).toEqual([want]);
  });

  // A request without provider tools records no provider tools attribute.
  test("no provider tools, no attribute", async () => {
    const { tracer, spans } = memoryTracer();
    const p = instrumentProvider(
      fixed({
        message: { role: Role.Assistant, content: [textPart("hi")] },
        stopReason: StopReason.EndTurn,
        usage: { inputTokens: 1, outputTokens: 1, cacheCreationTokens: 0, cacheReadTokens: 0 },
        model: "m",
      }),
      tracer,
      { captureContent: true },
    );
    await p.generate({ model: "m", messages: [] });
    const a = spans()[0]!.attributes;
    expect(a[AttrGaldorProviderTools]).toBeUndefined();
    expect(a[AttrGaldorUsageWebSearches]).toBeUndefined();
  });
});

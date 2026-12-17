/**
 * Tests for the GenAI semantic conventions: span names, kinds and attributes,
 * the content codec, metrics and agent naming.
 */

import { describe, expect, test } from "bun:test";
import {
  type Attributes,
  type Counter,
  createNoopMeter,
  type Histogram,
  type Meter,
  type MetricOptions,
  SpanKind,
  type Tracer,
} from "@opentelemetry/api";
import { BasicTracerProvider, InMemorySpanExporter, type ReadableSpan, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { z } from "zod";
import { END, Graph, START } from "../graph/index.ts";
import { type Capabilities, type Event, EventType, type Provider, RateLimitError, type Request, type Response } from "../provider/index.ts";
import {
  ContentType,
  imagePartURL,
  type Message,
  messageText,
  Role,
  StopReason,
  systemMessage,
  type ToolDef,
  textPart,
  thinkingPart,
  toolResultMessage,
  type Usage,
  userMessage,
} from "../schema/index.ts";
import { TestProvider } from "../testprovider/index.ts";
import { defineTool, executeCalls, Registry } from "../tool/index.ts";
import {
  AttrErrorType,
  AttrGaldorProvider,
  AttrGaldorStopReason,
  AttrGaldorToolChoice,
  AttrGaldorToolInputSize,
  AttrGenAIAgentDescription,
  AttrGenAIAgentName,
  AttrGenAICompletion,
  AttrGenAIInputMessages,
  AttrGenAIOperationName,
  AttrGenAIOutputMessages,
  AttrGenAIOutputType,
  AttrGenAIPrompt,
  AttrGenAIProviderName,
  AttrGenAIRequestMaxTokens,
  AttrGenAIRequestStopSequences,
  AttrGenAIRequestTemperature,
  AttrGenAIResponseFinish,
  AttrGenAIResponseID,
  AttrGenAIResponseModel,
  AttrGenAIResponseTimeToFirstChunk,
  AttrGenAISystem,
  AttrGenAITokenModality,
  AttrGenAIToolCallArguments,
  AttrGenAIToolCallID,
  AttrGenAIToolCallResult,
  AttrGenAIToolDefinitions,
  AttrGenAIToolDescription,
  AttrGenAIToolName,
  AttrGenAIToolType,
  AttrGenAIUsageCacheReadInputTokens,
  AttrGenAIUsageCacheWriteInputTokens,
  AttrGenAIUsageReasoningOutputTokens,
  asAgent,
  decodeInputMessages,
  decodeToolDefinitions,
  instrumentProvider,
  instrumentRegistry,
  instrumentTool,
  OperationChat,
  OperationExecuteTool,
  OperationInvokeAgent,
  OperationInvokeWorkflow,
  operationOf,
  traceHooks,
  withAgentName,
} from "./index.ts";
import { DURATION_BUCKETS, TOKEN_BUCKETS } from "./metrics.ts";
import {
  encodeInputMessages,
  encodeToolDefinitions,
  errorType,
  inputModality,
  semconvFinishReason,
  semconvProviderName,
} from "./semconv.ts";

function memoryTracer(): { tracer: Tracer; spans: () => ReadableSpan[] } {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  return { tracer: provider.getTracer("test"), spans: () => exporter.getFinishedSpans() };
}

const usage = (over: Partial<Usage> = {}): Usage => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheCreationTokens: 0,
  cacheReadTokens: 0,
  ...over,
});

/** A provider returning a fixed response (or error), or streaming a fixed script. */
function fakeProvider(opts: { name?: string; resp?: Partial<Response>; err?: unknown; events?: Event[] }): Provider {
  return {
    name: () => opts.name ?? "fake",
    capabilities: (): Capabilities => new TestProvider().capabilities(),
    async generate(_req: Request): Promise<Response> {
      if (opts.err !== undefined) throw opts.err;
      return {
        message: { role: Role.Assistant, content: [] },
        stopReason: StopReason.EndTurn,
        usage: usage(),
        model: "",
        ...opts.resp,
      };
    },
    async *stream(): AsyncIterable<Event> {
      for (const ev of opts.events ?? []) yield ev;
    },
  };
}

async function drain(it: AsyncIterable<Event>): Promise<void> {
  for await (const _ev of it) {
    /* drain */
  }
}

/** A meter that records every instrument it creates and every measurement. */
function recordingMeter(): {
  meter: Meter;
  instruments: Map<string, MetricOptions | undefined>;
  points: Array<{ name: string; value: number; attrs: Attributes }>;
} {
  const instruments = new Map<string, MetricOptions | undefined>();
  const points: Array<{ name: string; value: number; attrs: Attributes }> = [];
  const meter = Object.create(createNoopMeter()) as Meter;
  meter.createHistogram = (name: string, options?: MetricOptions): Histogram => {
    instruments.set(name, options);
    return { record: (value: number, attrs: Attributes = {}) => points.push({ name, value, attrs }) };
  };
  meter.createCounter = (name: string, options?: MetricOptions): Counter => {
    instruments.set(name, options);
    return { add: (value: number, attrs: Attributes = {}) => points.push({ name, value, attrs }) };
  };
  return { meter, instruments, points };
}

const sum = (points: Array<{ name: string; value: number }>, name: string): number =>
  points.filter((p) => p.name === name).reduce((n, p) => n + p.value, 0);

function addTool() {
  return defineTool({
    name: "add",
    description: "Add",
    input: z.object({ a: z.number(), b: z.number() }),
    handler: ({ a, b }) => ({ sum: a + b }),
  });
}

describe("provider spans", () => {
  test("follow the semantic conventions: name, kind and attributes", async () => {
    const { tracer, spans } = memoryTracer();
    const p = instrumentProvider(
      fakeProvider({
        name: "google",
        resp: {
          id: "resp-1",
          message: { role: Role.Assistant, content: [textPart("hi")] },
          stopReason: StopReason.MaxTokens,
          usage: usage({ inputTokens: 100, outputTokens: 50, cacheReadTokens: 40, cacheCreationTokens: 10, reasoningTokens: 30 }),
          model: "gemini-3.8-flash-001",
        },
      }),
      tracer,
    );
    await p.generate({
      model: "gemini-3.8-flash",
      maxTokens: 256,
      temperature: 0.2,
      stopSequences: ["END"],
      messages: [userMessage("hi")],
    });
    const span = spans()[0]!;
    expect(span.kind).toBe(SpanKind.CLIENT);
    expect(span.name).toBe("chat gemini-3.8-flash");
    const a = span.attributes;
    for (const legacy of [AttrGenAISystem, AttrGaldorProvider, AttrGenAIPrompt, AttrGenAICompletion]) {
      expect(a[legacy]).toBeUndefined();
    }
    expect(a[AttrGenAIOperationName]).toBe("chat");
    expect(a[AttrGenAIProviderName]).toBe("gcp.gemini");
    expect(a[AttrGenAIOutputType]).toBe("text");
    expect(a[AttrGenAIResponseID]).toBe("resp-1");
    expect(a[AttrGenAIRequestMaxTokens]).toBe(256);
    expect(a[AttrGenAIRequestTemperature]).toBe(0.2);
    expect(a[AttrGenAIResponseModel]).toBe("gemini-3.8-flash-001");
    expect(a[AttrGaldorStopReason]).toBe("max_tokens");
    expect(a[AttrGenAIUsageCacheReadInputTokens]).toBe(40);
    expect(a[AttrGenAIUsageCacheWriteInputTokens]).toBe(10);
    expect(a[AttrGenAIUsageReasoningOutputTokens]).toBe(30);
    expect(a[AttrGenAIResponseFinish]).toEqual(["length"]);
    expect(a[AttrGenAIRequestStopSequences]).toEqual(["END"]);
  });

  test("record json output type with a response format", async () => {
    const { tracer, spans } = memoryTracer();
    const p = instrumentProvider(fakeProvider({}), tracer);
    await p.generate({ model: "m", messages: [], responseFormat: { type: "json_object" } });
    expect(spans()[0]!.attributes[AttrGenAIOutputType]).toBe("json");
  });

  test("record error.type on failure", async () => {
    const { tracer, spans } = memoryTracer();
    const rl = new RateLimitError({ kind: "rate_limited", provider: "x", statusCode: 429, message: "slow down" });
    const p = instrumentProvider(fakeProvider({ err: new Error("wrapped", { cause: rl }) }), tracer);
    await expect(p.generate({ model: "m", messages: [] })).rejects.toThrow("wrapped");
    expect(spans()[0]!.attributes[AttrErrorType]).toBe("rate_limited");
  });

  test("capture content in the conventions' message format", async () => {
    const { tracer, spans } = memoryTracer();
    const p = instrumentProvider(
      fakeProvider({
        resp: {
          message: {
            role: Role.Assistant,
            content: [thinkingPart("let me think"), textPart("Checking.")],
            toolCalls: [{ id: "c1", name: "weather", arguments: { city: "Lima" } }],
          },
          stopReason: StopReason.ToolUse,
        },
      }),
      tracer,
      { captureContent: true },
    );
    await p.generate({
      model: "m",
      messages: [systemMessage("Be brief."), userMessage("Weather?"), toolResultMessage("c0", "earlier result")],
      tools: [{ name: "weather", description: "d", schema: { type: "object" } }],
      toolChoice: "auto",
    });
    const a = spans()[0]!.attributes;
    // System messages stay in the history, in place.
    expect(a[AttrGenAIInputMessages]).toBe(
      `[{"role":"system","parts":[{"type":"text","content":"Be brief."}]},` +
        `{"role":"user","parts":[{"type":"text","content":"Weather?"}]},` +
        `{"role":"tool","parts":[{"type":"tool_call_response","id":"c0","response":"earlier result"}]}]`,
    );
    // Reasoning stays out without captureReasoning.
    expect(a[AttrGenAIOutputMessages]).toBe(
      `[{"role":"assistant","parts":[{"type":"text","content":"Checking."},` +
        `{"type":"tool_call","id":"c1","name":"weather","arguments":{"city":"Lima"}}]}]`,
    );
    expect(a[AttrGenAIToolDefinitions]).toBe(`[{"type":"function","name":"weather","description":"d","parameters":{"type":"object"}}]`);
    expect(a[AttrGaldorToolChoice]).toBe("auto");
  });

  test("capture reasoning parts with their signature", async () => {
    const { tracer, spans } = memoryTracer();
    const p = instrumentProvider(
      fakeProvider({
        resp: {
          message: { role: Role.Assistant, content: [{ type: ContentType.Thinking, text: "hmm", signature: "sig" }, textPart("ok")] },
        },
      }),
      tracer,
      { captureContent: true, captureReasoning: true },
    );
    await p.generate({ model: "m", messages: [] });
    expect(spans()[0]!.attributes[AttrGenAIOutputMessages]).toBe(
      `[{"role":"assistant","parts":[{"type":"reasoning","content":"hmm","signature":"sig"},{"type":"text","content":"ok"}]}]`,
    );
  });

  const reasoningResp: Partial<Response> = {
    message: { role: Role.Assistant, content: [textPart("the answer"), thinkingPart("first I considered X, then Y")] },
    usage: usage({ inputTokens: 5, outputTokens: 2 }),
    model: "test-model",
  };

  test("captureReasoning alone records only the reasoning", async () => {
    const { tracer, spans } = memoryTracer();
    const p = instrumentProvider(fakeProvider({ resp: reasoningResp }), tracer, { captureReasoning: true });
    await p.generate({ model: "m", messages: [userMessage("q")] });
    const a = spans()[0]!.attributes;
    expect(a[AttrGenAIOutputMessages]).toBe(
      `[{"role":"assistant","parts":[{"type":"reasoning","content":"first I considered X, then Y"}]}]`,
    );
    expect(a[AttrGenAIInputMessages]).toBeUndefined();
  });

  test("records no output messages without a capture option", async () => {
    const { tracer, spans } = memoryTracer();
    const p = instrumentProvider(fakeProvider({ resp: reasoningResp }), tracer);
    await p.generate({ model: "m", messages: [userMessage("q")] });
    expect(spans()[0]!.attributes[AttrGenAIOutputMessages]).toBeUndefined();
  });

  test("a stream assembles text and tool calls from the deltas, with the response id", async () => {
    const { tracer, spans } = memoryTracer();
    const p = instrumentProvider(
      fakeProvider({
        events: [
          { type: EventType.MessageStart, model: "m-1", responseId: "msg_1" },
          { type: EventType.ContentDelta, contentDelta: "Let me check." },
          { type: EventType.ToolCallDelta, toolCallDelta: { id: "c1", name: "weather", argumentsDelta: `{"city":` } },
          { type: EventType.ToolCallDelta, toolCallDelta: { id: "c1", name: "", argumentsDelta: `"Lima"}` } },
          { type: EventType.MessageStop, stopReason: StopReason.ToolUse },
        ],
      }),
      tracer,
      { captureContent: true },
    );
    await drain(p.stream({ model: "m", messages: [] }));
    const a = spans()[0]!.attributes;
    expect(a[AttrGenAIOutputMessages]).toBe(
      `[{"role":"assistant","parts":[{"type":"text","content":"Let me check."},` +
        `{"type":"tool_call","id":"c1","name":"weather","arguments":{"city":"Lima"}}]}]`,
    );
    expect(a[AttrGenAIResponseID]).toBe("msg_1");
    expect(a[AttrGenAIResponseFinish]).toEqual(["tool_call"]);
  });

  test("a stream records the time to the first chunk and the response model", async () => {
    const { tracer, spans } = memoryTracer();
    const p = instrumentProvider(
      fakeProvider({
        events: [
          { type: EventType.MessageStart, model: "m-1" },
          { type: EventType.ContentDelta, contentDelta: "Hi" },
          { type: EventType.MessageStop, stopReason: StopReason.EndTurn, usage: usage({ inputTokens: 3, outputTokens: 1 }) },
        ],
      }),
      tracer,
    );
    await drain(p.stream({ model: "m", messages: [] }));
    const a = spans()[0]!.attributes;
    expect(typeof a[AttrGenAIResponseTimeToFirstChunk]).toBe("number");
    expect(a[AttrGenAIResponseModel]).toBe("m-1");
  });

  test("a reasoning-only terminal message adds reasoning without displacing the streamed text", async () => {
    const { tracer, spans } = memoryTracer();
    const p = instrumentProvider(
      fakeProvider({
        events: [
          { type: EventType.MessageStart, model: "m" },
          { type: EventType.ContentDelta, contentDelta: "the " },
          { type: EventType.ContentDelta, contentDelta: "answer" },
          {
            type: EventType.MessageStop,
            stopReason: StopReason.EndTurn,
            usage: usage({ inputTokens: 4, outputTokens: 2 }),
            message: { role: Role.Assistant, content: [thinkingPart("my reasoning")] },
          },
        ],
      }),
      tracer,
      { captureContent: true, captureReasoning: true },
    );
    await drain(p.stream({ model: "req", messages: [] }));
    expect(spans()[0]!.attributes[AttrGenAIOutputMessages]).toBe(
      `[{"role":"assistant","parts":[{"type":"reasoning","content":"my reasoning"},{"type":"text","content":"the answer"}]}]`,
    );
  });

  test("a stream abandoned by the consumer ends its span when the signal aborts", async () => {
    const { tracer, spans } = memoryTracer();
    const p = instrumentProvider(
      fakeProvider({
        events: [
          { type: EventType.ContentDelta, contentDelta: "a" },
          { type: EventType.ContentDelta, contentDelta: "b" },
        ],
      }),
      tracer,
    );
    const ac = new AbortController();
    const it = p.stream({ model: "m", messages: [] }, { signal: ac.signal })[Symbol.asyncIterator]();
    await it.next(); // walk away after the first event
    expect(spans()).toHaveLength(0);
    ac.abort();
    expect(spans()).toHaveLength(1);
    expect(spans()[0]!.attributes[AttrErrorType]).toBe("canceled");
  });
});

describe("metrics", () => {
  test("provider calls record the inference metrics", async () => {
    const { tracer } = memoryTracer();
    const { meter, instruments, points } = recordingMeter();
    const p = instrumentProvider(
      fakeProvider({
        name: "bedrock",
        resp: {
          message: { role: Role.Assistant, content: [textPart("hi")] },
          usage: usage({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 60, reasoningTokens: 5 }),
          model: "claude",
        },
      }),
      tracer,
      { meter },
    );
    for (let i = 0; i < 2; i++) await p.generate({ model: "claude", messages: [] });

    expect(sum(points, "gen_ai.client.inference.usage.input_tokens")).toBe(200);
    expect(sum(points, "gen_ai.client.inference.usage.output_tokens")).toBe(40);
    expect(sum(points, "gen_ai.client.inference.usage.cache_read.input_tokens")).toBe(120);
    expect(sum(points, "gen_ai.client.inference.usage.reasoning.output_tokens")).toBe(10);
    expect(points.filter((pt) => pt.name === "gen_ai.client.inference.usage.cache_write.input_tokens")).toHaveLength(0);

    const durations = points.filter((pt) => pt.name === "gen_ai.client.inference.duration");
    expect(durations).toHaveLength(2);
    expect(durations[0]!.attrs[AttrGenAIProviderName]).toBe("aws.bedrock");
    expect(durations[0]!.attrs[AttrGenAIOperationName]).toBe("chat");
    expect(durations[0]!.attrs[AttrGenAIResponseModel]).toBe("claude");
    const input = points.find((pt) => pt.name === "gen_ai.client.inference.usage.input_tokens")!;
    expect(input.attrs[AttrGenAITokenModality]).toBe("text");
    expect(points.filter((pt) => pt.name === "gen_ai.client.inference.operation.input_tokens").map((pt) => pt.value)).toEqual([100, 100]);

    const duration = instruments.get("gen_ai.client.inference.duration");
    expect(duration?.unit).toBe("s");
    expect(duration?.advice?.explicitBucketBoundaries).toEqual([...DURATION_BUCKETS]);
    const tokens = instruments.get("gen_ai.client.inference.operation.output_tokens");
    expect(tokens?.unit).toBe("{token}");
    expect(tokens?.advice?.explicitBucketBoundaries).toEqual([...TOKEN_BUCKETS]);
  });

  test("a failed call records its duration with error.type and no tokens", async () => {
    const { tracer } = memoryTracer();
    const { meter, points } = recordingMeter();
    const p = instrumentProvider(fakeProvider({ err: new DOMException("timed out", "TimeoutError") }), tracer, { meter });
    await expect(p.generate({ model: "m", messages: [] })).rejects.toThrow();
    expect(points.map((pt) => pt.name)).toEqual(["gen_ai.client.inference.duration"]);
    expect(points[0]!.attrs[AttrErrorType]).toBe("timeout");
  });

  test("a stream records the time to the first chunk", async () => {
    const { tracer } = memoryTracer();
    const { meter, points } = recordingMeter();
    const p = instrumentProvider(
      fakeProvider({
        events: [
          { type: EventType.ContentDelta, contentDelta: "Hi" },
          { type: EventType.ContentDelta, contentDelta: " there" },
          { type: EventType.MessageStop, stopReason: StopReason.EndTurn, usage: usage({ inputTokens: 2, outputTokens: 2 }) },
        ],
      }),
      tracer,
      { meter },
    );
    await drain(p.stream({ model: "m", messages: [] }));
    expect(points.filter((pt) => pt.name === "gen_ai.client.inference.time_to_first_chunk")).toHaveLength(1);
    expect(sum(points, "gen_ai.client.inference.usage.output_tokens")).toBe(2);
  });

  test("the input modality is unknown when the request carries images", async () => {
    const { tracer } = memoryTracer();
    const { meter, points } = recordingMeter();
    const p = instrumentProvider(fakeProvider({ resp: { usage: usage({ inputTokens: 9, outputTokens: 1 }) } }), tracer, { meter });
    await p.generate({ model: "m", messages: [{ role: Role.User, content: [imagePartURL("https://example.com/a.png")] }] });
    const input = points.find((pt) => pt.name === "gen_ai.client.inference.usage.input_tokens")!;
    expect(input.attrs[AttrGenAITokenModality]).toBe("unknown");
    const output = points.find((pt) => pt.name === "gen_ai.client.inference.usage.output_tokens")!;
    expect(output.attrs[AttrGenAITokenModality]).toBe("text");
  });
});

describe("tool spans", () => {
  test("follow the semantic conventions and record the duration metric", async () => {
    const { tracer, spans } = memoryTracer();
    const { meter, points } = recordingMeter();
    const reg = instrumentRegistry(new Registry(addTool()), tracer, { captureContent: true, meter });
    const res = await executeCalls(reg, [{ id: "call_7", name: "add", arguments: { a: 2, b: 3 } }]);
    expect(res[0]!.error).toBeUndefined();

    const span = spans()[0]!;
    expect(span.kind).toBe(SpanKind.INTERNAL);
    expect(span.name).toBe("execute_tool add");
    const a = span.attributes;
    expect(a[AttrGenAIOperationName]).toBe("execute_tool");
    expect(a[AttrGenAIToolName]).toBe("add");
    expect(a[AttrGenAIToolType]).toBe("function");
    expect(a[AttrGenAIToolDescription]).toBe("Add");
    expect(a[AttrGenAIToolCallID]).toBe("call_7");
    expect(a[AttrGenAIToolCallArguments]).toBe(`{"a":2,"b":3}`);
    expect(a[AttrGenAIToolCallResult]).toBe(`{"sum":5}`);
    expect(a[AttrGaldorToolInputSize]).toBe(`{"a":2,"b":3}`.length);

    const durations = points.filter((pt) => pt.name === "gen_ai.execute_tool.duration");
    expect(durations).toHaveLength(1);
    expect(durations[0]!.attrs[AttrGenAIToolName]).toBe("add");
  });

  test("record no content and no call id by default", async () => {
    const { tracer, spans } = memoryTracer();
    const t = instrumentTool(addTool(), tracer);
    await t.executeJSON({ a: 1, b: 1 });
    const a = spans()[0]!.attributes;
    expect(a[AttrGenAIToolCallArguments]).toBeUndefined();
    expect(a[AttrGenAIToolCallResult]).toBeUndefined();
    expect(a[AttrGenAIToolCallID]).toBeUndefined();
  });

  test("record error.type when the tool fails", async () => {
    const { tracer, spans } = memoryTracer();
    const t = instrumentTool(addTool(), tracer);
    await expect(t.executeJSON({ a: "x" })).rejects.toThrow();
    expect(spans()[0]!.attributes[AttrErrorType]).toBe("_OTHER");
  });
});

interface Counter0 {
  n: number;
}

describe("traceHooks", () => {
  function graphWith(p: Provider) {
    return new Graph<Counter0>()
      .addNode("model", async (s, ctx) => {
        await p.generate({ model: "m", messages: [] }, ctx);
        return s;
      })
      .addEdge(START, "model")
      .addEdge("model", END)
      .compile();
  }

  test("name the run span invoke_workflow", async () => {
    const { tracer, spans } = memoryTracer();
    const g = graphWith(instrumentProvider(fakeProvider({}), tracer));
    await g.invoke({ n: 0 }, { runId: "run-1", hooks: traceHooks<Counter0>(tracer) });
    const run = spans().find((s) => s.name === "invoke_workflow");
    expect(run?.attributes[AttrGenAIOperationName]).toBe(OperationInvokeWorkflow);
    expect(spans().find((s) => s.name === "chat m")?.attributes[AttrGenAIAgentName]).toBeUndefined();
  });

  test("asAgent names the run after the agent and stamps the agent on the spans inside", async () => {
    const { tracer, spans } = memoryTracer();
    const g = graphWith(instrumentProvider(fakeProvider({}), tracer));
    await g.invoke({ n: 0 }, { hooks: traceHooks<Counter0>(tracer, asAgent("helper", "answers questions")) });
    const run = spans().find((s) => s.name === "invoke_agent helper");
    expect(run).toBeDefined();
    expect(run!.attributes[AttrGenAIOperationName]).toBe(OperationInvokeAgent);
    expect(run!.attributes[AttrGenAIAgentName]).toBe("helper");
    expect(run!.attributes[AttrGenAIAgentDescription]).toBe("answers questions");
    const chat = spans().find((s) => s.name === "chat m");
    expect(chat?.attributes[AttrGenAIAgentName]).toBe("helper");
  });

  test("withAgentName stamps the agent name without a graph", async () => {
    const { tracer, spans } = memoryTracer();
    const t = instrumentTool(addTool(), tracer);
    await t.executeJSON({ a: 1, b: 2 }, withAgentName({}, "solo"));
    expect(spans()[0]!.attributes[AttrGenAIAgentName]).toBe("solo");
  });

  test("record error.type when a node fails", async () => {
    const { tracer, spans } = memoryTracer();
    const rl = new RateLimitError({ kind: "rate_limited", provider: "x", statusCode: 429, message: "slow down" });
    const g = graphWith(instrumentProvider(fakeProvider({ err: rl }), tracer));
    await expect(g.invoke({ n: 0 }, { hooks: traceHooks<Counter0>(tracer) })).rejects.toThrow();
    const run = spans().find((s) => s.name === "invoke_workflow");
    expect(run?.attributes[AttrErrorType]).toBe("rate_limited");
  });
});

describe("mappings", () => {
  test("provider names, finish reasons, error types and modality", () => {
    for (const [name, want] of [
      ["google", "gcp.gemini"],
      ["bedrock", "aws.bedrock"],
      ["openai", "openai"],
      ["groq", "groq"],
    ] as const) {
      expect(semconvProviderName(name)).toBe(want);
    }
    expect(semconvFinishReason(StopReason.EndTurn)).toBe("stop");
    expect(semconvFinishReason(StopReason.StopSequence)).toBe("stop");
    expect(semconvFinishReason(StopReason.ToolUse)).toBe("tool_call");
    expect(semconvFinishReason(StopReason.MaxTokens)).toBe("length");
    expect(semconvFinishReason(StopReason.Refusal)).toBe("content_filter");
    expect(errorType(new DOMException("t", "TimeoutError"))).toBe("timeout");
    expect(errorType(new DOMException("a", "AbortError"))).toBe("canceled");
    expect(errorType(new Error("x"))).toBe("_OTHER");
    expect(inputModality([{ role: Role.User, content: [imagePartURL("u")] }])).toBe("unknown");
    expect(inputModality([userMessage("hi")])).toBe("text");
  });

  test("operationOf reads current and earlier span forms", () => {
    expect(operationOf("chat m", { [AttrGenAIOperationName]: "chat" })).toBe(OperationChat);
    expect(operationOf("galdor.provider.generate", {})).toBe(OperationChat);
    expect(operationOf("galdor.provider.stream", {})).toBe(OperationChat);
    expect(operationOf("galdor.tool.execute", {})).toBe(OperationExecuteTool);
    expect(operationOf("galdor.graph.run", {})).toBe(OperationInvokeWorkflow);
    expect(operationOf("galdor.graph.node", {})).toBe("");
  });
});

describe("content codec", () => {
  test("every message shape survives gen_ai.input.messages unchanged", () => {
    const msgs: Message[] = [
      { role: Role.System, content: [textPart("Be brief.")], cacheControl: { type: "ephemeral" } },
      {
        role: Role.User,
        name: "ana",
        content: [
          textPart("What is in these?"),
          { type: ContentType.Image, image: { url: "https://example.com/a.png", media: "image/png" } },
          { type: ContentType.Image, image: { data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), media: "image/png" } },
        ],
      },
      {
        role: Role.Assistant,
        content: [
          { type: ContentType.Thinking, text: "thinking", signature: "sig-1" },
          { type: ContentType.RedactedThinking, signature: "b3BhcXVl" },
          textPart("Checking."),
        ],
        toolCalls: [
          { id: "c1", name: "weather", arguments: { city: "Lima" }, signature: "ts" },
          { id: "c2", name: "broken", arguments: `{"city":` },
          { id: "c3", name: "noargs", arguments: null },
        ],
      },
      toolResultMessage("c1", "18°C"),
      { role: Role.Tool, toolCallId: "c2", content: [textPart("part one"), textPart("part two")] },
      { role: Role.Tool, toolCallId: "c3", content: [] },
      { role: Role.Assistant, content: [], toolCalls: [{ id: "c4", name: "x", arguments: {} }] },
      { role: Role.User, content: [{ type: "audio" as ContentType, text: "future part type" }] },
    ];
    expect(decodeInputMessages(encodeInputMessages(msgs))).toStrictEqual(msgs);
  });

  test("tool definitions survive gen_ai.tool.definitions unchanged", () => {
    const defs: ToolDef[] = [
      {
        name: "weather",
        description: "Look up the weather",
        schema: { type: "object", properties: { city: { type: "string" } } },
      },
      { name: "bare", description: "", schema: {} },
    ];
    expect(decodeToolDefinitions(encodeToolDefinitions(defs))).toStrictEqual(defs);
  });

  test("reads messages another instrumentation wrote", () => {
    const raw =
      `[{"role":"tool","parts":[{"type":"tool_call_response","id":"c1","response":{"temp":18}}]},` +
      `{"role":"user","parts":[{"type":"file","file_id":"f1"},{"type":"text","content":"hi"}]}]`;
    const got = decodeInputMessages(raw);
    expect(got[0]!.toolCallId).toBe("c1");
    expect(messageText(got[0]!)).toBe(`{"temp":18}`);
    expect(messageText(got[1]!)).toBe("hi");
    expect(() => decodeInputMessages("not json")).toThrow("observability: decode messages");
  });

  test("reads the raw arguments and parameters other implementations record", () => {
    const msgs = decodeInputMessages(
      `[{"role":"assistant","parts":[{"type":"tool_call","id":"c1","name":"x","arguments_raw":"{\\"a\\":"}]}]`,
    );
    expect(msgs[0]!.toolCalls?.[0]?.arguments).toBe(`{"a":`);
    const defs = decodeToolDefinitions(`[{"type":"function","name":"t","parameters_raw":"{bad"}]`);
    expect(defs[0]!.schema).toBe("{bad");
  });
});

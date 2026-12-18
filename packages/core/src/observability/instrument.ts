/**
 * Span instrumentation for providers and tools.
 *
 * Wraps a {@link Provider} or {@link AnyTool} so that every call emits an
 * OpenTelemetry span following the GenAI semantic conventions: `chat {model}`
 * (kind CLIENT) for model calls and `execute_tool {tool}` (kind INTERNAL) for
 * tool executions. With a `meter`, the wrappers also record the conventions'
 * client metrics. The wrappers are OTel-native: supply any TracerProvider and
 * exporter you like, or use the SQLite-backed pipeline from {@link setupTracing}.
 *
 * Parent/child nesting is threaded explicitly through `RunContext.values` under
 * {@link OTEL_CONTEXT_KEY}, so a wrapped call started inside another span nests
 * beneath it without relying on any ambient/global context manager.
 *
 * @module
 */

import {
  type Attributes,
  type Context,
  type Meter,
  ROOT_CONTEXT,
  type Span,
  SpanKind,
  SpanStatusCode,
  type Tracer,
  trace,
} from "@opentelemetry/api";
import { type Capabilities, type Event, EventType, type Provider, type Request, type Response } from "../provider/index.ts";
import type { RunContext } from "../runtime/context.ts";
import {
  type ContentPart,
  ContentType,
  type JSONValue,
  type Message,
  Role,
  type StopReason,
  type ToolCall,
  type Usage,
} from "../schema/index.ts";
import { type AnyTool, callIdFromContext, Registry } from "../tool/index.ts";
import {
  AttrErrorType,
  AttrGaldorProviderTools,
  AttrGaldorRunID,
  AttrGaldorSpanLabel,
  AttrGaldorStopReason,
  AttrGaldorStreaming,
  AttrGaldorToolChoice,
  AttrGaldorToolInputSize,
  AttrGaldorToolOutputSize,
  AttrGaldorUsageWebSearches,
  AttrGenAIAgentName,
  AttrGenAIInputMessages,
  AttrGenAIOperationName,
  AttrGenAIOutputMessages,
  AttrGenAIOutputType,
  AttrGenAIProviderName,
  AttrGenAIRequestMaxTokens,
  AttrGenAIRequestModel,
  AttrGenAIRequestStopSequences,
  AttrGenAIRequestTemperature,
  AttrGenAIRequestTopP,
  AttrGenAIResponseFinish,
  AttrGenAIResponseID,
  AttrGenAIResponseModel,
  AttrGenAIResponseTimeToFirstChunk,
  AttrGenAIToolCallArguments,
  AttrGenAIToolCallID,
  AttrGenAIToolCallResult,
  AttrGenAIToolDefinitions,
  AttrGenAIToolDescription,
  AttrGenAIToolName,
  AttrGenAIToolType,
  AttrGenAIUsageCacheReadInputTokens,
  AttrGenAIUsageCacheWriteInputTokens,
  AttrGenAIUsageInputTokens,
  AttrGenAIUsageOutputTokens,
  AttrGenAIUsageReasoningOutputTokens,
  OperationChat,
  OperationExecuteTool,
} from "./attrs.ts";
import { agentNameFromContext, OTEL_CONTEXT_KEY, runIdFromContext, spanLabelFromContext } from "./context.ts";
import { type CallInfo, InferenceMetrics, ToolMetrics } from "./metrics.ts";
import {
  encodeInputMessages,
  encodeOutputMessage,
  encodeToolDefinitions,
  errorType,
  inputModality,
  semconvFinishReason,
  semconvProviderName,
} from "./semconv.ts";

/** Options for {@link instrumentProvider}, {@link instrumentTool} and {@link instrumentRegistry}. */
export interface InstrumentOptions {
  /**
   * Record content on the spans: the request messages
   * (`gen_ai.input.messages`), the response message (`gen_ai.output.messages`)
   * the tools offered (`gen_ai.tool.definitions`) and the provider tools
   * declared (`galdor.request.provider_tools`) on provider spans, and the
   * call's arguments and result (`gen_ai.tool.call.arguments`,
   * `gen_ai.tool.call.result`) on tool spans. Replay needs it. Off by default
   * because prompts frequently contain user PII, secrets or proprietary data.
   */
  captureContent?: boolean;
  /**
   * Record the model's reasoning, as `reasoning` parts: in
   * `gen_ai.output.messages` for the response and, with `captureContent`, in
   * `gen_ai.input.messages` for the earlier assistant turns the request sends
   * back. Without `captureContent`, the output message carries only the
   * reasoning. The reasoning is read from thinking parts, so it only appears
   * when the provider surfaces them. Off by default because reasoning is
   * frequently more sensitive than the answer; without it no reasoning is
   * recorded anywhere. Replay matches requests without their reasoning, so a
   * run recorded without it still replays.
   */
  captureReasoning?: boolean;
  /**
   * Record the GenAI semantic conventions' client metrics on this meter:
   * inference duration, time to first chunk for streamed calls, token counts
   * per call and token usage counters, plus `gen_ai.execute_tool.duration` when
   * passed to {@link instrumentTool} or {@link instrumentRegistry}. Without it
   * no metrics are recorded.
   */
  meter?: Meter;
}

/** The OTel context a new span should parent under, taken from the RunContext. */
function parentContext(ctx: RunContext | undefined): Context {
  const c = ctx?.values?.get(OTEL_CONTEXT_KEY);
  return (c as Context | undefined) ?? ROOT_CONTEXT;
}

/** Builds a child RunContext that exposes `span` as the active OTel context for descendants. */
function withSpan(ctx: RunContext | undefined, parent: Context, span: Span): RunContext {
  const values = new Map(ctx?.values ?? []);
  values.set(OTEL_CONTEXT_KEY, trace.setSpan(parent, span));
  return { ...(ctx ?? {}), values };
}

/** The all-zero trace id OpenTelemetry uses to mark an invalid/absent trace. */
const INVALID_TRACE_ID = "00000000000000000000000000000000";

/**
 * Resolve the run id to stamp on a freshly-started span. An explicit run id
 * carried by the context always wins; otherwise we fall back to the span's OWN
 * trace id. For a root-level call (no parent span) that is the new span's trace
 * id, which guarantees the span still lands in a run bucket the dashboard can
 * group on rather than being stamped with an empty run id. Returns "" only when
 * the span carries the invalid all-zero trace id.
 *
 * @param ctx - The run context, if any.
 * @param span - The newly-created span whose trace id provides the fallback.
 */
function resolveRunId(ctx: RunContext | undefined, span: Span): string {
  const explicit = ctx ? runIdFromContext(ctx) : "";
  if (explicit !== "") return explicit;
  const traceId = span.spanContext().traceId;
  return traceId && traceId !== INVALID_TRACE_ID ? traceId : "";
}

function stampCommon(span: Span, ctx: RunContext | undefined): void {
  const runId = resolveRunId(ctx, span);
  if (runId !== "") span.setAttribute(AttrGaldorRunID, runId);
  const label = ctx ? spanLabelFromContext(ctx) : "";
  if (label !== "") span.setAttribute(AttrGaldorSpanLabel, label);
}

/** `"{operation} {target}"`, or the operation alone. */
export function spanName(operation: string, target: string): string {
  return target === "" ? operation : `${operation} ${target}`;
}

/** Marks `span` as failed with `err` and its `error.type`. */
export function recordSpanError(span: Span, err: unknown, errType: string): void {
  const e = err instanceof Error ? err : new Error(String(err));
  span.recordException(e);
  span.setStatus({ code: SpanStatusCode.ERROR, message: e.message });
  span.setAttribute(AttrErrorType, errType);
}

/** Stamps the response ID, model, finish reason and usage. */
function setResponseAttrs(span: Span, id: string, model: string, stop: StopReason | "", u: Usage | undefined): void {
  const attrs: Attributes = {
    [AttrGenAIUsageInputTokens]: u?.inputTokens ?? 0,
    [AttrGenAIUsageOutputTokens]: u?.outputTokens ?? 0,
  };
  if (id !== "") attrs[AttrGenAIResponseID] = id;
  if (model !== "") attrs[AttrGenAIResponseModel] = model;
  if (stop !== "") {
    attrs[AttrGenAIResponseFinish] = [semconvFinishReason(stop)];
    attrs[AttrGaldorStopReason] = stop;
  }
  if (u && u.cacheReadTokens > 0) attrs[AttrGenAIUsageCacheReadInputTokens] = u.cacheReadTokens;
  if (u && u.cacheCreationTokens > 0) attrs[AttrGenAIUsageCacheWriteInputTokens] = u.cacheCreationTokens;
  if (u?.reasoningTokens !== undefined && u.reasoningTokens > 0) attrs[AttrGenAIUsageReasoningOutputTokens] = u.reasoningTokens;
  if (u?.webSearches !== undefined && u.webSearches > 0) attrs[AttrGaldorUsageWebSearches] = u.webSearches;
  span.setAttributes(attrs);
}

/**
 * Records the request messages, the tools offered, the tool choice and the
 * provider tools. Gated by
 * the caller on `captureContent`. The reasoning of earlier assistant turns, sent
 * back in the messages, is recorded only with `withReasoning`.
 */
function captureRequestContent(span: Span, req: Request, withReasoning: boolean): void {
  const input = encodeInputMessages(req.messages ?? [], withReasoning);
  if (input !== "") span.setAttribute(AttrGenAIInputMessages, input);
  const tools = encodeToolDefinitions(req.tools ?? []);
  if (tools !== "") span.setAttribute(AttrGenAIToolDefinitions, tools);
  if (req.toolChoice) span.setAttribute(AttrGaldorToolChoice, req.toolChoice);
  if (req.providerTools !== undefined && req.providerTools.length > 0) {
    span.setAttribute(AttrGaldorProviderTools, JSON.stringify(req.providerTools));
  }
}

function isReasoning(p: ContentPart): boolean {
  return p.type === ContentType.Thinking || p.type === ContentType.RedactedThinking;
}

/** `m` with everything but its reasoning removed. */
function reasoningOnly(m: Message): Message {
  return { role: m.role, content: (m.content ?? []).filter(isReasoning) };
}

/**
 * Records the response message as far as the options allow: all of it with
 * `captureContent` (reasoning only with `captureReasoning` too), only its
 * reasoning with `captureReasoning` alone, nothing otherwise.
 */
function captureResponseContent(span: Span, msg: Message, opts: InstrumentOptions): void {
  if (!opts.captureContent) {
    if (!opts.captureReasoning) return;
    msg = reasoningOnly(msg);
  }
  const out = encodeOutputMessage(msg, opts.captureReasoning === true);
  if (out !== "") span.setAttribute(AttrGenAIOutputMessages, out);
}

/**
 * Reports whether a message carries any content other than reasoning (text,
 * images, tool calls) — i.e. whether it can stand in as the response message
 * rather than a reasoning-only placeholder.
 */
function messageHasNonThinking(m: Message): boolean {
  if (m.toolCalls !== undefined && m.toolCalls.length > 0) return true;
  return (m.content ?? []).some((p) => !isReasoning(p));
}

/** Reports whether `ev` carries new, non-empty output. */
function isOutputChunk(ev: Event): boolean {
  if (ev.type === EventType.ContentDelta) return (ev.contentDelta ?? "") !== "";
  if (ev.type === EventType.ToolCallDelta) return ev.toolCallDelta !== undefined;
  return false;
}

/** Seconds elapsed since `start` (a `performance.now()` reading). */
function secondsSince(start: number): number {
  return (performance.now() - start) / 1000;
}

function zeroUsage(): Usage {
  return { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 };
}

/** Parses streamed tool-call arguments; arguments that are not valid JSON are kept as the raw string. */
function parseArguments(raw: string): JSONValue {
  if (raw === "") return {};
  try {
    return JSON.parse(raw) as JSONValue;
  } catch {
    return raw;
  }
}

/**
 * Wraps a provider so that every `generate` and `stream` call emits a span
 * following the GenAI semantic conventions for inference spans: named
 * `chat {model}`, of kind CLIENT, with the request parameters, response model
 * and ID, finish reasons, token usage and, on failure, `error.type`.
 *
 * The returned provider delegates `name` and `capabilities` to `inner` and is
 * a drop-in replacement for it. A streamed call's span ends when the consumer
 * drains or stops iterating the stream, or when the context's signal aborts.
 *
 * @param inner - The provider to wrap.
 * @param tracer - Tracer used to start spans.
 * @param opts - Content capture and metrics options. See {@link InstrumentOptions}.
 * @returns A provider that traces each call and otherwise behaves like `inner`.
 * @throws Re-throws any error from the wrapped provider after recording it on the span.
 * @example
 * ```ts
 * const { tracer } = setupTracing("traces.db");
 * const traced = instrumentProvider(baseProvider, tracer, { captureContent: true });
 * const resp = await traced.generate({ model: "m", messages }, ctx);
 * ```
 */
export function instrumentProvider(inner: Provider, tracer: Tracer, opts: InstrumentOptions = {}): Provider {
  const metrics = opts.meter ? new InferenceMetrics(opts.meter) : undefined;

  const startSpan = (req: Request, ctx: RunContext | undefined, streaming: boolean): { span: Span; parent: Context; call: CallInfo } => {
    const call: CallInfo = {
      provider: semconvProviderName(inner.name()),
      requestModel: req.model,
      responseModel: "",
      inputModality: inputModality(req.messages ?? []),
      agent: agentNameFromContext(ctx),
      errorType: "",
    };
    const attrs: Attributes = {
      [AttrGenAIOperationName]: OperationChat,
      [AttrGenAIProviderName]: call.provider,
      [AttrGenAIRequestModel]: req.model,
      [AttrGenAIOutputType]: req.responseFormat ? "json" : "text",
      [AttrGaldorStreaming]: streaming,
    };
    if (call.agent !== "") attrs[AttrGenAIAgentName] = call.agent;
    if (req.maxTokens !== undefined) attrs[AttrGenAIRequestMaxTokens] = req.maxTokens;
    if (req.temperature !== undefined) attrs[AttrGenAIRequestTemperature] = req.temperature;
    if (req.topP !== undefined) attrs[AttrGenAIRequestTopP] = req.topP;
    if (req.stopSequences && req.stopSequences.length > 0) attrs[AttrGenAIRequestStopSequences] = [...req.stopSequences];
    const parent = parentContext(ctx);
    const span = tracer.startSpan(spanName(OperationChat, req.model), { kind: SpanKind.CLIENT, attributes: attrs }, parent);
    stampCommon(span, ctx);
    if (opts.captureContent) captureRequestContent(span, req, opts.captureReasoning === true);
    return { span, parent, call };
  };

  return {
    name: () => inner.name(),
    capabilities: (): Capabilities => inner.capabilities(),

    async generate(req: Request, ctx?: RunContext): Promise<Response> {
      const start = performance.now();
      const { span, parent, call } = startSpan(req, ctx, false);
      try {
        const resp = await inner.generate(req, withSpan(ctx, parent, span));
        call.responseModel = resp.model ?? "";
        setResponseAttrs(span, resp.id ?? "", resp.model ?? "", resp.stopReason ?? "", resp.usage);
        captureResponseContent(span, resp.message, opts);
        metrics?.record(call, secondsSince(start), resp.usage ?? zeroUsage());
        return resp;
      } catch (err) {
        call.errorType = errorType(err);
        recordSpanError(span, err, call.errorType);
        metrics?.record(call, secondsSince(start), undefined);
        throw err;
      } finally {
        span.end();
      }
    },

    async *stream(req: Request, ctx?: RunContext): AsyncIterable<Event> {
      const start = performance.now();
      const { span, parent, call } = startSpan(req, ctx, true);

      // Accumulated during iteration so the span records the same response
      // surface (finish reason, usage, response message) a non-streaming call
      // would, making a streamed run replayable from the store. Text and tool
      // calls come from the deltas, reasoning from the terminal event.
      let firstChunk = false;
      let text = "";
      const toolOrder: string[] = [];
      const tools = new Map<string, { id: string; name: string; args: string; signature: string }>();
      const thinking: ContentPart[] = [];
      let stopMsg: Message | undefined; // the terminal event's message, when it carries more than reasoning
      let stop: StopReason | "" = "";
      let usage: Usage | undefined;
      let model = "";
      let id = "";
      let hasStop = false;
      let ended = false;

      const assembledMessage = (): Message => {
        const calls: ToolCall[] = toolOrder.map((tid) => {
          const tb = tools.get(tid)!;
          const tc: ToolCall = { id: tb.id, name: tb.name, arguments: parseArguments(tb.args) };
          if (tb.signature !== "") tc.signature = tb.signature;
          return tc;
        });
        if (stopMsg !== undefined) {
          // Adapters that assemble the terminal message (a reply with provider
          // tool parts or citations) leave the function calls to the deltas,
          // as collectStream reads them; record them with the message.
          if ((stopMsg.toolCalls?.length ?? 0) === 0 && calls.length > 0) return { ...stopMsg, toolCalls: calls };
          return stopMsg;
        }
        const content: ContentPart[] = [...thinking];
        if (text !== "") content.push({ type: ContentType.Text, text });
        const msg: Message = { role: Role.Assistant, content };
        if (calls.length > 0) msg.toolCalls = calls;
        return msg;
      };

      // A consumer that walks away from the stream without draining it or
      // returning would leave the span open; the context's signal ends it.
      const signal = ctx?.signal;
      const onAbort = (): void => endSpan(signal?.reason ?? new DOMException("The operation was aborted.", "AbortError"), true);

      function endSpan(err: unknown, failed: boolean): void {
        if (ended) return;
        ended = true;
        signal?.removeEventListener("abort", onAbort);
        call.responseModel = model;
        if (failed) {
          call.errorType = errorType(err);
          recordSpanError(span, err, call.errorType);
        }
        if (hasStop) setResponseAttrs(span, id, model, stop, usage);
        captureResponseContent(span, assembledMessage(), opts);
        metrics?.record(call, secondsSince(start), hasStop ? (usage ?? zeroUsage()) : undefined);
        span.end();
      }

      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });

      try {
        for await (const ev of inner.stream(req, withSpan(ctx, parent, span))) {
          if (!firstChunk && isOutputChunk(ev)) {
            firstChunk = true;
            const elapsed = secondsSince(start);
            if (!ended) span.setAttribute(AttrGenAIResponseTimeToFirstChunk, elapsed);
            metrics?.recordFirstChunk(call, elapsed);
          }
          switch (ev.type) {
            case EventType.MessageStart:
              if (ev.model) model = ev.model;
              if (ev.responseId) id = ev.responseId;
              break;
            case EventType.ContentDelta:
              if (opts.captureContent && ev.contentDelta) text += ev.contentDelta;
              break;
            case EventType.ToolCallDelta: {
              const d = ev.toolCallDelta;
              if (!opts.captureContent || !d || d.id === "") break;
              let tb = tools.get(d.id);
              if (!tb) {
                tb = { id: d.id, name: "", args: "", signature: "" };
                tools.set(d.id, tb);
                toolOrder.push(d.id);
              }
              if (d.name) tb.name = d.name;
              if (d.signature) tb.signature = d.signature;
              if (d.argumentsDelta) tb.args += d.argumentsDelta;
              break;
            }
            case EventType.MessageStop:
              hasStop = true;
              stop = ev.stopReason ?? "";
              usage = ev.usage;
              if (ev.model) model = ev.model;
              if (ev.responseId) id = ev.responseId;
              if ((opts.captureContent || opts.captureReasoning) && ev.message) {
                for (const p of ev.message.content ?? []) if (isReasoning(p)) thinking.push(p);
                // A terminal message with text or tool calls is the adapter's
                // own assembly of the reply; prefer it.
                if (opts.captureContent && messageHasNonThinking(ev.message)) stopMsg = ev.message;
              }
              break;
          }
          yield ev;
        }
      } catch (err) {
        endSpan(err, true);
        throw err;
      } finally {
        // Reached on a drained stream and when the consumer stops iterating early.
        endSpan(undefined, false);
      }
    },
  };
}

/** UTF-8 byte length of a string. */
function byteLength(s: string): number {
  return Buffer.byteLength(s, "utf8");
}

function newInstrumentedTool(inner: AnyTool, tracer: Tracer, capture: boolean, duration: ToolMetrics | undefined): AnyTool {
  return {
    name: () => inner.name(),
    description: () => inner.description(),
    schema: () => inner.schema(),
    async executeJSON(input, ctx) {
      const start = performance.now();
      const toolName = inner.name();
      const inputJSON = JSON.stringify(input ?? null);
      const attrs: Attributes = {
        [AttrGenAIOperationName]: OperationExecuteTool,
        [AttrGenAIToolName]: toolName,
        [AttrGenAIToolType]: "function",
        [AttrGaldorToolInputSize]: byteLength(inputJSON),
      };
      const agent = agentNameFromContext(ctx);
      if (agent !== "") attrs[AttrGenAIAgentName] = agent;
      const description = inner.description();
      if (description) attrs[AttrGenAIToolDescription] = description;
      const callId = callIdFromContext(ctx);
      if (callId !== "") attrs[AttrGenAIToolCallID] = callId;
      if (capture && input !== undefined) attrs[AttrGenAIToolCallArguments] = inputJSON;

      const parent = parentContext(ctx);
      const span = tracer.startSpan(spanName(OperationExecuteTool, toolName), { kind: SpanKind.INTERNAL, attributes: attrs }, parent);
      stampCommon(span, ctx);
      let errType = "";
      try {
        const out = await inner.executeJSON(input, withSpan(ctx, parent, span));
        const outJSON = JSON.stringify(out ?? null);
        span.setAttribute(AttrGaldorToolOutputSize, byteLength(outJSON));
        if (capture && out !== undefined) span.setAttribute(AttrGenAIToolCallResult, outJSON);
        return out;
      } catch (err) {
        errType = errorType(err);
        recordSpanError(span, err, errType);
        throw err;
      } finally {
        duration?.record(toolName, agent, errType, secondsSince(start));
        span.end();
      }
    },
  };
}

/**
 * Wraps a single tool so that each `executeJSON` call emits a span following
 * the GenAI semantic conventions for tool execution: named
 * `execute_tool {tool}`, of kind INTERNAL. The span carries the tool name,
 * type, description and call ID (when the call runs through `executeCalls`)
 * plus input/output byte sizes; errors are recorded with an `error.type`.
 * `captureContent` adds the call's arguments and result; `meter` records
 * `gen_ai.execute_tool.duration`.
 *
 * The wrapper exposes the same name, description and schema as `inner`, so
 * registries can hold either form.
 *
 * @param inner - The tool to wrap.
 * @param tracer - Tracer used to start spans.
 * @param opts - Content capture and metrics options. See {@link InstrumentOptions}.
 * @returns A tool that traces execution and otherwise behaves like `inner`.
 * @throws Re-throws any error from the wrapped tool after recording it on the span.
 */
export function instrumentTool(inner: AnyTool, tracer: Tracer, opts: InstrumentOptions = {}): AnyTool {
  return newInstrumentedTool(inner, tracer, opts.captureContent === true, opts.meter ? new ToolMetrics(opts.meter) : undefined);
}

/**
 * Wraps every tool in a registry with {@link instrumentTool}. The original
 * registry is left untouched.
 *
 * @param reg - The registry whose tools should be instrumented.
 * @param tracer - Tracer used to start spans.
 * @param opts - Content capture and metrics options. See {@link InstrumentOptions}.
 * @returns A new {@link Registry} containing instrumented copies of each tool.
 */
export function instrumentRegistry(reg: Registry, tracer: Tracer, opts: InstrumentOptions = {}): Registry {
  const duration = opts.meter ? new ToolMetrics(opts.meter) : undefined; // one histogram shared by every tool
  const capture = opts.captureContent === true;
  return new Registry(...reg.tools().map((t) => newInstrumentedTool(t, tracer, capture, duration)));
}

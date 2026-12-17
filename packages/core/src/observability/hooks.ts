/**
 * Graph trace hooks.
 *
 * {@link traceHooks} returns a set of graph {@link Hooks} that emit one root
 * span per run and one child span per node hop. Spans created by
 * {@link instrumentProvider} and {@link instrumentTool} nest inside the current
 * node span automatically, because `beforeNode` threads the node span's OTel
 * context down through `RunContext.values`.
 *
 *   invoke_workflow          (or "invoke_agent {name}" with asAgent)
 *   ├── galdor.graph.node   (node 1)
 *   └── galdor.graph.node   (node N)
 *
 * @module
 */

import { type Attributes, ROOT_CONTEXT, type Span, SpanKind, type Tracer, trace } from "@opentelemetry/api";
import type { Hooks } from "../graph/index.ts";
import type { RunContext } from "../runtime/context.ts";
import {
  AttrGaldorNode,
  AttrGaldorRunID,
  AttrGaldorStateType,
  AttrGaldorStep,
  AttrGenAIAgentDescription,
  AttrGenAIAgentName,
  AttrGenAIOperationName,
  OperationInvokeAgent,
  OperationInvokeWorkflow,
  SpanGraphNode,
} from "./attrs.ts";
import { OTEL_CONTEXT_KEY, withAgentName, withRunId } from "./context.ts";
import { recordSpanError, spanName } from "./instrument.ts";
import { errorType } from "./semconv.ts";

/** Options for {@link traceHooks}. Build them with {@link asAgent}. */
export interface TraceOptions {
  /** Names the run as an agent run: the run span becomes `invoke_agent {agentName}`. */
  agentName?: string;
  /** The agent's description, recorded as `gen_ai.agent.description`. */
  agentDescription?: string;
}

/**
 * Marks the graph as an LLM-driven agent, such as the one `newReAct` builds.
 * Passed to {@link traceHooks}, the run span becomes `invoke_agent {name}` with
 * `gen_ai.operation.name` `"invoke_agent"` and `gen_ai.agent.name`, instead of
 * `invoke_workflow`, and provider and tool spans inside the run, along with
 * their metrics, carry the agent name.
 *
 * @param name - The agent's name.
 * @param description - Optional description, recorded as `gen_ai.agent.description`.
 * @returns Options for {@link traceHooks}.
 * @example
 * ```ts
 * await agent.invoke(state, { hooks: traceHooks(tracer, asAgent("support", "answers billing questions")) });
 * ```
 */
export function asAgent(name: string, description = ""): TraceOptions {
  const o: TraceOptions = { agentName: name };
  if (description !== "") o.agentDescription = description;
  return o;
}

const RUN_SPAN_KEY = "galdor.observability.runSpan";
const NODE_SPAN_KEY = "galdor.observability.nodeSpan";

function setValues(ctx: RunContext, entries: Array<[string, unknown]>): RunContext {
  const values = new Map(ctx.values ?? []);
  for (const [k, v] of entries) values.set(k, v);
  return { ...ctx, values };
}

function endSpan(ctx: RunContext, key: string, error: unknown): void {
  const span = ctx.values?.get(key) as Span | undefined;
  if (!span) return;
  if (error !== undefined && error !== null) recordSpanError(span, error, errorType(error));
  span.end();
}

/**
 * Builds graph {@link Hooks} that trace a run as a root span with one child
 * span per node.
 *
 * The run span is `invoke_workflow`, or `invoke_agent {name}` with
 * {@link asAgent}. The hooks stamp the run id, node name and step number onto
 * their spans and record the error, with its `error.type`, when a run or node
 * fails.
 *
 * @typeParam S - The graph state type.
 * @param tracer - Tracer used to start the run and node spans.
 * @param opts - Trace options; pass {@link asAgent} for an agent graph.
 * @returns Hooks to pass to a graph invocation (e.g. `graph.invoke(state, { hooks })`).
 * @example
 * ```ts
 * const tracing = setupTracing(":memory:");
 * await graph.invoke(initial, { runId: "run-1", hooks: traceHooks(tracing.tracer) });
 * ```
 */
export function traceHooks<S>(tracer: Tracer, opts: TraceOptions = {}): Hooks<S> {
  const agentName = opts.agentName ?? "";
  let runName = spanName(OperationInvokeWorkflow, "");
  let runAttrs: Attributes = { [AttrGenAIOperationName]: OperationInvokeWorkflow };
  if (agentName !== "") {
    runName = spanName(OperationInvokeAgent, agentName);
    runAttrs = { [AttrGenAIOperationName]: OperationInvokeAgent, [AttrGenAIAgentName]: agentName };
    if (opts.agentDescription) runAttrs[AttrGenAIAgentDescription] = opts.agentDescription;
  }
  return {
    beforeRun(ctx, runId, initial) {
      const withId = withAgentName(withRunId(ctx, runId), agentName);
      const parent = (withId.values?.get(OTEL_CONTEXT_KEY) as ReturnType<typeof trace.setSpan> | undefined) ?? ROOT_CONTEXT;
      const span = tracer.startSpan(
        runName,
        {
          kind: SpanKind.INTERNAL,
          attributes: { ...runAttrs, [AttrGaldorRunID]: runId, [AttrGaldorStateType]: stateTypeName(initial) },
        },
        parent,
      );
      return setValues(withId, [
        [RUN_SPAN_KEY, span],
        [OTEL_CONTEXT_KEY, trace.setSpan(parent, span)],
      ]);
    },
    afterRun(ctx, _runId, _final, error) {
      endSpan(ctx, RUN_SPAN_KEY, error);
    },
    beforeNode(ctx, runId, node, step) {
      const parent = (ctx.values?.get(OTEL_CONTEXT_KEY) as ReturnType<typeof trace.setSpan> | undefined) ?? ROOT_CONTEXT;
      const span = tracer.startSpan(
        SpanGraphNode,
        { attributes: { [AttrGaldorRunID]: runId, [AttrGaldorNode]: node, [AttrGaldorStep]: step } },
        parent,
      );
      return setValues(ctx, [
        [NODE_SPAN_KEY, span],
        [OTEL_CONTEXT_KEY, trace.setSpan(parent, span)],
      ]);
    },
    afterNode(ctx, _runId, _node, _step, _state, error) {
      endSpan(ctx, NODE_SPAN_KEY, error);
    },
  };
}

/**
 * Best-effort runtime type name for the graph state, stamped as
 * `galdor.state.type`. TypeScript generics are erased at runtime, so this
 * reflects the value: primitives by `typeof`, arrays as `"array"`, and objects
 * by their constructor name (a class name when present, else `"object"`).
 */
function stateTypeName(state: unknown): string {
  if (state === null) return "null";
  const t = typeof state;
  if (t !== "object") return t;
  if (Array.isArray(state)) return "array";
  const ctor = (state as object).constructor;
  return ctor && typeof ctor.name === "string" && ctor.name !== "" ? ctor.name : "object";
}

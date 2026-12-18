/**
 * Span attribute keys, span names and operation names used throughout galdor's
 * tracing.
 *
 * Everything under `gen_ai.*` and `error.type` is a key the OpenTelemetry GenAI
 * semantic conventions define, used with the meaning and value shape they give
 * it. galdor-specific dimensions (run id, node name, step counter) are
 * namespaced under `galdor.*`.
 *
 * Reference: https://github.com/open-telemetry/semantic-conventions-genai
 * (v1.45.0).
 *
 * @module
 */

// gen_ai.* — OpenTelemetry GenAI semantic conventions.

/** The operation a span records: `"chat"`, `"execute_tool"`, `"invoke_agent"` or `"invoke_workflow"`. */
export const AttrGenAIOperationName = "gen_ai.operation.name";
/** The provider that served the request: `"anthropic"`, `"openai"`, `"gcp.gemini"`, `"aws.bedrock"`, ... */
export const AttrGenAIProviderName = "gen_ai.provider.name";

/** Model requested by the caller. */
export const AttrGenAIRequestModel = "gen_ai.request.model";
/** The request's output token cap, when set. */
export const AttrGenAIRequestMaxTokens = "gen_ai.request.max_tokens";
/** The request's sampling temperature, when set. */
export const AttrGenAIRequestTemperature = "gen_ai.request.temperature";
/** The request's nucleus-sampling `top_p`, when set. */
export const AttrGenAIRequestTopP = "gen_ai.request.top_p";
/** The request's stop sequences (string array), when set. */
export const AttrGenAIRequestStopSequences = "gen_ai.request.stop_sequences";
/** The requested output type: `"json"` with a response format, `"text"` otherwise. */
export const AttrGenAIOutputType = "gen_ai.output.type";

/** The provider's identifier for the response, when it sends one. */
export const AttrGenAIResponseID = "gen_ai.response.id";
/** Model that actually produced the response, as reported by the provider. */
export const AttrGenAIResponseModel = "gen_ai.response.model";
/** Finish reasons (string array): `"stop"`, `"length"`, `"tool_call"`, `"content_filter"`. */
export const AttrGenAIResponseFinish = "gen_ai.response.finish_reasons";
/** Seconds from the start of a streamed call to its first chunk of output. */
export const AttrGenAIResponseTimeToFirstChunk = "gen_ai.response.time_to_first_chunk";

/** Number of input (prompt) tokens billed for the request. */
export const AttrGenAIUsageInputTokens = "gen_ai.usage.input_tokens";
/** Number of output (completion) tokens billed for the request. */
export const AttrGenAIUsageOutputTokens = "gen_ai.usage.output_tokens";
/** Input tokens served from the provider's prompt cache, when reported. */
export const AttrGenAIUsageCacheReadInputTokens = "gen_ai.usage.cache_read.input_tokens";
/** Input tokens written to the provider's prompt cache, when reported. */
export const AttrGenAIUsageCacheWriteInputTokens = "gen_ai.usage.cache_write.input_tokens";
/** Output tokens spent reasoning, when reported. */
export const AttrGenAIUsageReasoningOutputTokens = "gen_ai.usage.reasoning.output_tokens";
/** Token modality on the usage metrics: `"text"`, or `"unknown"` when the request carries images. */
export const AttrGenAITokenModality = "gen_ai.token.modality";

/**
 * Request messages, JSON-encoded in the conventions' message format. Recorded
 * only with `captureContent` (may contain PII). galdor adds the properties the
 * format leaves open (a part's `signature`, a message's `cache_control`) so a
 * recorded request can be rebuilt exactly, which replay relies on.
 */
export const AttrGenAIInputMessages = "gen_ai.input.messages";
/** The response message, JSON-encoded in the conventions' message format. Recorded with `captureContent` or `captureReasoning`. */
export const AttrGenAIOutputMessages = "gen_ai.output.messages";
/** The tools offered to the model, JSON-encoded in the conventions' format. Recorded only with `captureContent`. */
export const AttrGenAIToolDefinitions = "gen_ai.tool.definitions";

/** Name of the tool being executed. */
export const AttrGenAIToolName = "gen_ai.tool.name";
/** Type of the tool being executed (`"function"`). */
export const AttrGenAIToolType = "gen_ai.tool.type";
/** Description of the tool being executed. */
export const AttrGenAIToolDescription = "gen_ai.tool.description";
/** The model's ID for the tool call, when the call runs through `executeCalls`. */
export const AttrGenAIToolCallID = "gen_ai.tool.call.id";
/** The tool call's JSON input. Recorded only with `captureContent`. */
export const AttrGenAIToolCallArguments = "gen_ai.tool.call.arguments";
/** The tool call's JSON output. Recorded only with `captureContent`. */
export const AttrGenAIToolCallResult = "gen_ai.tool.call.result";

/** Name of the agent the work belongs to. */
export const AttrGenAIAgentName = "gen_ai.agent.name";
/** Description of the agent, set on its run span when given. */
export const AttrGenAIAgentDescription = "gen_ai.agent.description";

/** A low-cardinality name for the failure, set on spans and metrics of operations that ended in error. */
export const AttrErrorType = "error.type";

// galdor.* — galdor-specific dimensions.

/** Run identifier shared by every span belonging to the same invocation. */
export const AttrGaldorRunID = "galdor.run.id";
/** Name of the graph node a span belongs to. */
export const AttrGaldorNode = "galdor.node.name";
/** Zero-based hop counter within a graph run. */
export const AttrGaldorStep = "galdor.step";
/** Description of the graph state value type. */
export const AttrGaldorStateType = "galdor.state.type";
/** Whether the provider call was a streaming call. */
export const AttrGaldorStreaming = "galdor.provider.streaming";
/** Optional human-readable label shown alongside the span type. */
export const AttrGaldorSpanLabel = "galdor.span.label";
/** galdor's normalized stop reason (`"end_turn"`, `"tool_use"`, ...), which replay reads back. */
export const AttrGaldorStopReason = "galdor.response.stop_reason";
/** The request's tool choice. Recorded only with `captureContent`; replay needs it. */
export const AttrGaldorToolChoice = "galdor.request.tool_choice";
/**
 * The request's provider tools, JSON-encoded. Recorded only with
 * `captureContent`; replay folds them into its fingerprint.
 */
export const AttrGaldorProviderTools = "galdor.request.provider_tools";
/** Web searches a provider tool ran for the reply (`Usage.webSearches`). */
export const AttrGaldorUsageWebSearches = "galdor.usage.web_searches";
/** Byte length of the tool's JSON-encoded input. */
export const AttrGaldorToolInputSize = "galdor.tool.input_size_bytes";
/** Byte length of the tool's JSON-encoded output. */
export const AttrGaldorToolOutputSize = "galdor.tool.output_size_bytes";

// Operation names.

/** `gen_ai.operation.name` of a model call. */
export const OperationChat = "chat";
/** `gen_ai.operation.name` of a tool execution. */
export const OperationExecuteTool = "execute_tool";
/** `gen_ai.operation.name` of a graph run traced with `asAgent`. */
export const OperationInvokeAgent = "invoke_agent";
/** `gen_ai.operation.name` of a graph run. */
export const OperationInvokeWorkflow = "invoke_workflow";

/**
 * Span name for a single graph node hop. Node hops are not a GenAI operation,
 * so their spans keep a galdor name. Provider, tool and run spans are named the
 * way the semantic conventions say: `"{gen_ai.operation.name} {model | tool | agent name}"`.
 */
export const SpanGraphNode = "galdor.graph.node";

// Span names and attributes written by earlier galdor versions. Nothing
// records them any more; they remain so code that reads stored spans can
// still read older runs.

/** @deprecated Provider spans are named `"chat {model}"`; identify them with {@link operationOf}. Kept for reading older runs. */
export const SpanProviderGenerate = "galdor.provider.generate";
/** @deprecated See {@link SpanProviderGenerate}. */
export const SpanProviderStream = "galdor.provider.stream";
/** @deprecated Tool spans are named `"execute_tool {tool}"`; identify them with {@link operationOf}. Kept for reading older runs. */
export const SpanToolExecute = "galdor.tool.execute";
/** @deprecated Run spans are named `"invoke_workflow"` or `"invoke_agent {name}"`; identify them with {@link operationOf}. Kept for reading older runs. */
export const SpanGraphRun = "galdor.graph.run";

/** @deprecated The request is recorded as {@link AttrGenAIInputMessages}. Older runs carry a JSON `Message[]` here. */
export const AttrGenAIPrompt = "gen_ai.prompt";
/** @deprecated The response is recorded as {@link AttrGenAIOutputMessages}. Older runs carry a JSON `Message` here. */
export const AttrGenAICompletion = "gen_ai.completion";
/** @deprecated Reasoning is recorded as `reasoning` parts of {@link AttrGenAIOutputMessages}. Older runs carry a JSON array of thinking parts here. */
export const AttrGenAIReasoning = "gen_ai.reasoning";
/** @deprecated Tools are recorded as {@link AttrGenAIToolDefinitions}. */
export const AttrGenAIRequestTools = "gen_ai.request.tools";
/** @deprecated The tool choice is recorded as {@link AttrGaldorToolChoice}. */
export const AttrGenAIRequestToolChoice = "gen_ai.request.tool_choice";
/** @deprecated The provider is recorded as {@link AttrGenAIProviderName}. */
export const AttrGaldorProvider = "galdor.provider.name";
/** @deprecated The provider is recorded as {@link AttrGenAIProviderName}. */
export const AttrGenAISystem = "gen_ai.system";
/** @deprecated Recorded as {@link AttrGaldorToolInputSize}. */
export const AttrGenAIToolInputSize = "gen_ai.tool.input_size_bytes";
/** @deprecated Recorded as {@link AttrGaldorToolOutputSize}. */
export const AttrGenAIToolOutputSize = "gen_ai.tool.output_size_bytes";

/**
 * Reports the `gen_ai.operation.name` of a recorded span, given its name and
 * attributes. Spans recorded by earlier galdor versions carry no operation
 * attribute and are recognized by their legacy name.
 *
 * @param name - The span name.
 * @param attrs - The span attributes.
 * @returns `"chat"`, `"execute_tool"`, `"invoke_agent"`, `"invoke_workflow"`, any
 *   other recorded operation name, or `""` for any other span.
 * @example
 * ```ts
 * const modelCalls = store
 *   .spansForRun(runId)
 *   .filter((s) => operationOf(s.name, s.attributes) === OperationChat);
 * ```
 */
export function operationOf(name: string, attrs: Record<string, unknown>): string {
  const op = attrs[AttrGenAIOperationName];
  if (typeof op === "string" && op !== "") return op;
  switch (name) {
    case SpanProviderGenerate:
    case SpanProviderStream:
      return OperationChat;
    case SpanToolExecute:
      return OperationExecuteTool;
    case SpanGraphRun:
      return OperationInvokeWorkflow;
  }
  return "";
}

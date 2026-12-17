/**
 * GenAI client metrics, recorded when an instrumentation wrapper is given a
 * `meter`. Names, units, attributes and bucket boundaries follow the
 * OpenTelemetry GenAI semantic conventions.
 *
 * @module
 */

import { type Attributes, type Counter, type Histogram, type Meter, ValueType } from "@opentelemetry/api";
import type { Usage } from "../schema/index.ts";
import {
  AttrErrorType,
  AttrGenAIAgentName,
  AttrGenAIOperationName,
  AttrGenAIProviderName,
  AttrGenAIRequestModel,
  AttrGenAIResponseModel,
  AttrGenAITokenModality,
  AttrGenAIToolName,
  AttrGenAIToolType,
  OperationChat,
  OperationExecuteTool,
} from "./attrs.ts";

/** Duration bucket boundaries (seconds) the semantic conventions recommend. */
export const DURATION_BUCKETS: readonly number[] = [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];
/** Token-count bucket boundaries the semantic conventions recommend. */
export const TOKEN_BUCKETS: readonly number[] = [1, 4, 16, 64, 256, 1024, 4096, 16384, 65536, 262144, 1048576, 4194304, 16777216, 67108864];

/** Describes one provider call for the metrics. */
export interface CallInfo {
  provider: string;
  requestModel: string;
  responseModel: string;
  inputModality: string;
  agent: string;
  errorType: string;
}

function callAttrs(c: CallInfo): Attributes {
  const a: Attributes = {
    [AttrGenAIOperationName]: OperationChat,
    [AttrGenAIProviderName]: c.provider,
  };
  if (c.requestModel !== "") a[AttrGenAIRequestModel] = c.requestModel;
  if (c.responseModel !== "") a[AttrGenAIResponseModel] = c.responseModel;
  if (c.agent !== "") a[AttrGenAIAgentName] = c.agent;
  if (c.errorType !== "") a[AttrErrorType] = c.errorType;
  return a;
}

/** The instruments for provider calls. */
export class InferenceMetrics {
  readonly #duration: Histogram;
  readonly #firstChunk: Histogram;
  readonly #inputTokens: Histogram;
  readonly #outputTokens: Histogram;
  readonly #usageIn: Counter;
  readonly #usageOut: Counter;
  readonly #usageRead: Counter;
  readonly #usageWrite: Counter;
  readonly #usageReason: Counter;

  constructor(m: Meter) {
    const seconds = (name: string, description: string): Histogram =>
      m.createHistogram(name, {
        unit: "s",
        description,
        valueType: ValueType.DOUBLE,
        advice: { explicitBucketBoundaries: [...DURATION_BUCKETS] },
      });
    const tokens = (name: string, description: string): Histogram =>
      m.createHistogram(name, {
        unit: "{token}",
        description,
        valueType: ValueType.INT,
        advice: { explicitBucketBoundaries: [...TOKEN_BUCKETS] },
      });
    const counter = (name: string, description: string): Counter =>
      m.createCounter(name, { unit: "{token}", description, valueType: ValueType.INT });

    this.#duration = seconds("gen_ai.client.inference.duration", "GenAI client inference operation duration.");
    this.#firstChunk = seconds(
      "gen_ai.client.inference.time_to_first_chunk",
      "Time from the start of a streamed inference operation to its first chunk.",
    );
    this.#inputTokens = tokens("gen_ai.client.inference.operation.input_tokens", "Input tokens used per inference operation.");
    this.#outputTokens = tokens("gen_ai.client.inference.operation.output_tokens", "Output tokens used per inference operation.");
    this.#usageIn = counter("gen_ai.client.inference.usage.input_tokens", "Input tokens used.");
    this.#usageOut = counter("gen_ai.client.inference.usage.output_tokens", "Output tokens used.");
    this.#usageRead = counter("gen_ai.client.inference.usage.cache_read.input_tokens", "Input tokens served from the provider's cache.");
    this.#usageWrite = counter("gen_ai.client.inference.usage.cache_write.input_tokens", "Input tokens written to the provider's cache.");
    this.#usageReason = counter("gen_ai.client.inference.usage.reasoning.output_tokens", "Output tokens spent reasoning.");
  }

  /** Reports a finished call. `usage` is undefined when the call failed before reporting any. */
  record(c: CallInfo, elapsedSeconds: number, usage: Usage | undefined): void {
    const base = callAttrs(c);
    this.#duration.record(elapsedSeconds, base);
    if (usage === undefined) return;
    this.#inputTokens.record(usage.inputTokens, base);
    this.#outputTokens.record(usage.outputTokens, base);
    const inAttrs: Attributes = { ...base, [AttrGenAITokenModality]: c.inputModality };
    const add = (ctr: Counter, n: number | undefined, attrs: Attributes): void => {
      if (n !== undefined && n > 0) ctr.add(n, attrs);
    };
    add(this.#usageIn, usage.inputTokens, inAttrs);
    add(this.#usageOut, usage.outputTokens, { ...base, [AttrGenAITokenModality]: "text" });
    add(this.#usageRead, usage.cacheReadTokens, inAttrs);
    add(this.#usageWrite, usage.cacheCreationTokens, inAttrs);
    add(this.#usageReason, usage.reasoningTokens, base);
  }

  /** Reports the time to the first chunk of a streamed call. */
  recordFirstChunk(c: CallInfo, elapsedSeconds: number): void {
    this.#firstChunk.record(elapsedSeconds, callAttrs(c));
  }
}

/** The `gen_ai.execute_tool.duration` histogram. */
export class ToolMetrics {
  readonly #duration: Histogram;

  constructor(m: Meter) {
    this.#duration = m.createHistogram("gen_ai.execute_tool.duration", {
      unit: "s",
      description: "The duration of a single tool execution.",
      valueType: ValueType.DOUBLE,
      advice: { explicitBucketBoundaries: [...DURATION_BUCKETS] },
    });
  }

  /** Reports one finished tool execution. */
  record(tool: string, agent: string, errorType: string, elapsedSeconds: number): void {
    const a: Attributes = {
      [AttrGenAIOperationName]: OperationExecuteTool,
      [AttrGenAIToolName]: tool,
      [AttrGenAIToolType]: "function",
    };
    if (agent !== "") a[AttrGenAIAgentName] = agent;
    if (errorType !== "") a[AttrErrorType] = errorType;
    this.#duration.record(elapsedSeconds, a);
  }
}

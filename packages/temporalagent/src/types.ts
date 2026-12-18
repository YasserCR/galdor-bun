/**
 * The payloads that travel through workflow history. Type-only, so the
 * workflow sandbox can import it.
 */

import type { Approval } from "@galdor/core/agent";
import type { Message, ProviderTool, StopReason, ToolCall, Usage } from "@galdor/core/schema";
import type { ActivityOptions } from "@temporalio/common";

export type { Approval };

/** Starts an agent run. */
export interface Input {
  /** The model ID passed to the provider. Required. */
  model: string;
  /** The conversation so far: system prompts and the user's request. Required. */
  messages: Message[];
  /** Bounds the model calls of the run. Default 10. */
  maxIterations?: number;
  /**
   * When > 0, stops the run before a model call once the run has used that
   * many tokens (input plus output).
   */
  tokenBudget?: number;
  /** Sampling temperature for every model call. */
  temperature?: number;
  /** Nucleus-sampling probability mass for every model call. */
  topP?: number;
  /** Upper bound on the tokens each model call generates. */
  maxTokens?: number;
  /** Strings that stop generation, for every model call. */
  stopSequences?: string[];
  /**
   * The first model call after each user message must call a tool (tool
   * choice `required`); once a tool result follows that message, the choice
   * is `auto`.
   */
  forceToolUse?: boolean;
  /**
   * Tools the provider runs itself, such as web search, on every model call.
   * Their calls and results stay in the assistant messages. When the provider
   * pauses a long turn (`StopReason.PauseTurn`), the workflow sends the
   * conversation back so the model continues; each continuation counts toward
   * {@link Input.maxIterations}.
   */
  providerTools?: ProviderTool[];
  /**
   * Names the tools whose calls wait for a person's decision, sent with the
   * `galdor.approve` update, before they run.
   */
  approvalTools?: string[];
  /** Runs the compaction activity before every model call. */
  compact?: boolean;

  // The rest carries a run across continue-as-new. Leave it out when starting
  // a run.

  /** Model calls made so far. */
  iterations?: number;
  /** Tokens used so far. */
  usage?: Usage;
  /** Decisions recorded so far, keyed by tool call ID. */
  approvals?: Record<string, Approval>;
}

/** The outcome of an agent run. */
export interface Result {
  /** The text of the last assistant message. */
  finalText: string;
  /** The whole conversation, including the model's replies and tool results. */
  messages: Message[];
  /** Tokens the run's model calls used. */
  usage: Usage;
  /** Model calls the run made. */
  iterations: number;
  /**
   * The run stopped at {@link Input.maxIterations} with tool calls pending, or
   * on a paused turn the provider had yet to finish.
   */
  stoppedAtIterationCap: boolean;
  /** The run stopped because it had used {@link Input.tokenBudget} tokens. */
  stoppedAtBudget: boolean;
}

/** What the `galdor.state` query returns. */
export interface Snapshot {
  messages: Message[];
  usage: Usage;
  iterations: number;
  /** The tool calls waiting for a decision. */
  awaitingApproval: ToolCall[];
}

/** The input of the model activity. The tools are added on the worker. */
export interface ModelRequest {
  model: string;
  messages: Message[];
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  stopSequences?: string[];
  forceToolUse?: boolean;
  providerTools?: ProviderTool[];
}

/** The output of the model activity. */
export interface ModelResponse {
  message: Message;
  usage: Usage;
  stopReason: StopReason;
  model: string;
}

/** Configures how the workflow schedules activities. */
export interface WorkflowOptions {
  /**
   * Configures model calls. Default: 2 minutes per attempt, a 30-second
   * heartbeat timeout, and Temporal's default retry policy with
   * `galdor.ModelError` and `galdor.Blocked` failures not retried. Fields left
   * out keep those defaults.
   */
  modelActivity?: ActivityOptions;
  /**
   * Configures tool calls. Default: 1 minute per attempt, retried with
   * Temporal's default policy.
   */
  toolActivity?: ActivityOptions;
  /** Runs a turn's tool calls one at a time instead of all at once. */
  sequentialTools?: boolean;
}

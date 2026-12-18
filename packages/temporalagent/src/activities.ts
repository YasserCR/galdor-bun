/**
 * The worker side of an agent: the model call, the tool call and the
 * compaction, each run as a Temporal activity. The provider, its credentials
 * and the tools stay on the worker; only the conversation travels through
 * workflow history.
 */

import type { Compactor } from "@galdor/core/compact";
import { checkOutput, type OutputGuard } from "@galdor/core/guardrail";
import { APIError, type Provider, type Request } from "@galdor/core/provider";
import { type Message, messageText, type ToolCall, type ToolDef } from "@galdor/core/schema";
import { asToolResultMessages, executeCalls, type Registry } from "@galdor/core/tool";
import { Context } from "@temporalio/activity";
import { ApplicationFailure } from "@temporalio/common";
import { CompactActivity, ErrTypeBlocked, ErrTypeModel, GenerateActivity, ToolActivity } from "./names.ts";
import type { ModelRequest, ModelResponse } from "./types.ts";

/** Configures the worker side of an agent. */
export interface ActivitiesConfig {
  /**
   * Serves model calls. Required. Do not wrap it with `withRetry`: Temporal's
   * retry policy is the only one the model activity should have.
   */
  provider: Provider;
  /** The tools the model may call. Optional. */
  tools?: Registry;
  /** Shortens the conversation when the run asks for it (`Input.compact`). Optional. */
  compact?: Compactor;
  /**
   * Vet each model reply before it is returned to the workflow. A blocked
   * reply fails the run without retries.
   */
  outputGuards?: OutputGuard[];
  /**
   * How often, in milliseconds, a model call heartbeats while it waits for the
   * provider. Default 5000. Keep the model activity's `heartbeatTimeout` above
   * it.
   */
  heartbeatIntervalMs?: number;
}

/**
 * The agent's activities, keyed by their registered names. Pass the object as
 * the worker's `activities` (or use `workerOptions`).
 */
export interface Activities {
  /** Makes one model call, heartbeating while it waits. */
  [GenerateActivity](req: ModelRequest): Promise<ModelResponse>;
  /**
   * Runs one tool call and returns the text the model receives. A tool's own
   * error becomes that text, as in the in-process agent, so the model can
   * react to it; the activity itself fails only when the call is canceled.
   */
  [ToolActivity](call: ToolCall): Promise<string>;
  /**
   * Shortens the conversation with {@link ActivitiesConfig.compact}. Without
   * one it returns the messages unchanged.
   */
  [CompactActivity](msgs: Message[]): Promise<Message[]>;
}

/**
 * Checks `cfg` and returns the activities.
 *
 * @throws Error when `cfg.provider` is missing.
 */
export function newActivities(cfg: ActivitiesConfig): Activities {
  if (!cfg?.provider) throw new Error("temporalagent: ActivitiesConfig.provider is required");
  const interval = cfg.heartbeatIntervalMs && cfg.heartbeatIntervalMs > 0 ? cfg.heartbeatIntervalMs : 5000;
  const toolDefs: ToolDef[] = cfg.tools ? cfg.tools.toolDefs() : [];

  return {
    async [GenerateActivity](inp: ModelRequest): Promise<ModelResponse> {
      const ctx = Context.current();
      const req: Request = { model: inp.model, messages: inp.messages };
      if (toolDefs.length > 0) {
        req.tools = toolDefs;
        // Forced on the first model turn after a user message only: once a
        // tool result follows it, the model must be free to answer.
        req.toolChoice = inp.forceToolUse && !toolsRanSinceUser(inp.messages) ? "required" : "auto";
      }
      if (inp.temperature !== undefined) req.temperature = inp.temperature;
      if (inp.topP !== undefined) req.topP = inp.topP;
      if (inp.maxTokens !== undefined) req.maxTokens = inp.maxTokens;
      if (inp.stopSequences !== undefined) req.stopSequences = inp.stopSequences;
      if (inp.providerTools !== undefined && inp.providerTools.length > 0) req.providerTools = inp.providerTools;

      const stop = heartbeat(ctx, interval);
      let resp: Awaited<ReturnType<Provider["generate"]>>;
      try {
        resp = await cfg.provider.generate(req, { signal: ctx.cancellationSignal });
      } catch (err) {
        throw classify(err);
      } finally {
        stop();
      }
      try {
        await checkOutput(cfg.outputGuards, resp.message, { signal: ctx.cancellationSignal });
      } catch (err) {
        throw ApplicationFailure.create({ message: errMessage(err), type: ErrTypeBlocked, nonRetryable: true, ...causeOf(err) });
      }
      return { message: resp.message, usage: resp.usage, stopReason: resp.stopReason, model: resp.model };
    },

    async [ToolActivity](call: ToolCall): Promise<string> {
      if (!cfg.tools) return "error: no tools are configured";
      const signal = Context.current().cancellationSignal;
      const res = await executeCalls(cfg.tools, [call], { signal });
      if (signal.aborted) throw signal.reason ?? new Error("temporalagent: tool call canceled");
      const [msg] = asToolResultMessages(res);
      return msg ? messageText(msg) : "null";
    },

    async [CompactActivity](msgs: Message[]): Promise<Message[]> {
      if (!cfg.compact) return msgs;
      const ctx = Context.current();
      const stop = heartbeat(ctx, interval);
      try {
        return await cfg.compact.compact(msgs, { signal: ctx.cancellationSignal });
      } catch (err) {
        throw classify(err);
      } finally {
        stop();
      }
    },
  };
}

/** Records heartbeats every `ms` until the returned function is called. */
function heartbeat(ctx: Context, ms: number): () => void {
  const t = setInterval(() => ctx.heartbeat(), ms);
  return () => clearInterval(t);
}

/**
 * Marks provider failures that a retry cannot fix as non-retryable. Rate
 * limits, server errors and network failures stay retryable.
 */
function classify(err: unknown): unknown {
  if (err instanceof APIError) {
    switch (err.kind) {
      case "auth":
      case "invalid_request":
      case "context_window":
      case "unsupported":
        return ApplicationFailure.create({ message: err.message, type: ErrTypeModel, nonRetryable: true, cause: err });
    }
  }
  return err;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function causeOf(err: unknown): { cause?: Error } {
  return err instanceof Error ? { cause: err } : {};
}

/** Whether a tool result follows the last user message of `msgs`. */
function toolsRanSinceUser(msgs: readonly Message[]): boolean {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const role = msgs[i]!.role;
    if (role === "tool") return true;
    if (role === "user") return false;
  }
  return false;
}

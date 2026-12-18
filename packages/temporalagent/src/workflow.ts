/**
 * The agent workflow. This module runs inside Temporal's workflow sandbox:
 * it imports only `@temporalio/workflow` and modules without runtime
 * imports, and it must stay deterministic.
 *
 * Point a worker at it with `workerOptions` from `@galdor/temporalagent`, or
 * re-export it from your own workflows module:
 *
 * ```ts
 * export * from "@galdor/temporalagent/workflow";
 * ```
 *
 * For other activity options, export your own instance under the workflow
 * name instead:
 *
 * ```ts
 * import { defineAgentWorkflow } from "@galdor/temporalagent/workflow";
 *
 * const agent = defineAgentWorkflow({ modelActivity: { startToCloseTimeout: "5 minutes" } });
 * export { agent as "galdor.Agent" };
 * ```
 */

import type { Message, ToolCall, Usage } from "@galdor/core/schema";
import type { ActivityOptions } from "@temporalio/common";
import {
  ApplicationFailure,
  allHandlersFinished,
  condition,
  continueAsNew,
  defineQuery,
  defineUpdate,
  proxyActivities,
  setHandler,
  workflowInfo,
} from "@temporalio/workflow";
import {
  ApproveUpdate,
  CompactActivity,
  ErrTypeBlocked,
  ErrTypeInvalidInput,
  ErrTypeModel,
  GenerateActivity,
  StateQuery,
  ToolActivity,
} from "./names.ts";
import type { Approval, Input, ModelRequest, ModelResponse, Result, Snapshot, WorkflowOptions } from "./types.ts";

/** The `galdor.state` query, for typed `handle.query` calls. */
export const stateQuery = defineQuery<Snapshot>(StateQuery);

/** The `galdor.approve` update, for typed `handle.executeUpdate` calls. */
export const approveUpdate = defineUpdate<void, [callId: string, approval: Approval]>(ApproveUpdate);

/** The activities as the workflow sees them. */
interface AgentActivities {
  [GenerateActivity](req: ModelRequest): Promise<ModelResponse>;
  [ToolActivity](call: ToolCall): Promise<string>;
  [CompactActivity](msgs: Message[]): Promise<Message[]>;
}

/**
 * Returns an agent workflow function that schedules its activities with
 * `opts`: a ReAct loop in which every model call and every tool call is an
 * activity, so a run survives worker restarts and resumes where it stopped.
 *
 * Calls to tools named in {@link Input.approvalTools} wait until a decision
 * for each arrives through the `galdor.approve` update. When the server
 * suggests it, the run continues as new, carrying its conversation.
 *
 * Export the result under the workflow name, `galdor.Agent`.
 */
export function defineAgentWorkflow(opts: WorkflowOptions = {}): (input: Input) => Promise<Result> {
  const model = proxyActivities<AgentActivities>(modelOptions(opts.modelActivity));
  const tools = proxyActivities<AgentActivities>(toolOptions(opts.toolActivity));
  const sequential = opts.sequentialTools === true;
  return async function agentWorkflow(input: Input): Promise<Result> {
    return run(input, model, tools, sequential);
  };
}

/** The agent workflow with the default {@link WorkflowOptions}. */
export const agentWorkflow = defineAgentWorkflow();

export { agentWorkflow as "galdor.Agent" };

function modelOptions(o: ActivityOptions = {}): ActivityOptions {
  const out: ActivityOptions = { ...o };
  if (out.startToCloseTimeout === undefined && out.scheduleToCloseTimeout === undefined) out.startToCloseTimeout = "2 minutes";
  if (out.heartbeatTimeout === undefined) out.heartbeatTimeout = "30 seconds";
  if (out.retry === undefined) out.retry = { nonRetryableErrorTypes: [ErrTypeModel, ErrTypeBlocked] };
  return out;
}

function toolOptions(o: ActivityOptions = {}): ActivityOptions {
  const out: ActivityOptions = { ...o };
  if (out.startToCloseTimeout === undefined && out.scheduleToCloseTimeout === undefined) out.startToCloseTimeout = "1 minute";
  return out;
}

async function run(input: Input, model: AgentActivities, tools: AgentActivities, sequential: boolean): Promise<Result> {
  if (!input.model) {
    throw ApplicationFailure.nonRetryable("temporalagent: Input.model is required", ErrTypeInvalidInput);
  }
  const maxIter = input.maxIterations && input.maxIterations > 0 ? input.maxIterations : 10;
  const st: Input & { iterations: number; usage: Usage; approvals: Record<string, Approval> } = {
    ...input,
    messages: [...(input.messages ?? [])],
    iterations: input.iterations ?? 0,
    usage: input.usage ?? emptyUsage(),
    approvals: { ...input.approvals },
  };
  const needsApproval = (c: ToolCall): boolean => st.approvalTools?.includes(c.name) === true;
  const awaiting = (): ToolCall[] => pending(st.messages).filter((c) => st.approvals[c.id] === undefined && needsApproval(c));

  setHandler(stateQuery, () => ({ messages: st.messages, usage: st.usage, iterations: st.iterations, awaitingApproval: awaiting() }));
  setHandler(
    approveUpdate,
    (callId, d) => {
      st.approvals[callId] = d;
    },
    {
      validator: (callId: string, _d: Approval) => {
        if (!awaiting().some((c) => c.id === callId)) {
          throw new Error(`no tool call ${JSON.stringify(callId)} is waiting for approval`);
        }
      },
      description: "Approve or deny a tool call that is waiting for approval.",
    },
  );

  const result = (extra: Partial<Result> = {}): Result => ({
    finalText: "",
    messages: st.messages,
    usage: st.usage,
    iterations: st.iterations,
    stoppedAtIterationCap: false,
    stoppedAtBudget: false,
    ...extra,
  });

  // pausedText keeps the text of the paused replies of the current turn, so
  // finalText holds the whole turn's answer.
  let pausedText = "";
  for (;;) {
    const calls = pending(st.messages);
    if (calls.length > 0) {
      if (st.iterations >= maxIter) return result({ stoppedAtIterationCap: true, finalText: lastText(st.messages) });
      await condition(() => awaiting().length === 0);
      const results = await runTools(tools, sequential, calls, st.approvals, needsApproval);
      st.messages = [...st.messages, ...results];

      if (workflowInfo().continueAsNewSuggested) {
        await condition(allHandlersFinished);
        return await continueAsNew<(input: Input) => Promise<Result>>(st);
      }
    }

    if ((st.tokenBudget ?? 0) > 0 && st.usage.inputTokens + st.usage.outputTokens >= (st.tokenBudget ?? 0)) {
      return result({ stoppedAtBudget: true, finalText: pausedText });
    }
    if (st.compact) st.messages = await model[CompactActivity](st.messages);

    const req: ModelRequest = { model: st.model, messages: st.messages };
    if (st.temperature !== undefined) req.temperature = st.temperature;
    if (st.topP !== undefined) req.topP = st.topP;
    if (st.maxTokens !== undefined) req.maxTokens = st.maxTokens;
    if (st.stopSequences !== undefined) req.stopSequences = st.stopSequences;
    if (st.forceToolUse) req.forceToolUse = true;
    if (st.providerTools !== undefined && st.providerTools.length > 0) req.providerTools = st.providerTools;
    const out = await model[GenerateActivity](req);
    st.messages = [...st.messages, out.message];
    st.usage = usageAdd(st.usage, out.usage);
    st.iterations++;
    const noCalls = (out.message.toolCalls ?? []).length === 0;
    if (out.stopReason === "pause_turn" && noCalls) {
      // A paused turn continues when the provider gets the conversation back
      // with the paused reply appended.
      pausedText += text(out.message);
      if (st.iterations >= maxIter) return result({ stoppedAtIterationCap: true, finalText: pausedText });
      continue;
    }
    if (noCalls) return result({ finalText: pausedText + text(out.message) });
    pausedText = "";
  }
}

/**
 * Runs the calls, approved ones as activities, and returns their results in
 * call order. When activities fail, the first failure in call order fails the
 * run, after every call has settled.
 */
async function runTools(
  tools: AgentActivities,
  sequential: boolean,
  calls: ToolCall[],
  approvals: Record<string, Approval>,
  needsApproval: (c: ToolCall) => boolean,
): Promise<Message[]> {
  const texts: string[] = new Array(calls.length).fill("");
  const running: Promise<void>[] = [];
  for (const [i, c] of calls.entries()) {
    if (needsApproval(c)) {
      const d = approvals[c.id];
      if (!d?.approved) {
        texts[i] = "error: a person denied this tool call; it did not run";
        if (d?.reason) texts[i] += `: ${d.reason}`;
        continue;
      }
    }
    const p = tools[ToolActivity](c).then((t) => {
      texts[i] = t;
    });
    if (sequential) await p;
    else running.push(p);
  }
  const settled = await Promise.allSettled(running);
  for (const s of settled) if (s.status === "rejected") throw s.reason;
  return calls.map((c, i) => ({ role: "tool", content: [{ type: "text", text: texts[i] ?? "" }], toolCallId: c.id }));
}

// The helpers below mirror `@galdor/core`; they are repeated here so the
// sandbox bundle does not load the core's runtime modules.

/** The latest assistant turn's tool calls that no tool result answers yet. */
function pending(msgs: Message[]): ToolCall[] {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m === undefined || m.role === "tool") continue;
    if (m.role !== "assistant" || !m.toolCalls || m.toolCalls.length === 0) return [];
    const answered = new Set<string>();
    for (const r of msgs.slice(i + 1)) if (r.toolCallId !== undefined) answered.add(r.toolCallId);
    return m.toolCalls.filter((c) => !answered.has(c.id));
  }
  return [];
}

function text(m: Message): string {
  let out = "";
  for (const p of m.content) if (p.type === "text" && p.text) out += p.text;
  return out;
}

function lastText(msgs: Message[]): string {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m?.role === "assistant") return text(m);
  }
  return "";
}

function emptyUsage(): Usage {
  return { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 };
}

/** The same sum as `usageAdd` in `@galdor/core/schema`, which the workflow sandbox does not load. */
function usageAdd(a: Usage, b: Usage): Usage {
  const out: Usage = {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheCreationTokens: a.cacheCreationTokens + b.cacheCreationTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
  };
  if (a.reasoningTokens !== undefined || b.reasoningTokens !== undefined) {
    out.reasoningTokens = (a.reasoningTokens ?? 0) + (b.reasoningTokens ?? 0);
  }
  if (a.webSearches !== undefined || b.webSearches !== undefined) {
    out.webSearches = (a.webSearches ?? 0) + (b.webSearches ?? 0);
  }
  return out;
}

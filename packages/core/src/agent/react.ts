/**
 * The ReAct (reason-and-act) agent loop.
 *
 * Compiles a `Runnable<State>` over the graph runtime with this shape:
 *
 *   START -> model
 *   model -> (tool calls?  tools  :  END)
 *   tools -> model
 *
 * The model node asks the provider for the next turn; if that turn requests
 * tools, the tools node runs them and feeds the results back to the model,
 * otherwise the loop ends with the assistant's text. Because the result is an
 * ordinary Runnable, checkpointing, streaming and resume all work without extra
 * wiring. {@link run} is the one-shot convenience wrapper around it.
 */

import { createHash } from "node:crypto";
import type { Compactor } from "../compact/index.ts";
import { END, Graph, type NodeFunc, type Router, type Runnable, START } from "../graph/index.ts";
import { checkInput, checkOutput, type InputGuard, type OutputGuard } from "../guardrail/index.ts";
import { collectStream, type Event, type Provider, type Request, type Response } from "../provider/index.ts";
import type { RunContext } from "../runtime/context.ts";
import {
  type Message,
  messageText,
  type ProviderTool,
  Role,
  StopReason,
  systemMessage,
  type ToolCall,
  type ToolDef,
  type Usage,
  usageAdd,
  usageTotal,
  userMessage,
} from "../schema/index.ts";
import { asToolResultMessages, executeCalls, type Registry, type Result } from "../tool/index.ts";

/**
 * The value that flows through the ReAct graph as it runs.
 *
 * Each node receives a {@link State} and returns an updated copy; the graph
 * carries it from the model node to the tools node and back until the loop
 * terminates.
 */
export interface State {
  /** The running conversation. */
  messages: Message[];
  /** Set when the loop ends on an assistant message with no tool calls. */
  finalText: string;
  /** How many times the model node executed in this run. */
  iterations: number;
  /**
   * Set when the loop stopped at the iteration cap with tool calls pending, or
   * on a paused turn the provider had yet to finish.
   */
  stoppedAtIterationCap: boolean;
  /**
   * Index into {@link State.messages} up to which input guards have already
   * run. The model node vets user messages from this mark on and then advances
   * it, so re-invoking with a carried-over state guards newly appended user
   * turns exactly once. Omit it (or leave it 0) when seeding a fresh state.
   */
  inputGuarded?: number;
  /**
   * Fingerprint of `messages.slice(0, inputGuarded)` as it was when input
   * guards last ran. Maintained by the runtime; leave it out. Carry it over
   * with the rest of the state (it survives checkpoints and JSON): when the
   * history no longer matches it — trimmed to a window, reordered or rewritten
   * between invocations — the mark no longer says which messages were vetted,
   * so every user message present is vetted again rather than letting a new
   * turn slip below a stale position. When it is absent the mark is trusted as
   * is.
   */
  inputGuardedDigest?: string;
  /**
   * Totals the tokens the model calls of this run reported, across
   * invocations when the state is carried over. Tokens spent by a
   * {@link Config.compact | compactor} are not included. Absent until the
   * first model call.
   */
  usage?: Usage;
  /**
   * Set when the loop stopped because {@link State.usage} had reached
   * {@link Config.tokenBudget}. {@link run} surfaces this as
   * {@link TokenBudgetError}.
   */
  stoppedAtBudget?: boolean;
  /** How many times {@link Config.compact} shortened {@link State.messages}. */
  compactions?: number;
  /**
   * People's decisions on tool calls, keyed by {@link ToolCall.id}. Fill it in
   * while the run is paused for approval (see {@link Config.needsApproval}),
   * then continue.
   */
  approvals?: Record<string, Approval>;
}

/** A person's decision on one tool call. */
export interface Approval {
  /**
   * Lets the call run. A denied call does not run; the model receives a tool
   * result saying it was denied.
   */
  approved: boolean;
  /** Passed on to the model with a denial. Optional. */
  reason?: string;
}

/**
 * The tool calls of the latest assistant turn that no tool-result message
 * answers yet. They are the calls waiting for approval, or for the caller to
 * run them when they are {@link Config.clientTools}.
 *
 * @param s - The state (only its messages are read).
 * @returns The unanswered calls, in the order the model made them; empty when
 * there are none.
 */
export function pendingToolCalls(s: Pick<State, "messages">): ToolCall[] {
  for (let i = s.messages.length - 1; i >= 0; i--) {
    const m = s.messages[i]!;
    if (m.role === Role.Tool) continue;
    if (m.role !== Role.Assistant || !m.toolCalls || m.toolCalls.length === 0) return [];
    const answered = new Set<string>();
    for (const r of s.messages.slice(i + 1)) if (r.toolCallId !== undefined) answered.add(r.toolCallId);
    return m.toolCalls.filter((c) => !answered.has(c.id));
  }
  return [];
}

/**
 * Fingerprint a conversation prefix, so the model node can tell whether the
 * messages below the {@link State.inputGuarded} mark are still the ones it
 * vetted. Returns `""` when the messages cannot be encoded, which makes the
 * mark trusted as is.
 */
function messagesDigest(msgs: Message[]): string {
  try {
    return createHash("sha256").update(JSON.stringify(msgs)).digest("hex");
  } catch {
    return "";
  }
}

/**
 * Raised by {@link run} when the loop hit the iteration cap while tool calls
 * were still pending or a paused turn was unfinished, so callers don't mistake
 * a truncated run for a completed empty answer. Any best-effort partial text the model produced is carried on
 * {@link MaxIterationsError.finalText}.
 */
export class MaxIterationsError extends Error {
  override name = "MaxIterationsError";
  readonly finalText: string;
  constructor(finalText: string) {
    super("agent: stopped at MaxIterations before the turn finished");
    this.finalText = finalText;
  }
}

/**
 * Raised by {@link run} when the loop stopped because the run had used
 * {@link Config.tokenBudget} tokens. The last text the model produced is on
 * {@link TokenBudgetError.finalText}.
 */
export class TokenBudgetError extends Error {
  override name = "TokenBudgetError";
  readonly finalText: string;
  constructor(finalText: string) {
    super("agent: stopped at tokenBudget");
    this.finalText = finalText;
  }
}

/**
 * Raised by {@link run} when the loop stopped because the model called one of
 * {@link Config.clientTools}, which the caller must run. The calls are on
 * {@link ClientToolCallsError.calls}.
 */
export class ClientToolCallsError extends Error {
  override name = "ClientToolCallsError";
  readonly finalText: string;
  readonly calls: ToolCall[];
  constructor(finalText: string, calls: ToolCall[]) {
    super("agent: stopped with client tool calls to run");
    this.finalText = finalText;
    this.calls = calls;
  }
}

/**
 * Thrown when a run resumed past an approval pause without a decision in
 * {@link State.approvals} for every tool call that needs one. The graph runtime
 * reports it wrapped in a `NodeError`, where it is reachable on `cause`.
 */
export class ApprovalPendingError extends Error {
  override name = "ApprovalPendingError";
  constructor(detail?: string) {
    super(detail ? `agent: tool calls are waiting for approval: ${detail}` : "agent: tool calls are waiting for approval");
  }
}

/** Configuration for a ReAct agent built by {@link newReAct} or {@link run}. */
export interface Config {
  /** Required. The provider that generates each model turn. */
  provider: Provider;
  /** Optional; when set, its toolDefs are attached and the model may call tools. */
  tools?: Registry;
  /** Required model ID. */
  model: string;
  /** Bounds model<->tools cycles. Default 10. */
  maxIterations?: number;
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  stopSequences?: string[];
  /**
   * When true, the first model turn after each user message must invoke a
   * tool (ToolChoice required); once a tool result follows that message, the
   * choice is "auto" and the model can answer. Some models reject a forced
   * tool choice and get "auto" instead (see the provider's docs); there the
   * tool call is not guaranteed.
   */
  forceToolUse?: boolean;
  /**
   * Validate each user message before it first reaches the model: the seed
   * conversation on the first turn, plus any user messages appended before a
   * later re-invocation with a carried-over {@link State}. They run in order;
   * the first veto fails the run with a `BlockError` (see
   * `@galdor/core/guardrail`). Optional.
   */
  inputGuards?: InputGuard[];
  /**
   * Validate every assistant message the model produces before it is recorded
   * or returned. They run in order; the first veto fails the run with a
   * `BlockError`. Optional.
   */
  outputGuards?: OutputGuard[];
  /**
   * May shorten the conversation before each model call, for example
   * `summarize` or `window` from `@galdor/core/compact`. The shortened
   * conversation replaces {@link State.messages}. Optional.
   */
  compact?: Compactor;
  /**
   * When > 0, stops the loop before a model call once the total of
   * {@link State.usage} has reached it. A single call can overshoot the
   * budget; it bounds when the loop stops, not what one call spends.
   * {@link run} throws {@link TokenBudgetError}.
   */
  tokenBudget?: number;
  /**
   * Picks the tool calls a person must approve before they run. Calls it
   * returns false for run as usual. Requires {@link Config.tools}.
   *
   * With {@link Config.approve} set, it is asked for each such call and the
   * run carries on. Without it, the run pauses before running tools and throws
   * the graph's `InterruptedError`, whose `state` holds the paused
   * {@link State}. Read the calls with {@link pendingToolCalls}, record a
   * decision for each in {@link State.approvals}, and continue: with a
   * checkpointer, through `resume` with `overrideState`; without one, by
   * invoking again with the paused state. The pending calls then run without
   * another model call.
   */
  needsApproval?: (call: ToolCall) => boolean;
  /**
   * Decides on a tool call that {@link Config.needsApproval} selected, while
   * the run waits. Use it when a person can answer right away, as in a
   * terminal prompt. With `needsApproval` unset, every call is asked about.
   * Throwing fails the run. Requires {@link Config.tools}.
   */
  approve?: (call: ToolCall, ctx: RunContext) => Approval | Promise<Approval>;
  /**
   * Tools the model may call that the caller runs itself, such as tools that
   * live in a user interface. They are offered to the model next to
   * {@link Config.tools}. When the model calls one, the loop runs any of its
   * other calls from `tools` and stops; the calls left are
   * {@link pendingToolCalls}. Append a tool-result message for each and invoke
   * again to continue. Names must not repeat a name in `tools`.
   */
  clientTools?: ToolDef[];
  /**
   * Tools the provider runs itself, such as web search, declared on every
   * model call ({@link Request.providerTools}). The loop does not execute
   * them: their calls and results stay in the assistant messages. When the
   * provider pauses a long turn ({@link StopReason.PauseTurn}), the loop sends
   * the conversation back so the model continues; each continuation counts
   * toward {@link Config.maxIterations} and {@link Config.tokenBudget}. The
   * provider must advertise `providerTools` in its capabilities, or each call
   * fails with an `UnsupportedError`. Optional.
   */
  providerTools?: ProviderTool[];
  /**
   * When set, each model call streams if the provider supports it, and every
   * stream event is passed here as it arrives. The reply is assembled from
   * the events afterwards, so output guards vet it only after its text has
   * been passed on. With a provider that does not stream, it is not called.
   */
  onStream?: (event: Event) => void;
}

function validateConfig(cfg: Config): void {
  if (!cfg.provider) throw new Error("agent: Config.provider is required");
  if (!cfg.model) throw new Error("agent: Config.model is required");
  const caps = cfg.provider.capabilities();
  if (cfg.tools && !caps.toolCalling) {
    throw new Error(`agent: provider ${cfg.provider.name()} does not support tool calling but Config.tools is set`);
  }
  if (cfg.forceToolUse && !cfg.tools) {
    throw new Error("agent: Config.forceToolUse=true requires Config.tools to be set");
  }
  if ((cfg.needsApproval || cfg.approve) && !cfg.tools) {
    throw new Error("agent: Config.needsApproval and Config.approve require Config.tools to be set");
  }
  if (cfg.tokenBudget !== undefined && cfg.tokenBudget < 0) {
    throw new Error(`agent: Config.tokenBudget must be >= 0 (got ${cfg.tokenBudget})`);
  }
  if (cfg.maxIterations !== undefined && cfg.maxIterations < 0) {
    throw new Error(`agent: Config.maxIterations must be >= 0 (got ${cfg.maxIterations}); use 0 for the default`);
  }
}

/**
 * Compile a ReAct agent into a `Runnable<State>`.
 *
 * @param cfg - Provider, model and loop settings; see {@link Config}.
 * @returns A runnable that drives the reason-and-act loop and can be invoked,
 * streamed, checkpointed or resumed like any other graph.
 * @throws Error when the configuration is invalid — for example a missing
 * provider or model, tools supplied to a provider that cannot call tools, or a
 * negative `maxIterations`.
 * @example
 * ```ts
 * const agent = newReAct({ provider, tools, model: "m" });
 * const final = await agent.invoke(seedState("add 2 and 3"));
 * console.log(final.finalText);
 * ```
 */
export function newReAct(cfg: Config): Runnable<State> {
  validateConfig(cfg);

  const maxIter = cfg.maxIterations && cfg.maxIterations > 0 ? cfg.maxIterations : 10;
  const toolDefs = cfg.tools ? cfg.tools.toolDefs() : [];

  const client = new Set<string>();
  for (const d of cfg.clientTools ?? []) {
    if (!d.name) throw new Error("agent: Config.clientTools has a tool without a name");
    if (client.has(d.name)) throw new Error(`agent: Config.clientTools names ${JSON.stringify(d.name)} twice`);
    if (cfg.tools?.get(d.name)) throw new Error(`agent: ${JSON.stringify(d.name)} is in both Config.tools and Config.clientTools`);
    client.add(d.name);
    toolDefs.push(d);
  }
  // The pending calls the tools node runs: every unanswered call but the
  // client tools' ones, which are left to the caller.
  const serverCalls = (s: State): ToolCall[] => pendingToolCalls(s).filter((c) => !client.has(c.name));
  const streaming = cfg.onStream !== undefined && cfg.provider.capabilities().streaming;

  const needsApproval: ((call: ToolCall) => boolean) | undefined = cfg.needsApproval ?? (cfg.approve ? () => true : undefined);
  // Whether a pending call needs a decision that only a paused run can collect.
  const awaitingDecision = (s: State): boolean => {
    if (!needsApproval || cfg.approve) return false;
    return serverCalls(s).some((c) => s.approvals?.[c.id] === undefined && needsApproval(c));
  };

  const modelNode: NodeFunc<State> = async (s, ctx) => {
    // Vet every user message appended since the inputGuarded mark: the seed
    // conversation on the first turn, and any user turns the caller added
    // before re-invoking with a carried-over state. Tool results and assistant
    // turns are not input, so mid-run turns add nothing to check.
    // A history rewritten since the last check (trimmed, reordered) no longer
    // matches the digest, and then every user message present is vetted.
    const guarded: Pick<State, "inputGuarded" | "inputGuardedDigest"> = { inputGuarded: s.messages.length };
    if (cfg.inputGuards && cfg.inputGuards.length > 0) {
      let from = Math.max(0, Math.min(s.inputGuarded ?? 0, s.messages.length));
      if (s.inputGuardedDigest && s.inputGuardedDigest !== messagesDigest(s.messages.slice(0, from))) from = 0;
      for (const m of s.messages.slice(from)) {
        if (m.role === Role.User) await checkInput(cfg.inputGuards, m, ctx);
      }
      guarded.inputGuardedDigest = messagesDigest(s.messages);
    }

    // A state that ends with tool calls not yet answered (a run continued
    // after an approval pause, or waiting on client tools) does not ask the
    // model again: the router runs the calls or stops.
    if (pendingToolCalls(s).length > 0) return { ...s, ...guarded };
    const stoppedAtBudget = (cfg.tokenBudget ?? 0) > 0 && usageTotal(s.usage ?? emptyUsage()) >= (cfg.tokenBudget ?? 0);
    if (stoppedAtBudget) return { ...s, ...guarded, stoppedAtBudget: true };

    let history = s.messages;
    let compactions = s.compactions ?? 0;
    if (cfg.compact) {
      let shortened: Message[];
      try {
        shortened = await cfg.compact.compact(history, ctx);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(`agent: compact: ${detail}`, { cause: err });
      }
      if (shortened !== history && messagesDigest(shortened) !== messagesDigest(history)) {
        history = shortened;
        compactions++;
        // The compacted history holds only messages already vetted (and text
        // the runtime wrote), so it becomes the new guarded prefix.
        guarded.inputGuarded = history.length;
        if (cfg.inputGuards && cfg.inputGuards.length > 0) guarded.inputGuardedDigest = messagesDigest(history);
      }
    }

    // A provider running provider tools may pause a long turn
    // (StopReason.PauseTurn); it continues when it gets the conversation back
    // with the paused reply appended. Each continuation is one more model call
    // and counts as an iteration. pausedText keeps the text of the paused
    // replies, so finalText holds the whole turn's answer.
    let pausedText = "";
    let next: State = { ...s, ...guarded, messages: history, stoppedAtBudget: false };
    if (cfg.compact) next.compactions = compactions;
    for (;;) {
      const req: Request = { model: cfg.model, messages: next.messages };
      if (toolDefs.length > 0) req.tools = toolDefs;
      if (cfg.providerTools !== undefined && cfg.providerTools.length > 0) req.providerTools = cfg.providerTools;
      if (cfg.temperature !== undefined) req.temperature = cfg.temperature;
      if (cfg.topP !== undefined) req.topP = cfg.topP;
      if (cfg.maxTokens !== undefined) req.maxTokens = cfg.maxTokens;
      if (cfg.stopSequences !== undefined) req.stopSequences = cfg.stopSequences;
      if (cfg.forceToolUse && toolDefs.length > 0 && !toolsRanSinceUser(next.messages)) req.toolChoice = "required";
      else if (toolDefs.length > 0) req.toolChoice = "auto";

      const resp =
        streaming && cfg.onStream ? await streamCall(cfg.provider, req, cfg.onStream, ctx) : await cfg.provider.generate(req, ctx);
      await checkOutput(cfg.outputGuards, resp.message, ctx);
      next = {
        ...next,
        messages: [...next.messages, resp.message],
        iterations: next.iterations + 1,
        usage: usageAdd(next.usage ?? emptyUsage(), resp.usage),
      };

      const calls = resp.message.toolCalls ?? [];
      if (resp.stopReason === StopReason.PauseTurn && calls.length === 0) {
        pausedText += messageText(resp.message);
        if ((cfg.tokenBudget ?? 0) > 0 && usageTotal(next.usage ?? emptyUsage()) >= (cfg.tokenBudget ?? 0)) {
          return { ...next, stoppedAtBudget: true, finalText: pausedText };
        }
        if (next.iterations >= maxIter) {
          return { ...next, stoppedAtIterationCap: true, finalText: pausedText };
        }
        continue;
      }
      if (calls.length === 0) {
        next.finalText = pausedText + messageText(resp.message);
      } else if (next.iterations >= maxIter && serverCalls(next).length > 0) {
        // Cap reached with tool calls pending: the router ends this cycle
        // without executing the tools. Flag the truncation and surface any text
        // produced.
        next.stoppedAtIterationCap = true;
        next.finalText = pausedText + messageText(resp.message);
      }
      return next;
    }
  };

  const toolsNode: NodeFunc<State> = async (s, ctx) => {
    if (!cfg.tools) throw new Error("agent: tools node reached but Config.tools is nil");
    if (s.messages.length === 0) throw new Error("agent: tools node reached with empty messages");
    const calls = serverCalls(s);
    if (calls.length === 0) throw new Error("agent: tools node reached without pending tool calls");
    if (!needsApproval) {
      const results = await executeCalls(cfg.tools, calls, ctx);
      return { ...s, messages: [...s.messages, ...asToolResultMessages(results)] };
    }
    // Run the approved calls together; answer denied ones in place.
    const results: Result[] = new Array(calls.length);
    const toRun: ToolCall[] = [];
    const at: number[] = [];
    let approvals = s.approvals;
    for (const [i, c] of calls.entries()) {
      if (!needsApproval(c)) {
        toRun.push(c);
        at.push(i);
        continue;
      }
      let d = approvals?.[c.id];
      if (d === undefined) {
        if (!cfg.approve) throw new ApprovalPendingError(`${c.name} (${c.id})`);
        try {
          d = await cfg.approve(c, ctx);
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          throw new Error(`agent: approve ${c.name}: ${detail}`, { cause: err });
        }
        approvals = { ...approvals, [c.id]: d };
      }
      if (d.approved) {
        toRun.push(c);
        at.push(i);
        continue;
      }
      let msg = "a person denied this tool call; it did not run";
      if (d.reason) msg += `: ${d.reason}`;
      results[i] = { id: c.id, name: c.name, error: new Error(msg) };
    }
    const ran = await executeCalls(cfg.tools, toRun, ctx);
    ran.forEach((r, j) => {
      results[at[j]!] = r;
    });
    const out: State = { ...s, messages: [...s.messages, ...asToolResultMessages(results)] };
    if (approvals !== undefined) out.approvals = approvals;
    return out;
  };

  // Sits behind an interrupt. A run reaches it only after a resume, which must
  // have brought a decision for every call.
  const approveNode: NodeFunc<State> = (s) => {
    if (awaitingDecision(s)) throw new ApprovalPendingError();
    return s;
  };

  // Terminate when the model produced no tool calls, or only client tool calls
  // left for the caller, or when the iteration cap is reached. Otherwise
  // dispatch, through the approval gate when a decision is missing.
  const router: Router<State> = (s) => {
    if (s.iterations >= maxIter) return END;
    if (serverCalls(s).length > 0) return awaitingDecision(s) ? "approve" : "tools";
    return END;
  };

  let g = new Graph<State>().addNode("model", modelNode).addEdge(START, "model").addConditionalEdge("model", router);
  if (cfg.tools) {
    g = g.addNode("tools", toolsNode).addEdge("tools", "model");
    if (needsApproval && !cfg.approve) {
      g = g.addNode("approve", approveNode).addEdge("approve", "tools").interruptBefore("approve");
    }
  }

  const r = g.compile();
  // Each model<->tools cycle is two hops, plus the terminal hop; 3x headroom so
  // the runtime step ceiling never fires before the soft cap in the router.
  r.maxSteps = maxIter * 3 + 4;
  return r;
}

/**
 * Build a fresh {@link State} from the user input and any system prompts.
 *
 * @param input - The user message that starts the conversation.
 * @param system - Zero or more system prompts prepended in order; empty
 * strings are skipped.
 * @returns A seed state with the messages assembled and counters reset.
 */
export function seedState(input: string, system: string[] = []): State {
  const messages: Message[] = [];
  for (const s of system) if (s !== "") messages.push(systemMessage(s));
  messages.push(userMessage(input));
  return { messages, finalText: "", iterations: 0, stoppedAtIterationCap: false };
}

/**
 * One-shot convenience wrapper around {@link newReAct}: build a fresh runnable,
 * invoke it with the input and return the final assistant text.
 *
 * @param cfg - Provider, model and loop settings; see {@link Config}.
 * @param input - The user request to answer.
 * @param opts - Optional system prompts, an `AbortSignal` to cancel the run,
 * and `ctx`, a parent {@link RunContext} whose signal, run id and values the
 * nested run inherits (an explicit `signal` takes precedence).
 * @returns The assistant's final text answer.
 * @throws MaxIterationsError when the loop was truncated at the iteration cap
 * with tool calls still pending or a paused turn unfinished; the partial text
 * is on its `finalText` field.
 * @throws TokenBudgetError when the loop stopped at {@link Config.tokenBudget}.
 * @throws ClientToolCallsError when the loop stopped with
 * {@link Config.clientTools} calls for the caller to run.
 * @throws Error for any invalid configuration surfaced by {@link newReAct}.
 *
 * For multi-turn chat, mid-run pauses, streaming or checkpointing, build the
 * runnable directly via {@link newReAct} and drive it like any other graph.
 * @example
 * ```ts
 * const answer = await run({ provider, model: "m" }, "capital of Ecuador?");
 * ```
 */
export async function run(
  cfg: Config,
  input: string,
  opts: { system?: string[]; signal?: AbortSignal; ctx?: RunContext } = {},
): Promise<string> {
  const r = newReAct(cfg);
  // A caller's context (a node driving this loop) carries its run id and
  // values into every model call and guard of the nested run.
  const signal = opts.signal ?? opts.ctx?.signal;
  const final = await r.invoke(seedState(input, opts.system), {
    ...(signal ? { signal } : {}),
    ...(opts.ctx?.runId ? { runId: opts.ctx.runId } : {}),
    ...(opts.ctx?.values ? { values: opts.ctx.values } : {}),
  });
  if (final.stoppedAtIterationCap) throw new MaxIterationsError(final.finalText);
  if (final.stoppedAtBudget) throw new TokenBudgetError(final.finalText);
  const pending = pendingToolCalls(final);
  if (pending.length > 0) throw new ClientToolCallsError(final.finalText, pending);
  return final.finalText;
}

const emptyUsage = (): Usage => ({ inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 });

/** Run one model call as a stream, passing each event on, and assemble the reply. */
async function streamCall(provider: Provider, req: Request, onEvent: (ev: Event) => void, ctx: RunContext): Promise<Response> {
  async function* tee(): AsyncIterable<Event> {
    for await (const ev of provider.stream(req, ctx)) {
      onEvent(ev);
      yield ev;
    }
  }
  return collectStream(tee());
}

/** Whether a tool result follows the last user message of `msgs`. */
function toolsRanSinceUser(msgs: readonly Message[]): boolean {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const role = msgs[i]!.role;
    if (role === Role.Tool) return true;
    if (role === Role.User) return false;
  }
  return false;
}

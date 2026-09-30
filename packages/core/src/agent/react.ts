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
import { END, Graph, type NodeFunc, type Router, type Runnable, START } from "../graph/index.ts";
import { checkInput, checkOutput, type InputGuard, type OutputGuard } from "../guardrail/index.ts";
import type { Provider, Request } from "../provider/index.ts";
import type { RunContext } from "../runtime/context.ts";
import { type Message, messageText, Role, systemMessage, userMessage } from "../schema/index.ts";
import { asToolResultMessages, executeCalls, type Registry } from "../tool/index.ts";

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
  /** Set when the loop stopped at the iteration cap with tool calls pending. */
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
 * were still pending, so callers don't mistake a truncated run for a completed
 * empty answer. Any best-effort partial text the model produced is carried on
 * {@link MaxIterationsError.finalText}.
 */
export class MaxIterationsError extends Error {
  override name = "MaxIterationsError";
  readonly finalText: string;
  constructor(finalText: string) {
    super("agent: stopped at MaxIterations with tool calls still pending");
    this.finalText = finalText;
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
  /** When true, the first model turn must invoke a tool (ToolChoice required). */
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

    const req: Request = { model: cfg.model, messages: s.messages };
    if (toolDefs.length > 0) req.tools = toolDefs;
    if (cfg.temperature !== undefined) req.temperature = cfg.temperature;
    if (cfg.topP !== undefined) req.topP = cfg.topP;
    if (cfg.maxTokens !== undefined) req.maxTokens = cfg.maxTokens;
    if (cfg.stopSequences !== undefined) req.stopSequences = cfg.stopSequences;
    if (cfg.forceToolUse && toolDefs.length > 0) req.toolChoice = "required";
    else if (toolDefs.length > 0) req.toolChoice = "auto";

    const resp = await cfg.provider.generate(req, ctx);
    await checkOutput(cfg.outputGuards, resp.message, ctx);
    const messages = [...s.messages, resp.message];
    const iterations = s.iterations + 1;

    const calls = resp.message.toolCalls ?? [];
    if (calls.length === 0) {
      return { ...s, messages, iterations, ...guarded, finalText: messageText(resp.message) };
    }
    if (iterations >= maxIter) {
      // Cap reached with tool calls pending: the router ends this cycle without
      // executing the tools. Flag the truncation and surface any text produced.
      return {
        ...s,
        messages,
        iterations,
        ...guarded,
        stoppedAtIterationCap: true,
        finalText: messageText(resp.message),
      };
    }
    return { ...s, messages, iterations, ...guarded };
  };

  const toolsNode: NodeFunc<State> = async (s, ctx) => {
    if (!cfg.tools) throw new Error("agent: tools node reached but Config.tools is nil");
    const last = s.messages.at(-1);
    if (!last) throw new Error("agent: tools node reached with empty messages");
    if (last.role !== Role.Assistant || !last.toolCalls || last.toolCalls.length === 0) {
      throw new Error("agent: tools node reached without pending tool calls");
    }
    const results = await executeCalls(cfg.tools, last.toolCalls, ctx);
    return { ...s, messages: [...s.messages, ...asToolResultMessages(results)] };
  };

  const router: Router<State> = (s) => {
    if (s.iterations >= maxIter) return END;
    const last = s.messages.at(-1);
    if (last && last.role === Role.Assistant && last.toolCalls && last.toolCalls.length > 0) {
      return "tools";
    }
    return END;
  };

  let g = new Graph<State>().addNode("model", modelNode).addEdge(START, "model").addConditionalEdge("model", router);
  if (cfg.tools) {
    g = g.addNode("tools", toolsNode).addEdge("tools", "model");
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
 * with tool calls still pending; the partial text is on its `finalText` field.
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
  return final.finalText;
}

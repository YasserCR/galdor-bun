/**
 * core/guardrail/guardrail — the guard contracts, the guard kinds, the block and
 * evaluation-failure errors, the ordered guard runners and the function
 * adapters for deterministic guards.
 */

import { GaldorError } from "../provider/index.ts";
import type { RunContext } from "../runtime/context.ts";
import type { Message } from "../schema/index.ts";

// ── Kinds ────────────────────────────────────────────────────────────────────

/**
 * How a guard evaluates a message. Descriptive metadata — the runtime never
 * branches on it — surfaced on {@link BlockError} so traces can tag a block and
 * account for the extra model call an LLM-backed guard makes.
 *
 * Acts as both a value namespace (`Kind.LLM`) and, via the companion type
 * below, the union of its string values.
 */
export const Kind = {
  /** Pure code (regex, denylist, schema check); makes no model call. The
   * assumed kind for guards that do not self-describe. */
  Deterministic: "deterministic",
  /** Makes its own model call to judge the message (LLM-as-judge). */
  LLM: "llm",
} as const;
/** Union of the guard-kind string values: `"deterministic" | "llm"`. */
export type Kind = (typeof Kind)[keyof typeof Kind];

// ── Contracts ────────────────────────────────────────────────────────────────

/** The shared identity of input and output guards: a stable name used in errors and traces. */
export interface Guard {
  /** Stable identifier of this guard. */
  name(): string;
}

/**
 * Validates a message before it reaches the model. Throwing from
 * {@link InputGuard.checkInput | checkInput} vetoes the message and fails the
 * run; returning normally lets it through.
 */
export interface InputGuard extends Guard {
  checkInput(msg: Message, ctx?: RunContext): void | Promise<void>;
}

/**
 * Validates a message the model produced before it is recorded or returned.
 * Throwing from {@link OutputGuard.checkOutput | checkOutput} vetoes the
 * message and fails the run; returning normally lets it through.
 */
export interface OutputGuard extends Guard {
  checkOutput(msg: Message, ctx?: RunContext): void | Promise<void>;
}

/**
 * Optional interface a guard may implement to self-describe how it evaluates.
 * Guards that do not implement it are assumed {@link Kind.Deterministic}.
 */
export interface Kinded {
  kind(): Kind;
}

/**
 * Report how `g` evaluates messages.
 *
 * @param g - Any guard.
 * @returns The guard's self-described {@link Kind}, or `"deterministic"` when it
 * does not implement {@link Kinded}.
 */
export function kindOf(g: Guard): Kind {
  const k = (g as Partial<Kinded>).kind;
  return typeof k === "function" ? k.call(g) : Kind.Deterministic;
}

// ── Errors ───────────────────────────────────────────────────────────────────

const errMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Thrown when a guard vetoes a message. Carries the guard's name, its
 * {@link Kind}, and whatever the guard threw on `cause`.
 *
 * @example
 * ```ts
 * try {
 *   await checkInput(guards, userMessage(text));
 * } catch (e) {
 *   if (e instanceof BlockError) console.log(e.guard, e.kind, e.cause);
 * }
 * ```
 */
export class BlockError extends GaldorError {
  override name = "BlockError";
  /** Name of the guard that blocked the message. */
  readonly guard: string;
  /** How the blocking guard evaluates. */
  readonly kind: Kind;

  /**
   * @param guard - The blocking guard's name.
   * @param kind - The blocking guard's {@link Kind}.
   * @param cause - What the guard threw, when anything.
   */
  constructor(guard: string, kind: Kind, cause?: unknown) {
    super(
      cause === undefined ? `guardrail: ${guard} blocked` : `guardrail: ${guard}: ${errMessage(cause)}`,
      cause === undefined ? undefined : { cause },
    );
    this.guard = guard;
    this.kind = kind;
  }
}

/**
 * Thrown by a guard that could not evaluate the message at all — for example
 * an LLM judge whose provider call failed, or one that is misconfigured. The
 * run still fails (the content stays unvetted, so stopping is the safe
 * outcome), but this is deliberately not a {@link BlockError}: an outage is not
 * a policy verdict, and metrics that count blocks must be able to tell the two
 * apart.
 *
 * Custom guards throw it to signal the same thing.
 */
export class GuardEvalError extends GaldorError {
  override name = "GuardEvalError";
  /** Name of the guard that failed to evaluate, once the guard runner has tagged it. */
  readonly guard?: string;

  /**
   * @param message - Defaults to `"guard evaluation failed"`.
   * @param opts - The guard's name and the underlying failure, when known.
   */
  constructor(message = "guard evaluation failed", opts: { guard?: string; cause?: unknown } = {}) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    if (opts.guard !== undefined) this.guard = opts.guard;
  }
}

/** Walk `err`'s `cause` chain and return the first link that is an instance of `ctor`. */
function findInChain<T>(err: unknown, ctor: abstract new (...args: never[]) => T): T | undefined {
  let cur: unknown = err;
  for (let depth = 0; cur !== null && cur !== undefined && depth < 32; depth++) {
    if (cur instanceof ctor) return cur;
    cur = (cur as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * Find the {@link BlockError} in `err`'s `cause` chain. Agent runs deliver a
 * block wrapped in the graph's `NodeError`, so check with this rather than a
 * bare `instanceof`.
 *
 * @param err - Anything caught from a guarded run.
 * @returns The nearest {@link BlockError}, or `undefined` when there is none.
 */
export function findBlockError(err: unknown): BlockError | undefined {
  return findInChain(err, BlockError);
}

/**
 * Report whether `err` — or anything in its `cause` chain — is a guard block.
 *
 * @param err - Anything caught from a guarded run.
 * @returns `true` when a {@link BlockError} is in the chain.
 */
export function isBlocked(err: unknown): boolean {
  return findBlockError(err) !== undefined;
}

/**
 * Report whether `err` — or anything in its `cause` chain — is a guard that
 * failed to evaluate ({@link GuardEvalError}) rather than a policy block.
 *
 * @param err - Anything caught from a guarded run.
 * @returns `true` when a {@link GuardEvalError} is in the chain.
 */
export function isEvalFailed(err: unknown): boolean {
  return findInChain(err, GuardEvalError) !== undefined;
}

// ── Runners ──────────────────────────────────────────────────────────────────

/**
 * Attach the guard's identity to what it threw: a policy veto becomes a
 * {@link BlockError}; an evaluation failure keeps its {@link GuardEvalError}
 * identity instead of masquerading as a block.
 */
function wrapGuardError(g: Guard, err: unknown): Error {
  if (isEvalFailed(err)) {
    return new GuardEvalError(`guardrail: ${g.name()}: ${errMessage(err)}`, { guard: g.name(), cause: err });
  }
  return new BlockError(g.name(), kindOf(g), err);
}

/**
 * Run every input guard in order against `msg`.
 *
 * Nullish entries are skipped; an empty or missing list is a no-op.
 *
 * @param guards - The guards to run, in order.
 * @param msg - The message to vet.
 * @param ctx - Optional run context, passed to every guard.
 * @throws {@link BlockError} for the first guard that vetoes the message.
 * @throws {@link GuardEvalError} when a guard could not evaluate the message.
 */
export async function checkInput(
  guards: readonly (InputGuard | null | undefined)[] | undefined,
  msg: Message,
  ctx?: RunContext,
): Promise<void> {
  for (const g of guards ?? []) {
    if (g == null) continue;
    try {
      await g.checkInput(msg, ctx);
    } catch (e) {
      throw wrapGuardError(g, e);
    }
  }
}

/**
 * Run every output guard in order against `msg`.
 *
 * Nullish entries are skipped; an empty or missing list is a no-op.
 *
 * @param guards - The guards to run, in order.
 * @param msg - The message to vet.
 * @param ctx - Optional run context, passed to every guard.
 * @throws {@link BlockError} for the first guard that vetoes the message.
 * @throws {@link GuardEvalError} when a guard could not evaluate the message.
 */
export async function checkOutput(
  guards: readonly (OutputGuard | null | undefined)[] | undefined,
  msg: Message,
  ctx?: RunContext,
): Promise<void> {
  for (const g of guards ?? []) {
    if (g == null) continue;
    try {
      await g.checkOutput(msg, ctx);
    } catch (e) {
      throw wrapGuardError(g, e);
    }
  }
}

// ── Function adapters ────────────────────────────────────────────────────────

/** A guard check: throw to veto the message, return to let it through. */
export type GuardCheck = (msg: Message, ctx?: RunContext) => void | Promise<void>;

/** Arguments for {@link defineInputGuard} and {@link defineOutputGuard}. */
export interface GuardSpec {
  /** The guard's name, reported by `name()` and on {@link BlockError.guard}. */
  name: string;
  /** The check to run. */
  check: GuardCheck;
}

/**
 * Build a deterministic {@link InputGuard} from a plain function.
 *
 * @param spec - The guard's name and check.
 * @returns An input guard that runs `spec.check`.
 * @example
 * ```ts
 * const noPII = defineInputGuard({
 *   name: "no-pii",
 *   check: (m) => {
 *     if (/\b(?:\d[ -]?){13,16}\b/.test(messageText(m))) throw new Error("credit-card number detected");
 *   },
 * });
 * ```
 */
export function defineInputGuard(spec: GuardSpec): InputGuard {
  return { name: () => spec.name, checkInput: (msg, ctx) => spec.check(msg, ctx) };
}

/**
 * Build a deterministic {@link OutputGuard} from a plain function.
 *
 * @param spec - The guard's name and check.
 * @returns An output guard that runs `spec.check`.
 * @example
 * ```ts
 * const noRefusal = defineOutputGuard({
 *   name: "no-refusal",
 *   check: (m) => {
 *     if (messageText(m).startsWith("I'm sorry")) throw new Error("model refused");
 *   },
 * });
 * ```
 */
export function defineOutputGuard(spec: GuardSpec): OutputGuard {
  return { name: () => spec.name, checkOutput: (msg, ctx) => spec.check(msg, ctx) };
}

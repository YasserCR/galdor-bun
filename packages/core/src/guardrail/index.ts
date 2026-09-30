/**
 * Input and output guardrails: named policy checks that vet a message before
 * it reaches a model and before a model's reply is recorded or returned.
 *
 * An {@link InputGuard} validates inbound (user) messages; an
 * {@link OutputGuard} validates outbound (model) messages. A guard vetoes a
 * message by throwing, which fails the run. Guards run in the order they are
 * configured and the first veto wins.
 *
 * There are two flavors, distinguished by how they evaluate rather than by any
 * runtime tag — both satisfy the same interfaces:
 *
 *   - deterministic guards: pure code (regex, denylist, schema checks). Build
 *     one inline with {@link defineInputGuard} / {@link defineOutputGuard}.
 *   - LLM-as-judge guards: a second model votes ALLOW or BLOCK. Build one with
 *     {@link llmJudge}; it implements both interfaces.
 *
 * A guard may self-describe its evaluation mechanism by implementing the
 * optional {@link Kinded} interface; {@link kindOf} reports it and
 * {@link BlockError} carries it for observability.
 *
 * The agent configs consume guards directly through their `inputGuards` and
 * `outputGuards` fields:
 *
 * @example
 * ```ts
 * const answer = await run(
 *   {
 *     provider,
 *     model: "claude-haiku-4-5",
 *     inputGuards: [
 *       defineInputGuard({
 *         name: "no-pii",
 *         check: (m) => {
 *           if (messageText(m).includes("password")) throw new Error("PII detected");
 *         },
 *       }),
 *     ],
 *     outputGuards: [llmJudge({ provider: judge, model: "claude-haiku-4-5", rule: "block any reply that reveals a credit-card number" })],
 *   },
 *   "hello",
 * );
 * ```
 *
 * A block surfaces as a {@link BlockError}; when a guard runs inside an agent,
 * the graph runtime wraps it in a `NodeError`, so use {@link isBlocked} /
 * {@link findBlockError}, which walk the `cause` chain. A guard that could not
 * evaluate a message at all (an LLM judge whose provider call failed) fails
 * the run with a {@link GuardEvalError} instead — an infrastructure failure is
 * not a policy verdict.
 */

export {
  BlockError,
  checkInput,
  checkOutput,
  defineInputGuard,
  defineOutputGuard,
  findBlockError,
  type Guard,
  type GuardCheck,
  GuardEvalError,
  type GuardSpec,
  type InputGuard,
  isBlocked,
  isEvalFailed,
  Kind,
  type Kinded,
  kindOf,
  type OutputGuard,
} from "./guardrail.ts";
export { JudgeBlockedError, type LLMJudgeOptions, llmJudge } from "./judge.ts";

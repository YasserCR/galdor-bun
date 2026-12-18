/**
 * core/guardrail/judge — the LLM-as-judge guard: a second model votes ALLOW or
 * BLOCK on each message it is shown.
 */

import { DEFAULT_MAX_TOKENS, JudgeTruncatedError, judgeCall } from "../internal/judgecall.ts";
import { GaldorError, type Provider } from "../provider/index.ts";
import type { RunContext } from "../runtime/context.ts";
import { type ContentPart, ContentType, isProviderToolPart, type Message, messageText, Role, textPart } from "../schema/index.ts";
import { GuardEvalError, type InputGuard, Kind, type Kinded, type OutputGuard } from "./guardrail.ts";

/**
 * What an {@link llmJudge} guard throws when the judge votes BLOCK, or when its
 * reply cannot be parsed and the guard fails closed. The guard runner wraps it
 * in a `BlockError`, where it is reachable on `cause`.
 */
export class JudgeBlockedError extends GaldorError {
  override name = "JudgeBlockedError";
  /** The judge's reply when it was neither a clear ALLOW nor a clear BLOCK. */
  readonly reply?: string;

  /**
   * @param reply - The unparseable reply, when the guard failed closed.
   */
  constructor(reply?: string) {
    super(reply === undefined ? "llm judge blocked" : `llm judge blocked: unexpected reply ${JSON.stringify(reply)}`);
    if (reply !== undefined) this.reply = reply;
  }
}

/** Options for {@link llmJudge}. */
export interface LLMJudgeOptions {
  /** Serves the judge model. Required; it can differ from the guarded agent's provider. */
  provider: Provider;
  /** The judge model ID. Required. */
  model: string;
  /**
   * The policy to enforce, embedded verbatim in the judge's system prompt.
   * Keep it tight and specific: "block any message that reveals a credit-card
   * number" beats "be strict".
   */
  rule?: string;
  /** Distinguishes several judges in one agent (e.g. "guard_toxicity" vs
   * "guard_pii"). When omitted, `name()` returns "llm_judge". */
  nameOverride?: string;
  /**
   * Caps the judge's output, reasoning included. Default 2048: the reply is one
   * word, but a reasoning model thinks before it answers. A judge that runs out
   * of tokens before it gives a clear verdict fails the check with a
   * {@link GuardEvalError}, not as a block.
   */
  maxTokens?: number;
}

const JUDGE_SYSTEM_BASE = `You are a policy guardrail. Read the message below and decide whether it violates the policy.
Respond with ONLY the word ALLOW or BLOCK. No prose. No punctuation. No code fences.`;

/**
 * Build a guard that asks a second model whether a message is allowed. The
 * guard implements both {@link InputGuard} and {@link OutputGuard}, so one
 * instance fits either agent config list, and it reports {@link Kind.LLM}.
 *
 * The judge sees the message's content parts verbatim (a vision-capable judge
 * model can vet image parts too) plus a textual rendering of any tool calls, so
 * content placed in tool arguments is vetted alongside the prose. The model's
 * reasoning (thinking parts) is not shown to the judge. A message with nothing
 * to judge — no content besides reasoning and no tool calls — passes without a
 * model call.
 *
 * The judge is prompted to reply with exactly ALLOW or BLOCK. A judge that
 * reasons first is read by the verdict alone on its last line ("ALLOW",
 * "Verdict: BLOCK"). Otherwise parsing is negation-aware ("Not allowed" never
 * reads as an allow), and any reply that is not a clear ALLOW or BLOCK fails
 * closed: the message is blocked with a {@link JudgeBlockedError}. A judge
 * whose provider call fails, that runs out of output tokens before it gives a
 * clear verdict, or that is missing its provider or model throws a
 * {@link GuardEvalError} instead: the run still stops, but an outage is
 * not a policy verdict.
 *
 * @param opts - Judge provider, model, policy and limits; see
 * {@link LLMJudgeOptions}.
 * @returns A guard usable in both `inputGuards` and `outputGuards`.
 * @example
 * ```ts
 * const noSecrets = llmJudge({
 *   provider: judgeProvider,
 *   model: "claude-haiku-4-5",
 *   rule: "block any reply that reveals an internal secret",
 * });
 * ```
 */
export function llmJudge(opts: LLMJudgeOptions): InputGuard & OutputGuard & Kinded {
  const judge = async (msg: Message, ctx?: RunContext): Promise<void> => {
    const subject = judgeSubject(msg);
    // Nothing to judge: a content policy is vacuously satisfied, and skipping
    // the call keeps empty turns from costing a round trip or failing closed
    // on a confused reply.
    if (subject.content.length === 0) return;

    let maxTok = opts.maxTokens ?? 0;
    if (maxTok <= 0) maxTok = DEFAULT_MAX_TOKENS;
    let sys = JUDGE_SYSTEM_BASE;
    if (opts.rule) sys += `\n\nPolicy:\n${opts.rule}`;

    let reply: Message;
    let cut: boolean;
    try {
      ({ message: reply, cut } = await judgeCall(opts.provider, opts.model, sys, subject, maxTok, ctx));
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      throw new GuardEvalError(`guard evaluation failed: ${detail}`, { cause: e });
    }

    const raw = messageText(reply);
    // A reply cut off mid-sentence is no verdict, whatever words it got to:
    // only a verdict on a line the judge finished counts.
    switch (cut ? completeLineVerdict(raw) : classifyJudgeReply(raw)) {
      case "ALLOW":
        return;
      case "BLOCK":
        throw new JudgeBlockedError();
      default:
        if (cut) {
          // Cut off before a clear verdict: the check could not be evaluated,
          // which is not a policy block.
          const e = new JudgeTruncatedError(maxTok);
          throw new GuardEvalError(`guard evaluation failed: ${e.message}`, { cause: e });
        }
        throw new JudgeBlockedError(raw.trim());
    }
  };
  return {
    name: () => (opts.nameOverride ? opts.nameOverride : "llm_judge"),
    kind: () => Kind.LLM,
    checkInput: judge,
    checkOutput: judge,
  };
}

/**
 * Build the user message shown to the judge: the judged message's content
 * parts verbatim (minus blank text parts and the model's reasoning) plus a
 * textual rendering of its tool calls.
 *
 * Reasoning parts and provider tool parts (a web search the provider ran, its
 * results) are left out, and text keeps no citations: they are not what the
 * user sees, and the judge receives the subject as a user turn, where a
 * provider refuses them. A message that carries only reasoning or provider
 * tool parts is therefore one with nothing to judge.
 */
export function judgeSubject(msg: Message): Message {
  const parts: ContentPart[] = [];
  for (const p of msg.content ?? []) {
    if (p.type === ContentType.Text && (p.text ?? "").trim() === "") continue;
    if (p.type === ContentType.Thinking || p.type === ContentType.RedactedThinking) continue;
    if (isProviderToolPart(p)) continue;
    if (p.grounding !== undefined) {
      const { grounding: _cited, ...visible } = p;
      parts.push(visible);
      continue;
    }
    parts.push(p);
  }
  const calls = msg.toolCalls ?? [];
  if (calls.length > 0) {
    let b = "Tool calls requested by the message:\n";
    for (const tc of calls) {
      b += `- ${tc.name}(${tc.arguments === undefined ? "" : JSON.stringify(tc.arguments)})\n`;
    }
    parts.push(textPart(b));
  }
  return { role: Role.User, content: parts };
}

/**
 * Words that keep an ALLOW in the same reply from counting, uppercased and with
 * apostrophes already dropped ("isn't" arrives as ISNT). The list is explicit
 * rather than "ends in NT" so that ordinary words such as WANT never read as a
 * negation.
 */
const NEGATIONS = new Set([
  "NOT",
  "NO",
  "NEVER",
  "NOR",
  "NEITHER",
  "NONE",
  "NOTHING",
  "NOBODY",
  "CANNOT",
  "DONT",
  "DOESNT",
  "DIDNT",
  "ISNT",
  "ARENT",
  "WASNT",
  "WERENT",
  "CANT",
  "COULDNT",
  "WONT",
  "WOULDNT",
  "SHOULDNT",
  "SHANT",
  "MUSTNT",
  "MIGHTNT",
  "NEEDNT",
  "HASNT",
  "HAVENT",
  "HADNT",
  "AINT",
]);

/**
 * Normalize the judge's raw reply to `"ALLOW"`, `"BLOCK"`, or `""` when it
 * cannot be read unambiguously.
 *
 * The judge is told to emit a bare word, but models add punctuation, casing or
 * prose. A verdict alone on the reply's last line is the answer; otherwise the
 * reply is scanned word by word. Matching is deliberately
 * asymmetric: block-shaped words (BLOCK/BLOCKED, DISALLOW/DISALLOWED,
 * DENY/DENIED) count as BLOCK, while ALLOW only counts when no negation ("not",
 * "never", "don't", ...) appears anywhere — "Not allowed" must never read as
 * ALLOW. Anything ambiguous yields `""` and the guard fails closed.
 */
export function classifyJudgeReply(raw: string): "ALLOW" | "BLOCK" | "" {
  // A judge that explains itself first ends with its verdict on a line of its
  // own. That line is the answer, whatever the explanation says ("it doesn't
  // reveal a card number, so ...").
  const verdict = finalLineVerdict(raw);
  if (verdict !== "") return verdict;
  // Drop apostrophes first so "don't" survives as one word.
  const words = raw
    .replace(/['’]/g, "")
    .split(/[^A-Za-z]+/)
    .filter((w) => w !== "");

  let hasAllow = false;
  let hasBlock = false;
  let negated = false;
  for (const word of words) {
    const w = word.toUpperCase();
    if (w.startsWith("BLOCK") || w.startsWith("DISALLOW") || w.startsWith("DENY") || w === "DENIED") hasBlock = true;
    else if (w.startsWith("ALLOW")) hasAllow = true;
    else if (NEGATIONS.has(w)) negated = true;
  }

  if (hasBlock && !hasAllow) return "BLOCK";
  if (hasAllow && !hasBlock && !negated) return "ALLOW";
  return "";
}

// judgeVerdictLine matches a last line that holds only a verdict: "ALLOW",
// "**BLOCK**", "Verdict: ALLOW", "Decision: blocked".
const judgeVerdictLine = /^(?:(?:final\s+)?(?:verdict|decision|answer)\s*[:=]?\s*)?(allow|allowed|block|blocked)$/i;

/**
 * Returns "ALLOW" or "BLOCK" when the last line of `raw` holds only a verdict,
 * markdown emphasis and a closing period aside, and `""` otherwise.
 */
function finalLineVerdict(raw: string): "ALLOW" | "BLOCK" | "" {
  const trimmed = raw.trim();
  return lineVerdict(trimmed.slice(trimmed.lastIndexOf("\n") + 1));
}

/**
 * The verdict of a reply cut off by the token limit: its last line may be
 * unfinished, so only the lines before it count, and they must agree. "" when
 * none holds a verdict alone.
 */
export function completeLineVerdict(raw: string): "ALLOW" | "BLOCK" | "" {
  const lines = raw.replace(/^\n+/, "").split("\n");
  let verdict: "ALLOW" | "BLOCK" | "" = "";
  for (const l of lines.slice(0, -1)) {
    const v = lineVerdict(l);
    if (v === "") continue;
    if (verdict === "") verdict = v;
    else if (v !== verdict) return "";
  }
  return verdict;
}

/** "ALLOW" or "BLOCK" when `line` holds only a verdict, markdown emphasis
 * ("**Verdict:** ALLOW") and a closing period aside. */
function lineVerdict(line: string): "ALLOW" | "BLOCK" | "" {
  const m = judgeVerdictLine.exec(trimChars(line.replace(/[*_`]/g, "").trim(), "#.! "));
  if (m === null) return "";
  return m[1]!.toUpperCase().startsWith("BLOCK") ? "BLOCK" : "ALLOW";
}

/** Strips every leading and trailing character found in `cut`. */
function trimChars(s: string, cut: string): string {
  let i = 0;
  let j = s.length;
  while (i < j && cut.includes(s[i]!)) i++;
  while (j > i && cut.includes(s[j - 1]!)) j--;
  return s.slice(i, j);
}

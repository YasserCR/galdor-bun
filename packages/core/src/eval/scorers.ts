/**
 * core/eval — built-in scorers.
 *
 * Factory functions that return a {@link Scorer}: deterministic content checks
 * ({@link exactMatch}, {@link contains}, {@link regex}), an LLM-as-judge scorer
 * ({@link llmJudge}), and adapters ({@link scorerFunc}, {@link named}).
 */

import { DEFAULT_MAX_TOKENS, JudgeTruncatedError, judgeCall } from "../internal/judgecall.ts";
import type { Provider } from "../provider/index.ts";
import { type Message, messageText, userMessage } from "../schema/index.ts";
import { type Case, EvalError, type Score, type Scorer } from "./types.ts";

// ── exactMatch ────────────────────────────────────────────────────────────────

/** Options for {@link exactMatch}. */
export interface ExactMatchOptions {
  /** When false (the default), folds both sides to lowercase before comparing. */
  caseSensitive?: boolean;
}

/**
 * Builds a scorer that passes (value 1.0) when `actual.trim()` equals
 * `case.expected.trim()`, and fails (0.0) otherwise. An empty `expected` never
 * passes. Useful for deterministic tasks (formatting, classification) with a
 * single correct answer.
 *
 * @param opts - Comparison options; see {@link ExactMatchOptions}.
 * @returns A {@link Scorer} named `"exact_match"`.
 */
export function exactMatch(opts: ExactMatchOptions = {}): Scorer {
  const caseSensitive = opts.caseSensitive ?? false;
  return {
    name: () => "exact_match",
    score(c: Case, actual: string): Promise<Score> {
      let a = actual.trim();
      let b = (c.expected ?? "").trim();
      if (!caseSensitive) {
        a = a.toLowerCase();
        b = b.toLowerCase();
      }
      if (b === "") {
        return Promise.resolve({ value: 0, pass: false, explanation: "Case.expected is empty" });
      }
      if (a === b) return Promise.resolve({ value: 1, pass: true, explanation: "" });
      return Promise.resolve({ value: 0, pass: false, explanation: "actual != expected" });
    },
  };
}

// ── contains ──────────────────────────────────────────────────────────────────

/** Options for {@link contains}. */
export interface ContainsOptions {
  /** When false (the default), compares case-insensitively. */
  caseSensitive?: boolean;
}

/**
 * Builds a scorer that passes (value 1.0) when `case.expected` appears as a
 * substring of `actual` (case-insensitive by default). An empty `expected`
 * never passes. The most forgiving content check; good for "did the model
 * mention X?" tasks.
 *
 * @param opts - Comparison options; see {@link ContainsOptions}.
 * @returns A {@link Scorer} named `"contains"`.
 */
export function contains(opts: ContainsOptions = {}): Scorer {
  const caseSensitive = opts.caseSensitive ?? false;
  return {
    name: () => "contains",
    score(c: Case, actual: string): Promise<Score> {
      let a = actual;
      let b = c.expected ?? "";
      if (b === "") {
        return Promise.resolve({ value: 0, pass: false, explanation: "Case.expected is empty" });
      }
      if (!caseSensitive) {
        a = a.toLowerCase();
        b = b.toLowerCase();
      }
      if (a.includes(b)) return Promise.resolve({ value: 1, pass: true, explanation: "" });
      return Promise.resolve({
        value: 0,
        pass: false,
        explanation: `missing substring ${JSON.stringify(c.expected)}`,
      });
    },
  };
}

// ── regex ─────────────────────────────────────────────────────────────────────

/**
 * Builds a scorer that passes (value 1.0) when `actual` matches `pattern`. The
 * pattern is compiled lazily on the first `score` call and memoized, so a single
 * scorer instance is safe to reuse across concurrently evaluated cases.
 *
 * @param pattern - A regular expression source string.
 * @returns A {@link Scorer} named `"regex"`. Its `score` rejects with an
 * {@link EvalError} if `pattern` is not a valid regular expression.
 */
export function regex(pattern: string): Scorer {
  let compiled: RegExp | undefined;
  let compileErr: unknown;
  let compiled_once = false;

  return {
    name: () => "regex",
    score(_c: Case, actual: string): Promise<Score> {
      if (!compiled_once) {
        compiled_once = true;
        try {
          compiled = new RegExp(pattern);
        } catch (e) {
          compileErr = e;
        }
      }
      if (compileErr !== undefined) {
        const msg = compileErr instanceof Error ? compileErr.message : String(compileErr);
        return Promise.reject(new EvalError(`regex: compile ${JSON.stringify(pattern)}: ${msg}`));
      }
      if (compiled!.test(actual)) {
        return Promise.resolve({ value: 1, pass: true, explanation: "" });
      }
      return Promise.resolve({
        value: 0,
        pass: false,
        explanation: `no match for /${pattern}/`,
      });
    },
  };
}

// ── scorerFunc / named ────────────────────────────────────────────────────────

/**
 * Adapts a plain scoring function to the {@link Scorer} interface.
 *
 * @param name - The name the returned scorer reports.
 * @param fn - The scoring callback.
 * @returns A {@link Scorer} that delegates `score` to `fn`.
 */
export function scorerFunc(name: string, fn: (c: Case, actual: string, signal?: AbortSignal) => Promise<Score>): Scorer {
  return {
    name: () => name,
    score: (c, actual, signal) => fn(c, actual, signal),
  };
}

/**
 * Wraps any scorer to report a different `name()`, so two scorers that would
 * otherwise collide (same underlying name) can coexist in one `Config.scorers`.
 *
 * @param name - The replacement name to report.
 * @param inner - The scorer whose `score` is delegated to.
 * @returns A {@link Scorer} that scores like `inner` but reports `name`.
 */
export function named(name: string, inner: Scorer): Scorer {
  return {
    name: () => name,
    score: (c, actual, signal) => inner.score(c, actual, signal),
  };
}

// ── llmJudge ──────────────────────────────────────────────────────────────────

/** Options for {@link llmJudge}. */
export interface LLMJudgeOptions {
  /** Serves the judge LLM. Required. */
  provider: Provider;
  /** The judge model ID. Required. */
  model: string;
  /** Evaluation criteria, embedded verbatim in the judge's system prompt. */
  rubric?: string;
  /** Distinguish multiple judges in one report (e.g. "judge_correctness").
   * When omitted, `name()` returns "llm_judge". */
  nameOverride?: string;
  /** Minimum normalized score (in [0, 1]) that counts as a pass. Default 0.7. */
  passThreshold?: number;
  /**
   * Caps the judge's output, reasoning included. Default 2048: the reply is a
   * number, but a reasoning model thinks before it answers. A judge that runs
   * out of tokens before it gives a score makes `score` throw an
   * {@link EvalError} naming `maxTokens`, not return a zero score.
   */
  maxTokens?: number;
}

const JUDGE_SYSTEM_BASE = `You are an evaluation judge. Read the candidate answer and rate it on a 0..100 scale where:
  100 = perfect, exactly matches what's expected
   50 = partially correct, on-topic but flawed
    0 = irrelevant or wrong
Respond with ONLY a single integer between 0 and 100. No prose. No punctuation. No code fences.`;

/**
 * Builds a scorer that uses a second LLM to rate `actual` against the case's
 * `expected` (or just against a rubric for open-ended tasks). The judge is asked
 * to reply with an integer 0..100, rescaled to [0, 1]; values >= `passThreshold`
 * (default 0.7) count as a pass. The judge's provider/model are independent of
 * the system under test, so the judge can be a stronger (or smaller) model than
 * the Subject.
 *
 * A judge that explains itself before answering is scored by the number on its
 * last line when that line holds only a score ("92", "Score: 92", "92/100").
 * Otherwise an explicit "N/100", or "N%" right after a score label, is used; a
 * percentage the explanation quotes ("memory at 96%") is never a score. Replies
 * whose numbers disagree are treated as unparseable rather than guessed.
 *
 * @param opts - Judge provider, model, and scoring options; see
 * {@link LLMJudgeOptions}.
 * @returns A {@link Scorer} named by `opts.nameOverride` or `"llm_judge"`.
 * Unparseable judge replies degrade to a failing score of 0 (no throw); a
 * provider error, a judge that runs out of tokens before it gives a score, or a
 * missing provider/model throws an {@link EvalError}.
 * @example
 * ```ts
 * const judge = llmJudge({ provider, model: "fast-judge", rubric: "Is it correct?" });
 * const score = await judge.score({ id: "q", input: "Capital of France?", expected: "Paris" }, "Paris");
 * ```
 */
export function llmJudge(opts: LLMJudgeOptions): Scorer {
  const nameOverride = opts.nameOverride ?? "";
  return {
    name: () => (nameOverride !== "" ? nameOverride : "llm_judge"),
    async score(c: Case, actual: string, signal?: AbortSignal): Promise<Score> {
      let threshold = opts.passThreshold ?? 0;
      if (threshold <= 0) threshold = 0.7;
      let maxTok = opts.maxTokens ?? 0;
      if (maxTok <= 0) maxTok = DEFAULT_MAX_TOKENS;

      let sys = JUDGE_SYSTEM_BASE;
      if (opts.rubric && opts.rubric !== "") {
        sys += `\n\nEvaluation criteria:\n${opts.rubric}`;
      }
      const user = buildJudgeUserPrompt(c, actual);

      let raw: string;
      let reply: Message;
      let cut: boolean;
      try {
        // judgeCall also rejects a nullish provider or empty model: both are
        // typed as required, but a caller can still slip one through a cast.
        ({ message: reply, cut } = await judgeCall(
          opts.provider,
          opts.model,
          sys,
          userMessage(user),
          maxTok,
          signal !== undefined ? { signal } : undefined,
        ));
        raw = messageText(reply);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        throw new EvalError(`llm_judge: ${msg}`);
      }

      // A reply cut off mid-sentence is no score, whatever numbers it got
      // to: only a score on a line the judge finished counts.
      const n = cut ? completeLineScore(raw) : parseJudgeScore(raw);
      if (n === null && cut) {
        throw new EvalError(`llm_judge: ${new JudgeTruncatedError(maxTok).message}`);
      }
      if (n === null) {
        return {
          value: 0,
          pass: false,
          explanation: `could not parse score from judge reply: ${raw}`,
        };
      }
      let value = n / 100;
      if (value < 0) value = 0;
      else if (value > 1) value = 1;
      return {
        value,
        pass: value >= threshold,
        explanation: `judge raw=${JSON.stringify(raw)} score=${n}/100 threshold=${threshold.toFixed(2)}`,
      };
    },
  };
}

/** Formats the case + actual for the judge. `expected` is only shown when set. */
function buildJudgeUserPrompt(c: Case, actual: string): string {
  let b = `INPUT:\n${c.input}`;
  if (c.expected && c.expected !== "") {
    b += `\n\nEXPECTED REFERENCE:\n${c.expected}`;
  }
  b += `\n\nCANDIDATE ANSWER:\n${actual}`;
  return b;
}

// judgeOutOf100 matches a number presented out of 100: "88/100".
const judgeOutOf100 = /\b(\d{1,3})\s*\/\s*100\b/g;

// judgePercent matches a percentage: "88%". Prose quotes percentages ("memory
// at 96%", "5xx rate 7.2%"), so one counts as a score only when a score label
// comes right before it, or on a last line of its own.
const judgePercent = /\b(\d{1,3})\s*%/g;

// judgeScoreLabel matches a score label at the end of the text before a
// percentage: "Score: ", "rating of ", "I'd give it ".
const judgeScoreLabel = /(?:\bscore|\brating|\bgive it)\s*(?:is|of|[:=])?\s*$/i;

// judgeIntToken matches a standalone integer: "scored 88" and "answer: 88."
// qualify, but not the digits inside a word such as "v2", "gpt4" or
// "Option2", which the \b anchors exclude.
const judgeIntToken = /\b\d+\b/g;

const wholeInteger = /^[+-]?\d+$/;

/**
 * parseJudgeScore extracts the judge's intended score in [0, 100] from `raw`,
 * or returns null when it cannot do so unambiguously. The judge is instructed
 * to reply with a bare integer, so:
 *
 *   - Fast path: the whole trimmed string is an integer -> use it.
 *   - Otherwise, when the last line holds only a score ("95", "Score: 95",
 *     "95/100"), use it: a judge that reasons first answers last.
 *   - Otherwise prefer an explicit "N/100", or "N%" after a score label
 *     ("Score: 88%").
 *   - Otherwise fall back to standalone integer tokens other than
 *     percentages, but only when they are unambiguous (every token resolves to
 *     the same value). Prose like "matches reference 95 ... score 100" or
 *     "version 2 answer scored 88" yields conflicting tokens; rather than guess
 *     wrong (a false pass/fail) it is refused as a parse failure.
 */
export function parseJudgeScore(raw: string): number | null {
  raw = raw.trim();
  if (raw === "") return null;

  // Fast path: the whole thing is the number.
  if (wholeInteger.test(raw)) {
    return clampScore(Number.parseInt(raw, 10));
  }

  // A judge that explains itself first ends with the score on a line of its
  // own. That line is the answer, whatever numbers the explanation quotes
  // ("memory at 96%", "deployed at 10:15").
  const last = finalLineScore(raw);
  if (last !== null) return clampScore(last);

  // An explicit score wins: "N/100", or "N%" after a score label. A
  // percentage quoted in prose is not one. If the explicit scores disagree,
  // the reply is ambiguous -> refuse.
  const explicit: string[] = [];
  for (const m of raw.matchAll(judgeOutOf100)) explicit.push(m[1]!);
  for (const m of raw.matchAll(judgePercent)) {
    if (judgeScoreLabel.test(raw.slice(0, m.index))) explicit.push(m[1]!);
  }
  if (explicit.length > 0) {
    const first = Number.parseInt(explicit[0]!, 10);
    for (const e of explicit.slice(1)) {
      if (Number.parseInt(e, 10) !== first) return null;
    }
    return clampScore(first);
  }

  // Fall back to standalone integer tokens, but only if they all agree;
  // conflicting numbers in prose are not safe to guess from. A percentage is a
  // figure the reasoning quotes, not a score.
  const toks = raw.replace(judgePercent, "").match(judgeIntToken);
  if (!toks || toks.length === 0) return null;
  const first = Number.parseInt(toks[0]!, 10);
  if (Number.isNaN(first)) return null;
  for (const t of toks.slice(1)) {
    const v = Number.parseInt(t, 10);
    if (Number.isNaN(v) || v !== first) return null;
  }
  return clampScore(first);
}

// judgeScoreLine matches a line that holds only a score: "95", "95/100",
// "95%", "Score: 95", "Final score: 95".
const judgeScoreLine = /^(?:(?:final\s+)?score\s*[:=]?\s*)?(\d{1,3})(?:\s*\/\s*100|\s*%)?$/i;

/**
 * Returns the score on `raw`'s last line when that line holds nothing else,
 * markdown emphasis and a closing period aside, or null otherwise.
 */
function finalLineScore(raw: string): number | null {
  return lineScore(raw.slice(raw.lastIndexOf("\n") + 1));
}

/**
 * The score of a reply cut off by the token limit: its last line may be
 * unfinished, so only the lines before it count, and they must agree.
 */
export function completeLineScore(raw: string): number | null {
  const lines = raw.replace(/^\n+/, "").split("\n");
  let score: number | null = null;
  for (const l of lines.slice(0, -1)) {
    const n = lineScore(l);
    if (n === null) continue;
    if (score === null) score = n;
    else if (n !== score) return null;
  }
  return score === null ? null : clampScore(score);
}

/** The score when `line` holds only a score, markdown emphasis
 * ("**Score:** 92") and a closing period aside. */
function lineScore(line: string): number | null {
  const m = judgeScoreLine.exec(trimChars(line.replace(/[*_`]/g, "").trim(), "#. "));
  if (m === null) return null;
  return Number.parseInt(m[1]!, 10);
}

/** Strips every leading and trailing character found in `cut`. */
function trimChars(s: string, cut: string): string {
  let i = 0;
  let j = s.length;
  while (i < j && cut.includes(s[i]!)) i++;
  while (j > i && cut.includes(s[j - 1]!)) j--;
  return s.slice(i, j);
}

function clampScore(n: number): number {
  if (n < 0) return 0;
  if (n > 100) return 100;
  return n;
}

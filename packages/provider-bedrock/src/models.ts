/**
 * Model-family detection for the Bedrock adapter.
 *
 * Claude models on Bedrock differ by version: Claude 4.6 and later take
 * adaptive thinking with an effort level instead of a thinking budget, and the
 * newest Opus, Sonnet, Fable and Mythos releases reject a forced tool choice.
 * These helpers read the family and version out of a Bedrock model ID so the
 * request builder can pick the right shape.
 */

/**
 * Family and version parsed from a Bedrock model ID that names a Claude model.
 * `ok` is false for any other ID: models from other vendors and opaque ARNs
 * such as application inference profiles.
 */
export interface ClaudeVersion {
  /** "opus", "sonnet", "haiku", "fable", "mythos", or empty for a legacy or unknown ID. */
  family: string;
  major: number;
  minor: number;
  /** The claude-3* generation (family after the version). */
  legacy: boolean;
  ok: boolean;
}

const UNKNOWN: ClaudeVersion = { family: "", major: 0, minor: 0, legacy: false, ok: false };

/** Parse a decimal integer the way Go's `strconv.Atoi` does, or `undefined` when it isn't one. */
function atoi(s: string): number | undefined {
  return /^[+-]?[0-9]+$/.test(s) ? Number.parseInt(s, 10) : undefined;
}

/**
 * Read Bedrock IDs such as "global.anthropic.claude-opus-5-5",
 * "anthropic.claude-opus-4-6-v1", "us.anthropic.claude-haiku-4-5-20251001-v1:0"
 * and inference profile ARNs that end in one of them. Everything before
 * "claude-" is ignored.
 */
export function parseClaudeModel(id: string): ClaudeVersion {
  const at = id.indexOf("claude-");
  if (at < 0) return { ...UNKNOWN };
  const parts = id.slice(at + "claude-".length).split("-");
  const head = parts[0] ?? "";
  if (head === "") return { ...UNKNOWN };
  if (atoi(head) !== undefined) return { ...UNKNOWN, legacy: true, ok: true };
  if (parts.length < 2) return { ...UNKNOWN };
  const major = atoi(parts[1] ?? "");
  if (major === undefined) return { ...UNKNOWN };
  const v: ClaudeVersion = { family: head, major, minor: 0, legacy: false, ok: true };
  // A third part of one or two digits is the minor version; an eight-digit
  // one is a snapshot date, and "v1" a Bedrock revision.
  const third = parts[2];
  if (third !== undefined && third.length <= 2) {
    const minor = atoi(third);
    if (minor !== undefined) v.minor = minor;
  }
  return v;
}

/** Whether the parsed version is at least `major.minor`. */
function atLeast(v: ClaudeVersion, major: number, minor: number): boolean {
  return v.major > major || (v.major === major && v.minor >= minor);
}

/**
 * Whether the model is a Claude 4.6 or later, which takes adaptive thinking
 * and an effort level instead of a thinking budget. Every other ID keeps the
 * budget-based `reasoning_config`.
 */
export function adaptiveThinking(model: string): boolean {
  const v = parseClaudeModel(model);
  return v.ok && !v.legacy && atLeast(v, 4, 6);
}

/**
 * Whether the model rejects a forced tool choice with a 400: Claude Opus and
 * Sonnet from 5.5, Claude Fable and Mythos from 5.1.
 */
export function forcedToolChoiceUnsupported(model: string): boolean {
  const v = parseClaudeModel(model);
  if (!v.ok || v.legacy) return false;
  switch (v.family) {
    case "opus":
    case "sonnet":
      return atLeast(v, 5, 5);
    case "fable":
    case "mythos":
      return atLeast(v, 5, 1);
    default:
      return false;
  }
}

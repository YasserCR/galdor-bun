/**
 * Model-family detection for the Anthropic adapter.
 *
 * The Messages API surface differs by model: models before Claude 4.6 take
 * extended thinking as a token budget while later ones think adaptively, and
 * the newest Opus, Sonnet, Fable and Mythos releases reject a forced
 * `tool_choice`. These helpers read the family and version out of a model ID
 * so the request builder can pick the right shape.
 */

/**
 * Family and version parsed from a Claude model ID. `ok` is false when the ID
 * doesn't follow a known pattern; callers then assume the current API surface,
 * which is what a model released after this code was written will most likely
 * expect.
 */
export interface ModelVersion {
  /** "opus", "sonnet", "haiku", "fable", "mythos", or empty for a legacy or unknown ID. */
  family: string;
  major: number;
  minor: number;
  /** The claude-3* generation (family after the version). */
  legacy: boolean;
  ok: boolean;
}

const UNKNOWN: ModelVersion = { family: "", major: 0, minor: 0, legacy: false, ok: false };

/** Parse a decimal integer the way Go's `strconv.Atoi` does, or `undefined` when it isn't one. */
function atoi(s: string): number | undefined {
  return /^[+-]?[0-9]+$/.test(s) ? Number.parseInt(s, 10) : undefined;
}

/**
 * Read IDs such as "claude-opus-5-5", "claude-haiku-4-5-20251001",
 * "claude-sonnet-4-20250514" and "claude-3-5-haiku-20241022". Anything before
 * "claude-" (a gateway prefix) is ignored.
 */
export function parseModel(id: string): ModelVersion {
  const at = id.indexOf("claude-");
  if (at < 0) return { ...UNKNOWN };
  const parts = id.slice(at + "claude-".length).split("-");
  const head = parts[0] ?? "";
  if (head === "") return { ...UNKNOWN };
  if (atoi(head) !== undefined) return { ...UNKNOWN, legacy: true, ok: true };
  if (parts.length < 2) return { ...UNKNOWN };
  const major = atoi(parts[1] ?? "");
  if (major === undefined) return { ...UNKNOWN };
  const v: ModelVersion = { family: head, major, minor: 0, legacy: false, ok: true };
  // A third numeric part of one or two digits is the minor version; an
  // eight-digit one is a snapshot date ("claude-sonnet-4-20250514").
  const third = parts[2];
  if (third !== undefined && third.length <= 2) {
    const minor = atoi(third);
    if (minor !== undefined) v.minor = minor;
  }
  return v;
}

/** Whether the parsed version is at least `major.minor`. */
function atLeast(v: ModelVersion, major: number, minor: number): boolean {
  return v.major > major || (v.major === major && v.minor >= minor);
}

/**
 * Whether the model takes extended thinking only as
 * `{type: "enabled", budget_tokens: N}`. Models before 4.6 (Haiku 4.5, Opus
 * 4.5, the 3.x generation) do; from 4.6 on, thinking is adaptive and
 * `budget_tokens` is deprecated or rejected. Unrecognized IDs are treated as
 * adaptive.
 */
export function budgetThinkingOnly(model: string): boolean {
  const v = parseModel(model);
  if (!v.ok) return false;
  return v.legacy || !atLeast(v, 4, 6);
}

/**
 * Whether the model rejects a forced `tool_choice` (`{type: "any"}` or
 * `{type: "tool"}`) with a 400: Claude Opus and Sonnet from 5.5, Claude Fable
 * and Mythos from 5.1.
 */
export function forcedToolChoiceUnsupported(model: string): boolean {
  const v = parseModel(model);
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

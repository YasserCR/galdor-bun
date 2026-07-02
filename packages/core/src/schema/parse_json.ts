/**
 * Parse LLM output as JSON, tolerating the common realities of model responses
 * without resorting to LLM-driven repair.
 *
 * @module
 */
import { BadOutputError } from "./errors.ts";

/**
 * Parse LLM output as JSON-encoded `T`, tolerating the common realities of
 * model responses:
 *
 *  - Leading and trailing prose ("Sure! Here is the JSON: { … }").
 *  - Markdown code fences (```json … ``` or bare ``` … ```).
 *  - Surrounding whitespace.
 *
 * What it does NOT do (intentionally):
 *
 *  - Repair malformed JSON (single quotes, trailing commas, unquoted keys).
 *    Those indicate either a non-JSON-tuned model or a wrong prompt; silent
 *    recovery would hide real bugs.
 *  - Re-prompt the model. This is a pure helper.
 *  - Validate against a schema.
 *
 * On success returns the parsed value. On failure throws a {@link BadOutputError}
 * that wraps the underlying error and captures the (size-capped) raw input.
 *
 * @typeParam T - The expected decoded shape (defaults to `unknown`).
 * @param raw - The raw model output.
 * @returns The parsed value.
 * @throws {BadOutputError} When no valid JSON can be recovered.
 */
export function parseJSON<T = unknown>(raw: string): T {
  const s = stripCodeFence(raw.trim()).trim();

  // If the trimmed text doesn't start with a JSON token, look for an embedded
  // object/array between prose. Bail out clearly when no candidate exists.
  let candidate = s;
  if (!looksLikeJSONStart(s)) {
    const payload = extractStructured(s);
    if (payload === "") {
      throw new BadOutputError({ provider: "schema", raw: capRaw(raw), reason: "no JSON payload found" });
    }
    candidate = payload;
  }

  try {
    return JSON.parse(candidate) as T;
  } catch (err) {
    // The candidate started with a JSON token but didn't parse cleanly — most
    // commonly trailing prose after the value. Retry against the outermost
    // object/array clipped from the text before giving up.
    if (looksLikeJSONStart(s)) {
      const payload = extractStructured(s);
      if (payload !== "" && payload !== candidate) {
        try {
          return JSON.parse(payload) as T;
        } catch {
          // fall through to the BadOutputError below
        }
      }
    }
    throw new BadOutputError({
      provider: "schema",
      raw: capRaw(raw),
      reason: `invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      cause: err,
    });
  }
}

/**
 * Reports whether `s` begins with a token that could plausibly start a valid
 * JSON document, so callers can skip the embedded-payload search.
 */
export function looksLikeJSONStart(s: string): boolean {
  if (s === "") return false;
  switch (s[0]) {
    case "{":
    case "[":
    case '"':
    case "-":
    case "t":
    case "f":
    case "n":
      return true;
  }
  return s[0]! >= "0" && s[0]! <= "9";
}

/**
 * Returns the first object or array embedded in `s`, from the earliest `{` or
 * `[` to the matching last `}` or `]`. Intentionally lenient: it does not
 * balance braces precisely. Returns `""` when no candidate exists.
 */
export function extractStructured(s: string): string {
  const objStart = s.indexOf("{");
  const arrStart = s.indexOf("[");

  let start: number;
  let closer: string;
  if (objStart < 0 && arrStart < 0) return "";
  if (objStart < 0) {
    start = arrStart;
    closer = "]";
  } else if (arrStart < 0 || objStart < arrStart) {
    start = objStart;
    closer = "}";
  } else {
    start = arrStart;
    closer = "]";
  }

  const end = s.lastIndexOf(closer);
  if (end <= start) return "";
  return s.slice(start, end + 1);
}

/** Matches a fenced code block at both ends of the string (optional `json` tag). */
const FENCE_RE = /^```(?:json|JSON)?\s*([\s\S]*?)\s*```\s*$/;

/** Removes a surrounding triple-backtick block when present. A no-op otherwise. */
export function stripCodeFence(s: string): string {
  const m = FENCE_RE.exec(s);
  return m ? m[1]! : s;
}

/** Bounds the captured raw payload attached to {@link BadOutputError}. */
export function capRaw(s: string): string {
  const max = 2048;
  return s.length <= max ? s : `${s.slice(0, max)}...(truncated)`;
}

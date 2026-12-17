/**
 * Frontmatter handling (§4). A frontmatter block starts with a first line
 * that is exactly `---` and ends at the next line that is exactly `---`. The
 * text between them must parse as a YAML 1.2 mapping. The block is kept as a
 * node tree so a producer can write back the values it did not change exactly
 * as they were (§4: no re-serialization of unchanged values), and so keys
 * this package does not know survive a round trip (§4.1).
 */

import { parseYaml, YamlError, type YamlNode } from "./yaml.ts";

const DELIM = "---";

/**
 * The key under which a concept, index or log keeps what it knows from being
 * read from a file. A copy made with object spread keeps it. @internal
 */
export const okfState: unique symbol = Symbol("okf.state");
/** The UTF-8 byte order mark, tolerated at the start of a file. */
const BOM = "﻿";

/**
 * How a file's frontmatter block parsed: `"absent"` (the file does not start
 * with a `---` line), `"ok"` (a YAML mapping without duplicate keys),
 * `"invalid"` (unterminated, not YAML, or not a mapping) or `"duplicate"` (a
 * key is repeated).
 *
 * @internal
 */
export type FrontmatterState = "absent" | "ok" | "invalid" | "duplicate";

/** One parsed frontmatter block. @internal */
export interface Frontmatter {
  state: FrontmatterState;
  /** The text between the delimiter lines, verbatim. */
  raw: string;
  /** The file up to where the body starts: both delimiter lines and `raw`. */
  head: string;
  /** The top-level mapping (set only when `state` is `"ok"`). */
  node: YamlNode | undefined;
  /** Everything after the closing delimiter line, verbatim. */
  body: string;
  /** The 1-based line where the body starts. */
  bodyLine: number;
  /** Why an `"invalid"` block is invalid. */
  problem: string;
  /** The repeated key of a `"duplicate"` block, and its 1-based file line. */
  dupKey: string;
  dupLine: number;
}

function newFrontmatter(fields: Partial<Frontmatter>): Frontmatter {
  return { state: "absent", raw: "", head: "", node: undefined, body: "", bodyLine: 1, problem: "", dupKey: "", dupLine: 0, ...fields };
}

/** Whether text opens a frontmatter block. @internal */
export function startsWithFrontmatter(text: string): boolean {
  const t = text.startsWith(BOM) ? text.slice(1) : text;
  const nl = t.indexOf("\n");
  return trimCR(nl >= 0 ? t.slice(0, nl) : t) === DELIM;
}

function trimCR(s: string): string {
  return s.endsWith("\r") ? s.slice(0, -1) : s;
}

/**
 * Split a Markdown file into its frontmatter block and its body, and parse
 * the block. @internal
 */
export function readFrontmatter(input: string): Frontmatter {
  const text = input.startsWith(BOM) ? input.slice(1) : input;
  if (!startsWithFrontmatter(text)) return newFrontmatter({ state: "absent", body: text, bodyLine: 1 });
  const nl = text.indexOf("\n");
  if (nl < 0) return newFrontmatter({ state: "invalid", problem: "the closing --- line is missing", bodyLine: 2 });
  const start = nl + 1;
  let pos = start;
  let line = 2;
  for (;;) {
    const end = text.indexOf("\n", pos);
    const cur = end >= 0 ? text.slice(pos, end) : text.slice(pos);
    if (trimCR(cur) === DELIM) {
      const body = end >= 0 ? text.slice(end + 1) : "";
      const fm = decodeBlock(text.slice(start, pos), body, line + 1);
      fm.head = text.slice(0, text.length - body.length);
      return fm;
    }
    if (end < 0) return newFrontmatter({ state: "invalid", problem: "the closing --- line is missing", bodyLine: line + 1 });
    pos = end + 1;
    line++;
  }
}

/** An empty mapping node. @internal */
export function emptyMapping(): YamlNode {
  return { kind: "mapping", tag: "!!map", value: "", style: 0, anchor: "", content: [], line: 0, column: 0 };
}

/** Parse the YAML text of a frontmatter block. */
function decodeBlock(raw: string, body: string, bodyLine: number): Frontmatter {
  const fm = newFrontmatter({ raw, body, bodyLine });
  let root: YamlNode | undefined;
  try {
    root = parseYaml(raw);
  } catch (e) {
    fm.state = "invalid";
    fm.problem = `invalid YAML (${e instanceof YamlError ? e.message : String(e)})`;
    return fm;
  }
  if (root === undefined || isNull(root)) {
    // An empty block is an empty mapping.
    fm.state = "ok";
    fm.node = emptyMapping();
    return fm;
  }
  if (root.kind !== "mapping") {
    fm.state = "invalid";
    fm.problem = "frontmatter is not a YAML mapping";
    return fm;
  }
  const dup = duplicateKey(root);
  if (dup) {
    fm.state = "duplicate";
    fm.dupKey = dup.key;
    fm.dupLine = dup.line + 1; // the opening --- is line 1
    return fm;
  }
  fm.state = "ok";
  fm.node = root;
  return fm;
}

/** The first repeated key in a mapping, at any depth. */
function duplicateKey(n: YamlNode): { key: string; line: number } | undefined {
  if (n.kind === "mapping") {
    const seen = new Set<string>();
    for (let i = 0; i + 1 < n.content.length; i += 2) {
      const k = n.content[i]!;
      if (seen.has(k.value)) return { key: k.value, line: k.line };
      seen.add(k.value);
      const d = duplicateKey(n.content[i + 1]!);
      if (d) return d;
    }
  } else if (n.kind === "sequence") {
    for (const c of n.content) {
      const d = duplicateKey(c);
      if (d) return d;
    }
  }
  return undefined;
}

// ── node helpers ────────────────────────────────────────────────────────────

/** The value node for `key` in a mapping. @internal */
export function mapGet(m: YamlNode | undefined, key: string): YamlNode | undefined {
  if (m?.kind !== "mapping") return undefined;
  for (let i = 0; i + 1 < m.content.length; i += 2) {
    if (m.content[i]!.value === key) return m.content[i + 1];
  }
  return undefined;
}

/** Whether a node is a YAML null. @internal */
export function isNull(n: YamlNode): boolean {
  return n.kind === "scalar" && n.tag === "!!null";
}

/**
 * §11.2 rule 1: a missing key, a null, an empty string and an empty list are
 * all absent. @internal
 */
export function blank(n: YamlNode | undefined): boolean {
  if (!n) return true;
  switch (n.kind) {
    case "scalar":
      return isNull(n) || (n.tag === "!!str" && n.value === "");
    case "sequence":
      return n.content.length === 0;
    case "alias":
      return !n.alias || blank(n.alias);
    default:
      return false;
  }
}

/** Follow a YAML alias. @internal */
export function deref(n: YamlNode | undefined): YamlNode | undefined {
  let cur = n;
  while (cur && cur.kind === "alias") cur = cur.alias;
  return cur;
}

/**
 * A scalar node's text as written (a timestamp, number or boolean keeps its
 * source form), or `undefined` when the node is blank or not a scalar.
 * @internal
 */
export function scalar(n: YamlNode | undefined): string | undefined {
  const d = deref(n);
  if (!d || blank(d) || d.kind !== "scalar") return undefined;
  return d.value;
}

/** Whether a scalar resolved to a YAML string. @internal */
export function isStr(n: YamlNode | undefined): boolean {
  const d = deref(n);
  return !!d && d.kind === "scalar" && d.tag === "!!str";
}

/**
 * §11.2 rule 2: a list field holding one item is a list of one. Blank values
 * yield nothing. @internal
 */
export function items(n: YamlNode | undefined): YamlNode[] {
  const d = deref(n);
  if (!d || blank(d)) return [];
  if (d.kind === "sequence") return d.content.map((c) => deref(c) ?? c);
  return [d];
}

/** Set a key on a record, safe for keys such as `__proto__`. @internal */
export function setKey(o: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(o, key, { value, enumerable: true, writable: true, configurable: true });
}

/**
 * Decode a node into plain values (objects, arrays, scalars) for keys this
 * package does not define. Timestamps stay strings, so the value is what the
 * author wrote; a number that does not parse stays a string. @internal
 */
export function generic(n: YamlNode | undefined): unknown {
  const d = deref(n);
  if (!d) return null;
  switch (d.kind) {
    case "mapping": {
      const m: Record<string, unknown> = {};
      for (let i = 0; i + 1 < d.content.length; i += 2) setKey(m, d.content[i]!.value, generic(d.content[i + 1]));
      return m;
    }
    case "sequence":
      return d.content.map((c) => generic(c));
    case "scalar":
      switch (d.tag) {
        case "!!null":
          return null;
        case "!!bool": {
          const b = goParseBool(d.value.toLowerCase());
          if (b !== undefined) return b;
          break;
        }
        case "!!int": {
          const i = goParseInt(d.value);
          if (i !== undefined) return i;
          break;
        }
        case "!!float": {
          const f = goParseFloat(d.value);
          if (f !== undefined) return f;
          break;
        }
      }
      return d.value;
    default:
      return null;
  }
}

function goParseBool(s: string): boolean | undefined {
  switch (s) {
    case "1":
    case "t":
    case "true":
      return true;
    case "0":
    case "f":
    case "false":
      return false;
  }
  return undefined;
}

/** Go's strconv.ParseInt(s, 0, 64), as a number (exact up to 2^53). */
function goParseInt(s: string): number | undefined {
  const m =
    /^([+-]?)(0[xX][0-9a-fA-F](?:_?[0-9a-fA-F])*|0[oO][0-7](?:_?[0-7])*|0[bB][01](?:_?[01])*|0(?:_?[0-7])*|[1-9](?:_?[0-9])*)$/.exec(s);
  if (!m) return undefined;
  let digits = (m[2] ?? "").split("_").join("").toLowerCase();
  if (/^0[0-7]+$/.test(digits)) digits = `0o${digits.slice(1)}`;
  let n = BigInt(digits);
  if (m[1] === "-") n = -n;
  if (n > 2n ** 63n - 1n || n < -(2n ** 63n)) return undefined;
  return Number(n);
}

/** Go's strconv.ParseFloat(s, 64); out-of-range values do not parse. */
function goParseFloat(s: string): number | undefined {
  if (/^[+-]?(inf|infinity)$/i.test(s)) return s.startsWith("-") ? -Infinity : Infinity;
  if (/^[+-]?nan$/i.test(s)) return Number.NaN;
  if (!/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(s)) return undefined;
  const f = Number(s);
  return Number.isFinite(f) ? f : undefined;
}

// ── Earlier API ─────────────────────────────────────────────────────────────

/**
 * A frontmatter value in the earlier string-keyed form: a scalar string or a
 * list of strings.
 *
 * @deprecated Load a bundle with `loadBundle` and read the typed `Concept`.
 */
export type FrontmatterValue = string | string[];

/**
 * Split a document into its frontmatter text and body.
 *
 * @returns `[frontmatterText, body, present]`; `present` is `false` when the
 * document has no complete frontmatter block. The body loses one leading
 * blank line.
 * @deprecated Load a bundle with `loadBundle`; a concept keeps its body
 * verbatim in `Concept.body`.
 */
export function splitFrontmatter(text: string): [string, string, boolean] {
  const fm = readFrontmatter(text);
  if (fm.head === "") return ["", text, false];
  let body = fm.body;
  if (body.startsWith("\n")) body = body.slice(1);
  return [fm.raw.endsWith("\n") ? fm.raw.slice(0, -1) : fm.raw, body, true];
}

/**
 * Parse frontmatter text into a key → string or string-list map: scalars as
 * written, lists of scalars as lists, other values skipped.
 *
 * @deprecated Load a bundle with `loadBundle` and read the typed `Concept`,
 * whose `extensions` keep the keys the format does not define.
 */
export function parseFrontmatter(fm: string): Record<string, FrontmatterValue> {
  const out: Record<string, FrontmatterValue> = {};
  let root: YamlNode | undefined;
  try {
    root = parseYaml(fm);
  } catch {
    return out;
  }
  if (root?.kind !== "mapping") return out;
  for (let i = 0; i + 1 < root.content.length; i += 2) {
    const key = root.content[i]!.value;
    const v = deref(root.content[i + 1]);
    if (!v) continue;
    if (v.kind === "sequence")
      setKey(
        out,
        key,
        v.content.map((c) => deref(c)?.value ?? ""),
      );
    else if (v.kind === "scalar") setKey(out, key, isNull(v) ? "" : v.value);
  }
  return out;
}

/**
 * The value for `key` as a string (`""` when absent or a list).
 *
 * @deprecated See {@link parseFrontmatter}.
 */
export function asString(m: Record<string, FrontmatterValue>, key: string): string {
  const v = Object.hasOwn(m, key) ? m[key] : undefined;
  return typeof v === "string" ? v : "";
}

/**
 * The value for `key` as a list. A scalar becomes a one-element list; absent
 * → `[]`.
 *
 * @deprecated See {@link parseFrontmatter}.
 */
export function asList(m: Record<string, FrontmatterValue>, key: string): string[] {
  const v = Object.hasOwn(m, key) ? m[key] : undefined;
  if (v === undefined) return [];
  if (Array.isArray(v)) return v;
  return v === "" ? [] : [v];
}

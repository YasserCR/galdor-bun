/**
 * The YAML subset used by SKILL.md frontmatter: a top-level mapping whose
 * values are scalars (plain, quoted or block), mappings of scalars, or
 * sequences of scalars.
 *
 * Internal to the skill module.
 */

/** One parsed frontmatter value. */
export type FrontValue =
  | { kind: "scalar"; scalar: string }
  | { kind: "map"; map: Map<string, string> } // insertion order = document order
  | { kind: "seq"; seq: string[] };

const scalar = (s: string): FrontValue => ({ kind: "scalar", scalar: s });

/**
 * Separate the YAML frontmatter from the Markdown body. The document must open
 * with a `---` line; the frontmatter ends at the next `---` (or `...`) line.
 *
 * @returns The frontmatter lines and the body.
 * @throws Error when the document has no frontmatter or it is not closed.
 */
export function splitFrontmatter(doc: string): { front: string[]; body: string } {
  if (doc.startsWith("﻿")) doc = doc.slice(1);
  const lines = doc.replaceAll("\r\n", "\n").split("\n");
  if (lines.length === 0 || trimRight(lines[0] ?? "") !== "---") {
    throw new Error("SKILL.md must start with YAML frontmatter (---)");
  }
  for (let i = 1; i < lines.length; i++) {
    const l = trimRight(lines[i] ?? "");
    if (l === "---" || l === "...") {
      const body = lines.slice(i + 1).join("\n");
      return { front: lines.slice(1, i), body: body.replace(/^\n+/, "") };
    }
  }
  throw new Error("SKILL.md frontmatter is not closed with ---");
}

/**
 * Parse the frontmatter lines into a mapping, in document order.
 *
 * Lenient where real skills commonly bend YAML: a plain scalar may contain
 * `": "` (as in `description: Use when: ...`), and numbers and booleans are kept
 * as the text written. Anchors, aliases, tags and nested collections are not
 * supported and are errors.
 *
 * @throws Error describing the first problem, with its line number.
 */
export function parseFrontmatter(lines: string[]): Map<string, FrontValue> {
  const p = new Parser(lines);
  const out = new Map<string, FrontValue>();
  for (p.skipBlank(); p.i < lines.length; p.skipBlank()) {
    const line = lines[p.i] ?? "";
    if (indentOf(line) !== 0) throw p.err("unexpected indentation");
    const kv = splitKey(line);
    if (!kv) throw p.err('expected "key: value"');
    if (out.has(kv.key)) throw p.err(`duplicate key ${JSON.stringify(kv.key)}`);
    p.i++;
    out.set(kv.key, p.value(kv.rest, 0));
  }
  return out;
}

class Parser {
  i = 0;
  constructor(readonly lines: string[]) {}

  /** Report a problem on the line the parser is looking at. */
  err(msg: string): Error {
    return this.errAt(this.i, msg);
  }

  /**
   * Report a problem on `lines[i]`. `lines[0]` is the document's second line,
   * the first one after the opening `---`.
   */
  errAt(i: number, msg: string): Error {
    return new Error(`invalid YAML in frontmatter (line ${i + 2}): ${msg}`);
  }

  line(i = this.i): string {
    return this.lines[i] ?? "";
  }

  /** Advance past empty and comment-only lines. */
  skipBlank(): void {
    while (this.i < this.lines.length) {
      const t = this.line().trim();
      if (t !== "" && !t.startsWith("#")) return;
      this.i++;
    }
  }

  /**
   * Parse the value that follows `key:` or `-` on the line just consumed
   * (`rest`) and any continuation lines indented deeper than `parent`.
   */
  value(rest: string, parent: number): FrontValue {
    const at = this.i - 1; // the line rest came from
    // Keep trailing white space: in a quoted value, "\ " or "\<tab>" at the
    // end of the line is an escape, not an escaped line break.
    rest = rest.replace(/^[ \t]+/, "");
    if (rest.trim() === "" || rest.startsWith("#")) return this.nested(parent);
    const c = rest[0];
    if (c === "|" || c === ">") return scalar(this.block(rest, parent, at));
    if (c === '"' || c === "'") return scalar(this.quoted(rest, parent, at));
    if (c === "[") {
      try {
        return { kind: "seq", seq: flowSeq(rest) };
      } catch (e) {
        throw this.errAt(at, (e as Error).message);
      }
    }
    if (c === "{") return this.flowMap(rest, at);
    if (c === "&" || c === "*" || c === "!") throw this.errAt(at, "anchors, aliases and tags are not supported");
    return scalar(this.plain(rest, parent));
  }

  /**
   * Parse an indented mapping or sequence below a `key:` line. With nothing
   * indented below, the value is an empty scalar.
   */
  nested(parent: number): FrontValue {
    this.skipBlank();
    if (this.i >= this.lines.length || indentOf(this.line()) <= parent) return scalar("");
    const ind = indentOf(this.line());
    const first = this.line().trim();
    if (first === "-" || first.startsWith("- ")) {
      const seq: string[] = [];
      for (this.skipBlank(); this.i < this.lines.length && indentOf(this.line()) === ind; this.skipBlank()) {
        const t = this.line().trim();
        if (t !== "-" && !t.startsWith("- ")) throw this.err("expected a sequence item");
        const item = this.i;
        this.i++;
        const v = this.value(t.slice(1), ind);
        if (v.kind !== "scalar") throw this.errAt(item, "nested collections are not supported");
        seq.push(v.scalar);
      }
      if (this.i < this.lines.length && indentOf(this.line()) > parent) throw this.err("unexpected indentation");
      return { kind: "seq", seq };
    }
    const map = new Map<string, string>();
    for (this.skipBlank(); this.i < this.lines.length && indentOf(this.line()) === ind; this.skipBlank()) {
      const kv = splitKey(this.line().trim());
      if (!kv) throw this.err('expected "key: value"');
      if (map.has(kv.key)) throw this.err(`duplicate key ${JSON.stringify(kv.key)}`);
      const entry = this.i;
      this.i++;
      const sub = this.value(kv.rest, ind);
      if (sub.kind !== "scalar") throw this.errAt(entry, "nested collections are not supported");
      map.set(kv.key, sub.scalar);
    }
    if (this.i < this.lines.length && indentOf(this.line()) > parent) throw this.err("unexpected indentation");
    return { kind: "map", map };
  }

  /** Read a plain scalar, folding deeper-indented continuation lines with single spaces. */
  plain(first: string, parent: number): string {
    const parts = [stripComment(first)];
    while (this.i < this.lines.length) {
      const l = this.line();
      const t = l.trim();
      if (t === "" || indentOf(l) <= parent) break;
      parts.push(stripComment(t));
      this.i++;
    }
    return parts.join(" ");
  }

  /** Read a literal (`|`) or folded (`>`) block scalar whose header is on `lines[at]`. */
  block(header: string, parent: number, at: number): string {
    const h = stripComment(header);
    const folded = h[0] === ">";
    let chomp = "";
    let explicit = 0;
    for (const c of h.slice(1)) {
      if (c === "-" || c === "+") chomp = c;
      else if (c >= "1" && c <= "9") explicit = Number(c);
      else throw this.errAt(at, `invalid block scalar header ${JSON.stringify(h)}`);
    }
    let raw: string[] = [];
    let ind = explicit > 0 ? parent + explicit : 0;
    while (this.i < this.lines.length) {
      const l = this.line();
      if (l.trim() === "") {
        raw.push("");
        this.i++;
        continue;
      }
      const li = indentOf(l);
      if (li <= parent) break;
      if (ind === 0) ind = li;
      if (li < ind) throw this.err("block scalar line is less indented than its first line");
      raw.push(l.slice(ind));
      this.i++;
    }
    // Trailing blank lines belong to the chomping indicator, not the content.
    let trailing = 0;
    while (raw.length > 0 && raw[raw.length - 1] === "") {
      raw = raw.slice(0, -1);
      trailing++;
    }
    if (raw.length === 0) return "";
    let s = "";
    raw.forEach((l, i) => {
      if (i > 0) {
        const prev = raw[i - 1] ?? "";
        if (!folded || l === "") {
          // Literal blocks keep every line break; in folded blocks each empty
          // line stands for one line break.
          s += "\n";
        } else if (prev === "") {
          // The empty lines before this one already wrote the breaks.
        } else if (l.startsWith(" ") || prev.startsWith(" ")) {
          // More-indented lines are not folded.
          s += "\n";
        } else {
          s += " ";
        }
      }
      s += l;
    });
    if (chomp === "-") return s;
    if (chomp === "+") return `${s}\n${"\n".repeat(trailing)}`;
    return `${s}\n`;
  }

  /**
   * Read a single- or double-quoted scalar that opens on `lines[at]` and may
   * continue over several lines. Errors in the value itself are reported on the
   * line it opens on.
   */
  quoted(first: string, parent: number, at: number): string {
    const q = first[0] as '"' | "'";
    let text = first.slice(1);
    for (;;) {
      const end = closingQuote(text, q);
      if (end >= 0) {
        const tail = text.slice(end + 1).trim();
        // The closing quote is on the last line consumed.
        if (tail !== "" && !tail.startsWith("#")) throw this.errAt(this.i - 1, "unexpected text after quoted value");
        try {
          return unquote(text.slice(0, end), q);
        } catch (e) {
          throw this.errAt(at, (e as Error).message);
        }
      }
      if (this.i >= this.lines.length) throw this.errAt(at, "unterminated quoted value");
      const l = this.line();
      if (l.trim() !== "" && indentOf(l) <= parent) throw this.errAt(at, "unterminated quoted value");
      this.i++;
      // Leading white space of a continuation line is not content. Trailing
      // white space is left for unquote, which decides by whether the line
      // break after it is escaped.
      text += `\n${l.replace(/^[ \t]+/, "")}`;
    }
  }

  /** Read a `{k: v, ...}` mapping written on `lines[at]`. */
  flowMap(rest: string, at: number): FrontValue {
    const body = stripComment(rest);
    if (!body.endsWith("}")) throw this.errAt(at, "flow mappings must close on the same line");
    const map = new Map<string, string>();
    const inner = body.slice(1, -1).trim();
    if (inner === "") return { kind: "map", map };
    for (const item of inner.split(",")) {
      const kv = splitKey(item.trim());
      if (!kv) throw this.errAt(at, 'expected "key: value" in flow mapping');
      let s: string;
      try {
        s = flowScalar(kv.rest.trim());
      } catch (e) {
        throw this.errAt(at, (e as Error).message);
      }
      if (map.has(kv.key)) throw this.errAt(at, `duplicate key ${JSON.stringify(kv.key)}`);
      map.set(kv.key, s);
    }
    return { kind: "map", map };
  }
}

function flowSeq(rest: string): string[] {
  const body = stripComment(rest);
  if (!body.endsWith("]")) throw new Error("flow sequences must close on the same line");
  const inner = body.slice(1, -1).trim();
  if (inner === "") return [];
  return inner.split(",").map((item) => flowScalar(item.trim()));
}

function flowScalar(s: string): string {
  if (s === "") return "";
  const q = s[0];
  if (q === '"' || q === "'") {
    const end = closingQuote(s.slice(1), q);
    if (end < 0 || end !== s.length - 2) throw new Error(`malformed quoted value ${s}`);
    return unquote(s.slice(1, end + 1), q);
  }
  if ("[{&*!".includes(s[0] ?? "")) throw new Error(`unsupported flow value ${s}`);
  return s;
}

/**
 * Split `key: rest` at the first colon followed by a space, a tab or the end of
 * the line. Keys may be quoted.
 */
function splitKey(line: string): { key: string; rest: string } | null {
  const q = line[0];
  if (q === '"' || q === "'") {
    const end = closingQuote(line.slice(1), q);
    if (end < 0) return null;
    let key: string;
    try {
      key = unquote(line.slice(1, end + 1), q);
    } catch {
      return null;
    }
    const after = line.slice(end + 2);
    if (!after.startsWith(":")) return null;
    if (after.length > 1 && after[1] !== " " && after[1] !== "\t") return null;
    return { key, rest: after.slice(1) };
  }
  for (let i = 0; i < line.length; i++) {
    if (line[i] !== ":") continue;
    if (i + 1 === line.length || line[i + 1] === " " || line[i + 1] === "\t") {
      const key = line.slice(0, i).trim();
      if (key === "" || key.startsWith("- ") || key.startsWith("#")) return null;
      return { key, rest: line.slice(i + 1) };
    }
  }
  return null;
}

/** Index in `s` of the quote that closes a value opened with `q`, or -1. */
function closingQuote(s: string, q: string): number {
  for (let i = 0; i < s.length; i++) {
    if (q === '"' && s[i] === "\\") i++;
    else if (s[i] === q && q === "'" && s[i + 1] === "'") i++;
    else if (s[i] === q) return i;
  }
  return -1;
}

const ESCAPE_LEN: Record<string, number> = { x: 2, u: 4, U: 8 };

/**
 * Decode the inside of a quoted scalar, whose lines are joined with "\n" and
 * have no leading white space. It follows YAML 1.2 flow folding (spec 7.3):
 * white space before a line break is dropped, a line break folds to a space,
 * and each empty line stands for one line break. In double quotes, a backslash
 * at the end of a line escapes the break: the lines join with nothing between
 * them, and the white space before the backslash is kept.
 *
 * @throws Error naming the bad escape; the caller adds the line.
 */
function unquote(s: string, q: string): string {
  let b = "";
  let ws = 0; // white space read but not yet written: dropped at a line break
  const flushWS = (i: number): void => {
    b += s.slice(i - ws, i);
    ws = 0;
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i] ?? "";
    if (c === " " || c === "\t") {
      ws++;
      continue;
    }
    if (c === "\n") {
      ws = 0;
      let empty = 0;
      while (s[i + 1] === "\n") {
        empty++;
        i++;
      }
      b += empty === 0 ? " " : "\n".repeat(empty);
      continue;
    }
    if (q === "'" && c === "'") {
      // Only "''" can appear inside single quotes; it stands for one quote.
      flushWS(i);
      b += "'";
      i++;
      continue;
    }
    if (q !== '"' || c !== "\\") {
      flushWS(i);
      b += c;
      continue;
    }
    flushWS(i);
    i++;
    if (i >= s.length) throw new Error("trailing backslash in quoted value");
    const e = s[i] ?? "";
    switch (e) {
      case "\n":
        // Escaped line break; empty lines after it still count.
        while (s[i + 1] === "\n") {
          b += "\n";
          i++;
        }
        break;
      case "n":
        b += "\n";
        break;
      case "t":
      case "\t":
        b += "\t";
        break;
      case "r":
        b += "\r";
        break;
      case "0":
        b += "\0";
        break;
      case '"':
      case "\\":
      case "/":
      case " ":
        b += e;
        break;
      case "x":
      case "u":
      case "U": {
        const n = ESCAPE_LEN[e] ?? 0;
        if (i + n >= s.length) throw new Error("short escape in quoted value");
        const hex = s.slice(i + 1, i + 1 + n);
        const cp = /^[0-9a-fA-F]+$/.test(hex) ? Number.parseInt(hex, 16) : Number.NaN;
        if (!Number.isFinite(cp) || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
          throw new Error("invalid escape in quoted value");
        }
        b += String.fromCodePoint(cp);
        i += n;
        break;
      }
      default:
        throw new Error(`unknown escape \\${e} in quoted value`);
    }
  }
  flushWS(s.length);
  return b;
}

/** Drop a trailing ` #comment` from a plain value. */
function stripComment(s: string): string {
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "#" && (i === 0 || s[i - 1] === " " || s[i - 1] === "\t")) return s.slice(0, i).trim();
  }
  return s.trim();
}

function indentOf(line: string): number {
  let n = 0;
  while (n < line.length && line[n] === " ") n++;
  return n;
}

function trimRight(s: string): string {
  return s.replace(/[ \t]+$/, "");
}

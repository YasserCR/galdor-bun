/**
 * Link and path resolution (§6), and the parts of a Markdown body that carry
 * links, footnotes, sections and code. A value with a URI scheme is an
 * absolute URL. A value starting with "/" resolves from the bundle root; any
 * other value resolves from the directory of the file that contains it. A
 * value that resolves outside the bundle root is external and is never read.
 *
 * @internal Not part of the package's public API.
 */

// ── Go-compatible string and path helpers ───────────────────────────────────

/** Unicode white space as Go's unicode.IsSpace defines it. */
const SPACE = "\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const TRIM_RE = new RegExp(`^[${SPACE}]+|[${SPACE}]+$`, "g");

/** Go's strings.TrimSpace (JavaScript's trim also strips U+FEFF). */
export function trimSpace(s: string): string {
  return s.replace(TRIM_RE, "");
}

/** Go's strings.TrimLeft(s, " \t"). */
export function trimIndent(s: string): string {
  let i = 0;
  while (i < s.length && (s[i] === " " || s[i] === "\t")) i++;
  return s.slice(i);
}

/** The length of a string in UTF-8 bytes. */
export function utf8Length(s: string): number {
  let n = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    n += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return n;
}

/** Whether a code point is printable as Go's strconv.IsPrint defines it. */
function isPrint(ch: string): boolean {
  return ch === " " || /^[\p{L}\p{M}\p{N}\p{P}\p{S}]$/u.test(ch);
}

/** Go's strconv.Quote. */
export function quote(s: string): string {
  let out = '"';
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    switch (ch) {
      case '"':
        out += '\\"';
        continue;
      case "\\":
        out += "\\\\";
        continue;
      case "\x07":
        out += "\\a";
        continue;
      case "\b":
        out += "\\b";
        continue;
      case "\f":
        out += "\\f";
        continue;
      case "\n":
        out += "\\n";
        continue;
      case "\r":
        out += "\\r";
        continue;
      case "\t":
        out += "\\t";
        continue;
      case "\v":
        out += "\\v";
        continue;
    }
    if (isPrint(ch)) out += ch;
    else if (cp < 0x80) out += `\\x${cp.toString(16).padStart(2, "0")}`;
    else if (cp >= 0xd800 && cp <= 0xdfff) out += "\\ufffd";
    else if (cp < 0x10000) out += `\\u${cp.toString(16).padStart(4, "0")}`;
    else out += `\\U${cp.toString(16).padStart(8, "0")}`;
  }
  return `${out}"`;
}

/** Go's path.Clean. */
export function cleanPath(p: string): string {
  if (p === "") return ".";
  const rooted = p.startsWith("/");
  const out: string[] = [];
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
      else if (!rooted) out.push("..");
      continue;
    }
    out.push(seg);
  }
  const joined = out.join("/");
  if (rooted) return `/${joined}`;
  return joined === "" ? "." : joined;
}

/** Go's path.Join. */
export function joinPath(...parts: string[]): string {
  const nonEmpty = parts.filter((p) => p !== "");
  return nonEmpty.length === 0 ? "" : cleanPath(nonEmpty.join("/"));
}

/** Go's path.Dir. */
export function dirPath(p: string): string {
  const i = p.lastIndexOf("/");
  return cleanPath(p.slice(0, i + 1));
}

/** Go's path.Base. */
export function basePath(p: string): string {
  if (p === "") return ".";
  let s = p;
  while (s.length > 1 && s.endsWith("/")) s = s.slice(0, -1);
  const i = s.lastIndexOf("/");
  return i >= 0 && s !== "/" ? s.slice(i + 1) : s;
}

/** The last path segment of a concept id. */
export function lastSegment(id: string): string {
  const i = id.lastIndexOf("/");
  return i >= 0 ? id.slice(i + 1) : id;
}

/** The parent directory of a concept id (`""` = bundle root). */
export function dirOfId(id: string): string {
  const d = dirPath(id);
  return d === "." || d === "/" ? "" : d;
}

/**
 * Map the spellings of "the bundle root" (`"."`, `"/"`) to `""` and strip a
 * trailing slash.
 */
export function normalizeDir(dir: string): string {
  if (dir === "." || dir === "/") return "";
  return dir.endsWith("/") ? dir.slice(0, -1) : dir;
}

/** Go's url.PathUnescape; `undefined` when an escape is malformed. */
function pathUnescape(s: string): string | undefined {
  if (!s.includes("%")) return s;
  const bytes: number[] = [];
  const enc = new TextEncoder();
  for (let i = 0; i < s.length; ) {
    if (s[i] === "%") {
      const hex = s.slice(i + 1, i + 3);
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) return undefined;
      bytes.push(Number.parseInt(hex, 16));
      i += 3;
      continue;
    }
    const cp = s.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    for (const b of enc.encode(ch)) bytes.push(b);
    i += ch.length;
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

// ── Resolution ──────────────────────────────────────────────────────────────

/**
 * How a link target or path field value resolved: `"external"` (a URL, or a
 * location outside the bundle root), `"found"` (a file or directory in the
 * bundle), `"fallback"` (a bare path field that resolves only from the bundle
 * root, through the v0.2 compatibility rule of §6.2) or `"missing"` (an
 * in-bundle location where nothing exists).
 */
export type ResolveKind = "external" | "found" | "fallback" | "missing";

const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/**
 * What resolution needs to know about a bundle: which files and directories
 * exist, and whether the v0.2 root fallback applies.
 */
export class BundleIndex {
  /** Bundle-relative file paths. */
  readonly files = new Set<string>();
  /** Bundle-relative directory paths. */
  readonly dirs = new Set<string>();
  /**
   * Enables §6.2's v0.2 compatibility rule: the bundle declares okf_version
   * 0.2 or earlier, or no version.
   */
  rootFallback = false;

  /**
   * Resolve `value` as written in the file at `from` (bundle-relative).
   * `field` selects path-field rules, which add the v0.2 root fallback. The
   * target is bundle-relative, without any fragment or query.
   */
  resolve(from: string, value: string, field: boolean): [string, ResolveKind] {
    const v = trimSpace(value);
    if (SCHEME_RE.test(v) || v.startsWith("//")) return ["", "external"];
    let clean = v;
    const cut = clean.search(/[#?]/);
    if (cut >= 0) clean = clean.slice(0, cut);
    clean = pathUnescape(clean) ?? clean;
    if (clean === "") return [from, "found"];
    const base = clean.startsWith("/") ? "." : dirPath(from);
    const target = inBundle(joinPath(base, clean.replace(/^\/+/, "")));
    if (target === undefined) return ["", "external"];
    if (this.exists(target)) return [target, "found"];
    if (field && this.rootFallback && !clean.startsWith("/")) {
      const alt = inBundle(clean);
      if (alt !== undefined && this.exists(alt)) return [alt, "fallback"];
    }
    return [target, "missing"];
  }

  exists(p: string): boolean {
    return p === "" || this.files.has(p) || this.dirs.has(p);
  }
}

/**
 * Clean a joined path; `undefined` when it leaves the bundle root. The root
 * itself is `""`.
 */
function inBundle(p: string): string | undefined {
  const c = cleanPath(p);
  if (c === ".." || c.startsWith("../") || c.startsWith("/")) return undefined;
  return c === "." ? "" : c;
}

/**
 * Whether a declared okf_version enables the v0.2 compatibility rules
 * (§12.1): no version, a version that does not parse, or 0.2 and earlier.
 */
export function rootFallbackFor(version: string): boolean {
  const v = versionTuple(version);
  if (v === undefined) return true;
  return compareVersion(v, [0, 2]) <= 0;
}

/** A dotted version ("0.3") as its numbers. */
export function versionTuple(s: string): number[] | undefined {
  if (s === "") return undefined;
  const out: number[] = [];
  for (const p of s.split(".")) {
    // Go's strconv.Atoi: an optional sign, then decimal digits.
    if (!/^[+-]?\d+$/.test(p)) return undefined;
    out.push(Number.parseInt(p, 10));
  }
  return out;
}

export function compareVersion(a: number[], b: number[]): number {
  for (let i = 0; i < a.length || i < b.length; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

// ── Markdown body ───────────────────────────────────────────────────────────

const WS = "[\\t\\n\\f\\r ]";
/** `[text](target "title")`; images are excluded by checking for a preceding "!". */
const INLINE_LINK_RE = new RegExp(`\\[[^\\]]*\\]\\(${WS}*<?([^)\\t\\n\\f\\r >]+)>?(?:${WS}+"[^"]*")?${WS}*\\)`, "g");
/** A reference-style link definition, `[label]: target`. Footnote definitions are not links. */
const REF_DEF_RE = new RegExp(`^ {0,3}\\[([^\\]^][^\\]]*)\\]:${WS}*<?([^\\t\\n\\f\\r >]+)>?`);
const FOOTNOTE_RE = /\[\^([^\]\t\n\f\r ]+)\]/g;
const INLINE_CODE_RE = /`[^`]*`/g;
/** An ATX heading. */
export const ATX_RE = new RegExp(`^(#{1,6})${WS}+(.*?)${WS}*#*${WS}*$`);

/** One body line outside fenced and indented code, with inline code removed. */
interface ProseLine {
  /** 0-based offset in the body. */
  n: number;
  text: string;
}

function fenceOf(stripped: string): string {
  return stripped.startsWith("```") || stripped.startsWith("~~~") ? stripped.slice(0, 3) : "";
}

/** The body lines that can carry links and footnotes. */
function proseLines(body: string): ProseLine[] {
  const out: ProseLine[] = [];
  let fence = "";
  const lines = body.split("\n");
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!;
    if (line.endsWith("\r")) line = line.slice(0, -1);
    const stripped = trimIndent(line);
    if (fence === "" && fenceOf(stripped) !== "") {
      fence = fenceOf(stripped);
      continue;
    }
    if (fence !== "") {
      if (stripped.startsWith(fence)) fence = "";
      continue;
    }
    if (line.startsWith("    ") || line.startsWith("\t")) continue;
    out.push({ n: i, text: line.replace(INLINE_CODE_RE, "") });
  }
  return out;
}

/** One link target found in a body; `line` is its 0-based offset. */
export interface BodyLink {
  target: string;
  line: number;
}

/**
 * The targets of inline and reference-style links (§6.1), in document order.
 * Image embeds, wikilinks and in-page anchors are not links between files.
 */
export function bodyLinks(body: string): BodyLink[] {
  const out: BodyLink[] = [];
  for (const pl of proseLines(body)) {
    const m = REF_DEF_RE.exec(pl.text);
    if (m) {
      const t = m[2] ?? "";
      if (!t.startsWith("#")) out.push({ target: t, line: pl.n });
      continue;
    }
    for (const lm of pl.text.matchAll(INLINE_LINK_RE)) {
      if (lm.index > 0 && pl.text[lm.index - 1] === "!") continue;
      const t = lm[1] ?? "";
      if (t.startsWith("#")) continue;
      out.push({ target: t, line: pl.n });
    }
  }
  return out;
}

/** One footnote label used in a body. */
export interface FootnoteRef {
  label: string;
  line: number;
}

/** Each distinct footnote label, in order of first use. */
export function footnotes(body: string): FootnoteRef[] {
  const out: FootnoteRef[] = [];
  const seen = new Set<string>();
  for (const pl of proseLines(body)) {
    for (const m of pl.text.matchAll(FOOTNOTE_RE)) {
      const label = m[1] ?? "";
      if (!seen.has(label)) {
        seen.add(label);
        out.push({ label, line: pl.n });
      }
    }
  }
  return out;
}

/** A run of body text under one heading. */
export interface Section {
  heading: string;
  text: string;
}

/**
 * Split a body at its top-level "# " headings, ignoring lines inside fenced
 * code. Text before the first heading becomes a section with an empty
 * heading.
 */
export function splitByHeading(body: string): Section[] {
  const out: Section[] = [];
  let cur: Section = { heading: "", text: "" };
  let buf: string[] = [];
  const flush = () => {
    cur.text = trimSpace(buf.join("\n"));
    if (cur.heading !== "" || cur.text !== "") out.push(cur);
    buf = [];
  };
  let fence = "";
  for (const line of body.split("\n")) {
    const stripped = trimIndent(line);
    if (fence === "" && fenceOf(stripped) !== "") {
      fence = fenceOf(stripped);
    } else if (fence !== "") {
      if (stripped.startsWith(fence)) fence = "";
    } else {
      const m = ATX_RE.exec(line.endsWith("\r") ? line.slice(0, -1) : line);
      if (m && (m[1] ?? "").length === 1) {
        flush();
        cur = { heading: m[2] ?? "", text: "" };
        continue;
      }
    }
    buf.push(line);
  }
  flush();
  if (out.length === 0) return [{ heading: "", text: trimSpace(body) }];
  return out;
}

/** A fenced code block taken from a concept body. */
export interface CodeBlock {
  /** The fence's info string, conventionally the language. */
  info: string;
  code: string;
}

/**
 * The fenced code blocks of the body's Computation section (§10.3): the
 * section starts at a heading named Computation at any ATX level and ends at
 * the next heading of the same or a higher level.
 */
export function computationBlocks(body: string): CodeBlock[] {
  const out: CodeBlock[] = [];
  let level = 0;
  let fence = "";
  let cur: CodeBlock | undefined;
  let code: string[] = [];
  for (let line of body.split("\n")) {
    if (line.endsWith("\r")) line = line.slice(0, -1);
    const stripped = trimIndent(line);
    if (fence !== "") {
      if (stripped.startsWith(fence)) {
        fence = "";
        if (cur) {
          cur.code = code.join("\n");
          out.push(cur);
          cur = undefined;
        }
        continue;
      }
      if (cur) code.push(line);
      continue;
    }
    if (fenceOf(stripped) !== "") {
      fence = fenceOf(stripped);
      if (level > 0) {
        cur = { info: trimSpace(stripped.replace(/^[`~]+/, "")), code: "" };
        code = [];
      }
      continue;
    }
    const m = ATX_RE.exec(line);
    if (m) {
      const depth = (m[1] ?? "").length;
      if (level > 0 && depth <= level) break;
      if (level === 0 && trimSpace(m[2] ?? "").toLowerCase() === "computation") level = depth;
    }
  }
  return out;
}

/**
 * Percent-encode a path segment for use as a link target (§6: targets are
 * URI references).
 */
export function escapePath(s: string): string {
  return s.replace(/[% ()#?]/g, (c) => {
    switch (c) {
      case "%":
        return "%25";
      case " ":
        return "%20";
      case "(":
        return "%28";
      case ")":
        return "%29";
      case "#":
        return "%23";
      default:
        return "%3F";
    }
  });
}

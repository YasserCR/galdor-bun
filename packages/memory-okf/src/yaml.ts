/**
 * A YAML 1.2 reader and writer sized for OKF frontmatter.
 *
 * The reader builds a node tree that keeps what a producer needs to write a
 * file back without disturbing it: each node's resolved tag, its scalar style
 * (plain, quoted, literal, folded, flow) and the line and column where it
 * starts. Tags resolve the way the Go `yaml.v3` package resolves them (core
 * schema plus timestamps), so a value reads the same in both ports.
 *
 * It covers block and flow collections, plain and quoted scalars (multi-line
 * included), literal and folded block scalars with chomping and indentation
 * indicators, comments, anchors, aliases and tags. Explicit `?` keys,
 * directives and multi-document streams are not supported: such a block is
 * reported as not parsing.
 *
 * The writer renders a node tree in the layout `yaml.v3` produces with a
 * two-space indent: block mappings and sequences (sequences indented under
 * their key), flow collections where a node asks for them, and the same
 * quoting choices.
 *
 * @internal Not part of the package's public API.
 */

/** Node kinds. */
export type YamlKind = "mapping" | "sequence" | "scalar" | "alias";

/** Style bits, with the values `yaml.v3` uses. */
export const TaggedStyle = 1;
export const DoubleQuotedStyle = 2;
export const SingleQuotedStyle = 4;
export const LiteralStyle = 8;
export const FoldedStyle = 16;
export const FlowStyle = 32;

/** One node of a YAML document. */
export interface YamlNode {
  kind: YamlKind;
  /** Short tag: `!!str`, `!!int`, `!!map`, … */
  tag: string;
  /** A scalar's value, or an alias's anchor name. */
  value: string;
  /** Style bits ({@link TaggedStyle}, {@link FlowStyle}, …). */
  style: number;
  anchor: string;
  /** Mapping: key, value, key, value…; sequence: the items. */
  content: YamlNode[];
  /** The anchored node an alias refers to. */
  alias?: YamlNode | undefined;
  /** 1-based line and column where the node starts; 0 for a built node. */
  line: number;
  column: number;
}

/** A YAML text that does not parse. */
export class YamlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "YamlError";
  }
}

/** Build a node. */
export function newNode(kind: YamlKind, tag: string, value = "", style = 0, content: YamlNode[] = []): YamlNode {
  return { kind, tag, value, style, anchor: "", content, line: 0, column: 0 };
}

// ── Tag resolution ──────────────────────────────────────────────────────────

const RESOLVE_MAP: Record<string, string> = {
  true: "!!bool",
  True: "!!bool",
  TRUE: "!!bool",
  false: "!!bool",
  False: "!!bool",
  FALSE: "!!bool",
  "": "!!null",
  "~": "!!null",
  null: "!!null",
  Null: "!!null",
  NULL: "!!null",
  ".nan": "!!float",
  ".NaN": "!!float",
  ".NAN": "!!float",
  ".inf": "!!float",
  ".Inf": "!!float",
  ".INF": "!!float",
  "+.inf": "!!float",
  "+.Inf": "!!float",
  "+.INF": "!!float",
  "-.inf": "!!float",
  "-.Inf": "!!float",
  "-.INF": "!!float",
  "<<": "!!merge",
};

const YAML_STYLE_FLOAT = /^[-+]?(\.[0-9]+|[0-9]+(\.[0-9]*)?)([eE][-+]?[0-9]+)?$/;
const GO_FLOAT = /^[-+]?(?:(?:[0-9]+(?:_?[0-9]+)*)?\.?[0-9]*(?:[eE][-+]?[0-9]+)?|inf(?:inity)?|nan)$/i;

/**
 * The tag a plain scalar resolves to, as `yaml.v3` resolves it: null, bool,
 * int (decimal, `0x`, `0o`, `0b`, leading-zero octal, underscores), float,
 * timestamp, or else string.
 */
export function resolveTag(value: string): string {
  const mapped = Object.hasOwn(RESOLVE_MAP, value) ? RESOLVE_MAP[value] : undefined;
  if (mapped !== undefined) return mapped;
  const c = value[0] ?? "";
  if (c === ".") {
    return goParseFloat(value) ? "!!float" : "!!str";
  }
  if ((c >= "0" && c <= "9") || c === "+" || c === "-") {
    if (isYamlTimestamp(value)) return "!!timestamp";
    const plain = value.split("_").join("");
    if (goParseInt(plain, true)) return "!!int";
    if (YAML_STYLE_FLOAT.test(plain) && goParseFloat(plain)) return "!!float";
    if (plain.startsWith("0b") && /^[01]+$/.test(plain.slice(2))) return "!!int";
    if (plain.startsWith("-0b") && /^[01]+$/.test(plain.slice(3))) return "!!int";
    if (plain.startsWith("0o") && /^[0-7]+$/.test(plain.slice(2))) return "!!int";
    if (plain.startsWith("-0o") && /^[0-7]+$/.test(plain.slice(3))) return "!!int";
  }
  return "!!str";
}

/** Go's strconv.ParseInt/ParseUint with base 0 and 64 bits: whether `s` parses. */
function goParseInt(s: string, allowUnsigned: boolean): boolean {
  let t = s;
  let neg = false;
  if (t.startsWith("+") || t.startsWith("-")) {
    neg = t[0] === "-";
    t = t.slice(1);
  }
  let digits: string;
  let base: number;
  if (/^0[xX]/.test(t)) {
    base = 16;
    digits = t.slice(2);
    if (!/^[0-9a-fA-F]+$/.test(digits)) return false;
  } else if (/^0[oO]/.test(t)) {
    base = 8;
    digits = t.slice(2);
    if (!/^[0-7]+$/.test(digits)) return false;
  } else if (/^0[bB]/.test(t)) {
    base = 2;
    digits = t.slice(2);
    if (!/^[01]+$/.test(digits)) return false;
  } else if (t.startsWith("0") && t.length > 1) {
    base = 8;
    digits = t.slice(1);
    if (!/^[0-7]+$/.test(digits)) return false;
  } else {
    base = 10;
    digits = t;
    if (!/^[0-9]+$/.test(digits)) return false;
  }
  let n: bigint;
  try {
    n = BigInt(base === 10 ? digits : `0${base === 16 ? "x" : base === 8 ? "o" : "b"}${digits}`);
  } catch {
    return false;
  }
  if (neg) return n <= 2n ** 63n;
  if (n < 2n ** 63n) return true;
  return allowUnsigned && n < 2n ** 64n && !s.startsWith("+");
}

/** Go's strconv.ParseFloat(s, 64): whether `s` parses (overflow included as an error). */
function goParseFloat(s: string): boolean {
  if (!GO_FLOAT.test(s) || s === "" || s === "+" || s === "-" || /^[-+]?\.?(?:[eE].*)?$/.test(s)) {
    if (!/^[-+]?(inf(inity)?|nan)$/i.test(s)) return false;
  }
  if (/^[-+]?(inf(inity)?|nan)$/i.test(s)) return true;
  const n = Number(s.split("_").join(""));
  return Number.isFinite(n);
}

/**
 * Whether a plain scalar is a timestamp to `yaml.v3`: four digits and a dash,
 * then one of `2006-1-2`, `2006-1-2T15:4:5Z07:00` (`t` too) or
 * `2006-1-2 15:4:5`.
 */
function isYamlTimestamp(s: string): boolean {
  if (!/^[0-9]{4}-/.test(s)) return false;
  const date = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  if (!date) return false;
  if (!validDate(Number(date[1]), Number(date[2]), Number(date[3]))) return false;
  const rest = s.slice(date[0].length);
  if (rest === "") return true;
  const zoned = /^[Tt](\d{1,2}):(\d{1,2}):(\d{1,2})(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.exec(rest);
  if (zoned) return validTime(zoned[1], zoned[2], zoned[3]) && validZone(zoned[5] ?? "");
  const spaced = /^ (\d{1,2}):(\d{1,2}):(\d{1,2})(\.\d+)?$/.exec(rest);
  if (spaced) return validTime(spaced[1], spaced[2], spaced[3]);
  return false;
}

function validDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1) return false;
  const days = [31, (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return d <= (days[m - 1] ?? 0);
}

function validTime(h: string | undefined, m: string | undefined, s: string | undefined): boolean {
  // Go's 15:4:5 layout takes one or two digits for each field.
  if (h === undefined || m === undefined || s === undefined) return false;
  return Number(h) < 24 && Number(m) < 60 && Number(s) < 60;
}

function validZone(z: string): boolean {
  if (z === "Z") return true;
  const m = /^[+-](\d{2}):(\d{2})$/.exec(z);
  return !!m && Number(m[1]) < 24 && Number(m[2]) < 60;
}

/** `!!str` for `tag:yaml.org,2002:str`, and other tags unchanged. */
function shortTag(tag: string): string {
  const prefix = "tag:yaml.org,2002:";
  return tag.startsWith(prefix) ? `!!${tag.slice(prefix.length)}` : tag;
}

// ── Reader ──────────────────────────────────────────────────────────────────

/**
 * Parse a YAML document into its root node, or `undefined` for an empty
 * document (only blank lines and comments). Throws {@link YamlError}.
 */
export function parseYaml(text: string): YamlNode | undefined {
  let s = text.replace(/\r\n?/g, "\n");
  // Like yaml.v3, read the first document only: a document marker line
  // ends it.
  const marker = /^(?:---|\.\.\.)(?:[ \t].*)?$/m.exec(s);
  if (marker && marker.index > 0) s = s.slice(0, marker.index);
  return new Reader(s).document();
}

/** Messages yaml.v3 reports as parser (not scanner) errors. */
const PARSER_ERRORS = new Set([
  "did not find expected key",
  "did not find expected '-' indicator",
  "did not find expected node content",
  "did not find expected ',' or ']'",
  "did not find expected ',' or '}'",
  "did not find expected <document start>",
]);

interface Props {
  anchor: string;
  tag: string;
  line: number;
  column: number;
}

const NO_PROPS: Props = { anchor: "", tag: "", line: 0, column: 0 };

class Reader {
  readonly #s: string;
  #pos = 0;
  readonly #lineStarts: number[] = [0];
  readonly #anchors = new Map<string, YamlNode>();

  constructor(s: string) {
    this.#s = s;
    for (let i = 0; i < s.length; i++) if (s[i] === "\n") this.#lineStarts.push(i + 1);
  }

  // ── positions ──

  #lineOf(pos: number): number {
    let lo = 0;
    let hi = this.#lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((this.#lineStarts[mid] ?? 0) <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  #col(pos = this.#pos): number {
    return pos - (this.#lineStarts[this.#lineOf(pos)] ?? 0);
  }

  /**
   * Throw a {@link YamlError}. The message carries a line number the way
   * yaml.v3 words its errors: a scanner error names the 1-based line of the
   * problem, a parser error the 0-based line of the collection it was
   * reading (or of the problem), and neither names a line that counts as 0.
   */
  #fail(message: string, pos = this.#pos, context?: number): never {
    const parser = PARSER_ERRORS.has(message);
    const ctx = context === undefined ? 0 : this.#lineOf(context);
    const problem = this.#lineOf(Math.min(pos, this.#s.length));
    let line = ctx !== 0 ? ctx : problem;
    if (line !== 0 && !parser) line++;
    throw new YamlError(line !== 0 ? `line ${line}: ${message}` : message);
  }

  #ch(off = 0): string {
    return this.#s[this.#pos + off] ?? "";
  }

  #eof(pos = this.#pos): boolean {
    return pos >= this.#s.length;
  }

  /** Blank, line break or end of input at pos. */
  #wsAt(pos: number): boolean {
    const c = this.#s[pos];
    return c === undefined || c === " " || c === "\t" || c === "\n";
  }

  #mark<T extends YamlNode>(n: T, pos: number): T {
    n.line = this.#lineOf(pos) + 1;
    n.column = this.#col(pos) + 1;
    return n;
  }

  // ── whitespace ──

  /** Skip spaces and tabs on the current line. */
  #skipBlanks(): void {
    while (this.#ch() === " " || this.#ch() === "\t") this.#pos++;
  }

  /** Skip blanks and a comment up to (not past) the line break. */
  #skipLineRest(): void {
    this.#skipBlanks();
    if (this.#ch() === "#") while (!this.#eof() && this.#ch() !== "\n") this.#pos++;
  }

  /**
   * Skip blanks, comments and line breaks up to the next content character.
   * In block context a tab may not stand in for indentation.
   */
  #skipToContent(flow: boolean, indent = -1): void {
    for (;;) {
      const atLineStart = this.#pos === 0 || this.#s[this.#pos - 1] === "\n";
      if (atLineStart && !flow) {
        while (this.#ch() === " ") this.#pos++;
        if (this.#ch() === "\t") {
          // A tab before content on a line: an error unless the line is
          // otherwise blank or a comment.
          let p = this.#pos;
          while (this.#s[p] === " " || this.#s[p] === "\t") p++;
          const c = this.#s[p];
          if (c !== undefined && c !== "\n" && c !== "#") {
            if (this.#col() < indent + 1 || indent < 0) {
              this.#fail(
                indent < 0 && this.#col() === 0
                  ? "found character that cannot start any token"
                  : "found a tab character that violates indentation",
              );
            }
            this.#fail("found a tab character that violates indentation");
          }
          this.#pos = p;
        }
      } else {
        this.#skipBlanks();
      }
      if (this.#ch() === "#") {
        const prev = this.#s[this.#pos - 1];
        if (this.#pos === 0 || prev === " " || prev === "\t" || prev === "\n") {
          while (!this.#eof() && this.#ch() !== "\n") this.#pos++;
        }
      }
      if (this.#ch() === "\n") {
        this.#pos++;
        continue;
      }
      return;
    }
  }

  /** Whether only blanks precede pos on its line: a nested block already ended. */
  #atLineStart(): boolean {
    let p = this.#pos - 1;
    while (p >= 0 && (this.#s[p] === " " || this.#s[p] === "\t")) p--;
    return p < 0 || this.#s[p] === "\n";
  }

  /** Whether the line from pos to its end holds only blanks or a comment. */
  #restIsEmpty(pos: number): boolean {
    let p = pos;
    while (this.#s[p] === " " || this.#s[p] === "\t") p++;
    const c = this.#s[p];
    return c === undefined || c === "\n" || (c === "#" && (p === pos ? this.#wsAt(p - 1) || p === 0 : true));
  }

  // ── document ──

  document(): YamlNode | undefined {
    this.#skipToContent(false);
    if (this.#eof()) return undefined;
    if (this.#ch() === "%") this.#fail("directives are not supported");
    const root = this.#blockNode(-1, true);
    // Like yaml.v3, read only the root node; what follows it at a lower
    // indentation belongs to no document this reader returns.
    this.#skipToContent(false);
    if (!this.#eof() && this.#col() > Math.max(0, root.kind === "scalar" ? -1 : root.column - 1)) {
      if (root.kind !== "mapping" && root.kind !== "sequence") this.#fail("did not find expected <document start>");
    }
    return root;
  }

  // ── block context ──

  /** Whether pos starts a block sequence entry (`-` then whitespace). */
  #isSeqEntry(pos = this.#pos): boolean {
    return this.#s[pos] === "-" && this.#wsAt(pos + 1);
  }

  /**
   * Parse a node that starts at the current position (already past any
   * whitespace), as the child of a block collection indented at
   * `parentIndent`. `compact` allows a block mapping or sequence to start on
   * this line (after `- `), as YAML's compact forms do.
   */
  #blockNode(parentIndent: number, compact: boolean, seqAtParent = false): YamlNode {
    const start = this.#pos;
    const props = this.#properties(false);
    if (props !== NO_PROPS && this.#restIsEmpty(this.#pos)) {
      // Properties alone on a line apply to the node on the next lines.
      this.#skipLineRest();
      this.#skipToContent(false, parentIndent);
      const col = this.#col();
      if (!this.#eof() && seqAtParent && col === parentIndent && this.#isSeqEntry()) {
        return this.#withProps(this.#blockSequence(col, true), props);
      }
      if (this.#eof() || col <= parentIndent) return this.#withProps(this.#empty(start), props);
      return this.#withProps(this.#blockNode(parentIndent, true), props);
    }
    return this.#inlineNode(parentIndent, compact, props, start);
  }

  /** A node whose first character (after any properties) is at the current position. */
  #inlineNode(parentIndent: number, compact: boolean, props: Props, start: number): YamlNode {
    const col = this.#col();
    const c = this.#ch();
    if (this.#isSeqEntry()) {
      if (!compact) this.#fail("block sequence entries are not allowed in this context");
      return this.#withProps(this.#blockSequence(col, false), props);
    }
    if (c === "?" && this.#wsAt(this.#pos + 1)) this.#fail("explicit keys are not supported");
    if (c === "|" || c === ">") return this.#withProps(this.#blockScalar(parentIndent), props);
    // A candidate key: something that fits on one line, followed by `:`.
    const keyStart = this.#pos;
    const node = this.#flowOrScalarInBlock(parentIndent);
    if (this.#atValueIndicator(false)) {
      if (!compact) this.#fail("mapping values are not allowed in this context");
      if (this.#lineOf(keyStart) !== this.#lineOf(this.#pos)) this.#fail("could not find expected ':'");
      // Properties written before a key belong to the key.
      this.#withProps(node, props);
      return this.#blockMapping(col, node, start);
    }
    return this.#withProps(node, props);
  }

  /** A flow collection, quoted scalar, alias or plain scalar in block context. */
  #flowOrScalarInBlock(parentIndent: number): YamlNode {
    const c = this.#ch();
    if (c === "[" || c === "{") return this.#flowCollection();
    if (c === '"') return this.#doubleQuoted();
    if (c === "'") return this.#singleQuoted();
    if (c === "*") return this.#aliasNode();
    return this.#plainScalar(parentIndent, false);
  }

  /** `:` followed by whitespace (or, in flow, by a flow indicator) at pos, after blanks. */
  #atValueIndicator(flow: boolean, adjacent = false): boolean {
    let p = this.#pos;
    while (this.#s[p] === " " || this.#s[p] === "\t") p++;
    if (this.#s[p] !== ":") return false;
    const next = this.#s[p + 1];
    if (next === undefined || next === " " || next === "\t" || next === "\n") {
      this.#pos = p;
      return true;
    }
    if (flow && (adjacent || next === "," || next === "[" || next === "]" || next === "{" || next === "}")) {
      this.#pos = p;
      return true;
    }
    return false;
  }

  #blockMapping(indent: number, firstKey: YamlNode, start: number): YamlNode {
    const m = this.#mark(newNode("mapping", "!!map"), start);
    let key: YamlNode = firstKey;
    for (;;) {
      // At the ':' after the key.
      this.#pos++;
      m.content.push(key, this.#mappingValue(indent));
      this.#skipToContent(false, indent);
      if (this.#eof()) break;
      const col = this.#col();
      if (col < indent) break;
      if (col > indent || this.#isSeqEntry()) this.#fail("did not find expected key", this.#pos, start);
      key = this.#blockKey(indent);
    }
    return m;
  }

  /** A key at the start of a line of a block mapping indented at `indent`. */
  #blockKey(indent: number): YamlNode {
    const props = this.#properties(false);
    const c = this.#ch();
    if (c === "?" && this.#wsAt(this.#pos + 1)) this.#fail("explicit keys are not supported");
    if (c === "|" || c === ">") this.#fail("did not find expected key");
    const keyStart = this.#pos;
    const node = this.#withProps(this.#flowOrScalarInBlock(indent), props);
    if (!this.#atValueIndicator(false) || this.#lineOf(keyStart) !== this.#lineOf(this.#pos)) {
      this.#fail("could not find expected ':'", keyStart);
    }
    return node;
  }

  /** The value after a block mapping key's `:`. */
  #mappingValue(indent: number): YamlNode {
    const after = this.#pos;
    this.#skipBlanks();
    if (this.#restIsEmpty(this.#pos)) {
      this.#skipLineRest();
      this.#skipToContent(false, indent);
      if (this.#eof()) return this.#empty(after);
      const col = this.#col();
      if (col === indent && this.#isSeqEntry()) return this.#blockSequence(indent, true);
      if (col <= indent) return this.#empty(after);
      return this.#blockNode(indent, true);
    }
    const node = this.#blockNode(indent, false, true);
    this.#endOfValue();
    return node;
  }

  /** After a complete value only blanks or a comment may follow on its line. */
  #endOfValue(): void {
    if (this.#atLineStart()) return;
    const p = this.#pos;
    this.#skipBlanks();
    if (this.#eof() || this.#ch() === "\n") return;
    if (this.#ch() === "#" && this.#pos > p) {
      this.#skipLineRest();
      return;
    }
    if (this.#ch() === ":" && this.#wsAt(this.#pos + 1)) this.#fail("mapping values are not allowed in this context");
    this.#fail("did not find expected key");
  }

  /**
   * A block sequence whose dashes sit at column `indent`. An indentless
   * sequence (one written at its parent key's column) ends at the next key;
   * any other ends only at a lower indentation.
   */
  #blockSequence(indent: number, indentless: boolean): YamlNode {
    const s = this.#mark(newNode("sequence", "!!seq"), this.#pos);
    for (;;) {
      // At the '-'.
      const dash = this.#pos;
      this.#pos++;
      this.#skipBlanks();
      if (this.#restIsEmpty(this.#pos)) {
        this.#skipLineRest();
        this.#skipToContent(false, indent);
        if (this.#eof() || this.#col() <= indent) s.content.push(this.#empty(dash + 1));
        else s.content.push(this.#blockNode(indent, true));
      } else {
        s.content.push(this.#blockNode(indent, true));
        this.#endOfEntry();
      }
      this.#skipToContent(false, indent);
      if (this.#eof()) break;
      const col = this.#col();
      if (col < indent) break;
      if (col > indent) this.#fail("did not find expected '-' indicator", this.#pos, s.line > 0 ? this.#lineStarts[s.line - 1] : 0);
      if (!this.#isSeqEntry()) {
        // A key at the sequence's column ends an indentless sequence under
        // a mapping key; anything else is an error.
        if (indentless) break;
        this.#fail("did not find expected '-' indicator", this.#pos, this.#lineStarts[s.line - 1]);
      }
    }
    return s;
  }

  #endOfEntry(): void {
    if (this.#atLineStart()) return;
    const p = this.#pos;
    this.#skipBlanks();
    if (this.#eof() || this.#ch() === "\n") return;
    if (this.#ch() === "#" && this.#pos > p) {
      this.#skipLineRest();
      return;
    }
    if (this.#ch() === ":" && this.#wsAt(this.#pos + 1)) this.#fail("mapping values are not allowed in this context");
    this.#fail("did not find expected '-' indicator");
  }

  /** An empty (null) node at pos. */
  #empty(pos: number): YamlNode {
    return this.#mark(newNode("scalar", "!!null"), pos);
  }

  /** Apply anchor and tag properties to a node, which then starts where they do. */
  #withProps(n: YamlNode, props: Props): YamlNode {
    if (props === NO_PROPS) return n;
    if (props.tag !== "" && props.tag !== "!") {
      n.tag = shortTag(props.tag);
      n.style |= TaggedStyle;
    }
    if (props.anchor !== "") {
      n.anchor = props.anchor;
      this.#anchors.set(props.anchor, n);
    }
    n.line = props.line;
    n.column = props.column;
    return n;
  }

  /** Read `&anchor` and `!tag` properties, in either order. */
  #properties(flow: boolean): Props {
    let anchor = "";
    let tag = "";
    const start = this.#pos;
    let seen = false;
    for (;;) {
      const c = this.#ch();
      if (c === "&" && anchor === "") {
        this.#pos++;
        const s = this.#pos;
        while (/[0-9A-Za-z_-]/.test(this.#ch())) this.#pos++;
        if (this.#pos === s || (!this.#wsAt(this.#pos) && !(flow && ",[]{}".includes(this.#ch())))) {
          this.#fail("did not find expected alphabetic or numeric character");
        }
        anchor = this.#s.slice(s, this.#pos);
        seen = true;
      } else if (c === "!" && tag === "") {
        tag = this.#tag(flow);
        seen = true;
      } else {
        break;
      }
      const before = this.#pos;
      this.#skipBlanks();
      if (this.#pos === before && !this.#eof() && this.#ch() !== "\n") break;
    }
    if (!seen) return NO_PROPS;
    return { anchor, tag, line: this.#lineOf(start) + 1, column: this.#col(start) + 1 };
  }

  #tag(flow: boolean): string {
    const s = this.#pos;
    if (this.#ch(1) === "<") {
      const end = this.#s.indexOf(">", this.#pos);
      if (end < 0) this.#fail("did not find the expected '>'");
      this.#pos = end + 1;
      return this.#s.slice(s + 2, end);
    }
    this.#pos++;
    while (!this.#wsAt(this.#pos) && !(flow && ",[]{}".includes(this.#ch()))) this.#pos++;
    const raw = this.#s.slice(s, this.#pos);
    if (raw.startsWith("!!")) return `!!${decodeURIComponentSafe(raw.slice(2))}`;
    return decodeURIComponentSafe(raw);
  }

  #aliasNode(): YamlNode {
    const start = this.#pos;
    this.#pos++;
    const s = this.#pos;
    while (/[0-9A-Za-z_-]/.test(this.#ch())) this.#pos++;
    const name = this.#s.slice(s, this.#pos);
    if (name === "") this.#fail("did not find expected alphabetic or numeric character");
    const target = this.#anchors.get(name);
    if (!target) throw new YamlError(`unknown anchor '${name}' referenced`);
    const n = this.#mark(newNode("alias", "", name), start);
    n.alias = target;
    return n;
  }

  // ── scalars ──

  /**
   * A plain scalar. In block context it may continue on following lines
   * indented deeper than `parentIndent`; in flow context it ends at a flow
   * indicator.
   */
  #plainScalar(parentIndent: number, flow: boolean): YamlNode {
    const start = this.#pos;
    const c = this.#ch();
    if (c === "@" || c === "`" || c === "\t" || c === "%" || c === "|" || c === ">" || c === "!" || c === "&") {
      this.#fail("found character that cannot start any token");
    }
    if (flow && (c === "]" || c === "}" || c === ",")) this.#fail("did not find expected node content");
    if ((c === "-" || c === "?" || c === ":") && (this.#wsAt(this.#pos + 1) || (flow && ",[]{}".includes(this.#s[this.#pos + 1] ?? "")))) {
      if (c === ":" && !flow) this.#fail("mapping values are not allowed in this context");
      if (c === "-" && !flow) this.#fail("block sequence entries are not allowed in this context");
      this.#fail("did not find expected node content");
    }
    let out = "";
    let lineText = this.#plainLine(flow);
    out = lineText;
    // Continuation lines.
    for (;;) {
      const save = this.#pos;
      let p = this.#pos;
      while (this.#s[p] === " " || this.#s[p] === "\t") p++;
      if (this.#s[p] !== "\n") break;
      // Count line breaks and find the next content line.
      let breaks = 0;
      let q = p;
      let lineStart = q;
      while (this.#s[q] === "\n") {
        breaks++;
        q++;
        lineStart = q;
        while (this.#s[q] === " ") q++;
        if (this.#s[q] === "\t") {
          if (!flow && q - lineStart < parentIndent + 1) {
            let r = q;
            while (this.#s[r] === " " || this.#s[r] === "\t") r++;
            if (this.#s[r] !== "\n" && this.#s[r] !== undefined) this.#fail("found a tab character that violates indentation", q);
          }
          while (this.#s[q] === " " || this.#s[q] === "\t") q++;
        }
      }
      const col = q - lineStart;
      const ch = this.#s[q];
      if (ch === undefined || ch === "#") {
        this.#pos = save;
        break;
      }
      if (!flow && col < parentIndent + 1) {
        this.#pos = save;
        break;
      }
      if (col === 0 && (this.#s.startsWith("---", q) || this.#s.startsWith("...", q)) && this.#wsAt(q + 3)) {
        this.#pos = save;
        break;
      }
      if (flow && (ch === "]" || ch === "}" || ch === ",")) {
        this.#pos = save;
        break;
      }
      if (ch === ":" && (this.#wsAt(q + 1) || (flow && ",[]{}".includes(this.#s[q + 1] ?? "")))) {
        this.#pos = save;
        break;
      }
      this.#pos = q;
      lineText = this.#plainLine(flow);
      out += breaks === 1 ? " " : "\n".repeat(breaks - 1);
      out += lineText;
      // A key indicator after a folded line is not allowed in block context.
      if (!flow) {
        let r = this.#pos;
        while (this.#s[r] === " " || this.#s[r] === "\t") r++;
        if (this.#s[r] === ":" && this.#wsAt(r + 1)) this.#fail("mapping values are not allowed in this context", r);
      }
    }
    const n = this.#mark(newNode("scalar", resolveTag(out), out), start);
    return n;
  }

  /** One line's worth of a plain scalar, trailing blanks dropped. */
  #plainLine(flow: boolean): string {
    const s = this.#pos;
    let end = s;
    let p = s;
    for (;;) {
      const c = this.#s[p];
      if (c === undefined || c === "\n") break;
      if (c === ":" && (this.#wsAt(p + 1) || (flow && ",[]{}".includes(this.#s[p + 1] ?? "")))) break;
      if (c === "#" && p > s && (this.#s[p - 1] === " " || this.#s[p - 1] === "\t")) break;
      if (flow && (c === "," || c === "[" || c === "]" || c === "{" || c === "}")) break;
      p++;
      if (c !== " " && c !== "\t") end = p;
    }
    this.#pos = end;
    return this.#s.slice(s, end);
  }

  #singleQuoted(): YamlNode {
    const start = this.#pos;
    this.#pos++;
    let out = "";
    for (;;) {
      if (this.#eof()) this.#fail("found unexpected end of stream");
      const c = this.#ch();
      if (c === "'") {
        if (this.#ch(1) === "'") {
          out += "'";
          this.#pos += 2;
          continue;
        }
        this.#pos++;
        break;
      }
      if (c === " " || c === "\t" || c === "\n") {
        out += this.#quotedWhitespace();
        continue;
      }
      out += c;
      this.#pos++;
    }
    return this.#mark(newNode("scalar", "!!str", out, SingleQuotedStyle), start);
  }

  #doubleQuoted(): YamlNode {
    const start = this.#pos;
    this.#pos++;
    let out = "";
    for (;;) {
      if (this.#eof()) this.#fail("found unexpected end of stream");
      const c = this.#ch();
      if (c === '"') {
        this.#pos++;
        break;
      }
      if (c === "\\") {
        const e = this.#ch(1);
        if (e === "\n") {
          // An escaped line break joins the lines.
          this.#pos += 2;
          this.#skipQuotedIndent();
          while (this.#ch() === "\n") {
            out += "\n";
            this.#pos++;
            this.#skipQuotedIndent();
          }
          continue;
        }
        this.#pos += 2;
        out += this.#escape(e);
        continue;
      }
      if (c === " " || c === "\t" || c === "\n") {
        out += this.#quotedWhitespace();
        continue;
      }
      out += c;
      this.#pos++;
    }
    return this.#mark(newNode("scalar", "!!str", out, DoubleQuotedStyle), start);
  }

  #skipQuotedIndent(): void {
    while (this.#ch() === " " || this.#ch() === "\t") this.#pos++;
    if (this.#col() === 0 && (this.#s.startsWith("---", this.#pos) || this.#s.startsWith("...", this.#pos)) && this.#wsAt(this.#pos + 3)) {
      this.#fail("found unexpected document indicator");
    }
  }

  /** Whitespace inside a quoted scalar, folded across line breaks. */
  #quotedWhitespace(): string {
    let blanks = "";
    while (this.#ch() === " " || this.#ch() === "\t") {
      blanks += this.#ch();
      this.#pos++;
    }
    if (this.#ch() !== "\n") return blanks;
    let breaks = 0;
    while (this.#ch() === "\n") {
      breaks++;
      this.#pos++;
      this.#skipQuotedIndent();
    }
    if (this.#eof()) this.#fail("found unexpected end of stream");
    return breaks === 1 ? " " : "\n".repeat(breaks - 1);
  }

  #escape(e: string): string {
    switch (e) {
      case "0":
        return "\0";
      case "a":
        return "\x07";
      case "b":
        return "\b";
      case "t":
      case "\t":
        return "\t";
      case "n":
        return "\n";
      case "v":
        return "\v";
      case "f":
        return "\f";
      case "r":
        return "\r";
      case "e":
        return "\x1b";
      case " ":
        return " ";
      case '"':
        return '"';
      case "\\":
        return "\\";
      case "N":
        return "\x85";
      case "_":
        return "\xa0";
      case "L":
        return " ";
      case "P":
        return " ";
      case "x":
        return this.#hexEscape(2);
      case "u":
        return this.#hexEscape(4);
      case "U":
        return this.#hexEscape(8);
    }
    this.#fail("found unknown escape character");
  }

  #hexEscape(n: number): string {
    const hex = this.#s.slice(this.#pos, this.#pos + n);
    if (!new RegExp(`^[0-9a-fA-F]{${n}}$`).test(hex)) this.#fail("did not find expected hexdecimal number");
    this.#pos += n;
    const cp = Number.parseInt(hex, 16);
    if ((cp >= 0xd800 && cp <= 0xdfff) || cp > 0x10ffff) this.#fail("found invalid Unicode character escape code");
    return String.fromCodePoint(cp);
  }

  /** A literal (`|`) or folded (`>`) block scalar, as libyaml scans it. */
  #blockScalar(parentIndent: number): YamlNode {
    const start = this.#pos;
    const literal = this.#ch() === "|";
    this.#pos++;
    let chomping = 0;
    let increment = 0;
    for (let i = 0; i < 2; i++) {
      const c = this.#ch();
      if ((c === "+" || c === "-") && chomping === 0) {
        chomping = c === "+" ? 1 : -1;
        this.#pos++;
      } else if (c >= "0" && c <= "9" && increment === 0) {
        if (c === "0") this.#fail("found an indentation indicator equal to 0");
        increment = Number(c);
        this.#pos++;
      }
    }
    this.#skipBlanks();
    if (this.#ch() === "#") this.#skipLineRest();
    if (!this.#eof() && this.#ch() !== "\n") this.#fail("did not find expected comment or line break");
    if (this.#ch() === "\n") this.#pos++;

    let indent = increment > 0 ? (parentIndent >= 0 ? parentIndent + increment : increment) : 0;
    let s = "";
    let leadingBreak = "";
    let trailingBreaks = "";
    let leadingBlank = false;

    const scanBreaks = (): void => {
      let maxIndent = 0;
      for (;;) {
        while ((indent === 0 || this.#col() < indent) && this.#ch() === " ") this.#pos++;
        if (this.#col() > maxIndent) maxIndent = this.#col();
        if ((indent === 0 || this.#col() < indent) && this.#ch() === "\t") {
          this.#fail("found a tab character where an indentation space is expected");
        }
        if (this.#ch() !== "\n") break;
        trailingBreaks += "\n";
        this.#pos++;
      }
      if (indent === 0) {
        indent = maxIndent;
        if (indent < parentIndent + 1) indent = parentIndent + 1;
        if (indent < 1) indent = 1;
      }
    };

    scanBreaks();
    while (this.#col() === indent && !this.#eof()) {
      const trailingBlank = this.#ch() === " " || this.#ch() === "\t";
      if (!literal && !leadingBlank && !trailingBlank && leadingBreak === "\n") {
        if (trailingBreaks === "") s += " ";
      } else {
        s += leadingBreak;
      }
      leadingBreak = "";
      s += trailingBreaks;
      trailingBreaks = "";
      leadingBlank = this.#ch() === " " || this.#ch() === "\t";
      const lineStart = this.#pos;
      while (!this.#eof() && this.#ch() !== "\n") this.#pos++;
      s += this.#s.slice(lineStart, this.#pos);
      if (this.#eof()) break;
      leadingBreak = "\n";
      this.#pos++;
      scanBreaks();
    }
    if (chomping !== -1) s += leadingBreak;
    if (chomping === 1) s += trailingBreaks;
    // Leave the position at the start of the line that ended the scalar.
    if (!this.#eof()) this.#pos = this.#lineStarts[this.#lineOf(this.#pos)] ?? this.#pos;
    return this.#mark(newNode("scalar", "!!str", s, literal ? LiteralStyle : FoldedStyle), start);
  }

  // ── flow context ──

  #flowCollection(): YamlNode {
    return this.#ch() === "[" ? this.#flowSequence() : this.#flowMapping();
  }

  #flowSequence(): YamlNode {
    const start = this.#pos;
    const n = this.#mark(newNode("sequence", "!!seq", "", FlowStyle), start);
    this.#pos++;
    for (;;) {
      this.#skipToContent(true);
      if (this.#eof()) this.#fail("did not find expected ',' or ']'", this.#pos, start);
      if (this.#ch() === "]") {
        this.#pos++;
        return n;
      }
      const itemStart = this.#pos;
      const item = this.#flowNode();
      this.#skipToContent(true);
      if (this.#atValueIndicator(true, item.kind === "scalar" && (item.style & (SingleQuotedStyle | DoubleQuotedStyle)) !== 0)) {
        // A single-pair mapping inside a flow sequence.
        this.#pos++;
        this.#skipToContent(true);
        const value = this.#ch() === "," || this.#ch() === "]" ? this.#empty(this.#pos) : this.#flowNode();
        const pair = this.#mark(newNode("mapping", "!!map", "", FlowStyle, [item, value]), itemStart);
        n.content.push(pair);
      } else {
        n.content.push(item);
      }
      this.#skipToContent(true);
      if (this.#ch() === ",") {
        this.#pos++;
        continue;
      }
      if (this.#ch() === "]") {
        this.#pos++;
        return n;
      }
      this.#fail("did not find expected ',' or ']'", this.#pos, start);
    }
  }

  #flowMapping(): YamlNode {
    const start = this.#pos;
    const n = this.#mark(newNode("mapping", "!!map", "", FlowStyle), start);
    this.#pos++;
    for (;;) {
      this.#skipToContent(true);
      if (this.#eof()) this.#fail("did not find expected ',' or '}'", this.#pos, start);
      if (this.#ch() === "}") {
        this.#pos++;
        return n;
      }
      if (this.#ch() === "?" && this.#wsAt(this.#pos + 1)) this.#fail("explicit keys are not supported");
      if (this.#ch() === ":" && (this.#wsAt(this.#pos + 1) || ",[]{}".includes(this.#ch(1)))) {
        this.#fail("did not find expected node content");
      }
      const key = this.#flowNode();
      this.#skipToContent(true);
      let value: YamlNode;
      if (this.#atValueIndicator(true, key.kind === "scalar" && (key.style & (SingleQuotedStyle | DoubleQuotedStyle)) !== 0)) {
        this.#pos++;
        this.#skipToContent(true);
        value = this.#ch() === "," || this.#ch() === "}" ? this.#empty(this.#pos) : this.#flowNode();
      } else {
        value = this.#empty(this.#pos);
      }
      n.content.push(key, value);
      this.#skipToContent(true);
      if (this.#ch() === ",") {
        this.#pos++;
        continue;
      }
      if (this.#ch() === "}") {
        this.#pos++;
        return n;
      }
      this.#fail("did not find expected ',' or '}'", this.#pos, start);
    }
  }

  /** A node inside a flow collection. */
  #flowNode(): YamlNode {
    const props = this.#properties(true);
    if (props !== NO_PROPS) this.#skipToContent(true);
    const c = this.#ch();
    let n: YamlNode;
    if (props !== NO_PROPS && (c === "," || c === "]" || c === "}" || (c === ":" && this.#wsAt(this.#pos + 1)))) {
      n = this.#empty(this.#pos);
    } else if (c === "[" || c === "{") n = this.#flowCollection();
    else if (c === '"') n = this.#doubleQuoted();
    else if (c === "'") n = this.#singleQuoted();
    else if (c === "*") n = this.#aliasNode();
    else if (c === "-" && this.#wsAt(this.#pos + 1)) this.#fail("block sequence entries are not allowed in this context");
    else n = this.#plainScalar(-1, true);
    return this.#withProps(n, props);
  }
}

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

// ── Writer ──────────────────────────────────────────────────────────────────

/**
 * Render a node as YAML text, in `yaml.v3`'s layout with a two-space indent.
 * The text ends with a line break. Comments are not part of a node, so none
 * are written.
 */
export function encodeYaml(node: YamlNode): string {
  const w = new Writer();
  w.document(node);
  return w.out;
}

interface ScalarAnalysis {
  multiline: boolean;
  flowPlainAllowed: boolean;
  blockPlainAllowed: boolean;
  singleQuotedAllowed: boolean;
  blockAllowed: boolean;
}

/** libyaml's printable set; characters outside the BMP are escaped. */
function isPrintable(cp: number): boolean {
  return cp === 0x0a || (cp >= 0x20 && cp <= 0x7e) || (cp >= 0xa0 && cp <= 0xd7ff) || (cp >= 0xe000 && cp <= 0xfffd && cp !== 0xfeff);
}

function isBreakCp(cp: number): boolean {
  return cp === 0x0a || cp === 0x0d || cp === 0x85 || cp === 0x2028 || cp === 0x2029;
}

function isBlankCh(ch: string | undefined): boolean {
  return ch === " " || ch === "\t";
}

/** UTF-8 length of a string, the length libyaml measures keys with. */
function byteLength(s: string): number {
  return new TextEncoder().encode(s).length;
}

/** libyaml's scalar analysis: which styles can carry a value. */
function analyze(value: string): ScalarAnalysis {
  if (value === "") {
    return { multiline: false, flowPlainAllowed: false, blockPlainAllowed: true, singleQuotedAllowed: true, blockAllowed: false };
  }
  let blockIndicators = false;
  let flowIndicators = false;
  let lineBreaks = false;
  let special = false;
  let tabs = false;
  let leadingSpace = false;
  let leadingBreak = false;
  let trailingSpace = false;
  let trailingBreak = false;
  let breakSpace = false;
  let spaceBreak = false;
  let previousSpace = false;
  let previousBreak = false;
  if (value.startsWith("---") || value.startsWith("...")) {
    blockIndicators = true;
    flowIndicators = true;
  }
  const cps = [...value];
  let precededByWhitespace = true;
  for (let i = 0; i < cps.length; i++) {
    const ch = cps[i] ?? "";
    const cp = ch.codePointAt(0) ?? 0;
    const next = cps[i + 1];
    const followedByWhitespace = next === undefined || isBlankCh(next);
    if (i === 0) {
      if ("#,[]{}&*!|>'\"%@`".includes(ch)) {
        flowIndicators = true;
        blockIndicators = true;
      } else if (ch === "?" || ch === ":") {
        flowIndicators = true;
        if (followedByWhitespace) blockIndicators = true;
      } else if (ch === "-") {
        if (followedByWhitespace) {
          flowIndicators = true;
          blockIndicators = true;
        }
      }
    } else if (",?[]{}".includes(ch)) {
      flowIndicators = true;
    } else if (ch === ":") {
      flowIndicators = true;
      if (followedByWhitespace) blockIndicators = true;
    } else if (ch === "#") {
      if (precededByWhitespace) {
        flowIndicators = true;
        blockIndicators = true;
      }
    }
    if (ch === "\t") tabs = true;
    else if (!isPrintable(cp)) special = true;
    if (ch === " ") {
      if (i === 0) leadingSpace = true;
      if (i === cps.length - 1) trailingSpace = true;
      if (previousBreak) breakSpace = true;
      previousSpace = true;
      previousBreak = false;
    } else if (isBreakCp(cp)) {
      lineBreaks = true;
      if (i === 0) leadingBreak = true;
      if (i === cps.length - 1) trailingBreak = true;
      if (previousSpace) spaceBreak = true;
      previousSpace = false;
      previousBreak = true;
    } else {
      previousSpace = false;
      previousBreak = false;
    }
    precededByWhitespace = isBlankCh(ch) || isBreakCp(cp);
  }
  const a: ScalarAnalysis = {
    multiline: lineBreaks,
    flowPlainAllowed: true,
    blockPlainAllowed: true,
    singleQuotedAllowed: true,
    blockAllowed: true,
  };
  if (leadingSpace || leadingBreak || trailingSpace || trailingBreak) {
    a.flowPlainAllowed = false;
    a.blockPlainAllowed = false;
  }
  if (trailingSpace) a.blockAllowed = false;
  if (breakSpace) {
    a.flowPlainAllowed = false;
    a.blockPlainAllowed = false;
    a.singleQuotedAllowed = false;
  }
  if (spaceBreak || tabs || special) {
    a.flowPlainAllowed = false;
    a.blockPlainAllowed = false;
    a.singleQuotedAllowed = false;
  }
  if (spaceBreak || special) a.blockAllowed = false;
  if (lineBreaks) {
    a.flowPlainAllowed = false;
    a.blockPlainAllowed = false;
  }
  if (flowIndicators) a.flowPlainAllowed = false;
  if (blockIndicators) a.blockPlainAllowed = false;
  return a;
}

type ScalarStyle = "plain" | "single" | "double" | "literal" | "folded";

/** The emitter state that decides how a nested block collection is indented. */
type Parent = "document" | "seqItem" | "other";

/**
 * A port of the parts of libyaml's emitter (as `yaml.v3` configures it: two
 * spaces, unlimited width, sequences indented under their key) that a node
 * tree without comments exercises.
 */
class Writer {
  out = "";
  #column = 0;
  #whitespace = true;
  #indention = true;
  #indent = -1;
  readonly #indents: number[] = [];
  #flowLevel = 0;
  #simpleKeyContext = false;

  document(root: YamlNode): void {
    this.#node(root, false, "document");
    this.#writeIndent();
  }

  // ── primitives ──

  #put(s: string): void {
    this.out += s;
    this.#column += [...s].length;
  }

  #putBreak(): void {
    this.out += "\n";
    this.#column = 0;
    this.#indention = true;
  }

  #writeIndent(): void {
    const indent = Math.max(this.#indent, 0);
    if (!this.#indention || this.#column > indent || (this.#column === indent && !this.#whitespace)) this.#putBreak();
    while (this.#column < indent) this.#put(" ");
    this.#whitespace = true;
  }

  #indicator(s: string, needWhitespace: boolean, isWhitespace: boolean, isIndention: boolean): void {
    if (needWhitespace && !this.#whitespace) this.#put(" ");
    this.#put(s);
    this.#whitespace = isWhitespace;
    this.#indention = this.#indention && isIndention;
  }

  #increaseIndent(flow: boolean, parent: Parent): void {
    this.#indents.push(this.#indent);
    if (this.#indent < 0) {
      this.#indent = flow ? 2 : 0;
    } else if (parent === "seqItem") {
      this.#indent += 2;
    } else {
      this.#indent = 2 * Math.floor((this.#indent + 2) / 2);
    }
  }

  #popIndent(): void {
    this.#indent = this.#indents.pop() ?? -1;
  }

  // ── nodes ──

  /** The tag to print for a node and whether a string must be quoted. */
  #tagFor(n: YamlNode): { tag: string; forceQuoting: boolean } {
    if (n.kind === "alias" || n.tag === "") return { tag: "", forceQuoting: false };
    if ((n.style & TaggedStyle) !== 0) return { tag: n.tag, forceQuoting: false };
    if (n.kind === "scalar") {
      if (n.tag === "!!str" && (n.style & (SingleQuotedStyle | DoubleQuotedStyle | LiteralStyle | FoldedStyle)) !== 0) {
        return { tag: "", forceQuoting: false };
      }
      const r = resolveTag(n.value);
      if (r === n.tag) return { tag: "", forceQuoting: false };
      if (n.tag === "!!str") return { tag: "", forceQuoting: true };
      return { tag: n.tag, forceQuoting: false };
    }
    const implicit = n.kind === "mapping" ? "!!map" : "!!seq";
    return { tag: n.tag === implicit ? "" : n.tag, forceQuoting: false };
  }

  #anchor(n: YamlNode): void {
    if (n.anchor === "") return;
    this.#indicator("&", true, false, false);
    this.#put(n.anchor);
    this.#whitespace = false;
    this.#indention = false;
  }

  #tag(tag: string): void {
    if (tag === "") return;
    if (!this.#whitespace) this.#put(" ");
    if (tag.startsWith("!!")) this.#put(`!!${escapeTag(tag.slice(2))}`);
    else if (tag.startsWith("!")) this.#put(`!${escapeTag(tag.slice(1))}`);
    else this.#put(`!<${escapeTag(tag)}>`);
    this.#whitespace = false;
    this.#indention = false;
  }

  #isEmptyCollection(n: YamlNode): boolean {
    return (n.kind === "mapping" || n.kind === "sequence") && n.content.length === 0;
  }

  #checkSimpleKey(k: YamlNode): boolean {
    let length = 0;
    if (k.kind === "alias") {
      length = byteLength(k.value);
    } else {
      const { tag } = this.#tagFor(k);
      length = byteLength(k.anchor) + byteLength(tag);
      if (k.kind === "scalar") {
        if (analyze(k.value).multiline) return false;
        length += byteLength(k.value);
      } else if (!this.#isEmptyCollection(k)) {
        return false;
      }
    }
    return length <= 128;
  }

  #node(n: YamlNode, simpleKey: boolean, parent: Parent): void {
    this.#simpleKeyContext = simpleKey;
    if (n.kind === "alias") {
      this.#indicator("*", true, false, false);
      this.#put(n.value);
      this.#whitespace = false;
      this.#indention = false;
      return;
    }
    const { tag, forceQuoting } = this.#tagFor(n);
    if (n.kind === "scalar") {
      this.#scalar(n, tag, forceQuoting, parent);
      return;
    }
    this.#anchor(n);
    this.#tag(tag);
    const flow = this.#flowLevel > 0 || (n.style & FlowStyle) !== 0 || this.#isEmptyCollection(n);
    if (n.kind === "sequence") {
      if (flow) this.#flowSequence(n, parent);
      else this.#blockSequence(n, parent);
    } else if (flow) {
      this.#flowMapping(n, parent);
    } else {
      this.#blockMapping(n, parent);
    }
  }

  #blockSequence(n: YamlNode, parent: Parent): void {
    this.#increaseIndent(false, parent);
    for (const item of n.content) {
      this.#writeIndent();
      this.#indicator("-", true, false, true);
      this.#node(item, false, "seqItem");
    }
    this.#popIndent();
  }

  #blockMapping(n: YamlNode, parent: Parent): void {
    this.#increaseIndent(false, parent);
    for (let i = 0; i + 1 < n.content.length; i += 2) {
      const k = n.content[i]!;
      const v = n.content[i + 1]!;
      this.#writeIndent();
      if (this.#checkSimpleKey(k)) {
        this.#node(k, true, "other");
        this.#indicator(":", false, false, false);
      } else {
        this.#indicator("?", true, false, true);
        this.#node(k, false, "other");
        this.#writeIndent();
        this.#indicator(":", true, false, true);
      }
      this.#node(v, false, "other");
    }
    this.#popIndent();
  }

  #flowSequence(n: YamlNode, parent: Parent): void {
    this.#indicator("[", true, true, false);
    this.#increaseIndent(true, parent);
    this.#flowLevel++;
    n.content.forEach((item, i) => {
      if (i > 0) this.#indicator(",", false, false, false);
      if (this.#column === 0) this.#writeIndent();
      this.#node(item, false, "other");
    });
    this.#flowLevel--;
    this.#popIndent();
    if (this.#column === 0) this.#writeIndent();
    this.#indicator("]", false, false, false);
  }

  #flowMapping(n: YamlNode, parent: Parent): void {
    this.#indicator("{", true, true, false);
    this.#increaseIndent(true, parent);
    this.#flowLevel++;
    for (let i = 0; i + 1 < n.content.length; i += 2) {
      const k = n.content[i]!;
      const v = n.content[i + 1]!;
      if (i > 0) this.#indicator(",", false, false, false);
      if (this.#column === 0) this.#writeIndent();
      if (this.#checkSimpleKey(k)) {
        this.#node(k, true, "other");
        this.#indicator(":", false, false, false);
      } else {
        this.#indicator("?", true, false, false);
        this.#node(k, false, "other");
        this.#indicator(":", true, false, false);
      }
      this.#node(v, false, "other");
    }
    this.#flowLevel--;
    this.#popIndent();
    this.#indicator("}", false, false, false);
  }

  #scalar(n: YamlNode, tag: string, forceQuoting: boolean, parent: Parent): void {
    const value = n.value;
    let style: ScalarStyle = "plain";
    if ((n.style & DoubleQuotedStyle) !== 0) style = "double";
    else if ((n.style & SingleQuotedStyle) !== 0) style = "single";
    else if ((n.style & LiteralStyle) !== 0) style = "literal";
    else if ((n.style & FoldedStyle) !== 0) style = "folded";
    else if (value.includes("\n")) style = "literal";
    else if (forceQuoting) style = "double";

    const a = analyze(value);
    const flow = this.#flowLevel > 0;
    const simpleKey = this.#simpleKeyContext;
    if (simpleKey && a.multiline) style = "double";
    if (style === "plain") {
      if ((flow && !a.flowPlainAllowed) || (!flow && !a.blockPlainAllowed)) style = "single";
      if (value === "" && (flow || simpleKey)) style = "single";
    }
    if (style === "single" && !a.singleQuotedAllowed) style = "double";
    if ((style === "literal" || style === "folded") && (!a.blockAllowed || flow || simpleKey)) style = "double";

    this.#anchor(n);
    this.#tag(tag);
    this.#increaseIndent(true, parent);
    switch (style) {
      case "plain":
        this.#plain(value);
        break;
      case "single":
        this.#singleQuoted(value);
        break;
      case "double":
        this.#indicator(doubleQuote(value), true, false, false);
        break;
      case "literal":
        this.#literal(value);
        break;
      case "folded":
        this.#folded(value);
        break;
    }
    this.#popIndent();
  }

  #plain(value: string): void {
    if (value !== "" && !this.#whitespace) this.#put(" ");
    // A plain scalar never holds a line break (it would be literal).
    this.#put(value);
    if (value !== "") this.#whitespace = false;
    this.#indention = false;
  }

  #singleQuoted(value: string): void {
    this.#indicator("'", true, false, false);
    let breaks = false;
    for (const ch of value) {
      if (ch === "\n") {
        if (!breaks) this.#putBreak();
        this.#putBreak();
        breaks = true;
        continue;
      }
      if (breaks) this.#writeIndent();
      this.#put(ch === "'" ? "''" : ch);
      this.#indention = false;
      breaks = false;
    }
    this.#indicator("'", false, false, false);
    this.#whitespace = false;
    this.#indention = false;
  }

  #blockHints(value: string): void {
    const first = value[0];
    if (first === " " || (first !== undefined && isBreakCp(first.codePointAt(0) ?? 0))) this.#indicator("2", false, false, false);
    let chomp = "";
    if (value === "") chomp = "-";
    else {
      const chars = [...value];
      const last = chars[chars.length - 1] ?? "";
      if (!isBreakCp(last.codePointAt(0) ?? 0)) chomp = "-";
      else if (chars.length === 1) chomp = "+";
      else {
        const prev = chars[chars.length - 2] ?? "";
        if (isBreakCp(prev.codePointAt(0) ?? 0)) chomp = "+";
      }
    }
    if (chomp !== "") this.#indicator(chomp, false, false, false);
  }

  #literal(value: string): void {
    this.#indicator("|", true, false, false);
    this.#blockHints(value);
    this.#putBreak();
    this.#whitespace = true;
    let breaks = true;
    for (const ch of value) {
      if (ch === "\n") {
        this.#putBreak();
        breaks = true;
      } else {
        if (breaks) this.#writeIndent();
        this.#put(ch);
        this.#indention = false;
        breaks = false;
      }
    }
  }

  #folded(value: string): void {
    this.#indicator(">", true, false, false);
    this.#blockHints(value);
    this.#putBreak();
    this.#whitespace = true;
    let breaks = true;
    let leadingSpaces = true;
    const chars = [...value];
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i] ?? "";
      if (ch === "\n") {
        if (!breaks && !leadingSpaces) {
          // libyaml looks for further breaks from the start of the value
          // here rather than from the current position; kept as it does.
          let k = 0;
          while (chars[k] === "\n") k++;
          const c = chars[k];
          if (!(c === undefined || isBlankCh(c) || c === "\n")) this.#putBreak();
        }
        this.#putBreak();
        breaks = true;
      } else {
        if (breaks) {
          this.#writeIndent();
          leadingSpaces = isBlankCh(ch);
        }
        this.#put(ch);
        this.#indention = false;
        breaks = false;
      }
    }
  }
}

/** URI-escape the characters a tag cannot carry as written. */
function escapeTag(s: string): string {
  let out = "";
  for (const ch of s) {
    if (/[0-9A-Za-z\-;/?:@&=+$,_.~*'()[\]!]/.test(ch)) out += ch;
    else for (const b of new TextEncoder().encode(ch)) out += `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

/** A double-quoted scalar with libyaml's escapes. */
function doubleQuote(value: string): string {
  let out = '"';
  for (const ch of value) {
    const cp = ch.codePointAt(0) ?? 0;
    if (!isPrintable(cp) || cp === 0xfeff || isBreakCp(cp) || ch === '"' || ch === "\\") {
      switch (cp) {
        case 0x00:
          out += "\\0";
          break;
        case 0x07:
          out += "\\a";
          break;
        case 0x08:
          out += "\\b";
          break;
        case 0x09:
          out += "\\t";
          break;
        case 0x0a:
          out += "\\n";
          break;
        case 0x0b:
          out += "\\v";
          break;
        case 0x0c:
          out += "\\f";
          break;
        case 0x0d:
          out += "\\r";
          break;
        case 0x1b:
          out += "\\e";
          break;
        case 0x22:
          out += '\\"';
          break;
        case 0x5c:
          out += "\\\\";
          break;
        case 0x85:
          out += "\\N";
          break;
        case 0xa0:
          out += "\\_";
          break;
        case 0x2028:
          out += "\\L";
          break;
        case 0x2029:
          out += "\\P";
          break;
        default:
          if (cp <= 0xff) out += `\\x${cp.toString(16).toUpperCase().padStart(2, "0")}`;
          else if (cp <= 0xffff) out += `\\u${cp.toString(16).toUpperCase().padStart(4, "0")}`;
          else out += `\\U${cp.toString(16).toUpperCase().padStart(8, "0")}`;
      }
    } else {
      out += ch;
    }
  }
  return `${out}"`;
}

// ── Plain values ────────────────────────────────────────────────────────────

const OLD_BOOLS = new Set(["y", "Y", "yes", "Yes", "YES", "on", "On", "ON", "n", "N", "no", "No", "NO", "off", "Off", "OFF"]);
const BASE60_FLOAT = /^[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+(?:\.[0-9_]*)?$/;

/**
 * The node `yaml.v3` builds for a plain value (`Node.Encode`): strings,
 * booleans, numbers, null, arrays and objects. A string that would read as
 * another type is double-quoted, a multi-line one is a literal block, and an
 * object's keys are sorted the way `yaml.v3` sorts map keys. An integral
 * number is written as an integer.
 */
export function valueNode(v: unknown): YamlNode {
  const text = encodeYaml(marshalValue(v));
  const n = parseYaml(text);
  if (!n) return newNode("scalar", "!!null", "null");
  clearPositions(n);
  return n;
}

function clearPositions(n: YamlNode): void {
  n.line = 0;
  n.column = 0;
  for (const c of n.content) clearPositions(c);
}

function marshalValue(v: unknown): YamlNode {
  if (v === null || v === undefined) return newNode("scalar", "!!null", "null");
  switch (typeof v) {
    case "string": {
      let style = 0;
      if (v.includes("\n")) style = LiteralStyle;
      else if (resolveTag(v) !== "!!str" || OLD_BOOLS.has(v) || BASE60_FLOAT.test(v)) style = DoubleQuotedStyle;
      return newNode("scalar", "!!str", v, style);
    }
    case "boolean":
      return newNode("scalar", "!!bool", v ? "true" : "false");
    case "number":
      if (Number.isInteger(v) && Math.abs(v) < 2 ** 63) return newNode("scalar", "!!int", BigInt(v).toString());
      return newNode("scalar", "!!float", formatFloat(v));
    case "bigint":
      return newNode("scalar", "!!int", v.toString());
    case "object": {
      if (Array.isArray(v))
        return newNode(
          "sequence",
          "!!seq",
          "",
          0,
          v.map((x) => marshalValue(x)),
        );
      const o = v as Record<string, unknown>;
      const keys = Object.keys(o).sort((a, b) => (keyLess(a, b) ? -1 : keyLess(b, a) ? 1 : 0));
      const content: YamlNode[] = [];
      for (const k of keys) content.push(marshalValue(k), marshalValue(o[k]));
      return newNode("mapping", "!!map", "", 0, content);
    }
    default:
      return marshalValue(String(v));
  }
}

/**
 * A float as `yaml.v3` writes it: Go's 'g' format, with YAML's spellings of
 * the infinities and NaN.
 */
export function formatFloat(f: number): string {
  if (Number.isNaN(f)) return ".nan";
  if (f === Infinity) return ".inf";
  if (f === -Infinity) return "-.inf";
  return goFormatFloat(f);
}

/** Go's strconv.FormatFloat(f, 'g', -1, 64). */
export function goFormatFloat(f: number): string {
  if (Number.isNaN(f)) return "NaN";
  if (f === Infinity) return "+Inf";
  if (f === -Infinity) return "-Inf";
  if (f === 0) return Object.is(f, -0) ? "-0" : "0";
  // toExponential() gives the shortest digits that round-trip.
  const [mant = "", expText = "0"] = f.toExponential().split("e");
  const exp = Number(expText);
  if (exp < -4 || exp >= 21) {
    const e = Math.abs(exp);
    return `${mant}e${exp < 0 ? "-" : "+"}${e < 10 ? "0" : ""}${e}`;
  }
  // Go switches to %e from an exponent of 6 when the shortest digits are
  // used; JavaScript only from 21.
  if (exp >= 6) {
    return `${mant}e+${exp < 10 ? "0" : ""}${exp}`;
  }
  return String(f);
}

function isGoDigit(c: string): boolean {
  return /^\p{Nd}$/u.test(c);
}

function isGoLetter(c: string): boolean {
  return /^\p{L}$/u.test(c);
}

/** yaml.v3's ordering of map keys: numbers inside keys compare by value. */
function keyLess(a: string, b: string): boolean {
  const ar = [...a];
  const br = [...b];
  let digits = false;
  for (let i = 0; i < ar.length && i < br.length; i++) {
    const x = ar[i]!;
    const y = br[i]!;
    if (x === y) {
      digits = isGoDigit(x);
      continue;
    }
    const al = isGoLetter(x);
    const bl = isGoLetter(y);
    if (al && bl) return x.codePointAt(0)! < y.codePointAt(0)!;
    if (al || bl) return digits ? al : bl;
    let an = 0n;
    let bn = 0n;
    if (x === "0" || y === "0") {
      for (let j = i - 1; j >= 0 && isGoDigit(ar[j]!); j--) {
        if (ar[j] !== "0") {
          an = 1n;
          bn = 1n;
          break;
        }
      }
    }
    let ai = i;
    for (; ai < ar.length && isGoDigit(ar[ai]!); ai++) an = an * 10n + BigInt(ar[ai]!.codePointAt(0)! - 48);
    let bi = i;
    for (; bi < br.length && isGoDigit(br[bi]!); bi++) bn = bn * 10n + BigInt(br[bi]!.codePointAt(0)! - 48);
    if (an !== bn) return an < bn;
    if (ai !== bi) return ai < bi;
    return x.codePointAt(0)! < y.codePointAt(0)!;
  }
  return ar.length < br.length;
}

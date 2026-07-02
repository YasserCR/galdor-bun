/**
 * A deliberately small YAML parser covering only the `version: 1` config subset
 * the galdor CLI reads: block mappings, block sequences, nested maps, sequences
 * of maps, and scalar strings / numbers / booleans / null. It exists because
 * Bun ships no YAML parser and this project vendors no dependency for one.
 *
 * Not supported (and not needed by the config schema): flow collections beyond
 * empty `[]`/`{}`, anchors/aliases, multi-document streams, block scalars
 * (`|`/`>`), and complex keys. Unsupported input throws.
 */

/** Parse a YAML document into a plain JS value. Throws on malformed input. */
export function parseYAML(text: string): unknown {
  const lines = tokenize(text);
  if (lines.length === 0) return null;
  const p = new Parser(lines);
  const value = p.parseNode(lines[0]!.indent);
  return value;
}

interface Line {
  indent: number;
  text: string;
}

/** Split into non-blank, comment-stripped lines carrying their indentation. */
function tokenize(src: string): Line[] {
  const out: Line[] = [];
  for (const raw of src.split("\n")) {
    const line = stripComment(raw.replace(/\t/g, "  "));
    if (line.trim() === "" || line.trim() === "---") continue;
    const indent = line.length - line.trimStart().length;
    out.push({ indent, text: line.trimEnd().slice(indent) });
  }
  return out;
}

/** Remove a trailing `# comment`, honoring quotes so a `#` in a value survives. */
function stripComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (c === "'" && !inDouble) inSingle = !inSingle;
    else if (c === '"' && !inSingle) inDouble = !inDouble;
    else if (c === "#" && !inSingle && !inDouble && (i === 0 || line[i - 1] === " " || line[i - 1] === "\t")) {
      return line.slice(0, i);
    }
  }
  return line;
}

class Parser {
  private pos = 0;
  constructor(private readonly lines: Line[]) {}

  /** Parse whatever collection/scalar begins at the given indent. */
  parseNode(indent: number): unknown {
    const line = this.lines[this.pos];
    if (!line) return null;
    if (line.text === "-" || line.text.startsWith("- ")) return this.parseSeq(indent);
    return this.parseMap(indent);
  }

  private parseSeq(indent: number): unknown[] {
    const arr: unknown[] = [];
    while (this.pos < this.lines.length) {
      const line = this.lines[this.pos]!;
      if (line.indent !== indent || !(line.text === "-" || line.text.startsWith("- "))) break;
      const after = line.text === "-" ? "" : line.text.slice(2).trim();
      if (after === "") {
        // Nested block under the dash.
        this.pos++;
        const next = this.lines[this.pos];
        arr.push(next && next.indent > indent ? this.parseNode(next.indent) : null);
      } else if (isKeyLine(after)) {
        // Sequence of maps: "- key: val" — rewrite this line as the map's first
        // entry at a virtual deeper indent, then parse the map there.
        const childIndent = indent + 2;
        this.lines[this.pos] = { indent: childIndent, text: after };
        arr.push(this.parseMap(childIndent));
      } else {
        this.pos++;
        arr.push(parseScalar(after));
      }
    }
    return arr;
  }

  private parseMap(indent: number): Record<string, unknown> {
    const obj: Record<string, unknown> = {};
    while (this.pos < this.lines.length) {
      const line = this.lines[this.pos]!;
      if (line.indent !== indent || line.text === "-" || line.text.startsWith("- ")) break;
      const [key, val] = splitKey(line.text);
      this.pos++;
      if (val !== "") {
        obj[key] = parseScalar(val);
        continue;
      }
      // Empty value: a nested map, a nested/same-indent sequence, or null.
      const next = this.lines[this.pos];
      if (next && (next.text === "-" || next.text.startsWith("- ")) && next.indent >= indent) {
        obj[key] = this.parseSeq(next.indent);
      } else if (next && next.indent > indent) {
        obj[key] = this.parseNode(next.indent);
      } else {
        obj[key] = null;
      }
    }
    return obj;
  }
}

/** True when `s` is a `key: …` line (an unquoted key followed by a colon). */
function isKeyLine(s: string): boolean {
  return splitKeyRaw(s) !== null;
}

/** Split "key: value" into [key, value]; value is "" for a bare "key:". */
function splitKey(s: string): [string, string] {
  const r = splitKeyRaw(s);
  if (r === null) throw new Error(`yaml: expected "key: value", got ${JSON.stringify(s)}`);
  return r;
}

function splitKeyRaw(s: string): [string, string] | null {
  // Find the first colon that is followed by a space or ends the line, honoring
  // quotes so a colon inside a quoted key/value isn't mistaken for the divider.
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === "'" && !inDouble) inSingle = !inSingle;
    else if (c === '"' && !inSingle) inDouble = !inDouble;
    else if (c === ":" && !inSingle && !inDouble && (i + 1 === s.length || s[i + 1] === " ")) {
      const key = s.slice(0, i).trim();
      if (key === "") return null;
      return [unquote(key), s.slice(i + 1).trim()];
    }
  }
  return null;
}

/** Parse a scalar token into string | number | boolean | null | [] | {}. */
function parseScalar(raw: string): unknown {
  const s = raw.trim();
  if (s === "" || s === "~" || s === "null" || s === "Null" || s === "NULL") return null;
  if (s === "[]") return [];
  if (s === "{}") return {};
  if (s === "true" || s === "True" || s === "TRUE") return true;
  if (s === "false" || s === "False" || s === "FALSE") return false;
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) return unquote(s);
  // Inline flow sequence of scalars, e.g. [a, b, c].
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (inner === "") return [];
    return inner.split(",").map((e) => parseScalar(e.trim()));
  }
  if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(s)) {
    const n = Number(s);
    if (!Number.isNaN(n)) return n;
  }
  return s;
}

/** Strip matching surrounding quotes, decoding basic double-quote escapes. */
function unquote(s: string): string {
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/\\(["\\nt])/g, (_m, c) => (c === "n" ? "\n" : c === "t" ? "\t" : c));
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

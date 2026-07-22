/**
 * Frontmatter parsing for OKF concept documents.
 *
 * An OKF concept is a Markdown file whose frontmatter is a YAML mapping
 * delimited by `---`. Rather than pull a full YAML dependency into this package,
 * we parse the small subset the OKF spec's frontmatter actually uses: scalar
 * values, quoted strings, inline `[a, b]` lists and block `- item` lists. This
 * keeps the package dependency-light (galdor core + memory-sqlite only).
 *
 * Conformance is deliberately permissive, per the OKF spec: unknown keys are
 * preserved, and only `type` is required. Authoring tools may enforce the
 * stricter (type, title, description, timestamp) set; that is a policy left to
 * producers, not to this reader.
 */

const DELIM = "---";

/** A parsed frontmatter value: a scalar string or a list of strings. */
export type FrontmatterValue = string | string[];

/**
 * Split a document into its frontmatter text and body.
 *
 * @returns `[frontmatterText, body, present]`; `present` is `false` when the
 * document has no well-formed frontmatter block — the spec's first
 * conformance rule requires one on every concept, so validators need the
 * distinction; the loader itself stays permissive.
 */
export function splitFrontmatter(text: string): [string, string, boolean] {
  const lines = text.split("\n");
  if (lines.length === 0 || (lines[0] ?? "").trim() !== DELIM) return ["", text, false];
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if ((lines[i] ?? "").trim() === DELIM) {
      end = i;
      break;
    }
  }
  // Unterminated frontmatter: treat the whole thing as body rather than
  // rejecting the document (permissive conformance).
  if (end === -1) return ["", text, false];
  const fm = lines.slice(1, end).join("\n");
  let body = lines.slice(end + 1).join("\n");
  if (body.startsWith("\n")) body = body.slice(1);
  return [fm, body, true];
}

/** Parse the frontmatter subset into a key → (string | string[]) map. */
export function parseFrontmatter(fm: string): Record<string, FrontmatterValue> {
  const out: Record<string, FrontmatterValue> = {};
  let curKey = "";
  let block: string[] = [];

  for (const raw of fm.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;

    // A block list item belonging to the previous key.
    if (line.startsWith("- ") && curKey !== "") {
      block.push(coerce(line.slice(2).trim()));
      out[curKey] = [...block];
      continue;
    }

    const kv = splitKeyValue(raw);
    if (!kv) continue;
    block = [];
    const [key, rawVal] = kv;
    curKey = key;
    const val = rawVal.trim();
    if (val === "") {
      out[key] = ""; // may be filled by a following block list
    } else if (val.startsWith("[") && val.endsWith("]")) {
      out[key] = parseInlineList(val);
    } else {
      out[key] = coerce(val);
    }
  }
  return out;
}

/**
 * Split `key: value` on the first colon. The key must be a bare identifier so
 * colons inside values (URIs, timestamps) are not misread as separators.
 */
function splitKeyValue(raw: string): [string, string] | undefined {
  const trimmed = raw.trim();
  const idx = trimmed.indexOf(":");
  if (idx <= 0) return undefined;
  const key = trimmed.slice(0, idx);
  for (const ch of key) if (!isBareKeyChar(ch)) return undefined;
  return [key, trimmed.slice(idx + 1)];
}

function isBareKeyChar(c: string): boolean {
  return /[_a-zA-Z0-9]/.test(c);
}

function parseInlineList(v: string): string[] {
  const inner = v.slice(1, -1).trim();
  if (inner === "") return [];
  return inner.split(",").map((p) => coerce(p.trim()));
}

/**
 * Strip surrounding quotes from a scalar. Booleans and numbers keep their
 * string form — every OKF field this package reads (type, title, tags, …) is a
 * string, so numeric coercion would only lose fidelity round-tripping into
 * metadata.
 */
function coerce(v: string): string {
  const s = v.trim();
  if (s.length >= 2) {
    const first = s[0];
    const last = s[s.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) return s.slice(1, -1);
  }
  return s;
}

/** The value for `key` as a string (`""` when absent or a list). */
export function asString(m: Record<string, FrontmatterValue>, key: string): string {
  const v = m[key];
  return typeof v === "string" ? v : "";
}

/** The value for `key` as a list. A scalar becomes a one-element list; absent → `[]`. */
export function asList(m: Record<string, FrontmatterValue>, key: string): string[] {
  const v = m[key];
  if (v === undefined) return [];
  if (Array.isArray(v)) return v;
  return v === "" ? [] : [v];
}

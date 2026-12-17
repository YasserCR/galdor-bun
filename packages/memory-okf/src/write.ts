/**
 * Producer side: writing OKF back to disk. {@link marshalConcept} renders one
 * concept and {@link writeBundle} writes a whole bundle (concepts plus
 * `index.md` and `log.md`).
 *
 * A concept that was read from a file keeps its frontmatter text:
 * `marshalConcept` rewrites only the keys whose values changed and leaves
 * every other line as it was (§4), and keys it does not know stay in place
 * (§4.1). A concept built in code gets a fresh frontmatter block.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { conceptsToWrite } from "./compat.ts";
import type { Attester, Concept, Executor, Generated, Parameter, Source, Verification, Window } from "./concept.ts";
import { decodeConcept } from "./concept.ts";
import { type Frontmatter, okfState } from "./frontmatter.ts";
import { dateOf, dirTitle, type Index, type Log, OKF_VERSION_KEY, parseIndex } from "./indexfile.ts";
import type { Bundle } from "./okfbundle.ts";
import { joinPath, trimSpace } from "./paths.ts";
import { encodeYaml, FlowStyle, newNode, valueNode, type YamlNode } from "./yaml.ts";

const DELIM = "---";

/** Thrown by {@link marshalConcept} for a concept without a type: such a file would not be a concept (§3.2). */
export class NoTypeError extends Error {
  constructor() {
    super("okf: concept has no type");
    this.name = "NoTypeError";
  }
}

/** How one defined frontmatter key is read from and written to a concept. */
interface ConceptKey {
  name: string;
  /** The value in a canonical form, for comparing an edited concept with the file. */
  get: (c: Concept) => unknown;
  enc: (c: Concept) => YamlNode | undefined;
}

// ── Canonical forms ─────────────────────────────────────────────────────────

/** Map empty values to `null` so an empty list, map or string equals an absent one. */
function normalize(v: unknown): unknown {
  if (v === undefined || v === null || v === "") return null;
  if (Array.isArray(v)) return v.length === 0 ? null : v;
  if (typeof v === "object" && Object.keys(v).length === 0) return null;
  return v;
}

function ext(e: Record<string, unknown> | undefined): Record<string, unknown> | null {
  return e && Object.keys(e).length > 0 ? e : null;
}

function canonWindow(w: Window | undefined): unknown {
  return w ? { from: w.from ?? "", to: w.to ?? "", ext: ext(w.extensions) } : null;
}

function canonByAt(g: Generated | Verification): unknown {
  return { by: g.by ?? "", at: g.at ?? "", ext: ext(g.extensions) };
}

function canonSource(s: Source): unknown {
  return {
    id: s.id ?? "",
    resource: s.resource ?? "",
    title: s.title ?? "",
    author: s.author ?? "",
    usageCount: s.usageCount ?? null,
    lastModified: s.lastModified ?? "",
    usageWindow: canonWindow(s.usageWindow),
    ext: ext(s.extensions),
  };
}

function canonParameter(p: Parameter): unknown {
  return { name: p.name ?? "", type: p.type ?? "", required: p.required ?? false, ext: ext(p.extensions) };
}

function canonExecutor(e: Executor | undefined): unknown {
  return e ? { resource: e.resource ?? "", receipt: e.receipt ?? [], ext: ext(e.extensions) } : null;
}

function canonAttester(a: Attester | undefined): unknown {
  return a ? { resource: a.resource ?? "", ext: ext(a.extensions) } : null;
}

/** Deep equality of plain values: arrays, plain objects and primitives. */
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const ak = Object.keys(ao);
  if (ak.length !== Object.keys(bo).length) return false;
  return ak.every((k) => Object.hasOwn(bo, k) && deepEqual(ao[k], bo[k]));
}

// ── Node builders ───────────────────────────────────────────────────────────

function keyNode(k: string): YamlNode {
  return newNode("scalar", "!!str", k);
}

/**
 * A string, quoted when a plain scalar would read as a number, boolean,
 * timestamp or null (§4). Empty means absent.
 */
function strNode(s: string | undefined): YamlNode | undefined {
  return s === undefined || s === "" ? undefined : valueNode(s);
}

function strList(vs: string[] | undefined): YamlNode | undefined {
  if (!vs || vs.length === 0) return undefined;
  return newNode(
    "sequence",
    "!!seq",
    "",
    FlowStyle,
    vs.map((v) => valueNode(v)),
  );
}

function sortedKeys(o: Record<string, unknown> | Map<string, unknown> | Set<string> | undefined): string[] {
  if (!o) return [];
  const keys = o instanceof Map || o instanceof Set ? [...o.keys()] : Object.keys(o);
  return keys.sort();
}

/** A mapping from ordered pairs (absent values skipped) followed by extension keys, sorted. */
function mapping(flow: boolean, pairs: [string, YamlNode | undefined][], extensions: Record<string, unknown> | undefined): YamlNode {
  const m = newNode("mapping", "!!map", "", flow ? FlowStyle : 0);
  for (const [k, v] of pairs) if (v) m.content.push(keyNode(k), v);
  for (const k of sortedKeys(extensions)) m.content.push(keyNode(k), valueNode(extensions?.[k]));
  return m;
}

/** Whether a small mapping can be written in flow style (`{ by, at }`): its extension values, if any, are all scalars. */
function flowable(extensions: Record<string, unknown> | undefined): boolean {
  return Object.values(extensions ?? {}).every(
    (v) => v === null || v === undefined || ["string", "boolean", "number", "bigint"].includes(typeof v),
  );
}

function generatedNode(g: Generated | undefined): YamlNode | undefined {
  if (!g) return undefined;
  return mapping(
    flowable(g.extensions),
    [
      ["by", strNode(g.by)],
      ["at", strNode(g.at)],
    ],
    g.extensions,
  );
}

function verifiedNode(vs: Verification[]): YamlNode | undefined {
  if (vs.length === 0) return undefined;
  return newNode(
    "sequence",
    "!!seq",
    "",
    0,
    vs.map((v) =>
      mapping(
        flowable(v.extensions),
        [
          ["by", strNode(v.by)],
          ["at", strNode(v.at)],
        ],
        v.extensions,
      ),
    ),
  );
}

function windowNode(w: Window | undefined): YamlNode | undefined {
  if (!w) return undefined;
  return mapping(
    flowable(w.extensions),
    [
      ["from", strNode(w.from)],
      ["to", strNode(w.to)],
    ],
    w.extensions,
  );
}

function sourcesNode(ss: Source[]): YamlNode | undefined {
  if (ss.length === 0) return undefined;
  return newNode(
    "sequence",
    "!!seq",
    "",
    0,
    ss.map((s) =>
      mapping(
        false,
        [
          ["id", strNode(s.id)],
          ["resource", strNode(s.resource)],
          ["title", strNode(s.title)],
          ["author", strNode(s.author)],
          ["usage_count", s.usageCount !== undefined ? valueNode(Math.trunc(s.usageCount)) : undefined],
          ["last_modified", strNode(s.lastModified)],
          ["usage_window", windowNode(s.usageWindow)],
        ],
        s.extensions,
      ),
    ),
  );
}

function parametersNode(ps: Parameter[]): YamlNode | undefined {
  if (ps.length === 0) return undefined;
  return newNode(
    "sequence",
    "!!seq",
    "",
    0,
    ps.map((p) =>
      mapping(
        flowable(p.extensions),
        [
          ["name", strNode(p.name)],
          ["type", strNode(p.type)],
          ["required", p.required ? valueNode(true) : undefined],
        ],
        p.extensions,
      ),
    ),
  );
}

function executorNode(e: Executor | undefined): YamlNode | undefined {
  if (!e) return undefined;
  return mapping(
    false,
    [
      ["resource", strNode(e.resource)],
      ["receipt", strList(e.receipt)],
    ],
    e.extensions,
  );
}

function attesterNode(a: Attester | undefined): YamlNode | undefined {
  if (!a) return undefined;
  return mapping(false, [["resource", strNode(a.resource)]], a.extensions);
}

/** The defined keys, in the order a new file lists them. */
const CONCEPT_KEYS: ConceptKey[] = [
  { name: "type", get: (c) => c.type, enc: (c) => strNode(c.type) },
  { name: "title", get: (c) => c.title, enc: (c) => strNode(c.title) },
  { name: "description", get: (c) => c.description, enc: (c) => strNode(c.description) },
  { name: "resource", get: (c) => c.resource, enc: (c) => strNode(c.resource) },
  { name: "tags", get: (c) => c.tags, enc: (c) => strList(c.tags) },
  { name: "status", get: (c) => c.status, enc: (c) => strNode(c.status) },
  { name: "superseded_by", get: (c) => c.supersededBy, enc: (c) => strNode(c.supersededBy) },
  { name: "generated", get: (c) => (c.generated ? canonByAt(c.generated) : null), enc: (c) => generatedNode(c.generated) },
  { name: "verified", get: (c) => c.verified.map(canonByAt), enc: (c) => verifiedNode(c.verified) },
  { name: "stale_after", get: (c) => c.staleAfter, enc: (c) => strNode(c.staleAfter) },
  { name: "runtime", get: (c) => c.runtime, enc: (c) => strNode(c.runtime) },
  { name: "parameters", get: (c) => c.parameters.map(canonParameter), enc: (c) => parametersNode(c.parameters) },
  { name: "computation", get: (c) => c.computation, enc: (c) => strNode(c.computation) },
  { name: "executor", get: (c) => canonExecutor(c.executor), enc: (c) => executorNode(c.executor) },
  { name: "attester", get: (c) => canonAttester(c.attester), enc: (c) => attesterNode(c.attester) },
  { name: "sources", get: (c) => c.sources.map(canonSource), enc: (c) => sourcesNode(c.sources) },
  { name: "usage_window", get: (c) => canonWindow(c.usageWindow), enc: (c) => windowNode(c.usageWindow) },
  { name: "timestamp", get: (c) => c.timestamp, enc: (c) => strNode(c.timestamp) },
];

/** One frontmatter key to render. No node means the key is absent; `same` means the value equals what the file has. */
interface FmEntry {
  key: string;
  node: YamlNode | undefined;
  same: boolean;
}

// ── Rendering ───────────────────────────────────────────────────────────────

/**
 * Render a concept as an OKF Markdown file: the frontmatter block, then the
 * body. For a concept read from a file, only the frontmatter keys whose
 * values changed are rewritten and every other line stays as written; an
 * untouched concept comes back byte for byte.
 *
 * @throws {NoTypeError} when the concept has no type.
 */
export function marshalConcept(c: Concept): string {
  if (trimSpace(c.type) === "") throw new NoTypeError();
  const fmRead = c[okfState]?.fm;
  const orig = fmRead && fmRead.state === "ok" ? decodeConcept(c.id, fmRead).concept : undefined;
  const entries: FmEntry[] = CONCEPT_KEYS.map((k) => ({
    key: k.name,
    node: k.enc(c),
    same: orig !== undefined && deepEqual(normalize(k.get(orig)), normalize(k.get(c))),
  }));
  entries.push(...extensionEntries(orig?.extensions, c.extensions, orig !== undefined));
  const fm = orig !== undefined ? fmRead : undefined;
  const { raw, same } = renderFrontmatter(fm, entries);
  if (same && fm) return fm.head + c.body;
  let out = `${DELIM}\n${raw}${DELIM}\n`;
  if (orig === undefined && !c.body.startsWith("\n")) out += "\n";
  out += c.body;
  if (!c.body.endsWith("\n")) out += "\n";
  return out;
}

/** Pair the extension keys a file had with the current ones. A key the caller removed becomes an entry with no node. */
function extensionEntries(
  orig: Record<string, unknown> | undefined,
  cur: Record<string, unknown> | undefined,
  haveOrig: boolean,
): FmEntry[] {
  const keys = new Set([...Object.keys(orig ?? {}), ...Object.keys(cur ?? {})]);
  return sortedKeys(keys).map((k) => {
    const present = cur !== undefined && Object.hasOwn(cur, k);
    const v = present ? cur[k] : undefined;
    const had = orig !== undefined && Object.hasOwn(orig, k);
    return {
      key: k,
      node: present ? valueNode(v) : undefined,
      same: haveOrig && had === present && deepEqual(normalize(had ? orig?.[k] : undefined), normalize(v)),
    };
  });
}

/**
 * The text between the delimiter lines. With no original block it encodes
 * the entries in order. With one, it returns the original text when nothing
 * changed (`same` is true), and otherwise splices only the changed keys into
 * it.
 */
function renderFrontmatter(fm: Frontmatter | undefined, entries: FmEntry[]): { raw: string; same: boolean } {
  if (!fm?.node) {
    const m = newNode("mapping", "!!map");
    for (const e of entries) if (e.node) m.content.push(keyNode(e.key), e.node);
    if (m.content.length === 0) return { raw: "", same: false };
    return { raw: encodeYaml(m), same: false };
  }
  const byKey = new Map(entries.map((e) => [e.key, e]));
  if (entries.every((e) => e.same)) return { raw: fm.raw, same: true };
  const spliced = splice(fm, fm.node, entries, byKey);
  if (spliced !== undefined) return { raw: spliced, same: false };
  // The block cannot be edited line by line (a flow mapping, or keys sharing
  // a line): rebuild it, keeping unchanged value nodes.
  const m = newNode("mapping", "!!map");
  const seen = new Set<string>();
  for (let i = 0; i + 1 < fm.node.content.length; i += 2) {
    const k = fm.node.content[i]!;
    seen.add(k.value);
    const e = byKey.get(k.value);
    if (!e || e.same) m.content.push(k, fm.node.content[i + 1]!);
    else if (e.node) m.content.push(k, e.node);
  }
  for (const e of entries) if (!seen.has(e.key) && e.node) m.content.push(keyNode(e.key), e.node);
  return { raw: encodeYaml(m), same: false };
}

/**
 * Edit the original block line by line: each changed top-level key has its
 * lines replaced, removed keys lose theirs, new keys are appended, and every
 * other line (comments included) stays as written. `undefined` when the
 * block's layout does not allow it.
 */
function splice(fm: Frontmatter, m: YamlNode, entries: FmEntry[], byKey: Map<string, FmEntry>): string | undefined {
  if ((m.style & FlowStyle) !== 0) return undefined;
  const lines = fm.raw.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const spans: { key: string; start: number; end: number }[] = [];
  for (let i = 0; i + 1 < m.content.length; i += 2) {
    const k = m.content[i]!;
    if (k.line < 1 || k.column !== 1) return undefined;
    const last = spans[spans.length - 1];
    if (last && last.start >= k.line - 1) return undefined;
    spans.push({ key: k.value, start: k.line - 1, end: 0 });
  }
  spans.forEach((s, i) => {
    let end = i + 1 < spans.length ? spans[i + 1]!.start : lines.length;
    // Trailing blank and comment lines belong to the gap, not the key.
    while (end > s.start + 1 && isGapLine(lines[end - 1] ?? "")) end--;
    s.end = end;
  });
  let out = lines.slice(0, spans.length > 0 ? spans[0]!.start : 0).join("");
  const seen = new Set<string>();
  spans.forEach((s, i) => {
    seen.add(s.key);
    const e = byKey.get(s.key);
    if (!e || e.same) out += lines.slice(s.start, s.end).join("");
    else if (e.node) out += encodePair(s.key, e.node);
    out += lines.slice(s.end, i + 1 < spans.length ? spans[i + 1]!.start : lines.length).join("");
  });
  for (const e of entries) {
    if (seen.has(e.key) || !e.node) continue;
    if (out.length > 0 && !out.endsWith("\n")) out += "\n";
    out += encodePair(e.key, e.node);
  }
  return out;
}

function isGapLine(l: string): boolean {
  return trimSpace(l) === "" || l.startsWith("#");
}

/** One `key: value` entry. */
function encodePair(key: string, v: YamlNode): string {
  return encodeYaml(newNode("mapping", "!!map", "", 0, [keyNode(key), v]));
}

// ── Whole bundles ───────────────────────────────────────────────────────────

/**
 * Write the bundle under `root`: one file per concept (at its id plus ".md",
 * creating directories as needed), and each `index.md` and `log.md` the
 * bundle holds. Synthesized indexes are not written. Assets and non-concept
 * Markdown files are not part of a bundle's content, so writing over the
 * directory the bundle was read from leaves them as they are.
 *
 * World-readable permissions are correct here: an OKF bundle is shareable
 * knowledge meant to be committed to git and distributed (§3), not a secret.
 */
export function writeBundle(root: string, bundle: Bundle): void {
  for (const c of conceptsToWrite(bundle)) {
    let data: string;
    try {
      data = marshalConcept(c);
    } catch (e) {
      throw new Error(`${c.id}: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
    }
    writeFile(root, `${c.id}.md`, data);
  }
  for (const dir of [...bundle.indexes.keys()].sort()) {
    const idx = bundle.indexes.get(dir)!;
    if (idx.synthesized) continue;
    writeFile(root, joinPath(dir, "index.md"), marshalIndex(idx));
  }
  for (const dir of [...bundle.logs.keys()].sort()) writeFile(root, joinPath(dir, "log.md"), marshalLog(bundle.logs.get(dir)!));
}

function writeFile(root: string, rel: string, data: string): void {
  const p = join(root, ...rel.split("/"));
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, data, "utf8");
}

/**
 * Render an `index.md`. Only the bundle root carries frontmatter (§8). An
 * existing root block is kept as written, with only changed metadata keys
 * rewritten, as §8.1 requires of regenerators.
 */
export function marshalIndex(idx: Index): string {
  const fm = idx[okfState]?.fm;
  let out = "";
  if (idx.dir === "" && fm && (fm.state === "invalid" || fm.state === "duplicate") && fm.head !== "") {
    // A block this package cannot read is still the bundle's to keep.
    out += `${fm.head}\n`;
  } else if (idx.dir === "") {
    const { raw, same } = indexFrontmatter(idx, fm);
    if (same && fm) out += `${fm.head}\n`;
    else if (raw !== "") out += `${DELIM}\n${raw}${DELIM}\n\n`;
  }
  return `${out}${idx.body.replace(/\n+$/, "")}\n`;
}

function indexFrontmatter(idx: Index, read: Frontmatter | undefined): { raw: string; same: boolean } {
  const fm = read?.state === "ok" ? read : undefined;
  const orig = fm ? parseIndex("", fm.head) : undefined;
  let title = idx.title;
  let origTitle = orig?.title ?? "";
  if (title === dirTitle(idx.dir) && (!orig || orig.title === dirTitle(idx.dir))) {
    // The derived display title, not one the file declared.
    title = "";
    origTitle = "";
  }
  const entries: FmEntry[] = [
    { key: OKF_VERSION_KEY, node: strNode(idx.version), same: orig !== undefined && orig.version === idx.version },
    { key: "title", node: strNode(title), same: orig !== undefined && origTitle === title },
    { key: "description", node: strNode(idx.description), same: orig !== undefined && orig.description === idx.description },
    { key: "license", node: strNode(idx.license), same: orig !== undefined && (orig.license ?? "") === (idx.license ?? "") },
    ...extensionEntries(orig?.extensions, idx.extensions, orig !== undefined),
  ];
  return renderFrontmatter(fm, entries);
}

/**
 * Render a `log.md` in §9's form: `## YYYY-MM-DD` headings in entry order
 * (newest first by convention), each followed by its `* **Kind**: text`
 * items. Entries without a date come first; an entry with a full date-time
 * is grouped under its date.
 */
export function marshalLog(log: Log): string {
  let out = "# Update Log\n";
  let currentDate = "";
  for (const e of log.entries) {
    const d = dateOf(e.timestamp);
    if (d !== currentDate && d !== "") {
      out += `\n## ${d}\n`;
      currentDate = d;
    }
    out += `* ${e.kind !== "" ? `**${e.kind}**: ` : ""}${e.text}\n`;
  }
  return out;
}

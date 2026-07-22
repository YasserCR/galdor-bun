/**
 * Loading and chunking Open Knowledge Format (OKF) bundles.
 *
 * A bundle is a directory tree of Markdown files with YAML frontmatter, one
 * `.md` per concept, with markdown links between concepts forming a directed
 * graph. `index.md` and `log.md` are reserved: they are never concepts —
 * {@link loadBundle} parses them into the bundle's navigation layer instead.
 */

import { readdirSync, readFileSync } from "node:fs";
import { basename, join, posix } from "node:path";
import type { Chunk, Document } from "@galdor/core/memory";
import { asList, asString, parseFrontmatter, splitFrontmatter } from "./frontmatter.ts";

/**
 * Metadata keys populated on every Document/Chunk loaded from a bundle. They
 * mirror the OKF frontmatter fields (plus the derived concept id and resolved
 * outlinks). Values are strings; list-valued fields (tags, outlinks) are
 * comma-joined so they round-trip through the string-keyed metadata contract.
 */
export const MetaType = "type";
export const MetaTitle = "title";
export const MetaDesc = "description";
/** Comma-joined. */
export const MetaTags = "tags";
/** `resource://` URI. */
export const MetaResource = "resource";
/** ISO 8601. */
export const MetaTimestamp = "timestamp";
export const MetaConceptID = "concept_id";
/** Comma-joined concept ids. */
export const MetaOutlinks = "outlinks";
/**
 * Labels a chunk carved from a conventional OKF body section: `"schema"`,
 * `"examples"` or `"citations"`. Only set on per-section chunks (i.e. when a
 * concept is large enough to split by heading); filter on it with
 * `query.filter[MetaSection]`.
 */
export const MetaSection = "section";
/**
 * Prefixes producer-defined frontmatter keys the spec doesn't standardize
 * (§4.1 Extensions): a concept with `env: prod` carries
 * `metadata["fm.env"] === "prod"`. List values keep the inline `[a, b]` form.
 * The prefix keeps producer keys from colliding with this package's own
 * metadata keys, and `marshal` writes them back so round-tripping preserves
 * unknown keys, as the spec asks of consumers.
 */
export const MetaExtraPrefix = "fm.";

/** The §4.1 fields with dedicated metadata keys; anything else is an extension. */
const STANDARD_FRONTMATTER_KEYS = new Set([MetaType, MetaTitle, MetaDesc, MetaTags, MetaResource, MetaTimestamp]);

/**
 * Concept bodies longer than this get split by their top-level `#` headings so
 * deep sections stay independently retrievable. Matches the OKF reference
 * engine's default.
 */
const CHUNK_CHAR_THRESHOLD = 1200;

const LINK_RE = /\[[^\]]+\]\(([^)]+)\)/g;
const HEADING_RE = /^#[ \t]+(.+)$/gm;
const NON_SLUG_RE = /[^a-z0-9]+/g;
const EXTERNAL_RE = /^(?:https?:\/\/|mailto:)/;

/** A bundle as an in-memory map of `relative/path.md` → file contents. */
export type BundleFiles = Record<string, string>;

/** What {@link load} returns: the concepts plus any non-fatal warnings. */
export interface LoadResult {
  documents: Document[];
  /** Missing recommended fields, broken links — non-fatal. */
  warnings: string[];
}

/**
 * Read every `.md` file under a directory into a {@link BundleFiles} map with
 * bundle-relative, forward-slash keys.
 */
export function readBundleDir(root: string): BundleFiles {
  const files: BundleFiles = {};
  // `recursive` needs Node >= 20 / Bun; both are above our floor.
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    if (!entry.name.endsWith(".md")) continue;
    // `parentPath` is where the entry lives; make the key bundle-relative.
    const dir = (entry as unknown as { parentPath?: string; path?: string }).parentPath ?? (entry as unknown as { path: string }).path;
    const abs = join(dir, entry.name);
    const rel = posix.normalize(
      abs
        .slice(root.length)
        .replace(/^[/\\]/, "")
        .split("\\")
        .join("/"),
    );
    files[rel] = readFileSync(abs, "utf8");
  }
  return files;
}

/**
 * Read an OKF bundle's concepts from a directory on disk.
 *
 * Only an unreadable bundle root is a hard error; missing recommended fields
 * and broken links surface as {@link LoadResult.warnings}. This reads only the
 * concepts — use `loadBundle` when you also need the spec's navigational
 * material (index.md progressive disclosure, log.md history, the declared
 * okf_version and the link graph).
 *
 * @param root - Directory to treat as the bundle root.
 */
export function load(root: string): LoadResult {
  return loadFiles(readBundleDir(root));
}

/**
 * {@link load} over an in-memory file map, so a bundle can be embedded in the
 * binary or served from any source rather than read from disk.
 *
 * @param files - `relative/path.md` → contents. Non-`.md` and reserved files are ignored.
 */
export function loadFiles(files: BundleFiles): LoadResult {
  const { concepts } = classifyFiles(files);
  const { documents, warnings } = buildConcepts(files, concepts);
  return { documents, warnings };
}

/**
 * The classified markdown paths of a bundle: concept documents versus the
 * reserved `index.md` / `log.md` files, each list sorted.
 *
 * @internal Shared with `loadBundle`; not part of the public API surface.
 */
export function classifyFiles(files: BundleFiles): { concepts: string[]; indexes: string[]; logs: string[] } {
  const concepts: string[] = [];
  const indexes: string[] = [];
  const logs: string[] = [];
  for (const p of Object.keys(files)) {
    if (!p.endsWith(".md")) continue;
    switch (basename(p)) {
      case "index.md":
        indexes.push(p);
        break;
      case "log.md":
        logs.push(p);
        break;
      default:
        concepts.push(p);
    }
  }
  concepts.sort();
  indexes.sort();
  logs.sort();
  return { concepts, indexes, logs };
}

/**
 * Parse the concept files into Documents. Also reports the ids of concepts
 * lacking a frontmatter block — a conformance fact `validate` reports.
 *
 * @internal Shared with `loadBundle`.
 */
export function buildConcepts(
  files: BundleFiles,
  mdPaths: string[],
): { documents: Document[]; warnings: string[]; noFrontmatter: string[] } {
  interface Raw {
    conceptId: string;
    docDir: string;
    fm: Record<string, string | string[]>;
    body: string;
  }
  const raws: Raw[] = [];
  const idSet = new Set<string>();
  const warnings: string[] = [];
  const noFrontmatter: string[] = [];

  for (const p of mdPaths) {
    const conceptId = p.replace(/\.md$/, "");
    const [fmText, body, present] = splitFrontmatter(files[p] ?? "");
    if (!present) noFrontmatter.push(conceptId);
    const fm = parseFrontmatter(fmText);
    if (asString(fm, MetaType) === "") warnings.push(`${conceptId}: missing required frontmatter field: type`);
    const dir = posix.dirname(p);
    raws.push({ conceptId, docDir: dir === "." ? "" : dir, fm, body });
    idSet.add(conceptId);
  }

  const documents: Document[] = [];
  for (const r of raws) {
    const { outlinks, broken } = resolveLinks(r.body, r.docDir, idSet, r.conceptId);
    for (const b of broken) warnings.push(`${r.conceptId}: broken link -> ${b}`);
    const tags = asList(r.fm, MetaTags);
    const title = asString(r.fm, MetaTitle) || lastSegment(r.conceptId);
    const metadata: Record<string, string> = {
      [MetaType]: asString(r.fm, MetaType),
      [MetaTitle]: title,
      [MetaDesc]: asString(r.fm, MetaDesc),
      [MetaTags]: tags.join(","),
      [MetaResource]: asString(r.fm, MetaResource),
      [MetaTimestamp]: asString(r.fm, MetaTimestamp),
      [MetaConceptID]: r.conceptId,
      [MetaOutlinks]: outlinks.join(","),
    };
    // Producer-defined keys (§4.1 Extensions) ride along under the fm.
    // prefix so round-tripping through `marshal` preserves them.
    for (const [key, val] of Object.entries(r.fm)) {
      if (STANDARD_FRONTMATTER_KEYS.has(key)) continue;
      metadata[MetaExtraPrefix + key] = encodeExtra(val);
    }
    documents.push({ id: r.conceptId, source: `${r.conceptId}.md`, text: r.body, metadata });
  }
  return { documents, warnings, noFrontmatter };
}

/**
 * Flatten a frontmatter value (scalar or list) into the string-keyed metadata
 * contract. Lists keep the YAML inline form so `marshal` can write them back
 * verbatim and they reparse as lists.
 */
function encodeExtra(v: string | string[]): string {
  return Array.isArray(v) ? `[${v.join(", ")}]` : v;
}

/**
 * Turn loaded documents into retrieval chunks, concept-first: one chunk per
 * concept, unless the body is large, in which case it is split by top-level `#`
 * headings.
 *
 * Every chunk's indexed text is prefixed with the concept's title, description,
 * tags and resource so a lexical (BM25) index matches on those fields even
 * though the store only indexes the chunk body. A chunk carved from a
 * conventional section (`# Schema` / `# Examples` / `# Citations`) carries
 * {@link MetaSection} so callers can filter by section.
 */
export function chunkConcepts(docs: Document[]): Chunk[] {
  const chunks: Chunk[] = [];
  for (const d of docs) {
    const header = chunkHeader(d);
    if (d.text.length <= CHUNK_CHAR_THRESHOLD) {
      chunks.push({ id: d.id, documentId: d.id, index: 0, text: `${header}\n${d.text}`, ...(d.metadata ? { metadata: d.metadata } : {}) });
      continue;
    }
    let idx = 0;
    for (const sec of splitByHeading(d.text)) {
      if (sec.text.trim() === "") continue;
      let slug = sec.heading
        .toLowerCase()
        .replace(NON_SLUG_RE, "-")
        .replace(/^-+|-+$/g, "");
      if (slug === "") slug = "body";
      const crumb = sec.heading !== "" ? `${d.id} > ${sec.heading}` : d.id;
      // A conventional section heading tags the chunk so callers can filter
      // by section; only then is the metadata copied — ordinary chunks keep
      // sharing the document's object.
      let metadata = d.metadata;
      const section = conventionalSection(sec.heading);
      if (section !== "") metadata = { ...(d.metadata ?? {}), [MetaSection]: section };
      chunks.push({
        id: `${d.id}#${slug}`,
        documentId: d.id,
        index: idx,
        text: `${header}\n${crumb}\n${sec.text}`,
        ...(metadata ? { metadata } : {}),
      });
      idx++;
    }
  }
  return chunks;
}

/** The folded "title. description tags: … resource: …" line prefixed onto every chunk. */
function chunkHeader(d: Document): string {
  const m = d.metadata ?? {};
  const tags = (m[MetaTags] ?? "").split(",").join(", ");
  let h = `${m[MetaTitle] ?? ""}. ${m[MetaDesc] ?? ""} tags: ${tags}`;
  // Fold the resource URI in too, so a query naming the physical resource (a
  // warehouse table, a URL) matches the concept even though the URI lives in
  // frontmatter, not the body.
  const res = m[MetaResource] ?? "";
  if (res !== "") h += ` resource: ${res}`;
  return h;
}

/**
 * Map a top-level heading to its OKF conventional section label, or `""` when
 * the heading is not one of them.
 *
 * @internal Shared with the citations parser.
 */
export function conventionalSection(heading: string): string {
  switch (heading.trim().toLowerCase()) {
    case "schema":
      return "schema";
    case "examples":
      return "examples";
    case "citations":
      return "citations";
    default:
      return "";
  }
}

/** A body section delimited by top-level `#` headings. @internal */
export interface Section {
  heading: string;
  text: string;
}

/**
 * Split a body into sections at each top-level `#` heading.
 *
 * @internal Shared with the citations parser.
 */
export function splitByHeading(body: string): Section[] {
  const locs = [...body.matchAll(HEADING_RE)];
  if (locs.length === 0) return [{ heading: "", text: body }];

  const out: Section[] = [];
  const first = locs[0]!;
  if (first.index! > 0) {
    const pre = body.slice(0, first.index).trim();
    if (pre !== "") out.push({ heading: "", text: pre });
  }
  for (let i = 0; i < locs.length; i++) {
    const m = locs[i]!;
    const start = m.index! + m[0].length;
    const end = i + 1 < locs.length ? locs[i + 1]!.index! : body.length;
    out.push({ heading: (m[1] ?? "").trim(), text: body.slice(start, end).trim() });
  }
  return out;
}

/**
 * Extract markdown links from a body and resolve each to a concept id in the
 * bundle.
 *
 * @internal Shared with `validate`.
 */
export function resolveLinks(body: string, docDir: string, idSet: Set<string>, self: string): { outlinks: string[]; broken: string[] } {
  const outlinks: string[] = [];
  const broken: string[] = [];
  const seen = new Set<string>();
  for (const m of body.matchAll(LINK_RE)) {
    const target = resolveLink(m[1] ?? "", docDir);
    if (target === "") continue;
    if (idSet.has(target)) {
      if (target !== self && !seen.has(target)) {
        seen.add(target);
        outlinks.push(target);
      }
    } else {
      broken.push(target);
    }
  }
  return { outlinks, broken };
}

/** Statelessly (no `g` flag) matches a markdown link anywhere in a line. */
const HAS_LINK_RE = /\[[^\]]+\]\(([^)]+)\)/;

/** Whether a body line contains a markdown link. @internal Shared with `validate`. */
export function containsMarkdownLink(line: string): boolean {
  return HAS_LINK_RE.test(line);
}

/**
 * Resolve one markdown link target to a concept id, or `""` if it is external
 * or escapes the bundle. Supports bundle-absolute (`/tables/x.md`) and
 * document-relative (`../x.md`) forms.
 *
 * Exported for tests; not part of the package's public API (the entry point
 * does not re-export it).
 */
export function resolveLink(target: string, docDir: string): string {
  let t = target;
  const hash = t.indexOf("#");
  if (hash >= 0) t = t.slice(0, hash);
  t = t.trim();
  if (t === "" || EXTERNAL_RE.test(t)) return "";
  const abs = t.startsWith("/") ? posix.normalize(t.slice(1)) : posix.normalize(posix.join(docDir, t));
  if (abs === ".." || abs.startsWith("../")) return "";
  return abs.replace(/\.md$/, "");
}

/** The last path segment of a concept id. @internal */
export function lastSegment(id: string): string {
  const i = id.lastIndexOf("/");
  return i >= 0 ? id.slice(i + 1) : id;
}

/** The parent directory of a concept id (`""` = bundle root). @internal */
export function dirOfId(id: string): string {
  const d = posix.dirname(id);
  return d === "." || d === "/" ? "" : d;
}

/**
 * Map the spellings of "the bundle root" (`"."`, `"/"`) to `""` and strip a
 * trailing slash, so callers can pass whatever is handy.
 *
 * @internal
 */
export function normalizeDir(dir: string): string {
  if (dir === "." || dir === "/") return "";
  return dir.endsWith("/") ? dir.slice(0, -1) : dir;
}

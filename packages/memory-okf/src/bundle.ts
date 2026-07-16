/**
 * Loading and chunking Open Knowledge Format (OKF) bundles.
 *
 * A bundle is a directory tree of Markdown files with YAML frontmatter, one
 * `.md` per concept, with markdown links between concepts forming a directed
 * graph. `index.md` and `log.md` are reserved and skipped.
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
 * Concept bodies longer than this get split by their top-level `#` headings so
 * deep sections stay independently retrievable. Matches the OKF reference
 * engine's default.
 */
const CHUNK_CHAR_THRESHOLD = 1200;

const RESERVED = new Set(["index.md", "log.md"]);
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
 * Read an OKF bundle from a directory on disk.
 *
 * Only an unreadable bundle root is a hard error; missing recommended fields
 * and broken links surface as {@link LoadResult.warnings}.
 *
 * @param root - Directory to treat as the bundle root.
 */
export function load(root: string): LoadResult {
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
  return loadFiles(files);
}

/**
 * {@link load} over an in-memory file map, so a bundle can be embedded in the
 * binary or served from any source rather than read from disk.
 *
 * @param files - `relative/path.md` → contents. Non-`.md` and reserved files are ignored.
 */
export function loadFiles(files: BundleFiles): LoadResult {
  const mdPaths = Object.keys(files)
    .filter((p) => p.endsWith(".md") && !RESERVED.has(basename(p)))
    .sort();

  interface Raw {
    conceptId: string;
    docDir: string;
    fm: Record<string, string | string[]>;
    body: string;
  }
  const raws: Raw[] = [];
  const idSet = new Set<string>();
  const warnings: string[] = [];

  for (const p of mdPaths) {
    const conceptId = p.replace(/\.md$/, "");
    const [fmText, body] = splitFrontmatter(files[p] ?? "");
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
    documents.push({
      id: r.conceptId,
      source: `${r.conceptId}.md`,
      text: r.body,
      metadata: {
        [MetaType]: asString(r.fm, MetaType),
        [MetaTitle]: title,
        [MetaDesc]: asString(r.fm, MetaDesc),
        [MetaTags]: tags.join(","),
        [MetaResource]: asString(r.fm, MetaResource),
        [MetaTimestamp]: asString(r.fm, MetaTimestamp),
        [MetaConceptID]: r.conceptId,
        [MetaOutlinks]: outlinks.join(","),
      },
    });
  }
  return { documents, warnings };
}

/**
 * Turn loaded documents into retrieval chunks, concept-first: one chunk per
 * concept, unless the body is large, in which case it is split by top-level `#`
 * headings.
 *
 * Every chunk's indexed text is prefixed with the concept's title, description
 * and tags so a lexical (BM25) index matches on those fields even though the
 * store only indexes the chunk body.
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
      chunks.push({
        id: `${d.id}#${slug}`,
        documentId: d.id,
        index: idx,
        text: `${header}\n${crumb}\n${sec.text}`,
        ...(d.metadata ? { metadata: d.metadata } : {}),
      });
      idx++;
    }
  }
  return chunks;
}

/** The folded "title. description tags: …" line prefixed onto every chunk. */
function chunkHeader(d: Document): string {
  const m = d.metadata ?? {};
  const tags = (m[MetaTags] ?? "").split(",").join(", ");
  return `${m[MetaTitle] ?? ""}. ${m[MetaDesc] ?? ""} tags: ${tags}`;
}

interface Section {
  heading: string;
  text: string;
}

/** Split a body into sections at each top-level `#` heading. */
function splitByHeading(body: string): Section[] {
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
 */
function resolveLinks(body: string, docDir: string, idSet: Set<string>, self: string): { outlinks: string[]; broken: string[] } {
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

function lastSegment(id: string): string {
  const i = id.lastIndexOf("/");
  return i >= 0 ? id.slice(i + 1) : id;
}

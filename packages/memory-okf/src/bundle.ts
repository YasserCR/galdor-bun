/**
 * Concepts as retrieval documents and chunks. {@link load} reads a bundle's
 * concepts as `Document`s; {@link chunkConcepts} turns them into retrieval
 * chunks concept-first.
 */

import type { Chunk, Document } from "@galdor/core/memory";
import { conventionalSection } from "./citations.ts";
import { MetaDesc, MetaResource, MetaSection, MetaTags, MetaTitle, splitList } from "./meta.ts";
import { type BundleFiles, loadBundle, loadBundleFiles } from "./okfbundle.ts";
import { splitByHeading, trimSpace, utf8Length } from "./paths.ts";

/**
 * Concept bodies longer than this many bytes are split by their top-level `#`
 * headings so deep sections stay independently retrievable.
 */
const CHUNK_CHAR_THRESHOLD = 1200;

const NON_SLUG_RE = /[^a-z0-9]+/g;

/** What {@link load} returns: the concepts plus any non-fatal warnings. */
export interface LoadResult {
  documents: Document[];
  /** Files that are not concepts, broken links, unfamiliar versions — non-fatal. */
  warnings: string[];
}

/**
 * Read an OKF bundle from a directory and return its concepts as `Document`s,
 * plus non-fatal warnings. Only an unreadable bundle root is an error.
 * Symbolic links that leave the bundle root are not followed.
 */
export function load(root: string): LoadResult {
  const b = loadBundle(root);
  return { documents: b.documents(), warnings: b.warnings };
}

/**
 * {@link load} over an in-memory file map, so a bundle can be embedded or
 * served from any source rather than read from disk.
 *
 * @param files - `relative/path` → contents.
 */
export function loadFiles(files: BundleFiles): LoadResult {
  const b = loadBundleFiles(files);
  return { documents: b.documents(), warnings: b.warnings };
}

/**
 * Turn documents into retrieval chunks, concept-first: one chunk per concept,
 * unless the body is large, in which case it is split by top-level `#`
 * headings. Every chunk's text is prefixed with the concept's title,
 * description, tags and resource so a lexical (BM25) index matches on them
 * even though they live in frontmatter. A chunk carved from a conventional
 * section carries {@link MetaSection} so callers can filter by section.
 */
export function chunkConcepts(docs: Document[]): Chunk[] {
  const chunks: Chunk[] = [];
  for (const d of docs) {
    const header = chunkHeader(d);
    if (utf8Length(d.text) <= CHUNK_CHAR_THRESHOLD) {
      chunks.push({ id: d.id, documentId: d.id, index: 0, text: `${header}\n${d.text}`, ...(d.metadata ? { metadata: d.metadata } : {}) });
      continue;
    }
    let idx = 0;
    for (const sec of splitByHeading(d.text)) {
      if (trimSpace(sec.text) === "") continue;
      let slug = sec.heading
        .toLowerCase()
        .replace(NON_SLUG_RE, "-")
        .replace(/^-+|-+$/g, "");
      if (slug === "") slug = "body";
      const crumb = sec.heading !== "" ? `${d.id} > ${sec.heading}` : d.id;
      // A conventional section heading tags the chunk so callers can filter
      // by section. Only then is the metadata copied; other chunks share the
      // document's object.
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
  let h = `${m[MetaTitle] ?? ""}. ${m[MetaDesc] ?? ""} tags: ${splitList(m[MetaTags] ?? "").join(", ")}`;
  const res = m[MetaResource] ?? "";
  if (res !== "") h += ` resource: ${res}`;
  return h;
}

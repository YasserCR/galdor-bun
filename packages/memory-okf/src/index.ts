/**
 * `@galdor/memory-okf` — a {@link Store} over Open Knowledge Format (OKF)
 * bundles: knowledge as Markdown files with YAML frontmatter, organized in a
 * git-versioned directory tree. One `.md` file is one concept; markdown links
 * between concepts form a directed graph; the only frontmatter field the spec
 * requires is `type`.
 *
 * # What this backend does
 *
 * {@link load} reads a bundle into `Document`s (one per non-reserved `.md`
 * file). {@link chunkConcepts} turns them into retrieval chunks concept-first:
 * one chunk per concept, split by top-level headings only when the body is
 * large, with each chunk's indexed text prefixed by the concept's title,
 * description, tags and resource. {@link OkfStore} indexes those chunks for
 * BM25 retrieval using galdor's native lexical index (`Bm25Store` in
 * `@galdor/core/memory`) and layers OKF-aware concerns on top: tag-membership
 * and timestamp filtering without changing the core `Query` contract, and a
 * ReAct-callable search tool ({@link newSearchTool}).
 *
 * # The whole bundle
 *
 * `load` reads only the concepts. {@link loadBundle} reads everything else
 * the spec layers on top and returns a {@link Bundle}: per-directory
 * `index.md` progressive disclosure (§6), `log.md` change history (§7),
 * numbered citations (§8), the declared `okf_version` (§11), the link graph
 * (§5 — navigable via `outlinks`/`inlinks`/`neighborhood` and usable at
 * retrieval time via {@link GraphExpander}) and the directory hierarchy (§3 —
 * `children`/`dirs`/`parent`, backing the {@link newBrowseTool} agent tool).
 *
 * # Writing and validating
 *
 * The package writes OKF as well as reads it: {@link marshal} renders a
 * concept back to markdown + frontmatter, and {@link writeBundle} writes a
 * whole bundle to disk — producer-defined frontmatter keys are preserved
 * under the `fm.` metadata prefix and written back. {@link Bundle.validate}
 * is the strict counterpart to the permissive loader; gate a publish with
 * {@link hasErrors}.
 *
 * # Tokenization
 *
 * The BM25 backend uses the core's code-aware tokenizer, which keeps a
 * compound identifier AND emits its parts: `customer_id` is indexed as
 * `customer_id`, `customer` and `id`. A query for the whole identifier, or
 * for any part, therefore matches — and the concept carrying the literal
 * identifier outranks one that merely mentions the parts. This matches OKF's
 * reference tokenizer, which also keeps the compound.
 */

import type { Chunk, Query, Result, Store } from "@galdor/core/memory";
import { Bm25Store } from "@galdor/core/memory";
import { defineTool } from "@galdor/core/tool";
import { z } from "zod";
import { chunkConcepts, load, MetaConceptID, MetaSection, MetaTags, MetaTimestamp, MetaTitle, MetaType } from "./bundle.ts";
import type { Bundle } from "./okfbundle.ts";

export {
  type BundleFiles,
  chunkConcepts,
  type LoadResult,
  load,
  loadFiles,
  MetaConceptID,
  MetaDesc,
  MetaExtraPrefix,
  MetaOutlinks,
  MetaResource,
  MetaSection,
  MetaTags,
  MetaTimestamp,
  MetaTitle,
  MetaType,
} from "./bundle.ts";
export { type Citation, parseCitations } from "./citations.ts";
export { asList, asString, type FrontmatterValue, parseFrontmatter, splitFrontmatter } from "./frontmatter.ts";
export { GraphExpander, type GraphExpanderOptions } from "./graph.ts";
export { type Index, type Log, type LogEntry, OKF_VERSION_KEY } from "./indexfile.ts";
export { Bundle, loadBundle, loadBundleFiles, SUPPORTED_MAJOR } from "./okfbundle.ts";
export { hasErrors, type Problem, type Severity } from "./validate.ts";
export { marshal, writeBundle } from "./write.ts";

/**
 * Reserved `Query.filter` keys understood by {@link OkfStore.retrieve}. They
 * are not stored metadata but query-time directives the core key/value
 * contract cannot express, applied as post-filters:
 *
 * - {@link FilterTag} keeps only results whose concept carries the given tag
 *   (OKF tags are a list, not a scalar).
 * - {@link FilterSince} / {@link FilterUntil} keep only results whose
 *   timestamp is `>=` / `<=` the given value, compared as ISO-8601 strings
 *   (lexicographic order matches chronological order for that format). A
 *   concept with no timestamp is excluded whenever either bound is set.
 *
 * Every other filter entry — including {@link MetaSection} — is a real
 * metadata key pushed down to the underlying store as an exact match.
 */
export const FilterTag = "tag";
export const FilterSince = "since";
export const FilterUntil = "until";

const RESERVED_FILTERS = new Set([FilterTag, FilterSince, FilterUntil]);

/**
 * A {@link Store} over an OKF bundle — a lexical (BM25) backend.
 *
 * It wraps galdor's native BM25 index, whose code-aware tokenizer keeps
 * compound identifiers findable both whole and by their parts, and adds
 * OKF-aware concerns (concept-first chunks, tag/timestamp filtering). It is a
 * drop-in `Store`; compose it with a vector `Retriever` under a
 * `HybridRetriever` for hybrid search.
 */
export class OkfStore implements Store {
  readonly #inner: Bm25Store;

  constructor(inner: Bm25Store) {
    this.#inner = inner;
  }

  /** Ingest additional chunks. */
  async add(chunks: Chunk[], signal?: AbortSignal): Promise<void> {
    return this.#inner.add(chunks, signal);
  }

  /**
   * Run a BM25 query.
   *
   * The reserved keys ({@link FilterTag}, {@link FilterSince},
   * {@link FilterUntil}) are applied as post-filters; every other filter
   * entry is pushed down to the underlying store as an exact metadata match.
   */
  async retrieve(query: Query, signal?: AbortSignal): Promise<Result[]> {
    const filter = query.filter ?? {};
    const wantTag = filter[FilterTag] ?? "";
    const since = filter[FilterSince] ?? "";
    const until = filter[FilterUntil] ?? "";

    let q = query;
    if (wantTag !== "" || since !== "" || until !== "") {
      // Rebuild the query without the reserved keys so the caller's object is
      // never mutated and the store sees only real metadata keys.
      const passthrough = Object.fromEntries(Object.entries(filter).filter(([k]) => !RESERVED_FILTERS.has(k)));
      const { filter: _reserved, ...rest } = query;
      q = Object.keys(passthrough).length > 0 ? { ...rest, filter: passthrough } : rest;
    }
    const res = await this.#inner.retrieve(q, signal);
    if (wantTag === "" && since === "" && until === "") return res;
    return res.filter((r) => {
      if (wantTag !== "" && !hasTag(r.chunk.metadata?.[MetaTags] ?? "", wantTag)) return false;
      if (since !== "" || until !== "") {
        const ts = r.chunk.metadata?.[MetaTimestamp] ?? "";
        if (ts === "") return false;
        if (since !== "" && ts < since) return false;
        if (until !== "" && ts > until) return false;
      }
      return true;
    });
  }

  /** Remove every chunk of a concept. */
  async delete(documentId: string, signal?: AbortSignal): Promise<void> {
    return this.#inner.delete(documentId, signal);
  }

  /** Release the underlying store. */
  async close(): Promise<void> {
    return this.#inner.close();
  }

  /** Number of indexed chunks. Useful for tests and CLIs. */
  len(): number {
    return this.#inner.len();
  }
}

/**
 * Build an in-memory BM25 store from pre-chunked concepts (typically the output
 * of {@link chunkConcepts}). The caller owns {@link OkfStore.close}.
 */
export async function newStore(chunks: Chunk[]): Promise<OkfStore> {
  const inner = new Bm25Store();
  try {
    await inner.add(chunks);
  } catch (e) {
    await inner.close();
    throw e;
  }
  return new OkfStore(inner);
}

/**
 * Load an OKF bundle from a directory and return a ready BM25 store.
 *
 * This is {@link load} + {@link chunkConcepts} + {@link newStore}; use the
 * pieces directly when you also need the documents (e.g. to build a second,
 * vector-backed source for hybrid retrieval), and {@link loadBundle} when you
 * need the graph, navigation, history or validation.
 */
export async function open(root: string): Promise<OkfStore> {
  return newStore(chunkConcepts(load(root).documents));
}

function hasTag(csv: string, want: string): boolean {
  return csv.split(",").some((t) => t.trim().toLowerCase() === want.toLowerCase());
}

/** One result row returned by the search tool. */
export interface SearchHit {
  concept_id: string;
  title: string;
  type: string;
  score: number;
  snippet: string;
}

/**
 * Wrap a retrieval source as a ReAct-callable tool so an agent can query an OKF
 * bundle by text, optionally narrowing by concept `type`, `tag`, timestamp
 * bounds or conventional body `section`.
 *
 * Pass an {@link OkfStore} (so the tag/since/until filters are honored) or any
 * `Store`.
 *
 * @example
 * ```ts
 * const store = await open("./bundle");
 * const answer = await run({ provider, model, tools: new Registry(newSearchTool(store)) }, "What is MRR?");
 * ```
 */
export function newSearchTool(store: Store) {
  return defineTool({
    name: "okf_search",
    description:
      "Search the Open Knowledge Format bundle for concepts relevant to a query. " +
      'Optionally filter by concept type (e.g. Metric, "Warehouse Table"), a tag, ' +
      "ISO-8601 timestamp bounds, or a conventional body section.",
    input: z.object({
      query: z.string().describe("What to search for."),
      type: z.string().optional().describe("Narrow to one concept type."),
      tag: z.string().optional().describe("Narrow to concepts carrying this tag."),
      since: z.string().optional().describe("Keep concepts stamped at or after this ISO-8601 timestamp."),
      until: z.string().optional().describe("Keep concepts stamped at or before this ISO-8601 timestamp."),
      section: z.string().optional().describe('Narrow to chunks from one conventional section: "schema", "examples" or "citations".'),
      k: z.number().int().positive().optional().describe("How many hits to return."),
    }),
    handler: async ({ query, type, tag, since, until, section, k }): Promise<{ hits: SearchHit[] }> => {
      const filter: Record<string, string> = {};
      if (type) filter[MetaType] = type;
      if (tag) filter[FilterTag] = tag;
      if (since) filter[FilterSince] = since;
      if (until) filter[FilterUntil] = until;
      if (section) filter[MetaSection] = section;
      const q: Query = { text: query, ...(k ? { k } : {}), ...(Object.keys(filter).length > 0 ? { filter } : {}) };
      const res = await store.retrieve(q);
      return {
        hits: res.map((r) => ({
          concept_id: r.chunk.metadata?.[MetaConceptID] ?? "",
          title: r.chunk.metadata?.[MetaTitle] ?? "",
          type: r.chunk.metadata?.[MetaType] ?? "",
          score: r.score,
          snippet: snippet(r.chunk.text),
        })),
      };
    },
  });
}

/** One concept listed by the browse tool. */
export interface BrowseChild {
  concept_id: string;
  title: string;
  type: string;
  description: string;
}

/**
 * Wrap a {@link Bundle} as a ReAct-callable navigation tool: given a
 * directory (empty for the bundle root), it returns that directory's
 * progressive-disclosure index, its subdirectories and its direct concepts.
 * It is the browsing complement to {@link newSearchTool} — search finds
 * concepts by text, browse walks the tree.
 */
export function newBrowseTool(bundle: Bundle) {
  return defineTool({
    name: "okf_browse",
    description:
      "Browse the Open Knowledge Format bundle's directory tree. Given a directory " +
      "(empty for the bundle root), returns its subdirectories, the concepts directly " +
      "inside it, and the directory's index. Use it to explore what a bundle contains " +
      "before searching.",
    input: z.object({
      dir: z.string().optional().describe("Bundle-relative directory to browse; empty for the root."),
    }),
    handler: async ({ dir }) => {
      const idx = bundle.indexFor(dir ?? "");
      const concepts: BrowseChild[] = bundle.children(idx.dir).map((id) => {
        const c = bundle.concept(id);
        return {
          concept_id: id,
          title: c?.metadata?.[MetaTitle] ?? id,
          type: c?.metadata?.[MetaType] ?? "",
          description: c?.metadata?.description ?? "",
        };
      });
      return {
        dir: idx.dir,
        title: idx.title,
        description: idx.description,
        synthesized: idx.synthesized,
        subdirs: bundle.dirs(idx.dir),
        concepts,
      };
    },
  });
}

/**
 * The first substantive line of a chunk (skipping the folded header, markdown
 * headings, table rows and fences) for display.
 */
function snippet(text: string): string {
  const lines = text.split("\n");
  // Skip the first line: it is the folded "title. description tags: …".
  for (let i = 1; i < lines.length; i++) {
    const s = (lines[i] ?? "").trim();
    if (s === "" || s.startsWith("#") || s.startsWith("|") || s.startsWith("```")) continue;
    return s.length > 140 ? `${s.slice(0, 140)}…` : s;
  }
  return "";
}

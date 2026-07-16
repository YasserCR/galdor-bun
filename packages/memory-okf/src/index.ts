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
 * description and tags. {@link OkfStore} indexes those chunks for BM25
 * retrieval by wrapping galdor's SQLite/FTS5 store — reusing that proven
 * lexical ranker rather than reimplementing one — and layers OKF-aware concerns
 * on top: tag-membership filtering (via the reserved {@link FilterTag} key)
 * without changing the core `Query` contract, and a ReAct-callable search tool
 * ({@link newSearchTool}).
 *
 * {@link open} is the one-liner (load + chunkConcepts + newStore); use the
 * pieces directly when you also want the documents — for example to build a
 * second, vector-backed source and fuse the two under a `HybridRetriever` for
 * hybrid search.
 *
 * # Stability and versioning
 *
 * This backend is a lexical (BM25) Store. Hybrid retrieval (BM25 fused with a
 * dense ranking via Reciprocal Rank Fusion) is provided generically by
 * `HybridRetriever` in `@galdor/core/memory`, not here.
 *
 * The OKF format itself is versioned independently: a bundle declares its spec
 * revision via `okf_version` in `index.md`, and this reader is deliberately
 * permissive (only `type` is required; unknown fields, unknown types and broken
 * links are tolerated, not rejected).
 *
 * # Tokenization note
 *
 * Because this backend wraps the SQLite/FTS5 store, tokenization follows FTS5's
 * default unicode61 tokenizer: `customer_id` matches via its parts (`customer`,
 * `id`) rather than as a single compound token. This differs slightly from
 * OKF's reference tokenizer, which also keeps the compound.
 */

import type { Chunk, Query, Result, Store } from "@galdor/core/memory";
import { defineTool } from "@galdor/core/tool";
import { openSqlite, type SqliteStore } from "@galdor/memory-sqlite";
import { z } from "zod";
import { chunkConcepts, load, MetaConceptID, MetaTags, MetaTitle, MetaType } from "./bundle.ts";

export {
  type BundleFiles,
  chunkConcepts,
  type LoadResult,
  load,
  loadFiles,
  MetaConceptID,
  MetaDesc,
  MetaOutlinks,
  MetaResource,
  MetaTags,
  MetaTimestamp,
  MetaTitle,
  MetaType,
} from "./bundle.ts";
export { asList, asString, type FrontmatterValue, parseFrontmatter, splitFrontmatter } from "./frontmatter.ts";

/**
 * A reserved `Query.filter` key understood by {@link OkfStore.retrieve}.
 *
 * OKF tags are a list but `Query.filter` does exact key/value matching, so tag
 * membership is handled here (as a post-filter) instead of by widening the core
 * `Query` contract. `filter: { [FilterTag]: "revenue" }` keeps only results
 * whose concept carries that tag.
 */
export const FilterTag = "tag";

/**
 * A {@link Store} over an OKF bundle — a lexical (BM25) backend.
 *
 * It wraps galdor's SQLite/FTS5 store and adds OKF-aware concerns
 * (concept-first chunks, tag-membership filtering). It is a drop-in `Store`;
 * compose it with a vector `Retriever` under a `HybridRetriever` for hybrid
 * search.
 */
export class OkfStore implements Store {
  readonly #inner: SqliteStore;

  constructor(inner: SqliteStore) {
    this.#inner = inner;
  }

  /** Ingest additional chunks. */
  async add(chunks: Chunk[], signal?: AbortSignal): Promise<void> {
    return this.#inner.add(chunks, signal);
  }

  /**
   * Run a BM25 query.
   *
   * The reserved {@link FilterTag} key is applied as a tag-membership
   * post-filter; every other filter entry is pushed down to the underlying
   * store as an exact metadata match.
   */
  async retrieve(query: Query, signal?: AbortSignal): Promise<Result[]> {
    const wantTag = query.filter?.[FilterTag] ?? "";
    let q = query;
    if (wantTag !== "") {
      // Rebuild the query without the reserved key so the caller's object is
      // never mutated and the store sees only real metadata keys.
      const { filter: _reserved, ...rest } = query;
      const passthrough = Object.fromEntries(Object.entries(query.filter ?? {}).filter(([k]) => k !== FilterTag));
      q = Object.keys(passthrough).length > 0 ? { ...rest, filter: passthrough } : rest;
    }
    const res = await this.#inner.retrieve(q, signal);
    if (wantTag === "") return res;
    return res.filter((r) => hasTag(r.chunk.metadata?.[MetaTags] ?? "", wantTag));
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
  const inner = openSqlite(":memory:");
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
 * vector-backed source for hybrid retrieval).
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
 * bundle by text, optionally narrowing by concept `type` or `tag`.
 *
 * Pass an {@link OkfStore} (so the tag filter is honored) or any `Store`.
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
      'Optionally filter by concept type (e.g. Metric, "Warehouse Table") or a tag.',
    input: z.object({
      query: z.string().describe("What to search for."),
      type: z.string().optional().describe("Narrow to one concept type."),
      tag: z.string().optional().describe("Narrow to concepts carrying this tag."),
      k: z.number().int().positive().optional().describe("How many hits to return."),
    }),
    handler: async ({ query, type, tag, k }): Promise<{ hits: SearchHit[] }> => {
      const filter: Record<string, string> = {};
      if (type) filter[MetaType] = type;
      if (tag) filter[FilterTag] = tag;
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

/**
 * Hybrid retrieval: fuse several rankings with Reciprocal Rank Fusion (RRF).
 *
 * RRF is the standard way to combine a lexical (BM25) ranking with a dense
 * (vector) one. It operates on *ranks*, not raw scores, so no cross-source
 * score normalization is required — a BM25 score of 12.4 and a cosine score of
 * 0.83 fuse cleanly because only their positions matter.
 */

import type { Chunk, Query, Result } from "./index.ts";

/**
 * The RRF constant used when {@link HybridOptions.rrfK} is unset. 60 is the
 * near-universal default from Cormack, Clarke & Büttcher (SIGIR 2009); it damps
 * the contribution of low-ranked items without needing score calibration.
 */
export const DEFAULT_RRF_K = 60;

/**
 * The minimal retrieval capability {@link HybridRetriever} composes.
 *
 * It is deliberately the read half of {@link Store}, so both a `Store`
 * (SQLite/BM25, pgvector, qdrant, …) and a {@link Retriever} satisfy it with no
 * changes. A vector source is typically a `Retriever` carrying an `Embedder`
 * (it turns `query.text` into an embedding internally); a lexical source is a
 * BM25 `Store`.
 */
export interface Searcher {
  retrieve(query: Query, signal?: AbortSignal): Promise<Result[]>;
}

/** Construction options for {@link HybridRetriever}. */
export interface HybridOptions {
  /** Queried independently; their rankings are fused. At least one required. */
  sources: Searcher[];
  /** Number of fused results to return. `query.k` wins when set; default 5. */
  k?: number;
  /** The fusion constant. Defaults to {@link DEFAULT_RRF_K}. */
  rrfK?: number;
  /**
   * How many results to request from each source before fusing. A larger pool
   * gives RRF more overlap to work with. Defaults to `max(4*k, 20)`.
   */
  pool?: number;
}

/**
 * Fuses the rankings of several {@link Searcher} sources with RRF.
 *
 * It does not embed or tokenize anything itself — it forwards the same query to
 * every source and lets each decide its modality. It is a *composer*, not a
 * `Store`: there is no add/delete/close.
 *
 * @example
 * ```ts
 * const hybrid = new HybridRetriever({
 *   sources: [bm25Store, new Retriever({ store: vectorStore, embedder })],
 * });
 * const hits = await hybrid.retrieve({ text: "monthly recurring revenue", k: 5 });
 * ```
 */
export class HybridRetriever implements Searcher {
  readonly #sources: Searcher[];
  readonly #k: number;
  readonly #rrfK: number;
  readonly #pool: number;

  constructor(opts: HybridOptions) {
    this.#sources = opts.sources ?? [];
    this.#k = opts.k && opts.k > 0 ? opts.k : 0;
    this.#rrfK = opts.rrfK && opts.rrfK > 0 ? opts.rrfK : DEFAULT_RRF_K;
    this.#pool = opts.pool && opts.pool > 0 ? opts.pool : 0;
  }

  /**
   * Query every source (each capped at `pool` results), fuse the rankings with
   * RRF, and return the top-K by descending fused score.
   *
   * Chunks fuse by `chunk.id`; the first source to surface a chunk contributes
   * the returned chunk value. If any source throws, the error propagates rather
   * than silently degrading the ranking.
   *
   * @throws {Error} When there are no sources, or a source is null/undefined.
   */
  async retrieve(query: Query, signal?: AbortSignal): Promise<Result[]> {
    if (this.#sources.length === 0) throw new Error("memory: HybridRetriever has no sources");

    const k = query.k && query.k > 0 ? query.k : this.#k > 0 ? this.#k : 5;
    const pool = this.#pool > 0 ? this.#pool : Math.max(4 * k, 20);

    // Accumulates the fused score per chunk, remembering first-seen order so
    // ties break deterministically.
    interface Acc {
      chunk: Chunk;
      score: number;
      order: number;
    }
    const fused = new Map<string, Acc>();
    let order = 0;

    for (const src of this.#sources) {
      if (!src) throw new Error("memory: HybridRetriever has a null source");
      const res = await src.retrieve({ ...query, k: pool }, signal);
      for (let rank = 0; rank < res.length; rank++) {
        const r = res[rank]!;
        // RRF: 1/(k + rank), with rank 1-based.
        const contrib = 1 / (this.#rrfK + rank + 1);
        // Fall back to a composite key so id-less chunks still fuse per
        // (document, ordinal) instead of colliding on "".
        const key = r.chunk.id !== "" ? r.chunk.id : `${r.chunk.documentId}\x00${r.chunk.index}`;
        const hit = fused.get(key);
        if (hit) hit.score += contrib;
        else fused.set(key, { chunk: r.chunk, score: contrib, order: order++ });
      }
    }

    return [...fused.values()]
      .sort((a, b) => (a.score !== b.score ? b.score - a.score : a.order - b.order))
      .slice(0, k)
      .map((a) => ({ chunk: a.chunk, score: a.score }));
  }
}

/** Convenience factory mirroring the other `new*` helpers. */
export function newHybridRetriever(opts: HybridOptions): HybridRetriever {
  return new HybridRetriever(opts);
}

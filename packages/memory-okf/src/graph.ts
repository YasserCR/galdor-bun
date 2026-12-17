/**
 * Retrieval-time graph expansion (§6.4). OKF cross-links are directed edges of
 * an untyped relationship graph; {@link GraphExpander} turns the bundle's
 * graph into "give me this concept and the concepts it links to" without any
 * manual outlink walking.
 */

import type { Chunk, Query, Result, Store } from "@galdor/core/memory";
import { chunkConcepts } from "./bundle.ts";
import { MetaConceptID } from "./meta.ts";
import type { Bundle } from "./okfbundle.ts";

/** Construction options for {@link GraphExpander}. */
export interface GraphExpanderOptions {
  /** The wrapped store (typically an `OkfStore`). */
  inner: Store;
  /** Supplies the link graph and the neighbor concepts' text. */
  bundle: Bundle;
  /** Hops to expand. Defaults to 1 when unset or `<= 0`. */
  depth?: number;
  /**
   * Score multiplier per hop from the seed hit. Defaults to 0.5 when unset or
   * `<= 0`; a depth-2 neighbor scores `seed × decay × decay`.
   */
  decay?: number;
  /** Also expand along reverse edges (concepts that link to a hit). */
  includeInlinks?: boolean;
}

/**
 * Wraps a {@link Store} and, after each retrieve, appends the graph neighbors
 * of the top hits. It is opt-in and leaves the wrapped store's ranking
 * untouched: base hits come first in their original order, then the expanded
 * neighbors with decayed scores. Neighbors already present in the base
 * results are skipped; a neighbor reached from several hits keeps its highest
 * score, and an expansion never outranks a real hit.
 *
 * GraphExpander is itself a `Store` (`add`/`delete`/`close` delegate to the
 * inner store), so it composes. It expands using the static bundle graph, so
 * the inner store and the bundle are assumed to describe the same concepts.
 */
export class GraphExpander implements Store {
  readonly #inner: Store;
  readonly #bundle: Bundle;
  readonly #depth: number;
  readonly #decay: number;
  readonly #includeInlinks: boolean;
  #chunkById: Map<string, Chunk> | undefined;

  constructor(options: GraphExpanderOptions) {
    this.#inner = options.inner;
    this.#bundle = options.bundle;
    this.#depth = options.depth !== undefined && options.depth > 0 ? options.depth : 1;
    this.#decay = options.decay !== undefined && options.decay > 0 ? options.decay : 0.5;
    this.#includeInlinks = options.includeInlinks ?? false;
  }

  async add(chunks: Chunk[], signal?: AbortSignal): Promise<void> {
    return this.#inner.add(chunks, signal);
  }

  async delete(documentId: string, signal?: AbortSignal): Promise<void> {
    return this.#inner.delete(documentId, signal);
  }

  async close(): Promise<void> {
    return this.#inner.close();
  }

  /**
   * Run the query against the inner store, then append the graph neighborhood
   * of each hit.
   */
  async retrieve(query: Query, signal?: AbortSignal): Promise<Result[]> {
    const base = await this.#inner.retrieve(query, signal);
    if (base.length === 0) return base;

    // Concepts already surfaced by the base ranking: never duplicate them,
    // and never let an expansion outrank the real hit.
    const inBase = new Set(base.map((r) => r.chunk.metadata?.[MetaConceptID] ?? ""));

    const bestScore = new Map<string, number>();
    for (const r of base) {
      const seed = r.chunk.metadata?.[MetaConceptID] ?? "";
      for (const nb of this.#expand(seed)) {
        if (inBase.has(nb.id)) continue;
        const score = r.score * this.#decay ** nb.hops;
        const cur = bestScore.get(nb.id);
        if (cur === undefined || score > cur) bestScore.set(nb.id, score);
      }
    }

    const out = [...base];
    // Deterministic append order: by descending score, then concept id.
    const ids = [...bestScore.keys()].sort((a, b) => {
      const sa = bestScore.get(a) ?? 0;
      const sb = bestScore.get(b) ?? 0;
      return sa !== sb ? sb - sa : a < b ? -1 : a > b ? 1 : 0;
    });
    const byId = this.#chunkIndex();
    for (const id of ids) {
      const chunk = byId.get(id);
      if (!chunk) continue; // neighbor not in the indexed bundle; skip
      out.push({ chunk, score: bestScore.get(id) ?? 0 });
    }
    return out;
  }

  /** Breadth-first walk from `seed`, each neighbor with its fewest-hops depth. */
  #expand(seed: string): Array<{ id: string; hops: number }> {
    const seen = new Set<string>([seed]);
    const out: Array<{ id: string; hops: number }> = [];
    let frontier = [seed];
    for (let d = 1; d <= this.#depth && frontier.length > 0; d++) {
      const next: string[] = [];
      for (const id of frontier) {
        for (const nb of this.#bundle.adjacency(id, this.#includeInlinks)) {
          if (seen.has(nb)) continue;
          seen.add(nb);
          out.push({ id: nb, hops: d });
          next.push(nb);
        }
      }
      frontier = next;
    }
    return out;
  }

  /** Concept id → a representative chunk (its first), for expanded results. */
  #chunkIndex(): Map<string, Chunk> {
    if (!this.#chunkById) {
      this.#chunkById = new Map();
      for (const chunk of chunkConcepts(this.#bundle.documents())) {
        if (!this.#chunkById.has(chunk.documentId)) this.#chunkById.set(chunk.documentId, chunk);
      }
    }
    return this.#chunkById;
  }
}

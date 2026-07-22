/**
 * Native BM25 lexical retrieval: a code-aware tokenizer feeding an in-memory
 * inverted index. {@link Bm25Store} implements {@link Store}, so it drops in
 * wherever a lexical store is expected — notably as the OKF backend and as the
 * lexical source of a {@link HybridRetriever}.
 *
 * Unlike a stock full-text tokenizer, the default code-aware tokenizer keeps a
 * compound identifier AND emits its parts: `customer_id` indexes as
 * `customer_id`, `customer` and `id`, and `customerId` the same. A query for
 * the whole identifier, or for any part, therefore matches — and the document
 * carrying the literal identifier outranks one that merely mentions the parts.
 */

import type { Chunk, Query, Result, Store } from "./index.ts";

/**
 * Converts text into the terms an index stores and a query matches. The SAME
 * tokenizer must be used for documents and queries, and it must be
 * deterministic.
 */
export type Tokenizer = (text: string) => string[];

const IDENT_RUN_RE = /[\p{L}\p{N}_]+/gu;

/**
 * The default code-aware {@link Tokenizer}. It folds case, splits text on any
 * non-identifier character, and — this is the point — for every compound
 * identifier it emits both the whole token and its constituent parts, split on
 * underscores and camelCase boundaries. Plain words emit a single token, so
 * ordinary prose is tokenized exactly as a lexical index would expect.
 */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(IDENT_RUN_RE)) {
    const run = m[0];
    const whole = run.toLowerCase();
    out.push(whole);
    for (const part of splitIdentifier(run)) {
      if (part !== whole) out.push(part);
    }
  }
  return out;
}

/**
 * Break a run into its lowercased sub-parts, splitting on underscores and
 * camelCase boundaries. `customer_id` → `[customer, id]`; `customerId` →
 * `[customer, id]`; `HTTPServer` → `[http, server]`; `mrr` → `[mrr]`.
 */
function splitIdentifier(run: string): string[] {
  const parts: string[] = [];
  for (const seg of run.split("_")) {
    for (const camel of splitCamel(seg)) {
      if (camel !== "") parts.push(camel.toLowerCase());
    }
  }
  return parts;
}

const LOWER_OR_DIGIT_RE = /[\p{Ll}\p{N}]/u;
const UPPER_RE = /\p{Lu}/u;
const LOWER_RE = /\p{Ll}/u;

/**
 * Split a separator-free segment on camelCase boundaries: a lower/digit
 * followed by an upper starts a new word, and an acronym run of uppers keeps
 * its last letter with the following lowercase word (`HTTPServer` → HTTP,
 * Server).
 */
function splitCamel(seg: string): string[] {
  const runes = [...seg];
  if (runes.length < 2) return [seg];
  const out: string[] = [];
  let start = 0;
  for (let i = 1; i < runes.length; i++) {
    const prev = runes[i - 1] as string;
    const cur = runes[i] as string;
    const next = runes[i + 1];
    const boundary =
      (LOWER_OR_DIGIT_RE.test(prev) && UPPER_RE.test(cur)) ||
      (UPPER_RE.test(prev) && UPPER_RE.test(cur) && next !== undefined && LOWER_RE.test(next));
    if (boundary) {
      out.push(runes.slice(start, i).join(""));
      start = i;
    }
  }
  out.push(runes.slice(start).join(""));
  return out;
}

/**
 * Okapi BM25 parameters. `k1` controls term-frequency saturation, `b` the
 * document-length normalization; 1.2 / 0.75 are the standard defaults.
 */
const DEFAULT_K1 = 1.2;
const DEFAULT_B = 0.75;

/** Construction options for {@link Bm25Store}. */
export interface Bm25Options {
  /** Overrides the default code-aware tokenizer. */
  tokenizer?: Tokenizer;
  /** Term-frequency saturation. Defaults to 1.2. */
  k1?: number;
  /** Document-length normalization. Defaults to 0.75. */
  b?: number;
}

interface Indexed {
  chunk: Chunk;
  tf: Map<string, number>;
  length: number;
}

/**
 * An in-memory BM25 lexical index implementing {@link Store}.
 *
 * Retrieval ignores `query.embedding` — this is a purely lexical ranker;
 * compose it with a vector source under a {@link HybridRetriever} for hybrid
 * search. Re-adding a chunk with an existing id overwrites it, so stable ids
 * make re-ingestion idempotent.
 */
export class Bm25Store implements Store {
  readonly #tokenize: Tokenizer;
  readonly #k1: number;
  readonly #b: number;
  #docs: Indexed[] = [];
  #byId = new Map<string, number>();
  #df = new Map<string, number>();
  #totalLen = 0;

  constructor(options: Bm25Options = {}) {
    this.#tokenize = options.tokenizer ?? tokenize;
    this.#k1 = options.k1 ?? DEFAULT_K1;
    this.#b = options.b ?? DEFAULT_B;
  }

  /** Index chunks. A chunk without an id is assigned one. */
  async add(chunks: Chunk[], _signal?: AbortSignal): Promise<void> {
    for (const c of chunks) {
      const chunk = cloneChunk(c.id === "" ? { ...c, id: crypto.randomUUID() } : c);
      const tf = new Map<string, number>();
      let length = 0;
      for (const t of this.#tokenize(chunk.text)) {
        tf.set(t, (tf.get(t) ?? 0) + 1);
        length++;
      }
      const d: Indexed = { chunk, tf, length };
      const existing = this.#byId.get(chunk.id);
      if (existing !== undefined) {
        this.#docs[existing] = d;
      } else {
        this.#byId.set(chunk.id, this.#docs.length);
        this.#docs.push(d);
      }
    }
    this.#rebuildStats();
  }

  /**
   * Return the top-K chunks by BM25 score, descending. `query.filter` is
   * applied as an exact metadata match.
   */
  async retrieve(query: Query, _signal?: AbortSignal): Promise<Result[]> {
    const text = query.text ?? "";
    if (text === "") throw new Error("bm25: query.text is empty");
    const k = query.k !== undefined && query.k > 0 ? query.k : 5;

    const n = this.#docs.length;
    if (n === 0) return [];
    const qterms = this.#uniqueTerms(text);
    if (qterms.length === 0) return [];
    const avgdl = this.#totalLen / n;

    const results: Result[] = [];
    for (const d of this.#docs) {
      if (!matchesFilter(d.chunk.metadata, query.filter)) continue;
      const score = this.#score(d, qterms, n, avgdl);
      if (score > 0) results.push({ chunk: cloneChunk(d.chunk), score });
    }
    results.sort((a, b) => b.score - a.score);
    return results.length > k ? results.slice(0, k) : results;
  }

  /** Sum the BM25 contribution of every query term present in `d`. */
  #score(d: Indexed, qterms: string[], n: number, avgdl: number): number {
    const norm = avgdl > 0 ? d.length / avgdl : 0;
    let total = 0;
    for (const term of qterms) {
      const f = d.tf.get(term) ?? 0;
      if (f === 0) continue;
      const df = this.#df.get(term) ?? 0;
      // Lucene-style BM25 IDF: always positive thanks to the +1.
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
      const denom = f + this.#k1 * (1 - this.#b + this.#b * norm);
      total += idf * ((f * (this.#k1 + 1)) / denom);
    }
    return total;
  }

  /** Remove every chunk whose documentId matches. */
  async delete(documentId: string, _signal?: AbortSignal): Promise<void> {
    if (documentId === "") throw new Error("bm25: delete called with empty documentId");
    this.#byId = new Map();
    const kept: Indexed[] = [];
    for (const d of this.#docs) {
      if (d.chunk.documentId === documentId) continue;
      this.#byId.set(d.chunk.id, kept.length);
      kept.push(d);
    }
    this.#docs = kept;
    this.#rebuildStats();
  }

  /** No-op for an in-memory index. */
  async close(): Promise<void> {}

  /** Number of indexed chunks. Useful for tests and CLIs. */
  len(): number {
    return this.#docs.length;
  }

  /**
   * Recompute the corpus-wide document frequencies and total length. Called
   * after any mutation; O(corpus), which is fine for the corpora this backend
   * targets.
   */
  #rebuildStats(): void {
    const df = new Map<string, number>();
    let total = 0;
    for (const d of this.#docs) {
      total += d.length;
      for (const term of d.tf.keys()) df.set(term, (df.get(term) ?? 0) + 1);
    }
    this.#df = df;
    this.#totalLen = total;
  }

  /** Distinct query terms in first-seen order; repeats don't multiply scores. */
  #uniqueTerms(text: string): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const t of this.#tokenize(text)) {
      if (!seen.has(t)) {
        seen.add(t);
        out.push(t);
      }
    }
    return out;
  }
}

/** Build an empty, ready {@link Bm25Store}. */
export function newBm25Store(options: Bm25Options = {}): Bm25Store {
  return new Bm25Store(options);
}

/** Whether `metadata` satisfies every key/value pair in `filter` (exact match). */
function matchesFilter(metadata: Record<string, string> | undefined, filter: Record<string, string> | undefined): boolean {
  if (!filter) return true;
  for (const [k, v] of Object.entries(filter)) {
    if ((metadata?.[k] ?? "") !== v) return false;
  }
  return true;
}

/**
 * Copy a chunk so its metadata / embedding don't alias the caller's objects —
 * neither side can corrupt the other after add/retrieve.
 */
function cloneChunk(c: Chunk): Chunk {
  return {
    ...c,
    ...(c.embedding ? { embedding: [...c.embedding] } : {}),
    ...(c.metadata ? { metadata: { ...c.metadata } } : {}),
  };
}

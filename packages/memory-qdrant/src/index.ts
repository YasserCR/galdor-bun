/**
 * `@galdor/memory-qdrant` — a Qdrant-backed long-term memory store.
 *
 * Implements the core {@link Store} interface from `@galdor/core/memory` over the
 * Qdrant HTTP REST API, so it drops in behind a `Retriever` like the bundled
 * `InMemoryStore` — but persists vectors in a Qdrant collection and runs the
 * nearest-neighbour search server-side. This backend is vector-only (`retrieve`
 * requires `query.embedding`). Construct one with {@link openQdrant}.
 *
 * @example
 * ```ts
 * const store = await openQdrant({ url: "http://localhost:6333", collection: "galdor_chunks", dim: 1024 });
 * await store.add([{ id: "c1", documentId: "d1", index: 0, text: "…", embedding: vec, metadata: { lang: "es" } }]);
 * const hits = await store.retrieve({ embedding: queryVec, k: 5, filter: { lang: "es" } });
 * await store.close();
 * ```
 */

import { createHash } from "node:crypto";
import type { Chunk, Query, Result, Store } from "@galdor/core/memory";

const DEFAULT_COLLECTION = "galdor_chunks";
const DEFAULT_K = 5;
const RESERVED_PREFIX = "__";

// Reserved payload keys carrying galdor's chunk fields alongside user metadata.
const KEY_CHUNK_ID = "__chunk_id";
const KEY_DOCUMENT_ID = "__document_id";
const KEY_INDEX = "__index";
const KEY_TEXT = "__text";

/** Configuration for {@link openQdrant}. */
export interface Config {
  /** Base URL of the Qdrant HTTP API, e.g. `http://localhost:6333`. Required. */
  url: string;
  /** Collection name. Defaults to `"galdor_chunks"`. Created on open if missing. */
  collection?: string;
  /** Embedding dimensionality. Required; used when creating the collection. */
  dim: number;
  /** Sent as the `api-key` header on every request when set (Qdrant Cloud / auth). */
  apiKey?: string;
  /** Custom fetch implementation (for tests). Defaults to global `fetch`. */
  fetch?: typeof fetch;
  /** Per-request timeout in milliseconds. Defaults to 30000; `0` disables it. */
  timeoutMs?: number;
}

interface SearchHit {
  id?: unknown;
  score?: number;
  vector?: number[];
  payload?: Record<string, unknown>;
}

/** Error carrying the HTTP status, so `ensureCollection` can detect a 404. */
class HttpError extends Error {
  constructor(
    readonly status: number,
    body: string,
  ) {
    super(`qdrant: HTTP ${status}: ${body}`);
  }
}

/**
 * Open a Qdrant-backed {@link Store}, creating the collection if it is missing.
 *
 * @param cfg - The {@link Config}.
 * @returns A ready store.
 * @throws {Error} When `url` is empty or `dim` is not positive.
 */
export async function openQdrant(cfg: Config): Promise<QdrantStore> {
  if (!cfg.url || cfg.url.trim() === "") throw new Error("memory/qdrant: url is required");
  if (!Number.isInteger(cfg.dim) || cfg.dim <= 0) throw new Error("memory/qdrant: dim must be a positive integer");
  const store = new QdrantStore(
    cfg.url.replace(/\/+$/, ""),
    cfg.collection && cfg.collection.trim() !== "" ? cfg.collection : DEFAULT_COLLECTION,
    cfg.dim,
    cfg.apiKey ?? "",
    cfg.fetch ?? fetch,
    cfg.timeoutMs ?? 30_000,
  );
  await store.ensureCollection();
  return store;
}

/**
 * A {@link Store} backed by a Qdrant collection.
 *
 * Prefer {@link openQdrant} to construct one.
 */
export class QdrantStore implements Store {
  constructor(
    private readonly baseURL: string,
    private readonly collection: string,
    private readonly dim: number,
    private readonly apiKey: string,
    private readonly fetchImpl: typeof fetch,
    private readonly timeoutMs = 30_000,
  ) {}

  /** Probe the collection; create it (Cosine, this store's dim) if missing. */
  async ensureCollection(): Promise<void> {
    const path = `/collections/${encodeURIComponent(this.collection)}`;
    try {
      await this.#do("GET", path);
      return;
    } catch (err) {
      if (!(err instanceof HttpError) || err.status !== 404) throw err;
    }
    await this.#do("PUT", path, { vectors: { size: this.dim, distance: "Cosine" } });
  }

  /**
   * Upsert chunks. The free-form `id` is stored in the `__chunk_id` payload and
   * the Qdrant point id is a deterministic UUID-shaped hash of it, so re-adding
   * the same id overwrites (idempotent).
   *
   * @throws {Error} When a chunk has an empty `id`, a mismatched-dimension
   *   embedding, or metadata using the reserved `__` prefix.
   */
  async add(chunks: Chunk[], signal?: AbortSignal): Promise<void> {
    if (chunks.length === 0) return;
    const points = chunks.map((c) => {
      if (c.id === "") throw new Error("memory/qdrant: Chunk.id is empty (caller must assign ids)");
      if (c.embedding === undefined || c.embedding.length !== this.dim) {
        throw new Error(
          `memory/qdrant: chunk "${c.id}" has ${c.embedding?.length ?? 0}-dim embedding; collection is ${this.dim}-dim`,
        );
      }
      const payload: Record<string, unknown> = {
        [KEY_CHUNK_ID]: c.id,
        [KEY_DOCUMENT_ID]: c.documentId,
        [KEY_INDEX]: c.index,
        [KEY_TEXT]: c.text,
      };
      if (c.metadata) {
        for (const [k, v] of Object.entries(c.metadata)) {
          if (k.startsWith(RESERVED_PREFIX)) {
            throw new Error(`memory/qdrant: chunk "${c.id}" metadata key "${k}" uses the reserved "${RESERVED_PREFIX}" prefix`);
          }
          payload[k] = v;
        }
      }
      return { id: uuidFromString(c.id), vector: c.embedding, payload };
    });
    await this.#do("PUT", `/collections/${encodeURIComponent(this.collection)}/points?wait=true`, { points }, signal);
  }

  /**
   * Top-K nearest by the query embedding (Qdrant Cosine score). `query.filter`
   * maps to a Qdrant `must` exact-match clause. Anti-correlated hits are dropped.
   *
   * @throws {Error} When `query.embedding` is absent or its dimension mismatches.
   */
  async retrieve(query: Query, signal?: AbortSignal): Promise<Result[]> {
    if (query.embedding === undefined || query.embedding.length === 0) {
      throw new Error("memory/qdrant: Query.embedding is required (this backend is vector-only)");
    }
    if (query.embedding.length !== this.dim) {
      throw new Error(`memory/qdrant: query has ${query.embedding.length}-dim embedding; collection is ${this.dim}-dim`);
    }
    let k = query.k ?? 0;
    if (k <= 0) k = DEFAULT_K;
    const body = buildSearchBody(query.embedding, k, query.filter);
    const resp = (await this.#do("POST", `/collections/${encodeURIComponent(this.collection)}/points/search`, body, signal)) as {
      result?: SearchHit[];
    };
    const results: Result[] = [];
    for (const hit of resp.result ?? []) {
      // Qdrant Cosine score is already higher-is-better in [-1, 1]; drop negatives.
      if (typeof hit.score === "number" && hit.score < 0) continue;
      const chunk = chunkFromPayload(hit.payload);
      if (hit.vector) chunk.embedding = hit.vector;
      results.push({ chunk, score: hit.score ?? 0 });
    }
    return results;
  }

  /**
   * Remove every point whose `__document_id` payload matches.
   *
   * @throws {Error} When `documentId` is empty.
   */
  async delete(documentId: string, signal?: AbortSignal): Promise<void> {
    if (documentId === "") throw new Error("memory/qdrant: delete called with empty documentId");
    const body = { filter: { must: [{ key: KEY_DOCUMENT_ID, match: { value: documentId } }] } };
    await this.#do("POST", `/collections/${encodeURIComponent(this.collection)}/points/delete?wait=true`, body, signal);
  }

  /** Number of points in the collection. Useful for tests; not part of {@link Store}. */
  async len(): Promise<number> {
    const resp = (await this.#do("GET", `/collections/${encodeURIComponent(this.collection)}`)) as {
      result?: { points_count?: number };
    };
    return resp.result?.points_count ?? 0;
  }

  /** No-op: the HTTP client owns its own pooled connections. */
  async close(): Promise<void> {
    // nothing to release
  }

  /** Issue a request to the Qdrant API; returns the parsed JSON body (or `undefined`). */
  async #do(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<unknown> {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers["content-type"] = "application/json";
    if (this.apiKey) headers["api-key"] = this.apiKey;
    // Bound the request; a caller signal aborts alongside the timeout.
    const timeout = this.timeoutMs > 0 ? AbortSignal.timeout(this.timeoutMs) : undefined;
    const sig = signal && timeout ? AbortSignal.any([signal, timeout]) : (signal ?? timeout);
    const res = await this.fetchImpl(`${this.baseURL}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(sig ? { signal: sig } : {}),
    });
    const text = await res.text();
    if (res.status < 200 || res.status >= 300) throw new HttpError(res.status, text);
    return text.length > 0 ? JSON.parse(text) : undefined;
  }
}

// ── helpers (exported where useful for testing) ───────────────────────────────

/**
 * Build the Qdrant `/points/search` payload from a query. Exported so it can be
 * unit-tested without a live server.
 */
export function buildSearchBody(vec: number[], k: number, filter: Record<string, string> | undefined): Record<string, unknown> {
  const body: Record<string, unknown> = { vector: vec, limit: k, with_payload: true, with_vector: true };
  if (filter && Object.keys(filter).length > 0) {
    body.filter = { must: Object.entries(filter).map(([key, value]) => ({ key, match: { value } })) };
  }
  return body;
}

/** Reconstruct a {@link Chunk} from a Qdrant point payload, stripping reserved keys. */
export function chunkFromPayload(payload: Record<string, unknown> | undefined): Chunk {
  const chunk: Chunk = { id: "", documentId: "", index: 0, text: "" };
  if (!payload) return chunk;
  if (typeof payload[KEY_CHUNK_ID] === "string") chunk.id = payload[KEY_CHUNK_ID] as string;
  if (typeof payload[KEY_DOCUMENT_ID] === "string") chunk.documentId = payload[KEY_DOCUMENT_ID] as string;
  if (typeof payload[KEY_TEXT] === "string") chunk.text = payload[KEY_TEXT] as string;
  const idx = payload[KEY_INDEX];
  if (typeof idx === "number") chunk.index = Math.trunc(idx);
  else if (typeof idx === "string" && idx !== "" && !Number.isNaN(Number(idx))) chunk.index = Math.trunc(Number(idx));
  let meta: Record<string, string> | undefined;
  for (const [k, v] of Object.entries(payload)) {
    if (k.startsWith(RESERVED_PREFIX)) continue;
    if (typeof v !== "string") continue;
    (meta ??= {})[k] = v;
  }
  if (meta) chunk.metadata = meta;
  return chunk;
}

/**
 * Derive a UUID-shaped point id from a free-form chunk id. Qdrant requires point
 * ids to be unsigned ints or UUIDs; this is a SHA-256 of the id truncated to 16
 * bytes in 8-4-4-4-12 shape (not an RFC 4122 UUID — Qdrant only checks shape).
 */
export function uuidFromString(s: string): string {
  const h = createHash("sha256").update(`galdor:${s}`).digest("hex").slice(0, 32);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

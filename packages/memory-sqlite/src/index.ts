/**
 * `@galdor/memory-sqlite` — an embedded SQLite long-term memory store.
 *
 * Implements the core {@link Store} interface from `@galdor/core/memory` on a
 * single SQLite database, so it drops in behind a `Retriever` like the bundled
 * `InMemoryStore` — but persists, and adds real lexical search:
 *
 *  - a **text** query is answered with FTS5 BM25 ranking;
 *  - an **embedding** query is answered with a brute-force cosine pass.
 *
 * Vectors are stored as little-endian float32 blobs and metadata as JSON. The
 * metadata filter is pushed into SQL (`json_extract`). It targets small/medium
 * single-process corpora; for large vector search use the pgvector or qdrant
 * backend. Construct one with {@link openSqlite}.
 *
 * @example
 * ```ts
 * const store = openSqlite("memory.db");      // or ":memory:"
 * await store.add([{ id: "c1", documentId: "d1", index: 0, text: "Quito is the capital of Ecuador." }]);
 * const hits = await store.retrieve({ text: "capital Ecuador", k: 5 });
 * await store.close();
 * ```
 */

import type { Chunk, Query, Result, Store } from "@galdor/core/memory";
import { openSqliteDriver, type SqliteDriver } from "@galdor/core/store";

const DEFAULT_K = 5;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS chunks (
  seq         INTEGER PRIMARY KEY,
  id          TEXT NOT NULL UNIQUE,
  document_id TEXT NOT NULL,
  idx         INTEGER NOT NULL,
  text        TEXT NOT NULL,
  embedding   BLOB,
  metadata    TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS chunks_doc_idx ON chunks(document_id);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
  text, content='chunks', content_rowid='rowid'
);
CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
  INSERT INTO chunks_fts(rowid, text) VALUES (new.rowid, new.text);
END;
CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
  INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES('delete', old.rowid, old.text);
END;
CREATE TRIGGER IF NOT EXISTS chunks_au AFTER UPDATE ON chunks BEGIN
  INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES('delete', old.rowid, old.text);
  INSERT INTO chunks_fts(rowid, text) VALUES (new.rowid, new.text);
END;
`;

/** A row as scanned from the chunks table (INTEGER columns arrive as bigint). */
interface ChunkRow {
  id: string;
  document_id: string;
  idx: bigint | number;
  text: string;
  embedding: Uint8Array | null;
  metadata: string;
  score?: number;
}

/**
 * Open a SQLite-backed {@link Store}, creating the schema if needed.
 *
 * @param path - Filesystem path, or `":memory:"` for a transient database.
 * @returns A ready store.
 */
export function openSqlite(path: string): SqliteStore {
  const db = openSqliteDriver(path);
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec(SCHEMA);
  return new SqliteStore(db);
}

/**
 * A {@link Store} backed by a single SQLite database.
 *
 * Prefer {@link openSqlite} to construct one.
 */
export class SqliteStore implements Store {
  readonly #db: SqliteDriver;

  constructor(db: SqliteDriver) {
    this.#db = db;
  }

  /**
   * Upsert chunks, keyed by `id` (idempotent via delete-then-insert in a
   * transaction). The FTS index is kept in sync by triggers.
   *
   * @throws {Error} When a chunk has an empty `id`.
   */
  async add(chunks: Chunk[], _signal?: AbortSignal): Promise<void> {
    if (chunks.length === 0) return;
    const del = this.#db.prepare("DELETE FROM chunks WHERE id = ?");
    const ins = this.#db.prepare(
      "INSERT INTO chunks(id, document_id, idx, text, embedding, metadata) VALUES (?, ?, ?, ?, ?, ?)",
    );
    const run = this.#db.transaction((rows: Chunk[]) => {
      for (const c of rows) {
        if (c.id === "") throw new Error("memory/sqlite: Chunk.id is empty (caller must assign ids)");
        const meta = c.metadata && Object.keys(c.metadata).length > 0 ? JSON.stringify(c.metadata) : "{}";
        const blob = encodeEmbedding(c.embedding);
        del.run(c.id);
        ins.run(c.id, c.documentId, c.index, c.text, blob, meta);
      }
    });
    run(chunks);
  }

  /**
   * Retrieve the top-K most relevant chunks. A query carrying an `embedding`
   * ranks by cosine; otherwise `text` is matched with FTS5 BM25. Results are in
   * descending score order.
   *
   * @throws {Error} When both `text` and `embedding` are empty, or on a
   *   vector-dimension mismatch.
   */
  async retrieve(q: Query, _signal?: AbortSignal): Promise<Result[]> {
    const hasEmbedding = q.embedding !== undefined && q.embedding.length > 0;
    const hasText = q.text !== undefined && q.text !== "";
    if (!hasText && !hasEmbedding) {
      throw new Error("memory/sqlite: Query.text and Query.embedding both empty");
    }
    let k = q.k ?? 0;
    if (k <= 0) k = DEFAULT_K;
    return hasEmbedding ? this.#vectorRetrieve(q, k) : this.#lexicalRetrieve(q, k);
  }

  #lexicalRetrieve(q: Query, k: number): Result[] {
    const match = buildFTSMatch(q.text ?? "");
    if (match === "") return [];
    const [where, filterArgs] = filterSQL("c.metadata", q.filter);
    const sql = `SELECT c.id, c.document_id, c.idx, c.text, c.embedding, c.metadata, bm25(chunks_fts) AS score
      FROM chunks_fts JOIN chunks c ON c.rowid = chunks_fts.rowid
      WHERE chunks_fts MATCH ?${where}
      ORDER BY score ASC LIMIT ?`;
    const rows = this.#db.prepare(sql).all<ChunkRow>(match, ...filterArgs, k);
    // FTS5 bm25() is negative (lower = more relevant); negate for higher-is-better.
    return rows.map((r) => ({ chunk: scanChunk(r), score: -(r.score ?? 0) }));
  }

  #vectorRetrieve(q: Query, k: number): Result[] {
    const [where, filterArgs] = filterSQL("metadata", q.filter);
    const sql = `SELECT id, document_id, idx, text, embedding, metadata FROM chunks${where ? ` WHERE 1=1${where}` : ""}`;
    const rows = this.#db.prepare(sql).all<ChunkRow>(...filterArgs);
    const hits: Result[] = [];
    for (const r of rows) {
      const chunk = scanChunk(r);
      if (chunk.embedding === undefined || chunk.embedding.length === 0) continue;
      const score = cosine(q.embedding!, chunk.embedding);
      if (score < 0) continue;
      hits.push({ chunk, score });
    }
    hits.sort((a, b) => b.score - a.score);
    if (hits.length > k) hits.length = k;
    return hits;
  }

  /**
   * Remove every chunk belonging to a document.
   *
   * @throws {Error} When `documentId` is empty.
   */
  async delete(documentId: string, _signal?: AbortSignal): Promise<void> {
    if (documentId === "") throw new Error("memory/sqlite: delete called with empty documentId");
    this.#db.prepare("DELETE FROM chunks WHERE document_id = ?").run(documentId);
  }

  /** Close the underlying database handle. */
  async close(): Promise<void> {
    this.#db.close();
  }

  /** Number of chunks stored. Useful for tests; not part of {@link Store}. */
  len(): number {
    const row = this.#db.prepare("SELECT COUNT(*) AS n FROM chunks").get<{ n: bigint | number }>();
    return Number(row?.n ?? 0);
  }
}

// ── helpers ──────────────────────────────────────────────────────────────────

/** Reconstruct a {@link Chunk} from a scanned row. */
function scanChunk(r: ChunkRow): Chunk {
  const chunk: Chunk = {
    id: r.id,
    documentId: r.document_id,
    index: Number(r.idx),
    text: r.text,
  };
  const emb = decodeEmbedding(r.embedding);
  if (emb !== undefined) chunk.embedding = emb;
  if (r.metadata && r.metadata !== "{}") {
    try {
      chunk.metadata = JSON.parse(r.metadata) as Record<string, string>;
    } catch {
      // leave metadata unset on a corrupt row
    }
  }
  return chunk;
}

/** Pack a float vector as little-endian IEEE-754 float32 bytes; `null` when empty. */
function encodeEmbedding(v?: number[]): Uint8Array | null {
  if (!v || v.length === 0) return null;
  const buf = new Uint8Array(v.length * 4);
  const dv = new DataView(buf.buffer);
  for (let i = 0; i < v.length; i++) dv.setFloat32(i * 4, v[i]!, true);
  return buf;
}

/** Inverse of {@link encodeEmbedding}; `undefined` for empty/malformed blobs. */
function decodeEmbedding(b: Uint8Array | null): number[] | undefined {
  if (!b || b.length === 0 || b.length % 4 !== 0) return undefined;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const out = new Array<number>(b.length / 4);
  for (let i = 0; i < out.length; i++) out[i] = dv.getFloat32(i * 4, true);
  return out;
}

/** Cosine similarity in [-1, 1]; 0 for zero vectors. Throws on dimension mismatch. */
function cosine(a: number[], b: number[]): number {
  if (a.length !== b.length) {
    throw new Error(`memory/sqlite: embedding dimension mismatch: query=${a.length} vs chunk=${b.length}`);
  }
  if (a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const ai = a[i]!;
    const bi = b[i]!;
    dot += ai * bi;
    na += ai * ai;
    nb += bi * bi;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}

/** Build an FTS5 MATCH expression: each token quoted and OR-joined. `""` when empty. */
function buildFTSMatch(query: string): string {
  const terms: string[] = [];
  for (const raw of query.split(/\s+/)) {
    const t = raw.trim();
    if (t === "") continue;
    terms.push(`"${t.replace(/"/g, '""')}"`);
  }
  return terms.join(" OR ");
}

/**
 * Build an AND-chain of `json_extract(<col>, ?) = ?` predicates plus bound args.
 * Keys are sorted for deterministic SQL; values are always bound, never
 * interpolated. Returns `["", []]` for an empty filter.
 */
function filterSQL(col: string, filter: Record<string, string> | undefined): [string, string[]] {
  if (!filter) return ["", []];
  const keys = Object.keys(filter).sort();
  if (keys.length === 0) return ["", []];
  let sql = "";
  const args: string[] = [];
  for (const k of keys) {
    sql += ` AND json_extract(${col}, ?) = ?`;
    args.push(jsonPath(k), filter[k]!);
  }
  return [sql, args];
}

/** Build a quoted SQLite `json_extract` path so keys with dots/spaces match literally. */
function jsonPath(key: string): string {
  return `$."${key.replace(/"/g, '""')}"`;
}

/**
 * `@galdor/memory-pgvector` — a PostgreSQL + pgvector long-term memory store.
 *
 * Implements the core {@link Store} interface from `@galdor/core/memory` on a
 * Postgres table with a `vector(dim)` column and an HNSW cosine index, so the
 * nearest-neighbour search runs in the database. It drops in behind a
 * `Retriever` like the bundled `InMemoryStore`, but scales to large corpora.
 * This backend is vector-only (`retrieve` requires `query.embedding`).
 *
 * Construct one with {@link openPgVector}, passing either a `connString` (a
 * `pg.Pool` is created — `pg` must be installed) or your own {@link PgClient}.
 *
 * @example
 * ```ts
 * const store = await openPgVector({ connString: "postgres://localhost/db", dim: 1024 });
 * await store.add([{ id: "c1", documentId: "d1", index: 0, text: "…", embedding: vec, metadata: { lang: "es" } }]);
 * const hits = await store.retrieve({ embedding: queryVec, k: 5, filter: { lang: "es" } });
 * await store.close();
 * ```
 */

import type { Chunk, Query, Result, Store } from "@galdor/core/memory";

const DEFAULT_TABLE = "galdor_chunks";
const DEFAULT_K = 5;

/**
 * The minimal database surface this store needs — satisfied by a `pg.Pool` /
 * `pg.Client`. Inject your own (e.g. a pooled client, or a fake in tests).
 */
export interface PgClient {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: T[] }>;
  /**
   * Check out a dedicated connection (as `pg.Pool.connect` does) so a batch can
   * run inside a real transaction. Optional — when absent (a single `pg.Client`
   * or a test fake), `add` runs its transaction on the shared handle.
   */
  connect?(): Promise<PgPoolClient>;
  end?(): Promise<void>;
}

/** A pooled connection checked out via {@link PgClient.connect}. */
export interface PgPoolClient {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: T[] }>;
  /** Return the connection to the pool. */
  release(): void;
}

/** Configuration for {@link openPgVector}. */
export interface Config {
  /** libpq-style connection string. A `pg.Pool` is created from it (requires `pg`). Either this or {@link Config.client}. */
  connString?: string;
  /** An existing {@link PgClient} to use instead of creating one from {@link Config.connString}. */
  client?: PgClient;
  /** Chunks table name. Defaults to `"galdor_chunks"`. Must match `[a-z0-9_]+`. */
  table?: string;
  /** Embedding dimensionality. Required; the table is created with `vector(dim)`. */
  dim: number;
}

interface ChunkRow {
  id: string;
  document_id: string;
  idx: number;
  text: string;
  embedding: string;
  metadata: Record<string, string> | string | null;
  distance: number;
}

/**
 * Open a pgvector-backed {@link Store}, ensuring the extension, table and
 * indexes exist.
 *
 * @param cfg - The {@link Config}.
 * @returns A ready store.
 * @throws {Error} When neither `connString` nor `client` is given, `dim` is not
 *   positive, or `table` is not a safe identifier.
 */
export async function openPgVector(cfg: Config): Promise<PgVectorStore> {
  if (!Number.isInteger(cfg.dim) || cfg.dim <= 0) throw new Error("memory/pgvector: dim must be a positive integer");
  const table = cfg.table && cfg.table.trim() !== "" ? cfg.table : DEFAULT_TABLE;
  if (!isSafeIdent(table)) throw new Error(`memory/pgvector: table "${table}" must match [a-z0-9_]+`);

  let client = cfg.client;
  let ownsClient = false;
  if (!client) {
    if (!cfg.connString || cfg.connString.trim() === "") {
      throw new Error("memory/pgvector: either connString or client is required");
    }
    const pg = await import("pg").catch(() => {
      throw new Error("memory/pgvector: connString requires the 'pg' package to be installed");
    });
    const Pool = (pg as { default?: { Pool: new (o: object) => PgClient }; Pool?: new (o: object) => PgClient }).default?.Pool ?? (pg as { Pool: new (o: object) => PgClient }).Pool;
    client = new Pool({ connectionString: cfg.connString });
    ownsClient = true;
  }

  const store = new PgVectorStore(client, table, cfg.dim, ownsClient);
  await store.ensureSchema();
  return store;
}

/**
 * A {@link Store} backed by PostgreSQL + pgvector.
 *
 * Prefer {@link openPgVector} to construct one.
 */
export class PgVectorStore implements Store {
  constructor(
    private readonly client: PgClient,
    private readonly table: string,
    private readonly dim: number,
    private readonly ownsClient: boolean,
  ) {}

  /** Create the pgvector extension, the chunks table, and its indexes if absent. */
  async ensureSchema(): Promise<void> {
    await this.client.query("CREATE EXTENSION IF NOT EXISTS vector");
    await this.client.query(
      `CREATE TABLE IF NOT EXISTS ${this.table} (
        id          TEXT PRIMARY KEY,
        document_id TEXT NOT NULL,
        idx         INTEGER NOT NULL,
        text        TEXT NOT NULL,
        embedding   vector(${this.dim}) NOT NULL,
        metadata    JSONB NOT NULL DEFAULT '{}'::jsonb
      )`,
    );
    await this.client.query(`CREATE INDEX IF NOT EXISTS ${this.table}_doc_idx ON ${this.table}(document_id)`);
    await this.client.query(
      `CREATE INDEX IF NOT EXISTS ${this.table}_embedding_hnsw ON ${this.table} USING hnsw (embedding vector_cosine_ops)`,
    );
  }

  /**
   * Upsert chunks (INSERT … ON CONFLICT). Idempotent by `id`.
   *
   * @throws {Error} When a chunk has an empty `id` or a mismatched-dimension embedding.
   */
  async add(chunks: Chunk[], signal?: AbortSignal): Promise<void> {
    if (chunks.length === 0) return;
    // Best-effort cancellation: node-postgres has no per-query abort hook, so the
    // signal cannot interrupt an in-flight statement. Honor it at the boundary by
    // failing fast when already aborted.
    signal?.throwIfAborted();

    // Validate the whole batch up front so a bad chunk never leaves a partial
    // write behind; the inserts then run inside a single transaction.
    for (const c of chunks) {
      if (c.id === "") throw new Error("memory/pgvector: Chunk.id is empty (caller must assign ids)");
      if (c.embedding === undefined || c.embedding.length !== this.dim) {
        throw new Error(
          `memory/pgvector: chunk "${c.id}" has ${c.embedding?.length ?? 0}-dim embedding; table is ${this.dim}-dim`,
        );
      }
    }

    const sql = `INSERT INTO ${this.table} (id, document_id, idx, text, embedding, metadata)
      VALUES ($1, $2, $3, $4, $5::vector, $6::jsonb)
      ON CONFLICT (id) DO UPDATE SET
        document_id = EXCLUDED.document_id,
        idx         = EXCLUDED.idx,
        text        = EXCLUDED.text,
        embedding   = EXCLUDED.embedding,
        metadata    = EXCLUDED.metadata`;

    // Run the inserts inside a transaction so the batch is all-or-nothing. Use
    // a dedicated pooled connection when the client exposes one.
    const conn = this.client.connect ? await this.client.connect() : undefined;
    const exec = conn ?? this.client;
    try {
      await exec.query("BEGIN");
      for (const c of chunks) {
        const meta = c.metadata && Object.keys(c.metadata).length > 0 ? JSON.stringify(c.metadata) : "{}";
        await exec.query(sql, [c.id, c.documentId, c.index, c.text, formatVector(c.embedding!), meta]);
      }
      await exec.query("COMMIT");
    } catch (err) {
      try {
        await exec.query("ROLLBACK");
      } catch {
        // preserve the original error below
      }
      throw err;
    } finally {
      conn?.release();
    }
  }

  /**
   * Top-K nearest by the query embedding using the `<=>` cosine-distance
   * operator; `query.filter` maps to JSONB `@>` containment. Anti-correlated
   * hits (negative cosine) are dropped.
   *
   * @throws {Error} When `query.embedding` is absent or its dimension mismatches.
   */
  async retrieve(query: Query, signal?: AbortSignal): Promise<Result[]> {
    signal?.throwIfAborted(); // best-effort: pg cannot cancel an in-flight query (see add)
    if (query.embedding === undefined || query.embedding.length === 0) {
      throw new Error("memory/pgvector: Query.embedding is required (this backend is vector-only)");
    }
    if (query.embedding.length !== this.dim) {
      throw new Error(`memory/pgvector: query has ${query.embedding.length}-dim embedding; table is ${this.dim}-dim`);
    }
    let k = query.k ?? 0;
    if (k <= 0) k = DEFAULT_K;
    const [sql, args] = this.buildRetrieveSQL(query, k);
    const { rows } = await this.client.query<ChunkRow>(sql, args);
    const results: Result[] = [];
    for (const r of rows) {
      // pgvector cosine distance ∈ [0, 2] → score = 1 - distance ∈ [-1, 1].
      // Rows arrive ordered by distance ASC, so once negative, all rest are too.
      const score = 1 - r.distance;
      if (score < 0) break;
      results.push({ chunk: scanChunk(r), score });
    }
    return results;
  }

  /**
   * Build the retrieve SQL + positional args. Exposed for unit testing without a
   * live database.
   */
  buildRetrieveSQL(query: Query, k: number): [string, unknown[]] {
    const args: unknown[] = [formatVector(query.embedding!)];
    let sql = `SELECT id, document_id, idx, text, embedding::text, metadata, embedding <=> $1::vector AS distance FROM ${this.table}`;
    if (query.filter && Object.keys(query.filter).length > 0) {
      args.push(JSON.stringify(query.filter));
      sql += ` WHERE metadata @> $${args.length}::jsonb`;
    }
    args.push(k);
    sql += ` ORDER BY distance ASC LIMIT $${args.length}`;
    return [sql, args];
  }

  /**
   * Remove every chunk whose `document_id` matches.
   *
   * @throws {Error} When `documentId` is empty.
   */
  async delete(documentId: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted(); // best-effort: pg cannot cancel an in-flight query (see add)
    if (documentId === "") throw new Error("memory/pgvector: delete called with empty documentId");
    await this.client.query(`DELETE FROM ${this.table} WHERE document_id = $1`, [documentId]);
  }

  /** Number of chunks stored. Useful for tests; not part of {@link Store}. */
  async len(): Promise<number> {
    const { rows } = await this.client.query<{ n: string | number }>(`SELECT COUNT(*) AS n FROM ${this.table}`);
    return Number(rows[0]?.n ?? 0);
  }

  /** Release the connection pool when this store created it. */
  async close(): Promise<void> {
    if (this.ownsClient) await this.client.end?.();
  }
}

// ── helpers (exported where useful for testing) ───────────────────────────────

/** Reconstruct a {@link Chunk} from a result row. */
function scanChunk(r: ChunkRow): Chunk {
  const chunk: Chunk = { id: r.id, documentId: r.document_id, index: Number(r.idx), text: r.text };
  const emb = parseVector(r.embedding);
  if (emb !== undefined) chunk.embedding = emb;
  const meta = typeof r.metadata === "string" ? safeJson(r.metadata) : r.metadata;
  if (meta && Object.keys(meta).length > 0) chunk.metadata = meta as Record<string, string>;
  return chunk;
}

function safeJson(s: string): Record<string, unknown> | null {
  try {
    return JSON.parse(s) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Serialize a vector to the pgvector input literal `[v0,v1,…]`. */
export function formatVector(v: number[]): string {
  return `[${v.join(",")}]`;
}

/** Inverse of {@link formatVector}; `undefined` for empty, throws on malformed. */
export function parseVector(s: string): number[] | undefined {
  const t = s.trim();
  if (t === "" || t === "[]") return undefined;
  if (t.length < 2 || t[0] !== "[" || t[t.length - 1] !== "]") {
    throw new Error(`memory/pgvector: malformed vector literal ${JSON.stringify(s)}`);
  }
  const body = t.slice(1, -1);
  if (body === "") return undefined;
  return body.split(",").map((p) => {
    const n = Number(p.trim());
    if (Number.isNaN(n)) throw new Error(`memory/pgvector: malformed vector element ${JSON.stringify(p)}`);
    return n;
  });
}

/** Whether `s` is a safe Postgres identifier (`[a-z0-9_]+`) to embed in DDL. */
export function isSafeIdent(s: string): boolean {
  return s.length > 0 && /^[a-z0-9_]+$/.test(s);
}

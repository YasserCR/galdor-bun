/**
 * Tests for the pgvector store. Pure helpers (formatVector/parseVector/
 * buildRetrieveSQL/isSafeIdent) are tested directly; the store round-trip runs
 * against a tiny fake PgClient that understands just enough SQL to upsert,
 * cosine-rank with a JSONB filter, and delete.
 */
import { describe, expect, test } from "bun:test";
import { formatVector, isSafeIdent, openPgVector, PgVectorStore, parseVector } from "./index.ts";

describe("vector literal", () => {
  test("formatVector", () => {
    expect(formatVector([])).toBe("[]");
    expect(formatVector([1, 2.5, -3])).toBe("[1,2.5,-3]");
  });
  test("parseVector round-trips and rejects malformed", () => {
    expect(parseVector(formatVector([0.1, -0.25, 3.14, 0]))).toEqual([0.1, -0.25, 3.14, 0]);
    expect(parseVector("[]")).toBeUndefined();
    expect(parseVector("")).toBeUndefined();
    expect(() => parseVector("1,2,3")).toThrow(/malformed/);
    expect(() => parseVector("[a,b]")).toThrow(/malformed/);
  });
});

describe("isSafeIdent", () => {
  test("accepts [a-z0-9_]+, rejects others", () => {
    expect(isSafeIdent("galdor_chunks")).toBe(true);
    expect(isSafeIdent("")).toBe(false);
    expect(isSafeIdent("DROP TABLE")).toBe(false);
    expect(isSafeIdent("Chunks")).toBe(false);
  });
});

describe("buildRetrieveSQL", () => {
  const store = new PgVectorStore({ query: async () => ({ rows: [] }) }, "chunks", 3, false);
  test("no filter: $1 vector, $2 limit, ORDER BY distance ASC", () => {
    const [sql, args] = store.buildRetrieveSQL({ embedding: [1, 0, 0] }, 5);
    expect(sql).toContain("FROM chunks");
    expect(sql).not.toContain("WHERE");
    expect(sql).toContain("$1::vector");
    expect(sql).toContain("ORDER BY distance ASC LIMIT $2");
    expect(args).toEqual(["[1,0,0]", 5]);
  });
  test("with filter: JSONB containment shifts limit to $3", () => {
    const [sql, args] = store.buildRetrieveSQL({ embedding: [1, 0, 0], filter: { lang: "es" } }, 3);
    expect(sql).toContain("WHERE metadata @> $2::jsonb");
    expect(sql).toContain("LIMIT $3");
    expect(args).toHaveLength(3);
    expect(args[1]).toBe('{"lang":"es"}');
    expect(args[2]).toBe(3);
  });
});

// ── fake Postgres ─────────────────────────────────────────────────────────────

interface Row {
  id: string;
  document_id: string;
  idx: number;
  text: string;
  embedding: number[];
  metadata: Record<string, string>;
}

/** A tiny PgClient fake: enough SQL understanding for the store's queries. */
function fakePg() {
  const rows = new Map<string, Row>();
  const cosine = (a: number[], b: number[]) => {
    let dot = 0;
    let na = 0;
    let nb = 0;
    for (let i = 0; i < a.length; i++) {
      dot += a[i]! * b[i]!;
      na += a[i]! * a[i]!;
      nb += b[i]! * b[i]!;
    }
    const d = Math.sqrt(na) * Math.sqrt(nb);
    return d === 0 ? 0 : dot / d;
  };
  const parseVec = (s: string) => s.replace(/[[\]]/g, "").split(",").map(Number);

  const client = {
    async query<T>(text: string, params: unknown[] = []): Promise<{ rows: T[] }> {
      const sql = text.trim();
      if (
        sql.startsWith("CREATE") ||
        (sql.startsWith("DELETE FROM") === false && sql.startsWith("INSERT") === false && sql.startsWith("SELECT") === false)
      ) {
        // CREATE EXTENSION / TABLE / INDEX — no-op
        if (sql.startsWith("CREATE")) return { rows: [] };
      }
      if (sql.startsWith("INSERT")) {
        const [id, documentId, idx, t, emb, meta] = params as [string, string, number, string, string, string];
        rows.set(id, { id, document_id: documentId, idx, text: t, embedding: parseVec(emb), metadata: JSON.parse(meta) });
        return { rows: [] };
      }
      if (sql.startsWith("DELETE FROM")) {
        const docId = params[0] as string;
        for (const [id, r] of rows) if (r.document_id === docId) rows.delete(id);
        return { rows: [] };
      }
      if (sql.startsWith("SELECT")) {
        const q = parseVec(params[0] as string);
        const hasFilter = sql.includes("@>");
        const filter = hasFilter ? (JSON.parse(params[1] as string) as Record<string, string>) : {};
        const limit = params[params.length - 1] as number;
        let list = [...rows.values()];
        if (hasFilter) list = list.filter((r) => Object.entries(filter).every(([k, v]) => r.metadata[k] === v));
        const scored = list.map((r) => ({
          id: r.id,
          document_id: r.document_id,
          idx: r.idx,
          text: r.text,
          embedding: formatVector(r.embedding),
          metadata: r.metadata,
          distance: 1 - cosine(q, r.embedding),
        }));
        scored.sort((a, b) => a.distance - b.distance);
        return { rows: scored.slice(0, limit) as unknown as T[] };
      }
      return { rows: [] };
    },
    async end() {},
  };
  return { client, rows };
}

describe("store round-trip (fake pg)", () => {
  test("add → retrieve returns nearest, drops anti-correlated, metadata intact", async () => {
    const { client } = fakePg();
    const store = await openPgVector({ client, dim: 3, table: "chunks" });
    await store.add([
      { id: "near", documentId: "d1", index: 0, text: "near", embedding: [1, 0, 0], metadata: { lang: "es" } },
      { id: "far", documentId: "d1", index: 1, text: "far", embedding: [-1, 0, 0] },
    ]);
    const hits = await store.retrieve({ embedding: [1, 0, 0], k: 5 });
    expect(hits).toHaveLength(1); // "far" (cosine -1 → score -2) dropped
    expect(hits[0]!.chunk.id).toBe("near");
    expect(hits[0]!.chunk.metadata).toEqual({ lang: "es" });
    expect(hits[0]!.score).toBeCloseTo(1, 5);
  });

  test("idempotent add, metadata filter, and delete", async () => {
    const { client, rows } = fakePg();
    const store = await openPgVector({ client, dim: 2 });
    await store.add([
      { id: "a1", documentId: "d1", index: 0, text: "x", embedding: [1, 0], metadata: { topic: "a" } },
      { id: "b1", documentId: "d2", index: 0, text: "y", embedding: [1, 0], metadata: { topic: "b" } },
    ]);
    await store.add([{ id: "a1", documentId: "d1", index: 0, text: "x2", embedding: [1, 0], metadata: { topic: "a" } }]);
    expect(rows.size).toBe(2); // idempotent by id

    const filtered = await store.retrieve({ embedding: [1, 0], filter: { topic: "a" }, k: 5 });
    expect(filtered).toHaveLength(1);
    expect(filtered[0]!.chunk.id).toBe("a1");
    expect(filtered[0]!.chunk.text).toBe("x2");

    await store.delete("d1");
    expect(rows.size).toBe(1);
  });

  test("validation: empty id, dim mismatch, empty documentId, text-only query", async () => {
    const { client } = fakePg();
    const store = await openPgVector({ client, dim: 2 });
    await expect(store.add([{ id: "", documentId: "d", index: 0, text: "x", embedding: [1, 0] }])).rejects.toThrow(/id is empty/);
    await expect(store.add([{ id: "c", documentId: "d", index: 0, text: "x", embedding: [1] }])).rejects.toThrow(/1-dim/);
    await expect(store.delete("")).rejects.toThrow(/empty documentId/);
    await expect(store.retrieve({ text: "x" })).rejects.toThrow(/embedding is required/);
  });

  test("rejects unsafe table name and non-positive dim", async () => {
    const { client } = fakePg();
    await expect(openPgVector({ client, dim: 0 })).rejects.toThrow(/dim/);
    await expect(openPgVector({ client, dim: 2, table: "Bad Table" })).rejects.toThrow(/\[a-z0-9_\]/);
  });
});

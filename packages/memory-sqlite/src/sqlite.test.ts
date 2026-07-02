/**
 * Tests for the SQLite memory store, mirroring the reference adapter: lexical
 * BM25, vector cosine (dropping anti-correlated hits), metadata filter pushed
 * into SQL (including keys with dots), delete-by-document, idempotent add, and
 * use behind a Retriever.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Retriever } from "@galdor/core/memory";
import { openSqlite, type SqliteStore } from "./index.ts";

let store: SqliteStore | undefined;
afterEach(async () => {
  await store?.close();
  store = undefined;
});

function fresh(): SqliteStore {
  store = openSqlite(":memory:");
  return store;
}

describe("lexical (FTS5 BM25)", () => {
  test("ranks the most relevant chunk first with a positive score", async () => {
    const s = fresh();
    await s.add([
      { id: "c1", documentId: "d", index: 0, text: "Quito is the capital of Ecuador." },
      { id: "c2", documentId: "d", index: 1, text: "Bogotá is the capital of Colombia." },
      { id: "c3", documentId: "d", index: 2, text: "Unrelated content about gardening." },
    ]);
    const res = await s.retrieve({ text: "Ecuador capital", k: 2 });
    expect(res.length).toBeGreaterThan(0);
    expect(res[0]!.chunk.id).toBe("c1");
    expect(res[0]!.score).toBeGreaterThan(0); // bm25 negated → higher is better
  });
});

describe("vector (cosine)", () => {
  test("drops the anti-correlated entry and ranks nearest first", async () => {
    const s = fresh();
    await s.add([
      { id: "near", documentId: "d", index: 0, text: "x", embedding: [0.9, 0.1] },
      { id: "mid", documentId: "d", index: 1, text: "y", embedding: [0, 1] },
      { id: "far", documentId: "d", index: 2, text: "z", embedding: [-1, 0] },
    ]);
    const res = await s.retrieve({ embedding: [1, 0], k: 3 });
    expect(res).toHaveLength(2); // negative-cosine "far" dropped
    expect(res[0]!.chunk.id).toBe("near");
  });

  test("preserves embeddings and metadata through the round-trip", async () => {
    const s = fresh();
    await s.add([{ id: "c1", documentId: "d1", index: 3, text: "hola", embedding: [1, 0, 0], metadata: { lang: "es" } }]);
    const res = await s.retrieve({ embedding: [1, 0, 0], k: 1 });
    expect(res[0]!.chunk.embedding).toEqual([1, 0, 0]);
    expect(res[0]!.chunk.metadata).toEqual({ lang: "es" });
    expect(res[0]!.chunk.index).toBe(3);
  });
});

describe("metadata filter", () => {
  test("vector filter scopes the scan to matching metadata", async () => {
    const s = fresh();
    await s.add([
      { id: "a1", documentId: "d", index: 0, text: "x", embedding: [0.2, 1], metadata: { topic: "a" } },
      { id: "b1", documentId: "d", index: 1, text: "y", embedding: [1, 0], metadata: { topic: "b" } },
    ]);
    const res = await s.retrieve({ embedding: [1, 0], filter: { topic: "a" }, k: 5 });
    expect(res).toHaveLength(1);
    expect(res[0]!.chunk.id).toBe("a1");
  });

  test("a metadata key containing a dot still matches", async () => {
    const s = fresh();
    await s.add([{ id: "c1", documentId: "d", index: 0, text: "x", embedding: [1, 0, 0], metadata: { "a.b": "want" } }]);
    const res = await s.retrieve({ embedding: [1, 0, 0], k: 5, filter: { "a.b": "want" } });
    expect(res).toHaveLength(1);
  });
});

describe("add / delete", () => {
  test("add is idempotent by id (re-add overwrites)", async () => {
    const s = fresh();
    await s.add([{ id: "c1", documentId: "d", index: 0, text: "v1" }]);
    await s.add([{ id: "c1", documentId: "d", index: 0, text: "v2" }]);
    expect(s.len()).toBe(1);
    const res = await s.retrieve({ text: "v2", k: 5 });
    expect(res[0]!.chunk.text).toBe("v2");
  });

  test("delete removes exactly that document's chunks", async () => {
    const s = fresh();
    await s.add([
      { id: "a", documentId: "d1", index: 0, text: "alpha" },
      { id: "b", documentId: "d1", index: 1, text: "beta" },
      { id: "c", documentId: "d2", index: 0, text: "gamma" },
    ]);
    await s.delete("d1");
    expect(s.len()).toBe(1);
    const res = await s.retrieve({ text: "gamma", k: 5 });
    expect(res).toHaveLength(1);
    expect(res[0]!.chunk.id).toBe("c");
  });

  test("empty id and empty documentId throw", async () => {
    const s = fresh();
    await expect(s.add([{ id: "", documentId: "d", index: 0, text: "x" }])).rejects.toThrow(/id is empty/);
    await expect(s.delete("")).rejects.toThrow(/empty documentId/);
  });

  test("retrieve with no text and no embedding throws", async () => {
    const s = fresh();
    await expect(s.retrieve({})).rejects.toThrow(/both empty/);
  });
});

describe("behind a Retriever", () => {
  test("delegates like InMemoryStore", async () => {
    const s = fresh();
    await s.add([{ id: "c1", documentId: "d", index: 0, text: "x", embedding: [1, 0, 0] }]);
    const retriever = new Retriever({ store: s, defaultK: 5 });
    const hits = await retriever.retrieve({ embedding: [1, 0, 0] });
    expect(hits).toHaveLength(1);
    expect(hits[0]!.chunk.id).toBe("c1");
  });
});

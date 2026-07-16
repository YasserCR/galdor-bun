/**
 * Tests for the Qdrant store. A fake `fetch` simulates the REST API: it auto-
 * creates the collection on a probe 404, stores upserted points, answers search
 * over them, and deletes by filter — exercising the full round-trip offline.
 */
import { describe, expect, test } from "bun:test";
import { buildSearchBody, chunkFromPayload, openQdrant, uuidFromString } from "./index.ts";

interface Point {
  id: string;
  vector: number[];
  payload: Record<string, unknown>;
}

/** A minimal in-memory Qdrant fake exposed as a `fetch`-compatible function. */
function fakeQdrant() {
  const points = new Map<string, Point>();
  let created = false;
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });

  const fn = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const path = url.pathname;
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(init.body as string) : undefined;

    if (path.match(/\/collections\/[^/]+$/) && method === "GET") {
      return created ? json({ result: {} }) : json({ status: "not found" }, 404);
    }
    if (path.match(/\/collections\/[^/]+$/) && method === "PUT") {
      created = true;
      return json({ result: true });
    }
    if (path.endsWith("/points") && method === "PUT") {
      for (const p of body.points as Point[]) points.set(p.id, p);
      return json({ result: { status: "completed" } });
    }
    if (path.endsWith("/points/search") && method === "POST") {
      const must = (body.filter?.must ?? []) as { key: string; match: { value: string } }[];
      const hits = [...points.values()].filter((p) => must.every((m) => p.payload[m.key] === m.match.value));
      // Score by cosine to the query vector so ordering/negatives are realistic.
      const scored = hits.map((p) => ({
        id: p.id,
        score: cosine(body.vector as number[], p.vector),
        vector: p.vector,
        payload: p.payload,
      }));
      scored.sort((a, b) => b.score - a.score);
      return json({ result: scored.slice(0, body.limit as number) });
    }
    if (path.endsWith("/points/delete") && method === "POST") {
      const must = (body.filter.must ?? []) as { key: string; match: { value: string } }[];
      for (const [id, p] of points) if (must.every((m) => p.payload[m.key] === m.match.value)) points.delete(id);
      return json({ result: { status: "completed" } });
    }
    return json({ error: `unhandled ${method} ${path}` }, 500);
  }) as unknown as typeof fetch;

  return { fetch: fn, points, wasCreated: () => created };
}

function cosine(a: number[], b: number[]): number {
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
}

describe("buildSearchBody", () => {
  test("omits filter when empty; sets with_payload", () => {
    const b = buildSearchBody([1, 0, 0], 5, undefined);
    expect(b.limit).toBe(5);
    expect(b.with_payload).toBe(true);
    expect(b.filter).toBeUndefined();
  });
  test("maps a metadata filter to a must clause", () => {
    const b = buildSearchBody([1, 0, 0], 3, { lang: "es" }) as { filter: { must: { key: string; match: { value: string } }[] } };
    expect(b.filter.must).toEqual([{ key: "lang", match: { value: "es" } }]);
  });
});

describe("chunkFromPayload / uuidFromString", () => {
  test("restores chunk fields, keeps string metadata, drops reserved + non-strings", () => {
    const c = chunkFromPayload({
      __chunk_id: "my-id",
      __document_id: "doc1",
      __index: 3,
      __text: "hello",
      lang: "es",
      ignored_non_string: 42,
    });
    expect(c.id).toBe("my-id");
    expect(c.documentId).toBe("doc1");
    expect(c.index).toBe(3);
    expect(c.text).toBe("hello");
    expect(c.metadata).toEqual({ lang: "es" });
  });
  test("uuidFromString is deterministic and UUID-shaped", () => {
    const u = uuidFromString("c1");
    expect(u).toBe(uuidFromString("c1"));
    expect(u).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });
});

describe("store round-trip (fake server)", () => {
  test("open creates the collection when missing", async () => {
    const q = fakeQdrant();
    await openQdrant({ url: "http://x", collection: "test", dim: 3, fetch: q.fetch });
    expect(q.wasCreated()).toBe(true);
  });

  test("add → retrieve returns nearest with metadata intact; idempotent by id", async () => {
    const q = fakeQdrant();
    const store = await openQdrant({ url: "http://x", dim: 3, fetch: q.fetch });
    await store.add([
      { id: "near", documentId: "d1", index: 0, text: "near", embedding: [1, 0, 0], metadata: { lang: "es" } },
      { id: "far", documentId: "d1", index: 1, text: "far", embedding: [-1, 0, 0] },
    ]);
    await store.add([{ id: "near", documentId: "d1", index: 0, text: "near2", embedding: [1, 0, 0] }]); // re-add same id
    expect(q.points.size).toBe(2); // idempotent

    const hits = await store.retrieve({ embedding: [1, 0, 0], k: 5 });
    expect(hits).toHaveLength(1); // anti-correlated "far" dropped
    expect(hits[0]!.chunk.id).toBe("near");
    expect(hits[0]!.chunk.text).toBe("near2");
    expect(hits[0]!.score).toBeCloseTo(1, 5);
  });

  test("metadata filter restricts results", async () => {
    const q = fakeQdrant();
    const store = await openQdrant({ url: "http://x", dim: 2, fetch: q.fetch });
    await store.add([
      { id: "a1", documentId: "d", index: 0, text: "x", embedding: [1, 0], metadata: { topic: "a" } },
      { id: "b1", documentId: "d", index: 1, text: "y", embedding: [1, 0], metadata: { topic: "b" } },
    ]);
    const hits = await store.retrieve({ embedding: [1, 0], filter: { topic: "a" }, k: 5 });
    expect(hits).toHaveLength(1);
    expect(hits[0]!.chunk.id).toBe("a1");
  });

  test("delete removes exactly that document's chunks", async () => {
    const q = fakeQdrant();
    const store = await openQdrant({ url: "http://x", dim: 2, fetch: q.fetch });
    await store.add([
      { id: "a", documentId: "d1", index: 0, text: "x", embedding: [1, 0] },
      { id: "b", documentId: "d2", index: 0, text: "y", embedding: [0, 1] },
    ]);
    await store.delete("d1");
    expect(q.points.size).toBe(1);
    const hits = await store.retrieve({ embedding: [0, 1], k: 5 });
    expect(hits[0]!.chunk.documentId).toBe("d2");
  });

  test("validation: empty id, dim mismatch, reserved metadata key, empty documentId", async () => {
    const q = fakeQdrant();
    const store = await openQdrant({ url: "http://x", dim: 2, fetch: q.fetch });
    await expect(store.add([{ id: "", documentId: "d", index: 0, text: "x", embedding: [1, 0] }])).rejects.toThrow(/id is empty/);
    await expect(store.add([{ id: "c", documentId: "d", index: 0, text: "x", embedding: [1] }])).rejects.toThrow(/1-dim/);
    await expect(store.add([{ id: "c", documentId: "d", index: 0, text: "x", embedding: [1, 0], metadata: { __x: "y" } }])).rejects.toThrow(
      /reserved/,
    );
    await expect(store.delete("")).rejects.toThrow(/empty documentId/);
    await expect(store.retrieve({ text: "x" })).rejects.toThrow(/embedding is required/);
  });
});

/**
 * Tests for Reciprocal Rank Fusion. RRF works on ranks, not scores, so these
 * fixtures deliberately use wildly different score scales (BM25-ish vs cosine)
 * to prove no normalization is needed.
 */
import { describe, expect, test } from "bun:test";
import { DEFAULT_RRF_K, HybridRetriever, type Searcher } from "./hybrid.ts";
import type { Chunk, Query, Result } from "./index.ts";

const chunk = (id: string): Chunk => ({ id, documentId: id, index: 0, text: id });

/** A source that returns a fixed ranking, recording the query it was handed. */
function fixed(ids: string[], scale = 1): Searcher & { seen: Query[] } {
  const seen: Query[] = [];
  return {
    seen,
    async retrieve(q: Query): Promise<Result[]> {
      seen.push(q);
      return ids.map((id, i) => ({ chunk: chunk(id), score: (ids.length - i) * scale }));
    },
  };
}

describe("HybridRetriever", () => {
  test("fuses two rankings by rank, not by raw score", async () => {
    // "b" is mid-ranked in both sources; "a" and "c" each top only one.
    // RRF rewards agreement, so b wins despite never being first.
    const lexical = fixed(["a", "b", "z"], 12); // BM25-scale scores
    const vector = fixed(["c", "b", "y"], 0.01); // cosine-scale scores
    const hybrid = new HybridRetriever({ sources: [lexical, vector] });

    const out = await hybrid.retrieve({ text: "q", k: 3 });
    expect(out.map((r) => r.chunk.id)).toEqual(["b", "a", "c"]);
    // b appeared at rank 2 in both: 1/(60+2) * 2.
    expect(out[0]?.score).toBeCloseTo(2 / (DEFAULT_RRF_K + 2), 10);
  });

  test("a chunk in one source only still ranks by its reciprocal rank", async () => {
    const out = await new HybridRetriever({ sources: [fixed(["a"]), fixed(["b"])] }).retrieve({ text: "q" });
    expect(out.map((r) => r.chunk.id)).toEqual(["a", "b"]);
    // Both are rank 1 in their own source → equal score, first-seen wins the tie.
    expect(out[0]?.score).toBeCloseTo(out[1]!.score, 10);
  });

  test("query.k caps the fused output and wins over the constructor k", async () => {
    const hybrid = new HybridRetriever({ sources: [fixed(["a", "b", "c", "d"])], k: 4 });
    expect(await hybrid.retrieve({ text: "q", k: 2 })).toHaveLength(2);
  });

  test("each source is queried with the pool size, not the caller's k", async () => {
    const src = fixed(["a"]);
    await new HybridRetriever({ sources: [src] }).retrieve({ text: "q", k: 2 });
    // pool defaults to max(4*k, 20) = 20.
    expect(src.seen[0]?.k).toBe(20);
  });

  test("an explicit pool overrides the default", async () => {
    const src = fixed(["a"]);
    await new HybridRetriever({ sources: [src], pool: 7 }).retrieve({ text: "q", k: 2 });
    expect(src.seen[0]?.k).toBe(7);
  });

  test("rrfK is configurable", async () => {
    const out = await new HybridRetriever({ sources: [fixed(["a"])], rrfK: 1 }).retrieve({ text: "q" });
    expect(out[0]?.score).toBeCloseTo(1 / (1 + 1), 10);
  });

  test("id-less chunks fuse per (document, index) instead of colliding", async () => {
    const src = (): Searcher => ({
      async retrieve(): Promise<Result[]> {
        return [
          { chunk: { id: "", documentId: "d", index: 0, text: "x" }, score: 1 },
          { chunk: { id: "", documentId: "d", index: 1, text: "y" }, score: 1 },
        ];
      },
    });
    const out = await new HybridRetriever({ sources: [src(), src()] }).retrieve({ text: "q" });
    expect(out).toHaveLength(2); // not collapsed into one
  });

  test("no sources is an error", async () => {
    await expect(new HybridRetriever({ sources: [] }).retrieve({ text: "q" })).rejects.toThrow(/no sources/);
  });

  test("a failing source propagates rather than degrading the ranking", async () => {
    const boom: Searcher = {
      async retrieve(): Promise<Result[]> {
        throw new Error("source down");
      },
    };
    await expect(new HybridRetriever({ sources: [fixed(["a"]), boom] }).retrieve({ text: "q" })).rejects.toThrow(/source down/);
  });
});

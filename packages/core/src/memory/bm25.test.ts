/**
 * Behavioral tests for the native BM25 store and its code-aware tokenizer.
 * They mirror the reference implementation's coverage: compound-identifier
 * tokenization, relevance ranking, metadata filters, delete, overwrite-by-id
 * and empty-input edge cases.
 */
import { describe, expect, test } from "bun:test";
import { Bm25Store, newBm25Store, tokenize } from "./bm25.ts";
import type { Chunk, Result } from "./index.ts";

function chunk(id: string, text: string, metadata?: Record<string, string>): Chunk {
  return { id, documentId: id, index: 0, text, ...(metadata ? { metadata } : {}) };
}

function ids(res: Result[]): string[] {
  return res.map((r) => r.chunk.id);
}

describe("tokenize", () => {
  test("keeps compound identifiers AND their parts", () => {
    const cases: Array<[string, string[]]> = [
      ["customer_id", ["customer_id", "customer", "id"]],
      ["customerId", ["customer", "id"]],
      ["mrr_amount", ["mrr_amount", "mrr", "amount"]],
      ["HTTPServer", ["http", "server"]],
      ["past_due", ["past_due", "past", "due"]],
    ];
    for (const [input, parts] of cases) {
      const got = tokenize(input);
      for (const want of parts) expect(got).toContain(want);
    }
  });

  test("plain prose stays clean — no extra tokens", () => {
    expect(tokenize("Monthly Recurring Revenue")).toEqual(["monthly", "recurring", "revenue"]);
  });

  test("splits resource URIs into searchable parts", () => {
    const got = tokenize("warehouse://acme-prod/analytics/subscriptions");
    for (const want of ["warehouse", "acme", "prod", "analytics", "subscriptions"]) {
      expect(got).toContain(want);
    }
  });
});

describe("Bm25Store", () => {
  test("ranks by relevance and drops unrelated docs", async () => {
    const s = newBm25Store();
    await s.add([
      chunk("a", "monthly recurring revenue from subscriptions"),
      chunk("b", "the weather today is sunny and warm"),
      chunk("c", "annual revenue report and forecast"),
    ]);
    const res = await s.retrieve({ text: "recurring revenue", k: 5 });
    expect(ids(res)[0]).toBe("a");
    expect(ids(res)).not.toContain("b");
  });

  test("compound identifier: whole form wins, part-matching is kept", async () => {
    const s = new Bm25Store();
    await s.add([
      chunk("literal", "the customer_id column is the table primary key"),
      chunk("scattered", "the customer paid and an id was later assigned"),
    ]);

    // Whole-identifier query: the literal doc wins (it matches customer_id,
    // customer AND id; the scattered doc only customer and id).
    const whole = await s.retrieve({ text: "customer_id", k: 5 });
    expect(ids(whole)[0]).toBe("literal");

    // Part query: STILL matches the literal doc — part-matching is not lost
    // (this is what an underscore-as-token-char tokenizer would break).
    const part = await s.retrieve({ text: "customer", k: 5 });
    expect(ids(part)).toContain("literal");
  });

  test("metadata filter is an exact match", async () => {
    const s = newBm25Store();
    await s.add([chunk("m1", "revenue metric definition", { type: "Metric" }), chunk("t1", "revenue table columns", { type: "Table" })]);
    const res = await s.retrieve({ text: "revenue", k: 5, filter: { type: "Metric" } });
    expect(ids(res)).toEqual(["m1"]);
  });

  test("delete removes a document's chunks and len tracks it", async () => {
    const s = newBm25Store();
    await s.add([chunk("a", "alpha revenue"), chunk("b", "beta revenue")]);
    expect(s.len()).toBe(2);
    await s.delete("a");
    expect(s.len()).toBe(1);
    const res = await s.retrieve({ text: "revenue", k: 5 });
    expect(ids(res)).toEqual(["b"]);
  });

  test("re-adding an id overwrites: stale terms unindexed, new ones searchable", async () => {
    const s = newBm25Store();
    await s.add([chunk("x", "original apple text")]);
    await s.add([chunk("x", "replaced banana text")]);
    expect(s.len()).toBe(1);
    expect(await s.retrieve({ text: "apple" })).toHaveLength(0);
    expect(await s.retrieve({ text: "banana" })).toHaveLength(1);
  });

  test("empty corpus retrieves nothing; empty query text throws", async () => {
    const s = newBm25Store();
    expect(await s.retrieve({ text: "anything" })).toEqual([]);
    await s.add([chunk("a", "something")]);
    expect(s.retrieve({})).rejects.toThrow("query.text is empty");
  });

  test("retrieve returns copies — mutating a result cannot corrupt the store", async () => {
    const s = newBm25Store();
    await s.add([chunk("a", "alpha revenue", { type: "Metric" })]);
    const res = await s.retrieve({ text: "revenue" });
    const first = res[0];
    if (!first) throw new Error("no result");
    if (first.chunk.metadata) first.chunk.metadata.type = "Corrupted";
    const again = await s.retrieve({ text: "revenue" });
    expect(again[0]?.chunk.metadata?.type).toBe("Metric");
  });
});

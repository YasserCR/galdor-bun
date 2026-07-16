/**
 * Behavioral tests for the OKF backend, driven by the fixture bundle in
 * src/testdata/bundle. They mirror the reference implementation's coverage:
 * bundle loading, concept-first chunking, link resolution, BM25 retrieval,
 * type/tag filtering, and the ReAct search tool.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { Document } from "@galdor/core/memory";
import { chunkConcepts, load, resolveLink } from "./bundle.ts";
import { parseFrontmatter, splitFrontmatter } from "./frontmatter.ts";
import { FilterTag, MetaConceptID, MetaOutlinks, MetaTags, MetaTitle, MetaType, newSearchTool, type OkfStore, open } from "./index.ts";

const bundlePath = join(import.meta.dir, "testdata", "bundle");

let store: OkfStore | undefined;
afterEach(async () => {
  await store?.close();
  store = undefined;
});

async function openStore(): Promise<OkfStore> {
  store = await open(bundlePath);
  return store;
}

describe("load", () => {
  test("reads every non-reserved concept, skipping index.md", () => {
    const { documents, warnings } = load(bundlePath);
    expect(documents).toHaveLength(3); // index.md is reserved
    expect(warnings).toEqual([]); // fixture has no broken links or missing types
  });

  test("maps frontmatter into metadata and resolves outlinks", () => {
    const mrr = load(bundlePath).documents.find((d) => d.id === "references/metrics/mrr")!;
    expect(mrr.metadata?.[MetaType]).toBe("Metric");
    expect(mrr.metadata?.[MetaTags]).toBe("metric,revenue,recurring,mrr");
    // The markdown link to the subscriptions table resolves to its concept id.
    expect(mrr.metadata?.[MetaOutlinks]).toContain("tables/subscriptions");
  });
});

describe("chunkConcepts", () => {
  test("a short body yields exactly one chunk per concept, with the header folded in", () => {
    const docs = load(bundlePath).documents;
    const chunks = chunkConcepts(docs);
    expect(chunks).toHaveLength(docs.length);

    const mrr = chunks.find((c) => c.documentId === "references/metrics/mrr")!;
    // Title, description and tags are folded into the indexed text so BM25
    // matches on them even though the store only indexes the chunk body.
    expect(mrr.text.startsWith("MRR (Monthly Recurring Revenue). ")).toBe(true);
    expect(mrr.text).toContain("tags: metric, revenue, recurring, mrr");
  });

  test("a long body splits by top-level headings", () => {
    const long = `para\n\n# First\n${"a ".repeat(400)}\n# Second\n${"b ".repeat(400)}`;
    const doc: Document = {
      id: "big",
      source: "big.md",
      text: long,
      metadata: { [MetaTitle]: "Big", description: "d", [MetaTags]: "x", [MetaConceptID]: "big" },
    };
    const chunks = chunkConcepts([doc]);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const c of chunks) expect(c.documentId).toBe("big");
  });
});

describe("resolveLink", () => {
  test.each([
    ["../../tables/subscriptions.md", "references/metrics", "tables/subscriptions"],
    ["/tables/x.md", "references/metrics", "tables/x"],
    ["sibling.md", "tables", "tables/sibling"],
    ["https://example.com", "tables", ""],
    ["mailto:a@b.c", "tables", ""],
    ["other.md#anchor", "tables", "tables/other"],
  ])("resolveLink(%p, %p) → %p", (target, docDir, want) => {
    expect(resolveLink(target, docDir)).toBe(want);
  });
});

describe("OkfStore", () => {
  test("retrieves by BM25", async () => {
    const s = await openStore();
    const res = await s.retrieve({ text: "monthly recurring revenue", k: 3 });
    expect(res[0]?.chunk.metadata?.[MetaConceptID]).toBe("references/metrics/mrr");
  });

  test("a type filter is pushed down to the store", async () => {
    const s = await openStore();
    // "revenue" also matches the Warehouse Table; the type filter must exclude it.
    const res = await s.retrieve({ text: "revenue", k: 5, filter: { [MetaType]: "Metric" } });
    expect(res.length).toBeGreaterThan(0);
    for (const r of res) expect(r.chunk.metadata?.[MetaType]).toBe("Metric");
  });

  test("the reserved tag filter keeps only concepts carrying that tag", async () => {
    const s = await openStore();
    // "mrr" matches both the metric and the subscriptions table, but only the
    // table carries the `billing` tag.
    const res = await s.retrieve({ text: "mrr", k: 5, filter: { [FilterTag]: "billing" } });
    expect(res).toHaveLength(1);
    expect(res[0]?.chunk.metadata?.[MetaConceptID]).toBe("tables/subscriptions");
  });

  test("the tag filter does not mutate the caller's filter object", async () => {
    const s = await openStore();
    const filter = { [FilterTag]: "billing" };
    await s.retrieve({ text: "mrr", filter });
    expect(filter[FilterTag]).toBe("billing");
  });

  test("len reports the indexed chunk count", async () => {
    const s = await openStore();
    expect(s.len()).toBe(3);
  });
});

describe("newSearchTool", () => {
  test("is ReAct-callable and returns ranked hits", async () => {
    const s = await openStore();
    const tool = newSearchTool(s);
    expect(tool.name()).toBe("okf_search");

    const out = (await tool.executeJSON({ query: "monthly recurring revenue", k: 3 })) as {
      hits: Array<{ concept_id: string; title: string; snippet: string; type: string }>;
    };
    expect(out.hits.length).toBeGreaterThan(0);
    expect(out.hits[0]?.concept_id).toBe("references/metrics/mrr");
    expect(out.hits[0]?.title).not.toBe("");
    expect(out.hits[0]?.snippet).not.toBe("");
  });

  test("narrows by concept type through the tool input", async () => {
    const s = await openStore();
    const out = (await newSearchTool(s).executeJSON({ query: "revenue", type: "Metric", k: 5 })) as {
      hits: Array<{ type: string }>;
    };
    for (const h of out.hits) expect(h.type).toBe("Metric");
  });
});

describe("frontmatter", () => {
  test("splits a delimited block from the body", () => {
    const [fm, body] = splitFrontmatter("---\ntype: Metric\n---\n# Title\ntext");
    expect(fm).toBe("type: Metric");
    expect(body).toBe("# Title\ntext");
  });

  test("a document without frontmatter is all body", () => {
    const [fm, body] = splitFrontmatter("# Title\ntext");
    expect(fm).toBe("");
    expect(body).toBe("# Title\ntext");
  });

  test("unterminated frontmatter is tolerated as body (permissive)", () => {
    const [fm, body] = splitFrontmatter("---\ntype: Metric\n# no end delim");
    expect(fm).toBe("");
    expect(body).toContain("type: Metric");
  });

  test("parses scalars, quoted strings, inline lists and block lists", () => {
    const fm = parseFrontmatter(
      [
        "type: Metric",
        'title: "MRR (Monthly)"',
        "tags: [metric, revenue]",
        "authors:",
        "  - ada",
        "  - alan",
        "timestamp: '2026-06-04T10:00:00Z'",
      ].join("\n"),
    );
    expect(fm.type).toBe("Metric");
    expect(fm.title).toBe("MRR (Monthly)"); // quotes stripped
    expect(fm.tags).toEqual(["metric", "revenue"]);
    expect(fm.authors).toEqual(["ada", "alan"]);
    // A colon inside a value is not a key separator.
    expect(fm.timestamp).toBe("2026-06-04T10:00:00Z");
  });
});

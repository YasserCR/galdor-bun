import { afterEach, describe, expect, test } from "bun:test";
import type { Result } from "@galdor/core/memory";
import {
  chunkConcepts,
  FilterCurrent,
  FilterFresh,
  FilterMinTrust,
  FilterSince,
  FilterTag,
  FilterUntil,
  GraphExpander,
  MetaConceptID,
  MetaStatus,
  MetaType,
  newBrowseTool,
  newReadTool,
  newSearchTool,
  newStore,
  type OkfStore,
  open,
  StatusDeprecated,
  TrustHumanReviewed,
  TrustMachineConfirmed,
  TrustUnverified,
} from "./index.ts";
import { capBody, conceptIdOf } from "./read.ts";
import { bundlePath, fixture, loadMap } from "./testutil.test.ts";

const stores: OkfStore[] = [];
afterEach(async () => {
  for (const s of stores.splice(0)) await s.close();
});
const track = (s: OkfStore) => {
  stores.push(s);
  return s;
};
const openStore = async () => track(await open(bundlePath));
const ids = (res: Result[]) => res.map((r) => r.chunk.metadata?.[MetaConceptID] ?? "");

describe("OkfStore", () => {
  test("retrieves by BM25", async () => {
    const s = await openStore();
    expect(ids(await s.retrieve({ text: "monthly recurring revenue", k: 3 }))[0]).toBe("references/metrics/mrr");
  });

  test("a type filter is pushed down", async () => {
    const s = await openStore();
    const res = await s.retrieve({ text: "revenue", k: 5, filter: { [MetaType]: "Metric" } });
    expect(res.length).toBeGreaterThan(0);
    for (const r of res) expect(r.chunk.metadata?.[MetaType]).toBe("Metric");
  });

  test("the tag filter keeps concepts carrying the tag and leaves the caller's filter alone", async () => {
    const s = await openStore();
    const filter = { [FilterTag]: "billing" };
    expect(ids(await s.retrieve({ text: "mrr", k: 5, filter }))).toEqual(["tables/subscriptions"]);
    expect(filter).toEqual({ [FilterTag]: "billing" });
  });

  test("since/until compare instants and reject other values", async () => {
    const s = await openStore();
    const all = ids(await s.retrieve({ text: "revenue", k: 10 }));
    const since = ids(await s.retrieve({ text: "revenue", k: 10, filter: { [FilterSince]: "2026-06-04T12:00:00+02:00" } }));
    expect(since).toContain("references/metrics/mrr");
    expect(since.length).toBeLessThan(all.length);
    const until = ids(await s.retrieve({ text: "revenue", k: 10, filter: { [FilterUntil]: "2026-06-03" } }));
    expect(until).not.toContain("references/metrics/mrr");
    await expect(s.retrieve({ text: "revenue", filter: { [FilterSince]: "yesterday" } })).rejects.toThrow(
      'okf: since filter "yesterday" is not a timestamp',
    );
    await expect(s.retrieve({ text: "revenue", filter: { [FilterMinTrust]: "gold" } })).rejects.toThrow(
      'okf: min_trust filter "gold" is not a trust tier',
    );
  });
});

async function lifecycleStore(): Promise<OkfStore> {
  const b = loadMap({
    "index.md": '---\nokf_version: "0.3"\n---\n',
    "stable.md":
      '---\ntype: Note\ngenerated: { by: a/1, at: "2026-06-01T00:00:00Z" }\nverified: { by: "human:ana", at: "2026-06-02T00:00:00Z" }\n---\nledger stable',
    "draft.md": '---\ntype: Note\nstatus: draft\nverified: { by: "process:nightly", at: "2026-06-02T00:00:00Z" }\n---\nledger draft',
    "old.md": "---\ntype: Note\nstatus: deprecated\nsuperseded_by: stable.md\n---\nledger old",
    "odd.md": "---\ntype: Note\nstatus: archived\n---\nledger odd",
    "rewritten.md":
      '---\ntype: Note\ngenerated: { by: a/1, at: "2026-06-05T00:00:00Z" }\nverified: { by: "human:ana", at: "2026-06-02T00:00:00Z" }\nstale_after: "2026-07-01T00:00:00Z"\n---\nledger rewritten',
    "broken_stale.md": "---\ntype: Note\nstale_after: next quarter\n---\nledger broken",
  });
  const s = track(await newStore(chunkConcepts(b.documents())));
  s.now = () => new Date("2026-06-15T00:00:00Z");
  return s;
}

const ledger = async (s: OkfStore, filter: Record<string, string>) => ids(await s.retrieve({ text: "ledger", k: 20, filter })).sort();

describe("lifecycle filters", () => {
  test.each([
    ["current", { [FilterCurrent]: "true" }, ["broken_stale", "draft", "rewritten", "stable"]],
    ["status", { [MetaStatus]: "deprecated" }, ["old"]],
    ["human", { [FilterMinTrust]: TrustHumanReviewed }, ["stable"]],
    ["machine", { [FilterMinTrust]: TrustMachineConfirmed }, ["draft", "stable"]],
    ["fresh", { [FilterFresh]: "true" }, ["draft", "odd", "old", "rewritten", "stable"]],
  ])("%s", async (_name, filter, want) => {
    expect(await ledger(await lifecycleStore(), filter)).toEqual(want);
  });

  test("fresh uses the store's clock", async () => {
    const s = await lifecycleStore();
    s.now = () => new Date("2026-07-01T00:00:00Z");
    expect(await ledger(s, { [FilterFresh]: "true" })).not.toContain("rewritten");
  });

  test("a tag with a comma is one tag", async () => {
    const b = loadMap({ "a.md": '---\ntype: Note\ntags: "finance, revenue"\n---\nledger' });
    const s = track(await newStore(chunkConcepts(b.documents())));
    expect(await ledger(s, { [FilterTag]: "finance" })).toEqual([]);
    expect(await ledger(s, { [FilterTag]: "finance, revenue" })).toEqual(["a"]);
  });
});

describe("okf_search", () => {
  test("returns ranked hits with status and trust", async () => {
    const tl = newSearchTool(await openStore());
    expect(tl.name()).toBe("okf_search");
    const out = await tl.execute({ query: "monthly recurring revenue", k: 3 });
    const top = out.hits[0]!;
    expect(top.concept_id).toBe("references/metrics/mrr");
    expect(top.title).not.toBe("");
    expect(top.snippet).not.toBe("");
    expect([top.status, top.trust, top.stale_after]).toEqual(["stable", "machine-confirmed", "2027-06-30T00:00:00Z"]);
    for (const h of (await tl.execute({ query: "revenue", type: "Metric", k: 5 })).hits) expect(h.type).toBe("Metric");
  });

  test("reports lifecycle and filters by it", async () => {
    const tl = newSearchTool(await lifecycleStore());
    const h = (await tl.execute({ query: "ledger old", k: 1 })).hits[0]!;
    expect([h.concept_id, h.status, h.superseded_by, h.trust]).toEqual(["old", StatusDeprecated, "stable", TrustUnverified]);
    const out = await tl.execute({ query: "ledger", current_only: true, min_trust: TrustHumanReviewed, k: 5 });
    expect(out.hits.map((x) => x.concept_id)).toEqual(["stable"]);
  });

  test("rejects a non-integer k", async () => {
    const tl = newSearchTool(await openStore());
    await expect(tl.executeJSON({ query: "mrr", k: 1.5 })).rejects.toThrow();
  });
});

describe("okf_browse", () => {
  test("serves real and synthesized indexes", async () => {
    const tl = newBrowseTool(fixture());
    const root = (await tl.executeJSON({})) as Record<string, unknown>;
    expect(root).toEqual({
      dir: "",
      title: "Acme subscriptions",
      description: "Warehouse tables, metrics and sanctioned computations for subscription revenue.",
      synthesized: false,
      subdirs: ["computations", "references", "tables"],
    });
    const tables = await tl.execute({ dir: "tables/" });
    expect(tables.synthesized).toBe(true);
    expect(tables.concepts).toEqual([
      {
        concept_id: "tables/subscriptions",
        title: "Subscriptions",
        type: "Warehouse Table",
        description: "One row per subscription a customer holds, with plan and lifecycle state.",
        status: "stable",
      },
    ]);
  });
});

describe("okf_read", () => {
  test("reads a concept in full", async () => {
    const b = fixture();
    const tl = newReadTool(b);
    expect(tl.name()).toBe("okf_read");
    const out = await tl.execute({ id: "references/metrics/mrr" });
    expect([out.concept_id, out.type, out.title]).toEqual(["references/metrics/mrr", "Metric", "MRR (Monthly Recurring Revenue)"]);
    expect(out.body).toBe(b.lookup("references/metrics/mrr")!.body);
    expect(out.truncated).toBeUndefined();
    expect([out.status, out.trust, out.stale_after]).toEqual(["stable", "machine-confirmed", "2027-06-30T00:00:00Z"]);
    expect(out.links).toEqual(["tables/subscriptions", "computations/mrr_total"]);
    const sub = await tl.execute({ id: "tables/subscriptions" });
    expect(sub.linked_from).toEqual(["computations/mrr_total", "references/metrics/mrr"]);
  });

  test("accepts path forms", async () => {
    const tl = newReadTool(fixture());
    for (const id of ["references/metrics/mrr.md", "./references/metrics/mrr", "/references/metrics/mrr", " references/metrics/mrr "]) {
      expect((await tl.execute({ id })).concept_id).toBe("references/metrics/mrr");
    }
    expect(conceptIdOf("../x/../../y.md")).toBe("y");
  });

  test("an unknown concept says what an id is", async () => {
    const tl = newReadTool(fixture());
    for (const id of ["does/not/exist", "../outside", ""]) {
      await expect(tl.execute({ id })).rejects.toThrow("path inside the bundle");
    }
    await expect(tl.execute({ id: "nope" })).rejects.toThrow(
      `no concept "nope" in the bundle; a concept id is the concept's path inside the bundle without .md, such as tables/orders`,
    );
  });

  test("schema and JSON output", async () => {
    const tl = newReadTool(fixture());
    expect(JSON.stringify(tl.schema())).toContain('"required":["id"]');
    const out = (await tl.executeJSON({ id: "tables/subscriptions" })) as Record<string, unknown>;
    for (const key of ["concept_id", "type", "title", "body", "trust", "linked_from"]) expect(out).toHaveProperty(key);
  });

  test("capBody cuts at 64 KiB of UTF-8 without splitting a character", () => {
    expect(capBody("hello")).toEqual({ body: "hello", truncated: false });
    const max = 64 << 10;
    const got = capBody(`${"a".repeat(max - 1)}é${"b".repeat(10)}`);
    expect(got).toEqual({ body: "a".repeat(max - 1), truncated: true });
    expect(capBody("é".repeat(max / 2))).toEqual({ body: "é".repeat(max / 2), truncated: false });
  });
});

describe("tool definitions", () => {
  // The JSON Schema core adds a "$schema" key to every tool; the rest is what
  // the Go module sends.
  const schemaOf = (s: unknown) => {
    const { $schema: _, ...rest } = s as Record<string, unknown>;
    return JSON.stringify(rest);
  };

  test("okf_search and okf_browse keep their definitions", async () => {
    const search = newSearchTool(await openStore());
    const browse = newBrowseTool(fixture());
    expect(search.description()).toBe(
      "Search the Open Knowledge Format bundle for concepts relevant to a query. " +
        'Optionally filter by concept type (e.g. Metric, "Warehouse Table"), tag, ' +
        "generation time, current status, minimum trust tier or freshness. " +
        "Each hit reports its status, trust tier and replacement when deprecated.",
    );
    expect(schemaOf(search.schema())).toBe(
      '{"type":"object","properties":{"current_only":{"type":"boolean"},"fresh_only":{"type":"boolean"},' +
        '"k":{"type":"integer"},"min_trust":{"type":"string"},"query":{"type":"string"},' +
        '"section":{"type":"string"},"since":{"type":"string"},"tag":{"type":"string"},' +
        '"type":{"type":"string"},"until":{"type":"string"}},"required":["query"],"additionalProperties":false}',
    );
    expect(browse.description()).toBe(
      "Browse the Open Knowledge Format bundle's directory tree. Given a " +
        "directory (empty for the bundle root), returns its subdirectories, " +
        "the concepts directly inside it, and the directory's index. Use it " +
        "to explore what a bundle contains before searching.",
    );
    expect(schemaOf(browse.schema())).toBe('{"type":"object","properties":{"dir":{"type":"string"}},"additionalProperties":false}');
    const read = newReadTool(fixture());
    expect(schemaOf(read.schema())).toBe(
      '{"type":"object","properties":{"id":{"type":"string","description":"The concept id: its path inside the bundle without .md (for example tables/orders)."}},"required":["id"],"additionalProperties":false}',
    );
  });

  test("no tool names another", async () => {
    const search = newSearchTool(await openStore());
    const browse = newBrowseTool(fixture());
    const read = newReadTool(fixture());
    const readErr = await read.execute({ id: "does/not/exist" }).then(
      () => "",
      (e: Error) => e.message,
    );
    const views = [
      [search.name(), search.description() + JSON.stringify(search.schema())],
      [browse.name(), browse.description() + JSON.stringify(browse.schema())],
      [read.name(), read.description() + JSON.stringify(read.schema()) + readErr],
    ] as const;
    for (const [name, text] of views) {
      for (const [other] of views) if (other !== name) expect(text).not.toContain(other);
    }
  });
});

describe("GraphExpander", () => {
  const expander = async (includeInlinks = false) => {
    const b = fixture();
    const inner = track(await newStore(chunkConcepts(b.documents())));
    return new GraphExpander({ inner, bundle: b, includeInlinks });
  };

  test("appends forward neighbors below their seed", async () => {
    const res = await (await expander()).retrieve({ text: "monthly recurring revenue", k: 1 });
    expect(ids(res)).toEqual(["references/metrics/mrr", "computations/mrr_total", "tables/subscriptions"]);
    expect(res[1]!.score).toBeLessThan(res[0]!.score);
  });

  test("no expansion without outlinks; inlinks are opt-in", async () => {
    expect(ids(await (await expander()).retrieve({ text: "past_due lifecycle state", k: 1 }))).toEqual(["tables/subscriptions"]);
    expect(ids(await (await expander(true)).retrieve({ text: "past_due lifecycle state", k: 1 }))).toEqual([
      "tables/subscriptions",
      "computations/mrr_total",
      "references/metrics/mrr",
    ]);
  });

  test("never duplicates a concept", async () => {
    const got = ids(await (await expander()).retrieve({ text: "recurring revenue subscription", k: 5 }));
    expect(new Set(got).size).toBe(got.length);
  });
});

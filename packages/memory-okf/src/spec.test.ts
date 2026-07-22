/**
 * Behavioral tests for the full-spec OKF surface, each pinned to the spec
 * section it implements: the whole-bundle loader (§3, §11), extension keys
 * (§4.1), the link graph and retrieval-time expansion (§5), progressive
 * disclosure and hierarchy (§6, §3), change logs (§7), citations (§8) and
 * conformance validation (§9), plus the producer side (marshal / writeBundle)
 * and the OKF-specific retrieval filters.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chunkConcepts, load, MetaConceptID } from "./bundle.ts";
import { GraphExpander } from "./graph.ts";
import {
  FilterSince,
  FilterUntil,
  MetaExtraPrefix,
  MetaResource,
  MetaSection,
  MetaType,
  newBrowseTool,
  newSearchTool,
  newStore,
  type OkfStore,
  open,
} from "./index.ts";
import { Bundle, loadBundle, loadBundleFiles } from "./okfbundle.ts";
import { hasErrors, type Problem } from "./validate.ts";
import { marshal, writeBundle } from "./write.ts";

const bundlePath = join(import.meta.dir, "testdata", "bundle");

let store: OkfStore | undefined;
afterEach(async () => {
  await store?.close();
  store = undefined;
});

function hasProblem(problems: Problem[], sub: string): boolean {
  return problems.some((p) => p.message.includes(sub));
}

// ── §3 / §11: the whole bundle ───────────────────────────────────────────────

describe("loadBundle", () => {
  test("reads concepts, version and reserved files (§3, §11)", () => {
    const b = loadBundle(bundlePath);
    expect(b.version).toBe("0.1");
    expect(b.concepts).toHaveLength(3);
    expect(b.warnings).toEqual([]);
  });

  test("parses real indexes; non-root ones carry no frontmatter (§6)", () => {
    const b = loadBundle(bundlePath);
    expect(b.indexes.get("")?.version).toBe("0.1");
    const nested = b.indexes.get("references/metrics");
    expect(nested).toBeDefined();
    // A conformant non-root index has no frontmatter; the title derives from
    // the directory name.
    expect(nested?.title).toBe("metrics");
    expect(nested?.synthesized).toBe(false);
    expect(nested?.body).toContain("MRR");
  });

  test("parses the date-grouped log with kind markers (§7)", () => {
    const lg = loadBundle(bundlePath).logs.get("");
    expect(lg?.entries).toHaveLength(3);
    expect(lg?.entries[0]).toEqual({ timestamp: "2026-06-04", kind: "Update", text: "Added the MRR metric and its subscriptions link." });
    expect(lg?.entries[2]?.kind).toBe("Initialization");
    expect(lg?.entries[2]?.timestamp).toBe("2026-06-02");
  });

  test("a missing root index is a warning, never an error (§11)", () => {
    const b = loadBundleFiles({ "a.md": "---\ntype: Note\n---\nbody" });
    expect(b.version).toBe("");
    expect(b.warnings.some((w) => w.includes("okf_version unknown"))).toBe(true);
  });

  test("tolerates flat and malformed logs; validate reports them (§7, §9.3)", () => {
    const b = loadBundleFiles({
      "a.md": "---\ntype: Note\n---\nbody",
      "log.md": "# Log\n\n- 2026-06-04T10:00:00Z flat entry with time\n- undated entry\n## June 5th\n* under a bad heading\n",
    });
    const lg = b.logs.get("");
    expect(lg?.entries).toHaveLength(3);
    expect(lg?.entries[0]?.timestamp).toBe("2026-06-04T10:00:00Z");
    expect(lg?.entries[1]?.timestamp).toBe("");
    const problems = b.validate();
    expect(hasProblem(problems, "not ISO 8601")).toBe(true);
    expect(hasProblem(problems, "outside any date heading")).toBe(true);
  });
});

// ── §4.1: extension keys ─────────────────────────────────────────────────────

describe("extension keys (§4.1)", () => {
  const source = "---\ntype: Note\ndescription: d\ntimestamp: '2026-01-01'\nenv: prod\nowners: [ana, luis]\n---\n\nbody text\n";

  test("preserved under the fm. prefix and round-tripped by marshal", () => {
    const b = loadBundleFiles({ "index.md": '---\nokf_version: "0.1"\n---\n', "a.md": source });
    const c = b.concept("a");
    expect(c?.metadata?.[`${MetaExtraPrefix}env`]).toBe("prod");
    expect(c?.metadata?.[`${MetaExtraPrefix}owners`]).toBe("[ana, luis]");

    const out = marshal(c!);
    expect(out).toContain("env: prod");
    expect(out).toContain("owners: [ana, luis]");

    // A reload of the marshaled form yields identical extras.
    const b2 = loadBundleFiles({ "a.md": out });
    const c2 = b2.concept("a");
    expect(c2?.metadata?.[`${MetaExtraPrefix}env`]).toBe("prod");
    expect(c2?.metadata?.[`${MetaExtraPrefix}owners`]).toBe("[ana, luis]");
  });
});

// ── §5: the link graph ───────────────────────────────────────────────────────

describe("link graph (§5)", () => {
  test("outlinks, inlinks and neighborhood", () => {
    const b = loadBundle(bundlePath);
    expect(b.outlinks("references/metrics/mrr")).toEqual(["tables/subscriptions"]);
    expect(b.inlinks("tables/subscriptions")).toEqual(["references/metrics/mrr"]);
    expect(b.inlinks("references/metrics/mrr")).toEqual([]);
    expect(b.neighborhood("references/metrics/mrr", 0)).toEqual([]);
    expect(b.neighborhood("references/metrics/mrr", 1)).toEqual(["tables/subscriptions"]);
    // The table has no further outlinks, so depth 2 adds nothing.
    expect(b.neighborhood("references/metrics/mrr", 2)).toEqual(["tables/subscriptions"]);
  });

  test("GraphExpander appends forward neighbors below their seed", async () => {
    const b = loadBundle(bundlePath);
    store = await newStore(chunkConcepts(b.concepts));
    const expander = new GraphExpander({ inner: store, bundle: b });

    // K=1: the base ranking returns only mrr; the expander appends its single
    // outlink, tables/subscriptions, with a decayed score.
    const res = await expander.retrieve({ text: "monthly recurring revenue", k: 1 });
    expect(res.map((r) => r.chunk.metadata?.[MetaConceptID])).toEqual(["references/metrics/mrr", "tables/subscriptions"]);
    expect(res[1]!.score).toBeLessThan(res[0]!.score);
  });

  test("GraphExpander: no expansion without outlinks; inlinks are opt-in", async () => {
    const b = loadBundle(bundlePath);
    store = await newStore(chunkConcepts(b.concepts));

    const forward = new GraphExpander({ inner: store, bundle: b });
    const res = await forward.retrieve({ text: "past_due lifecycle state", k: 1 });
    expect(res).toHaveLength(1); // subscriptions has no outlinks

    const both = new GraphExpander({ inner: store, bundle: b, includeInlinks: true });
    const res2 = await both.retrieve({ text: "past_due lifecycle state", k: 1 });
    expect(res2.map((r) => r.chunk.metadata?.[MetaConceptID])).toEqual(["tables/subscriptions", "references/metrics/mrr"]);
  });

  test("GraphExpander never duplicates a base hit", async () => {
    const b = loadBundle(bundlePath);
    store = await newStore(chunkConcepts(b.concepts));
    const expander = new GraphExpander({ inner: store, bundle: b });
    const res = await expander.retrieve({ text: "recurring revenue subscription", k: 5 });
    const ids = res.map((r) => r.chunk.metadata?.[MetaConceptID]);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

// ── §3 / §6: hierarchy and progressive disclosure ────────────────────────────

describe("navigation (§3, §6)", () => {
  test("children, dirs, parent and concept", () => {
    const b = loadBundle(bundlePath);
    expect(b.children("references/metrics")).toEqual(["references/metrics/churn_rate", "references/metrics/mrr"]);
    expect(b.children("")).toEqual([]); // root holds no concepts directly
    expect(b.dirs("")).toEqual(["references", "tables"]);
    expect(b.dirs(".")).toEqual(["references", "tables"]); // "." normalizes to root
    expect(b.dirs("references")).toEqual(["references/metrics"]);
    expect(b.parent("references/metrics/mrr")).toBe("references/metrics");
    expect(b.concept("references/metrics/mrr")?.metadata?.[MetaType]).toBe("Metric");
    expect(b.concept("does/not/exist")).toBeUndefined();
  });

  test("indexFor returns the real index, or synthesizes one in §6 entry form", () => {
    const b = loadBundle(bundlePath);
    expect(b.indexFor("references/metrics").synthesized).toBe(false);
    expect(b.indexFor(".").synthesized).toBe(false); // resolves to the real root index

    const synth = b.indexFor("tables");
    expect(synth.synthesized).toBe(true);
    expect(synth.body).toContain("* [Subscriptions](subscriptions.md) - One row per subscription");

    const root = b.synthesizeIndex("");
    expect(root.body).toContain("* [references](references/)");
    expect(root.body).toContain("* [tables](tables/)");
  });

  test("the browse tool serves real and synthesized indexes", async () => {
    const b = loadBundle(bundlePath);
    const browse = newBrowseTool(b);
    interface BrowseOut {
      dir: string;
      title: string;
      synthesized: boolean;
      subdirs: string[];
      concepts: Array<{ concept_id: string; title: string; type: string }>;
    }

    const root = (await browse.executeJSON({ dir: "" })) as unknown as BrowseOut;
    expect(root.subdirs).toEqual(["references", "tables"]);
    expect(root.concepts).toEqual([]);
    expect(root.synthesized).toBe(false); // root has a real index.md

    const metrics = (await browse.executeJSON({ dir: "references/metrics" })) as unknown as BrowseOut;
    expect(metrics.title).toBe("metrics");
    expect(metrics.synthesized).toBe(false);
    expect(metrics.concepts).toHaveLength(2);
    for (const c of metrics.concepts) {
      expect(c.type).toBe("Metric");
      expect(c.title).not.toBe("");
    }

    const tables = (await browse.executeJSON({ dir: "tables" })) as unknown as BrowseOut;
    expect(tables.synthesized).toBe(true);
    expect(tables.concepts.map((c) => c.concept_id)).toEqual(["tables/subscriptions"]);
  });
});

// ── §8: citations ────────────────────────────────────────────────────────────

describe("citations (§8)", () => {
  test("parses numbered citations under a # Citations heading", () => {
    const body =
      "# Overview\n\nprose with a claim.\n\n# Citations\n\n" +
      "[1] [BigQuery announcement](https://cloud.google.com/blog/x)\n" +
      "[2] [Internal runbook](/references/runbook.md)\n" +
      "not a citation line\n";
    const b = loadBundleFiles({
      "index.md": '---\nokf_version: "0.1"\n---\n',
      "a.md": `---\ntype: Note\ndescription: d\ntimestamp: '2026-01-01'\n---\n${body}`,
    });
    const cs = b.citations("a");
    expect(cs).toHaveLength(2);
    expect(cs[0]).toEqual({ number: 1, title: "BigQuery announcement", target: "https://cloud.google.com/blog/x" });
    expect(cs[1]?.target).toBe("/references/runbook.md");
    expect(b.citations("missing")).toEqual([]);
  });
});

// ── §9: conformance validation ───────────────────────────────────────────────

describe("validate (§9)", () => {
  test("the fixture bundle is fully conformant", () => {
    expect(loadBundle(bundlePath).validate()).toEqual([]);
  });

  test("reports every §9 violation on a messy bundle", () => {
    const b = loadBundleFiles({
      "bad.md": "---\ntimestamp: not-a-date\n---\nSee [ghost](ghost.md).\n",
      "bare.md": "just a body, no frontmatter at all\n",
    });
    const problems = b.validate();
    for (const want of [
      "missing okf_version",
      "missing frontmatter block",
      "missing required field: type",
      "missing recommended field: description",
      "timestamp is not ISO-8601",
      "broken link -> ghost",
    ]) {
      expect(hasProblem(problems, want)).toBe(true);
    }
    expect(hasErrors(problems)).toBe(true);
  });

  test("an unknown major is a warning, not an error (§11)", () => {
    const b = loadBundleFiles({
      "index.md": '---\nokf_version: "9.2"\n---\n',
      "a.md": "---\ntype: Note\ndescription: d\ntimestamp: '2026-01-01'\n---\nbody\n",
    });
    expect(b.warnings.some((w) => w.includes("unsupported major"))).toBe(true);
    const problems = b.validate();
    expect(hasProblem(problems, "unsupported major")).toBe(true);
    expect(hasErrors(problems)).toBe(false);
  });

  test("frontmatter in a non-root index is an error; linkless entries warn (§9.3)", () => {
    const b = loadBundleFiles({
      "index.md": '---\nokf_version: "0.1"\n---\n\n# Contents\n\n* a bare entry with no link\n',
      "sub/index.md": "---\ntitle: Sub\n---\n\n# Sub\n\n* [A](a.md) - a concept\n",
      "sub/a.md": "---\ntype: Note\ndescription: d\ntimestamp: '2026-01-01'\n---\nbody\n",
    });
    const problems = b.validate();
    expect(hasProblem(problems, "only permitted in the bundle-root")).toBe(true);
    expect(hasProblem(problems, "index entry without a markdown link")).toBe(true);
    expect(problems.filter((p) => p.severity === "error")).toHaveLength(1); // only the frontmatter one
  });
});

// ── Retrieval: filters and the folded resource ──────────────────────────────

describe("retrieval filters", () => {
  test("the resource URI is folded into the indexed text", async () => {
    const chunks = chunkConcepts(load(bundlePath).documents);
    const subs = chunks.find((c) => c.documentId === "tables/subscriptions");
    expect(subs?.text).toContain("resource: warehouse://acme-prod/analytics/subscriptions");
    const mrr = chunks.find((c) => c.documentId === "references/metrics/mrr");
    expect(mrr?.text).not.toContain("resource:"); // no resource → no noise

    store = await open(bundlePath);
    const res = await store.retrieve({ text: "acme-prod analytics warehouse", k: 3 });
    expect(res[0]?.chunk.metadata?.[MetaConceptID]).toBe("tables/subscriptions");
  });

  test("since/until bound results by ISO timestamp", async () => {
    // Fixture timestamps: mrr and churn 2026-06-04, subscriptions 2026-06-02.
    store = await open(bundlePath);
    const since = await store.retrieve({ text: "recurring", k: 5, filter: { [FilterSince]: "2026-06-03" } });
    expect(since.length).toBeGreaterThan(0);
    for (const r of since) expect(r.chunk.metadata?.[MetaConceptID]).not.toBe("tables/subscriptions");

    const until = await store.retrieve({ text: "recurring", k: 5, filter: { [FilterUntil]: "2026-06-03" } });
    expect(until.length).toBeGreaterThan(0);
    for (const r of until) expect(r.chunk.metadata?.[MetaConceptID]).toBe("tables/subscriptions");
  });

  test("conventional sections are tagged and filterable (§4.2)", async () => {
    const body = `# Overview\n${"overview prose ".repeat(120)}\n# Schema\n${"column detail ".repeat(120)}`;
    const doc = {
      id: "tables/x",
      source: "tables/x.md",
      text: body,
      metadata: { title: "X", description: "d", tags: "t", [MetaConceptID]: "tables/x" },
    };
    const chunks = chunkConcepts([doc]);
    const schema = chunks.find((c) => c.id === "tables/x#schema");
    const overview = chunks.find((c) => c.id === "tables/x#overview");
    expect(schema?.metadata?.[MetaSection]).toBe("schema");
    expect(overview?.metadata?.[MetaSection]).toBeUndefined();

    store = await newStore(chunks);
    const miss = await store.retrieve({ text: "overview prose", k: 5, filter: { [MetaSection]: "schema" } });
    expect(miss).toHaveLength(0);
    const hit = await store.retrieve({ text: "column detail", k: 5, filter: { [MetaSection]: "schema" } });
    expect(hit.length).toBeGreaterThan(0);
    for (const r of hit) expect(r.chunk.metadata?.[MetaSection]).toBe("schema");
  });

  test("the search tool exposes since/until/section", async () => {
    store = await open(bundlePath);
    const search = newSearchTool(store);
    const out = (await search.executeJSON({ query: "recurring", since: "2026-06-03", k: 5 })) as unknown as {
      hits: Array<{ concept_id: string }>;
    };
    expect(out.hits.length).toBeGreaterThan(0);
    for (const h of out.hits) expect(h.concept_id).not.toBe("tables/subscriptions");
  });
});

// ── Producer: marshal + writeBundle round trip ───────────────────────────────

describe("producer (marshal / writeBundle)", () => {
  test("marshal round-trips the standard fields", () => {
    const docs = load(bundlePath).documents;
    const subs = docs.find((d) => d.id === "tables/subscriptions")!;
    const reloaded = loadBundleFiles({
      "index.md": '---\nokf_version: "0.1"\n---\n',
      "tables/subscriptions.md": marshal(subs),
    });
    const got = reloaded.concept("tables/subscriptions");
    for (const key of ["type", "title", "description", "tags", MetaResource, "timestamp"]) {
      expect(got?.metadata?.[key]).toBe(subs.metadata?.[key] ?? "");
    }
    expect(got?.text.trim()).toBe(subs.text.trim());
  });

  test("writeBundle → loadBundle round trip validates clean", () => {
    const src = loadBundle(bundlePath);
    const tmp = mkdtempSync(join(tmpdir(), "okf-roundtrip-"));
    try {
      writeBundle(tmp, src);
      const out = loadBundle(tmp);
      expect(out.concepts).toHaveLength(src.concepts.length);
      expect(out.version).toBe("0.1");
      expect(out.validate()).toEqual([]);
      // Log entries survive with their date groups and kind markers.
      expect(out.logs.get("")?.entries).toEqual(src.logs.get("")?.entries ?? []);
      // The nested, frontmatter-free index survives too.
      expect(out.indexes.get("references/metrics")?.body).toContain("MRR");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

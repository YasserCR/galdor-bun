import { describe, expect, test } from "bun:test";
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFrontmatter } from "./frontmatter.ts";
import {
  Concept,
  chunkConcepts,
  ListSep,
  load,
  loadBundle,
  MetaExtraPrefix,
  MetaGeneratedAt,
  MetaOutlinks,
  MetaSection,
  MetaStatus,
  MetaSupersededBy,
  MetaTags,
  MetaTrust,
  parseLegacyCitations,
  parseTimestamp,
  splitList,
  TrustHumanReviewed,
  TrustMachineConfirmed,
  TrustUnverified,
  validActor,
} from "./index.ts";
import { parseIndex } from "./indexfile.ts";
import { bundlePath, fixture, fixtureConcepts, hasCode, hasWarning, loadMap } from "./testutil.test.ts";

describe("frontmatter", () => {
  test.each([
    ["basic", "---\ntype: Metric\n---\nhello\nworld", "ok", "hello\nworld", 4],
    ["crlf", "---\r\ntype: Metric\r\n---\r\nbody", "ok", "body", 4],
    ["bom", "﻿---\ntype: Metric\n---\nbody", "ok", "body", 4],
    ["empty block", "---\n---\nbody", "ok", "body", 3],
    ["no trailing newline", "---\ntype: A\n---", "ok", "", 4],
    ["absent", "# Title\nbody", "absent", "# Title\nbody", 1],
    ["indented delimiter", " ---\ntype: A\n---\n", "absent", " ---\ntype: A\n---\n", 1],
    ["unterminated", "---\ntype: A\nbody", "invalid", "", 4],
    ["not a mapping", "---\n- a\n- b\n---\n", "invalid", "", 5],
    ["bad yaml", "---\ntype: [a\n---\n", "invalid", "", 4],
    ["duplicate", "---\ntype: A\ntype: B\n---\n", "duplicate", "", 5],
    ["nested duplicate", "---\ntype: A\ngenerated: { by: x/1, by: y/2 }\n---\n", "duplicate", "", 5],
  ] as const)("%s", (_name, text, state, body, bodyLine) => {
    const fm = readFrontmatter(text);
    expect(fm.state).toBe(state);
    if (state === "ok" || state === "absent") expect(fm.body).toBe(body);
    expect(fm.bodyLine).toBe(bodyLine);
  });

  test("duplicate key and head", () => {
    const dup = readFrontmatter("---\ntype: A\ntype: B\n---\n");
    expect([dup.dupKey, dup.dupLine]).toEqual(["type", 3]);
    expect(readFrontmatter("---\ntype: A\n---\nbody").head).toBe("---\ntype: A\n---\n");
  });
});

describe("timestamps, trust and actors", () => {
  test("parseTimestamp accepts the two §5 forms only", () => {
    for (const s of ["2026-06-30", "2026-06-30T14:00:00Z", "2026-06-30t14:00:00z", "2026-06-30T14:00:00.123+02:00"]) {
      expect(parseTimestamp(s)).toBeDefined();
    }
    for (const s of ["2026-06-30T14:00:00", "2026-06-30 14:00:00Z", "2026/06/30", "June 30", "", "2026-02-30"]) {
      expect(parseTimestamp(s)).toBeUndefined();
    }
    expect(parseTimestamp("2026-06-30")?.toISOString()).toBe("2026-06-30T00:00:00.000Z");
    expect(parseTimestamp("2026-06-30T14:00:00+02:00")?.toISOString()).toBe("2026-06-30T12:00:00.000Z");
  });

  const ev = (by: string, at: string) => ({ by, at });
  test.each([
    ["none", new Concept(), TrustUnverified],
    ["machine", new Concept({ verified: [ev("process:nightly", "2026-06-02T00:00:00Z")] }), TrustMachineConfirmed],
    ["team is not human", new Concept({ verified: [ev("team:finance", "2026-06-02T00:00:00Z")] }), TrustMachineConfirmed],
    [
      "human",
      new Concept({ verified: [ev("process:x", "2026-06-02T00:00:00Z"), ev("human:ana", "2026-06-02T00:00:00Z")] }),
      TrustHumanReviewed,
    ],
    [
      "review predates change",
      new Concept({ generated: { by: "a/1", at: "2026-06-05T00:00:00Z" }, verified: [ev("human:ana", "2026-06-02T00:00:00Z")] }),
      TrustUnverified,
    ],
    [
      "same instant counts",
      new Concept({ generated: { by: "a/1", at: "2026-06-05T00:00:00Z" }, verified: [ev("human:ana", "2026-06-05T02:00:00+02:00")] }),
      TrustHumanReviewed,
    ],
    ["unparseable at ignored", new Concept({ verified: [ev("human:ana", "yesterday")] }), TrustUnverified],
    [
      "v0.1 timestamp as generation time",
      new Concept({ timestamp: "2026-06-05", verified: [ev("human:ana", "2026-06-04T00:00:00Z")] }),
      TrustUnverified,
    ],
    [
      "sub-millisecond order",
      new Concept({ generated: { by: "a/1", at: "2026-06-05T00:00:00.0002Z" }, verified: [ev("human:ana", "2026-06-05T00:00:00.0001Z")] }),
      TrustUnverified,
    ],
  ])("trust: %s", (_name, c, want) => {
    expect(c.trust()).toBe(want);
  });

  test("validActor", () => {
    for (const a of ["human:ana", "catalog_agent/1.4", "process:finance-nightly", "team:billing"]) expect(validActor(a)).toBe(true);
    for (const a of ["not an actor", "ana", "", "human:"]) expect(validActor(a)).toBe(false);
  });

  test("stale: at or after stale_after; unparseable is never fresh", () => {
    const c = new Concept({ staleAfter: "2026-07-01T00:00:00Z" });
    expect(c.stale(new Date("2026-06-30T23:59:59Z")).stale).toBe(false);
    expect(c.stale(new Date("2026-07-01T00:00:00Z")).stale).toBe(true);
    expect(new Concept({ staleAfter: "next quarter" }).stale(new Date())).toEqual({ stale: true, malformed: true });
    expect(new Concept().stale()).toEqual({ stale: false, malformed: false });
  });
});

describe("loadBundle", () => {
  test("concepts and version", () => {
    const b = fixture();
    expect(b.all.map((c) => c.id)).toEqual(fixtureConcepts);
    expect(b.version).toBe("0.3");
    expect(b.warnings).toEqual([]);
    expect(b.assets).toEqual(["references/attesters/sql_equality.py"]);
    expect(b.skipped).toEqual([]);
  });

  test("root metadata", () => {
    const root = fixture().indexes.get("")!;
    expect([root.version, root.title, root.license]).toEqual(["0.3", "Acme subscriptions", "CC-BY-4.0"]);
    expect(root.description.startsWith("Warehouse tables, metrics")).toBe(true);
    expect(root.body.startsWith("# Tables")).toBe(true);
  });

  test("typed concept", () => {
    const b = fixture();
    const c = b.lookup("tables/subscriptions")!;
    expect(c.generated).toEqual({ by: "catalog_agent/1.4", at: "2026-06-02T11:35:00Z" });
    expect(c.verified.map((v) => v.by)).toEqual(["human:dana"]);
    expect(c.trust()).toBe(TrustHumanReviewed);
    expect(c.sources).toHaveLength(1);
    const s = c.sources[0]!;
    expect([s.id, s.author, s.lastModified]).toEqual(["billing-schema", "team:billing", "2026-05-30T00:00:00Z"]);
    const comp = b.lookup("computations/mrr_total")!;
    expect(comp.verified.map((v) => v.by)).toEqual(["human:dana"]);
    expect(comp.runtime).toBe("bigquery");
    expect(comp.parameters).toHaveLength(1);
    expect(comp.parameters[0]!.required).toBe(true);
    expect(comp.executor?.receipt).toHaveLength(3);
    expect(comp.attester).toBeDefined();
  });

  test("indexes and logs", () => {
    const b = fixture();
    const nested = b.indexes.get("references/metrics")!;
    expect(nested.title).toBe("metrics");
    expect(nested.synthesized).toBe(false);
    expect(nested.body).toContain("MRR");
    const lg = b.logs.get("")!;
    expect(lg.entries.map((e) => [e.timestamp, e.kind])).toEqual([
      ["2026-06-04", "Update"],
      ["2026-06-04", "Creation"],
      ["2026-06-02", "Initialization"],
    ]);
    expect(lg.entries[0]!.text.startsWith("Added the MRR metric")).toBe(true);
  });

  test("flat and malformed logs are tolerated; validate reports them", () => {
    const b = loadMap({
      "a.md": "---\ntype: Note\n---\nbody",
      "log.md":
        "# Log\n\n- 2026-06-04T10:00:00Z flat entry with time\n- undated entry\n## June 5th\n* under a bad heading\n## 2026-06-01\n* old\n## 2026-06-02\n* newer, listed later\n",
    });
    const lg = b.logs.get("")!;
    expect(lg.entries).toHaveLength(5);
    expect(lg.entries[0]!.timestamp).toBe("2026-06-04T10:00:00Z");
    expect([lg.entries[1]!.timestamp, lg.entries[2]!.timestamp]).toEqual(["", ""]);
    const ps = b.validate();
    expect(hasCode(ps, "E005") && hasCode(ps, "W118")).toBe(true);
  });

  test("synthesized indexes", () => {
    const b = fixture();
    const idx = b.indexFor("tables");
    expect(idx.synthesized).toBe(true);
    expect(idx.body).toContain("* [Subscriptions](subscriptions.md) - One row per subscription");
    const root = b.synthesizeIndex("");
    expect(root.body).toContain("* [references](references/)");
    expect(root.body).toContain("* [tables](tables/)");
    expect(b.indexFor("references/metrics").synthesized).toBe(false);
    expect(b.indexFor(".").synthesized).toBe(false);
    const odd = loadMap({ "a b/c (1).md": "---\ntype: Note\n---\n" });
    expect(odd.synthesizeIndex("").body).toContain("* [a b](a%20b/)");
    expect(odd.synthesizeIndex("a b").body).toContain("* [c (1)](c%20%281%29.md)");
  });

  test("version warnings", () => {
    const none = loadMap({ "a.md": "---\ntype: Note\n---\nbody" });
    expect(none.version).toBe("");
    expect(hasWarning(none.warnings, "okf_version unknown")).toBe(true);
    const newer = loadMap({ "index.md": '---\nokf_version: "0.9"\n---\n', "a.md": "---\ntype: Note\n---\nbody" });
    expect(newer.all).toHaveLength(1);
    expect(hasWarning(newer.warnings, "okf_version 0.9")).toBe(true);
  });

  test("shape tolerance", () => {
    const b = loadMap({
      "a.md":
        '---\ntype: Note\ntitle: ~\ndescription: ""\ntags: finance, revenue\nsources:\n  resource: https://example.com/doc\n  x-acme-rank: 3\n' +
        'verified:\n  - { by: "human:ana" }\n  - { by: "human:ana", at: "2026-01-02T00:00:00Z", x-acme-note: ok }\n' +
        "generated: just a string\nstatus: archived\nx-acme-owner: data-team\n---\nbody",
    });
    const c = b.all[0]!;
    expect([c.title, c.description]).toEqual(["", ""]);
    expect(c.tags).toEqual(["finance, revenue"]);
    expect(c.sources).toHaveLength(1);
    expect(c.sources[0]!.extensions).toEqual({ "x-acme-rank": 3 });
    expect(c.verified).toHaveLength(1);
    expect(c.verified[0]!.extensions).toEqual({ "x-acme-note": "ok" });
    expect(c.generated).toBeUndefined();
    expect(c.extensions["x-acme-owner"]).toBe("data-team");
    expect([c.effectiveStatus(), c.current()]).toEqual(["archived", false]);
    expect(hasWarning(b.warnings, "verified[0] needs by and at")).toBe(true);
    expect(hasWarning(b.warnings, "generated is a mapping with a by field")).toBe(true);
    const d = c.document();
    expect(d.metadata?.[MetaTags]).toBe("finance, revenue");
    expect(d.metadata?.[`${MetaExtraPrefix}x-acme-owner`]).toBe("data-team");
  });

  test("native YAML timestamps keep their source form", () => {
    const c = loadMap({ "a.md": "---\ntype: Note\ngenerated: { by: a/1, at: 2026-06-20T22:53:05Z }\nstale_after: 2026-09-23\n---\n" })
      .all[0]!;
    expect([c.generated?.at, c.staleAfter]).toEqual(["2026-06-20T22:53:05Z", "2026-09-23"]);
    expect(parseTimestamp(c.staleAfter)).toBeDefined();
  });

  test("legacy fallbacks: v0.1 timestamp, root-resolved path fields, # Citations", () => {
    const b = loadMap({
      "tables/orders.md": "---\ntype: Table\n---\n",
      "metrics/aov.md":
        "---\ntype: Metric\ntimestamp: '2026-06-02T11:35:00Z'\nresource: tables/orders.md\n---\n# Citations\n\n[1] [Spec](https://example.com/spec)\n",
    });
    const aov = b.lookup("metrics/aov")!;
    expect(aov.generatedAt()).toBe("2026-06-02T11:35:00Z");
    expect(b.outlinks("metrics/aov")).toEqual(["tables/orders"]);
    const cites = b.citations("metrics/aov");
    expect(cites).toHaveLength(1);
    expect([cites[0]!.number, cites[0]!.target]).toEqual([1, "https://example.com/spec"]);
    const v3 = loadMap({
      "index.md": '---\nokf_version: "0.3"\n---\n',
      "tables/orders.md": "---\ntype: Table\n---\n",
      "metrics/aov.md": "---\ntype: Metric\nresource: tables/orders.md\n---\n",
    });
    expect(v3.outlinks("metrics/aov")).toEqual([]);
  });

  test("files that are not concepts are skipped; dot-paths ignored; assets listed", () => {
    const b = loadMap({
      "README.md": "# About\n",
      "untyped.md": "---\ntitle: x\n---\n",
      "a.md": "---\ntype: Note\n---\n",
      ".hidden/b.md": "---\ntype: Note\n---\n",
      "data/x.csv": "a,b\n",
    });
    expect(b.all.map((c) => c.id)).toEqual(["a"]);
    expect(b.skipped).toEqual(["README.md", "untyped.md"]);
    expect(b.assets).toEqual(["data/x.csv"]);
  });

  test("a symlink out of the bundle root is not followed", () => {
    const dir = mkdtempSync(join(tmpdir(), "okf-in-"));
    const outside = mkdtempSync(join(tmpdir(), "okf-out-"));
    writeFileSync(join(outside, "secret.md"), "---\ntype: Secret\n---\nleaked");
    writeFileSync(join(dir, "a.md"), "---\ntype: Note\n---\n");
    symlinkSync(join(outside, "secret.md"), join(dir, "link.md"));
    const b = loadBundle(dir);
    expect(b.all.some((c) => c.type === "Secret")).toBe(false);
    expect(hasWarning(b.warnings, "link.md")).toBe(true);
  });

  test("root index: derived title and other keys as extensions", () => {
    const idx = parseIndex("", "---\nokf_version: 0.3\nx-team: fpa\n---\n\n# Body\n");
    expect([idx.title, idx.version, idx.body]).toEqual(["Index", "0.3", "# Body"]);
    expect(idx.extensions).toEqual({ "x-team": "fpa" });
  });
});

describe("documents and chunks", () => {
  test("load returns documents with the Meta keys", () => {
    const { documents, warnings } = load(bundlePath);
    expect(documents.map((d) => d.id)).toEqual(fixtureConcepts);
    expect(warnings).toEqual([]);
    const mrr = documents.find((d) => d.id === "references/metrics/mrr")!;
    expect(mrr.metadata?.[MetaGeneratedAt]).toBe("2026-06-04T10:00:00Z");
    expect(mrr.metadata?.[MetaStatus]).toBe("stable");
    expect(mrr.metadata?.[MetaTrust]).toBe("machine-confirmed");
    expect(splitList(mrr.metadata?.[MetaOutlinks] ?? "")).toEqual(["tables/subscriptions", "computations/mrr_total"]);
    expect(mrr.text.startsWith("\n")).toBe(false);
  });

  test("lists join with ListSep, so a tag may hold a comma", () => {
    const d = loadMap({ "a.md": '---\ntype: Note\ntags: [a, "b, c"]\n---\n' }).all[0]!.document();
    expect(d.metadata?.[MetaTags]).toBe(`a${ListSep}b, c`);
    expect(splitList(d.metadata?.[MetaTags] ?? "")).toEqual(["a", "b, c"]);
    expect(splitList("")).toEqual([]);
  });

  test("superseded_by is reported as the replacing concept's id", () => {
    const b = loadMap({
      "index.md": '---\nokf_version: "0.3"\n---\n',
      "new.md": "---\ntype: Note\n---\n",
      "old.md": "---\ntype: Note\nstatus: deprecated\nsuperseded_by: new.md\n---\n",
      "gone.md": "---\ntype: Note\nstatus: deprecated\nsuperseded_by: https://e.x/elsewhere\n---\n",
    });
    expect(b.lookup("old")!.document().metadata?.[MetaSupersededBy]).toBe("new");
    expect(b.lookup("gone")!.document().metadata?.[MetaSupersededBy]).toBe("https://e.x/elsewhere");
    expect(b.outlinks("old")).toEqual(["new"]);
  });

  test("a short body is one chunk; a long one splits by heading and tags sections", () => {
    const short = chunkConcepts(fixture().documents());
    expect(short.filter((c) => c.documentId === "tables/subscriptions")).toHaveLength(1);
    const long = loadMap({
      "a.md": `---\ntype: Note\ntitle: Big\n---\n# Schema\n\n${"word ".repeat(300)}\n\n# Examples\n\n\`\`\`sql\n# not a heading\nselect 1\n\`\`\`\n\n# Computation\n\nx\n`,
    }).documents();
    const chunks = chunkConcepts(long);
    expect(chunks.map((c) => c.id)).toEqual(["a#schema", "a#examples", "a#computation"]);
    expect(chunks.map((c) => c.metadata?.[MetaSection])).toEqual(["schema", "examples", "computation"]);
    expect(long[0]!.metadata?.[MetaSection]).toBeUndefined();
    expect(chunks[1]!.text).toContain("# not a heading");
  });

  test("the chunk threshold counts UTF-8 bytes", () => {
    const docs = loadMap({ "a.md": `---\ntype: Note\n---\n# One\n\n${"é".repeat(700)}\n\n# Two\n\nx\n` }).documents();
    expect(chunkConcepts(docs)).toHaveLength(2);
  });
});

describe("citations and computations", () => {
  test("footnotes join to sources", () => {
    const cs = fixture().citations("tables/subscriptions");
    expect(cs).toHaveLength(1);
    expect(cs[0]!.label).toBe("billing-schema");
    expect(cs[0]!.source?.resource).toBe("https://docs.acme.example/billing/schema");
    const b2 = loadMap({ "a.md": "---\ntype: Note\nsources: [{ id: s1, resource: https://e.x/1 }]\n---\nA.[^s1] B.[^nope]\n" });
    const cs2 = b2.citations("a");
    expect(cs2.map((c) => [c.label, c.source?.resource])).toEqual([
      ["s1", "https://e.x/1"],
      ["nope", undefined],
    ]);
    expect(b2.citations("missing")).toEqual([]);
  });

  test("legacy # Citations list", () => {
    const cs = parseLegacyCitations(
      "# Overview\n\nprose with a claim.\n\n# Citations\n\n[1] [BigQuery announcement](https://cloud.google.com/blog/x)\n[2] [Internal runbook](/references/runbook.md)\nnot a citation line\n",
    );
    expect(cs.map((c) => [c.number, c.title, c.target])).toEqual([
      [1, "BigQuery announcement", "https://cloud.google.com/blog/x"],
      [2, "Internal runbook", "/references/runbook.md"],
    ]);
  });

  test("inline computation of the fixture", () => {
    const b = fixture();
    const cs = b.computation("computations/mrr_total")!;
    expect([cs.path, cs.info, cs.code.slice(0, 22)]).toEqual(["", "sql", "SELECT SUM(mrr_amount)"]);
    expect(b.attestable("computations/mrr_total")).toBe(true);
    expect(b.attestable("references/metrics/mrr")).toBe(false);
  });

  test("locator rules", () => {
    const b = loadMap({
      "index.md": '---\nokf_version: "0.3"\n---\n',
      "nested.md":
        "---\ntype: Attested Computation\nruntime: python\nattester: { resource: /a.py }\n---\n# Revenue\n\n## Computation\n\n```python\n# a comment\nprint(1)\n```\n\n```python\nprint(2)\n```\n\n## Notes\n\n```\nnot it\n```\n",
      "file.md": "---\ntype: Attested Computation\nruntime: sql\ncomputation: lib/rev.sql\nattester: { resource: /a.py }\n---\n",
      "lib/rev.sql": "SELECT 1",
      "a.py": "def attest(r): return {'ok': True}",
      "no_attester.md": "---\ntype: Attested Computation\nruntime: sql\n---\n# Computation\n\n```sql\nSELECT 1\n```\n",
      "missing.md": "---\ntype: Attested Computation\nruntime: sql\ncomputation: /nope.sql\nattester: { resource: /a.py }\n---\n",
      "after.md":
        "---\ntype: Attested Computation\nruntime: sql\nattester: { resource: /a.py }\n---\n```sql\nSELECT 1\n```\n# Computation\n",
    });
    expect(b.computation("nested")?.code).toBe("# a comment\nprint(1)");
    expect(b.computation("file")).toEqual({ path: "lib/rev.sql", info: "", code: "SELECT 1" });
    expect(b.attestable("nested") && b.attestable("file")).toBe(true);
    for (const id of ["no_attester", "missing", "after"]) expect(b.attestable(id)).toBe(false);
  });
});

describe("graph and navigation", () => {
  test("outlinks and inlinks follow links and path fields", () => {
    const b = fixture();
    expect(b.outlinks("references/metrics/mrr")).toEqual(["tables/subscriptions", "computations/mrr_total"]);
    expect(b.outlinks("computations/mrr_total")).toEqual(["tables/subscriptions", "references/attesters/run_on_bq"]);
    expect(b.inlinks("tables/subscriptions")).toEqual(["computations/mrr_total", "references/metrics/mrr"]);
    expect(b.inlinks("references/metrics/mrr")).toEqual([]);
    expect(b.outlinks("tables/subscriptions")).toEqual([]);
    expect(b.lookup("references/metrics/mrr")!.links()).toEqual(["tables/subscriptions", "computations/mrr_total"]);
  });

  test("neighborhood", () => {
    const b = fixture();
    expect(b.neighborhood("references/metrics/mrr", 0)).toEqual([]);
    expect(b.neighborhood("references/metrics/mrr", 1)).toEqual(["tables/subscriptions", "computations/mrr_total"]);
    expect(b.neighborhood("references/metrics/mrr", 2)).toEqual([
      "tables/subscriptions",
      "computations/mrr_total",
      "references/attesters/run_on_bq",
    ]);
  });

  test("links resolve from the file's directory; a link names a concept only by its file", () => {
    const b = loadMap({
      "index.md": '---\nokf_version: "0.3"\n---\n',
      "a/x.md":
        "---\ntype: Note\n---\n[sib](y.md) [root](/b/z.md) [dir](../b/) [anchor](#top) ![img](y.md) `[code](y.md)` [ext](https://e.x)\n",
      "a/y.md": "---\ntype: Note\n---\n",
      "b/z.md": "---\ntype: Note\n---\n[up](../a/missing.md)\n",
    });
    expect(b.outlinks("a/x")).toEqual(["a/y", "b/z"]);
    expect(b.warnings).toContain("b/z.md: broken link -> ../a/missing.md");
  });

  test("children, dirs and parent", () => {
    const b = fixture();
    expect(b.children("references/metrics")).toEqual(["references/metrics/churn_rate", "references/metrics/mrr"]);
    expect(b.dirs("")).toEqual(["computations", "references", "tables"]);
    expect(b.dirs("references")).toEqual(["references/attesters", "references/metrics"]);
    expect(b.parent("references/metrics/mrr")).toBe("references/metrics");
    expect(b.parent("x")).toBe("");
  });
});

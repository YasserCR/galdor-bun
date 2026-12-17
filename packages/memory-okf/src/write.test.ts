import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Document } from "@galdor/core/memory";
import {
  Concept,
  loadBundle,
  MetaDesc,
  MetaExtraPrefix,
  MetaTags,
  MetaTimestamp,
  MetaTitle,
  MetaType,
  marshal,
  marshalConcept,
  NoTypeError,
  SpecVersion,
  StatusDeprecated,
  StatusStable,
  TrustHumanReviewed,
  TypeAttestedComputation,
  writeBundle,
} from "./index.ts";
import { bundlePath, fixture, fixtureConcepts, loadMap, validateNow } from "./testutil.test.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "okf-write-"));

const editSrc =
  "---\n" +
  "# Owned by the data team.\n" +
  "type: Metric\n" +
  "title:   MRR   # spacing kept\n" +
  "tags: [revenue]\n" +
  'generated: { by: a/1, at: "2026-06-01T00:00:00Z" }\n' +
  "\n" +
  "# Review history below.\n" +
  "verified:\n" +
  '  - { by: "human:ana", at: "2026-06-02T00:00:00Z", x-acme-ticket: T-1 }\n' +
  "x-acme-owner: data-team\n" +
  "x-acme-lineage: { upstream: [a, b] }\n" +
  "---\n" +
  "\n" +
  "Body.\n";

describe("marshalConcept", () => {
  test("an untouched concept comes back byte for byte", () => {
    for (const c of fixture().all) {
      expect(marshalConcept(c)).toBe(readFileSync(join(bundlePath, `${c.id}.md`), "utf8"));
    }
  });

  test("only changed keys are rewritten", () => {
    const c = loadMap({ "m.md": editSrc }).all[0]!;
    c.status = StatusDeprecated;
    c.supersededBy = "/metrics/mrr_v2.md";
    c.verified = [...c.verified, { by: "process:nightly", at: "2026-06-03T00:00:00Z" }];
    delete c.extensions["x-acme-owner"];
    expect(marshalConcept(c)).toBe(
      "---\n" +
        "# Owned by the data team.\n" +
        "type: Metric\n" +
        "title:   MRR   # spacing kept\n" +
        "tags: [revenue]\n" +
        'generated: { by: a/1, at: "2026-06-01T00:00:00Z" }\n' +
        "\n" +
        "# Review history below.\n" +
        "verified:\n" +
        "  - {by: 'human:ana', at: \"2026-06-02T00:00:00Z\", x-acme-ticket: T-1}\n" +
        "  - {by: 'process:nightly', at: \"2026-06-03T00:00:00Z\"}\n" +
        "x-acme-lineage: { upstream: [a, b] }\n" +
        "status: deprecated\n" +
        "superseded_by: /metrics/mrr_v2.md\n" +
        "---\n" +
        "\n" +
        "Body.\n",
    );
  });

  test("extensions and comments survive an edit", () => {
    const c = loadMap({ "m.md": editSrc }).all[0]!;
    c.title = "Monthly Recurring Revenue";
    const got = marshalConcept(c);
    const r = loadMap({ "m.md": got }).all[0]!;
    expect(r.title).toBe("Monthly Recurring Revenue");
    expect(r.extensions["x-acme-owner"]).toBe("data-team");
    expect(r.verified[0]!.extensions?.["x-acme-ticket"]).toBe("T-1");
    expect(got).toContain("# Review history below.");
  });

  test("a concept built in code gets a fresh block", () => {
    const c = new Concept({
      id: "computations/revenue",
      type: TypeAttestedComputation,
      title: "Revenue for fiscal year",
      tags: ["finance", "2026"],
      status: StatusStable,
      generated: { by: "reference_agent/1.0", at: "2026-06-20T14:00:00Z" },
      verified: [{ by: "human:ana", at: "2026-06-25T09:00:00Z" }],
      staleAfter: "2026-12-31",
      runtime: "bigquery",
      parameters: [{ name: "year", type: "integer", required: true }],
      executor: { resource: "/references/run.md", receipt: ["job_id", "executed_sql"] },
      attester: { resource: "/references/check.py" },
      sources: [{ id: "policy", resource: "https://wiki.acme/rev", usageCount: 5000 }],
      usageWindow: { from: "2026-06-01T00:00:00Z", to: "2026-06-30T00:00:00Z" },
      extensions: { "x-acme-owner": "fpa" },
      body: "# Computation\n\n```sql\nSELECT 1\n```\n",
    });
    const got = marshalConcept(c);
    expect(got).toBe(
      "---\n" +
        "type: Attested Computation\n" +
        "title: Revenue for fiscal year\n" +
        'tags: [finance, "2026"]\n' +
        "status: stable\n" +
        'generated: {by: reference_agent/1.0, at: "2026-06-20T14:00:00Z"}\n' +
        "verified:\n" +
        "  - {by: 'human:ana', at: \"2026-06-25T09:00:00Z\"}\n" +
        'stale_after: "2026-12-31"\n' +
        "runtime: bigquery\n" +
        "parameters:\n" +
        "  - {name: year, type: integer, required: true}\n" +
        "executor:\n" +
        "  resource: /references/run.md\n" +
        "  receipt: [job_id, executed_sql]\n" +
        "attester:\n" +
        "  resource: /references/check.py\n" +
        "sources:\n" +
        "  - id: policy\n" +
        "    resource: https://wiki.acme/rev\n" +
        "    usage_count: 5000\n" +
        'usage_window: {from: "2026-06-01T00:00:00Z", to: "2026-06-30T00:00:00Z"}\n' +
        "x-acme-owner: fpa\n" +
        "---\n" +
        "\n" +
        "# Computation\n\n```sql\nSELECT 1\n```\n",
    );
    const r = loadMap({ "computations/revenue.md": got }).all[0]!;
    expect(r.tags[1]).toBe("2026");
    expect(r.sources[0]!.usageCount).toBe(5000);
    expect(r.parameters[0]!.required).toBe(true);
    expect(r.trust()).toBe(TrustHumanReviewed);
  });

  test("a flow-style block is rebuilt", () => {
    const c = loadMap({ "a.md": "---\n{type: Note, title: A, x-k: 1}\n---\nbody\n" }).all[0]!;
    c.title = "B";
    const got = marshalConcept(c);
    expect(got).toBe("---\ntype: Note\ntitle: B\nx-k: 1\n---\nbody\n");
    const r = loadMap({ "a.md": got }).all[0]!;
    expect([r.title, r.extensions["x-k"], r.body]).toEqual(["B", 1, "body\n"]);
  });

  test("a concept without a type is refused", () => {
    expect(() => marshalConcept(new Concept({ id: "x" }))).toThrow(NoTypeError);
  });

  test("a copy made with spread keeps the file's frontmatter", () => {
    const c = loadMap({ "m.md": editSrc }).all[0]!;
    const copy = new Concept({ ...c, title: "Copy" });
    expect(marshalConcept(copy)).toContain("# Owned by the data team.");
  });
});

describe("writeBundle", () => {
  test("round trip", () => {
    const src = fixture();
    const dir = tmp();
    writeBundle(dir, src);
    for (const p of ["index.md", "references/metrics/index.md", ...fixtureConcepts.map((id) => `${id}.md`)]) {
      expect(readFileSync(join(dir, p), "utf8")).toBe(readFileSync(join(bundlePath, p), "utf8"));
    }
    const out = loadBundle(dir);
    expect(out.logs.get("")!.entries).toEqual(src.logs.get("")!.entries);
    // Assets are not bundle content, so the attester path now dangles.
    for (const p of out.validateAt(validateNow)) expect(p.code).toBe("W116");
  });

  test("edited root metadata keeps the block", () => {
    const b = loadMap({
      "index.md": '---\nokf_version: "0.2"\n# keep me\nx-acme-team: fpa\n---\n\n# Contents\n',
      "a.md": "---\ntype: Note\n---\n",
    });
    const idx = b.indexes.get("")!;
    idx.version = SpecVersion;
    idx.license = "CC-BY-4.0";
    const dir = tmp();
    writeBundle(dir, b);
    expect(readFileSync(join(dir, "index.md"), "utf8")).toBe(
      '---\nokf_version: "0.3"\n# keep me\nx-acme-team: fpa\nlicense: CC-BY-4.0\n---\n\n# Contents\n',
    );
  });
});

describe("Document forms (deprecated API)", () => {
  test("concepts, concept and the MetaTimestamp alias", () => {
    const b = fixture();
    expect(b.concepts).toHaveLength(b.all.length);
    const doc = b.concept("references/metrics/mrr")!;
    expect(doc.metadata?.[MetaType]).toBe("Metric");
    expect(doc.metadata?.[MetaTimestamp]).toBe("2026-06-04T10:00:00Z");
    expect(b.concept("missing")).toBeUndefined();
  });

  test("marshal renders a Document", () => {
    const doc: Document = {
      id: "metrics/arr",
      source: "",
      text: "# Definition\n\nAnnual recurring revenue.\n",
      metadata: {
        [MetaType]: "Metric",
        [MetaTitle]: "ARR",
        [MetaDesc]: "Yearly MRR.",
        [MetaTags]: "metric, revenue",
        [MetaTimestamp]: "2026-01-02T00:00:00Z",
        [`${MetaExtraPrefix}x-owner`]: "finance",
      },
    };
    const data = marshal(doc)!;
    const c = loadMap({ "metrics/arr.md": data }).all[0]!;
    expect([c.type, c.title, c.tags.join("|"), c.generatedAt(), c.extensions["x-owner"]]).toEqual([
      "Metric",
      "ARR",
      "metric|revenue",
      "2026-01-02T00:00:00Z",
      "finance",
    ]);
    expect(c.body).toContain("Annual recurring revenue.");
    expect(marshal({ id: "x", source: "", text: "no type" })).toBeUndefined();
  });

  test("writeBundle applies edits made to the Document forms", () => {
    const b = fixture();
    b.concepts = b.concepts.map((d) =>
      d.id === "references/metrics/mrr" ? { ...d, metadata: { ...d.metadata, [MetaDesc]: "Edited through the document form." } } : d,
    );
    b.concepts.push({
      id: "references/metrics/arr",
      source: "",
      text: "Annual.\n",
      metadata: { [MetaType]: "Metric", [MetaTitle]: "ARR" },
    });
    const dir = tmp();
    writeBundle(dir, b);
    const edited = readFileSync(join(dir, "references/metrics/mrr.md"), "utf8");
    expect(edited).toContain("description: Edited through the document form.");
    expect(edited).toContain("stale_after:");
    expect(readFileSync(join(dir, "tables/subscriptions.md"), "utf8")).toBe(
      readFileSync(join(bundlePath, "tables/subscriptions.md"), "utf8"),
    );
    expect(readFileSync(join(dir, "references/metrics/arr.md"), "utf8")).toContain("type: Metric");
  });

  test("writeBundle keeps edits made to the typed concepts", () => {
    const b = fixture();
    const c = b.lookup("references/metrics/mrr");
    if (c === undefined) throw new Error("concept not found");
    c.description = "Edited through the typed concept.";
    c.status = StatusDeprecated;
    c.supersededBy = "/references/metrics/arpu.md";
    c.verified = [...c.verified, { by: "human:ana", at: "2026-12-13T10:00:00Z" }];
    const dir = tmp();
    writeBundle(dir, b);
    const got = loadBundle(dir).lookup("references/metrics/mrr");
    expect(got?.description).toBe("Edited through the typed concept.");
    expect(got?.status).toBe(StatusDeprecated);
    expect(got?.supersededBy).toBe("/references/metrics/arpu.md");
    expect(got?.verified.length).toBe(c.verified.length);
  });

  test("writeBundle applies Document-form edits made in place", () => {
    const b = fixture();
    const d = b.concepts.find((x) => x.id === "references/metrics/mrr");
    if (d?.metadata === undefined) throw new Error("document not found");
    d.metadata[MetaDesc] = "Edited in place.";
    const dir = tmp();
    writeBundle(dir, b);
    expect(readFileSync(join(dir, "references/metrics/mrr.md"), "utf8")).toContain("description: Edited in place.");
  });
});

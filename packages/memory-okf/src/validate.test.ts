import { describe, expect, test } from "bun:test";
import { formatProblem, hasErrors } from "./index.ts";
import { fixture, hasCode, hasFinding, loadMap, validateNow } from "./testutil.test.ts";

describe("validate", () => {
  test("the fixture is clean", () => {
    expect(fixture().validateAt(validateNow)).toEqual([]);
  });

  test("conformance errors; non-concepts are warnings", () => {
    const ps = loadMap({
      "index.md": '---\nokf_version: "0.3"\n---\n',
      "README.md": "# About\n",
      "untyped.md": "---\ntitle: Notes\n---\n",
      "broken.md": "---\ntype: [a\n---\n",
      "dup.md": "---\ntype: A\ntitle: x\ntitle: y\n---\n",
      "sub/index.md": "---\ntitle: Sub\n---\n\n* [A](a.md) - a\n",
      "sub/a.md": "---\ntype: Note\n---\n",
      "log.md": "---\nx: 1\n---\n# Log\n## 2026-6-1\n* bad date\n",
    }).validateAt(validateNow);
    for (const [where, code] of [
      ["README.md", "W120"],
      ["untyped.md", "W120"],
      ["broken.md", "E002"],
      ["dup.md", "E007"],
      ["sub/index.md", "E004"],
      ["log.md", "E006"],
      ["log.md", "E005"],
    ] as const) {
      expect(hasFinding(ps, where, code)).toBe(true);
    }
    expect(ps.find((p) => p.code === "E007")?.line).toBe(4);
    expect(ps.find((p) => p.code === "E005")?.line).toBe(5);
    expect(hasErrors(ps)).toBe(true);
    const clean = loadMap({ "index.md": '---\nokf_version: "0.3"\n---\n', "README.md": "# About\n" });
    expect(hasErrors(clean.validateAt(validateNow))).toBe(false);
  });

  test("field shapes are warnings and info, with lines for body findings", () => {
    const ps = loadMap({
      "index.md": "---\nokf_version: 0.3\nlicense: Not a license\n---\n",
      "target.md": "---\ntype: Note\n---\n",
      "a.md":
        "---\ntype: Note\ntitle: 2024\ntags: finance, revenue\nstatus: archived\nsuperseded_by: /target.md\n" +
        'generated: { by: not an actor, at: "2026-06-05" }\nverified:\n  - { by: "human:ana" }\n  - { by: "human:ana", at: "2026-06-01T00:00:00Z" }\n' +
        "sources:\n  - { id: s1, resource: https://e.x/1, usage_count: 5 }\n  - { id: s1, resource: https://e.x/2, last_modified: yesterday }\n  - { title: no resource }\n" +
        "stale_after: next quarter\nresource: /nowhere.md\nowner: data-team\nx-acme-owner: data-team\n---\n" +
        "Claim.[^s1] Other.[^ghost] See [missing](missing.md), [target](target.md) and [site](https://e.x).\n",
    }).validateAt(validateNow);
    for (const code of [
      "W117",
      "W116",
      "W110",
      "W105",
      "W123",
      "W103",
      "W122",
      "W104",
      "W106",
      "W107",
      "W109",
      "W101",
      "W108",
      "W115",
      "I203",
      "I204",
    ]) {
      expect(hasCode(ps, code)).toBe(true);
    }
    expect(hasErrors(ps)).toBe(false);
    expect(ps.find((p) => p.code === "W115")?.line).toBe(20);
    expect(ps.find((p) => p.code === "I203")?.message).toContain("owner");
    expect(formatProblem(ps.find((p) => p.code === "W115")!)).toBe(
      'warning W115 a.md:20: link target "missing.md" is not in the bundle (section 6.1)',
    );
  });

  test("stale and computation findings", () => {
    const ps = loadMap({
      "index.md": '---\nokf_version: "0.3"\n---\n',
      "stale.md": '---\ntype: Note\nstale_after: "2026-06-01T00:00:00Z"\n---\n',
      "comp.md":
        "---\ntype: Attested Computation\nexecutor: { resource: /run.md }\nparameters: [{ name: year }]\n---\n# Computation\n\n```sql\nSELECT 1\n```\n\n```sql\nSELECT 2\n```\n",
      "empty.md": "---\ntype: Attested Computation\nruntime: sql\n---\n",
    }).validateAt(validateNow);
    for (const [where, code] of [
      ["stale.md", "I201"],
      ["comp.md", "W111"],
      ["comp.md", "W126"],
      ["comp.md", "W113"],
      ["comp.md", "W114"],
      ["comp.md", "W116"],
      ["comp.md", "I205"],
      ["empty.md", "W112"],
    ] as const) {
      expect(hasFinding(ps, where, code)).toBe(true);
    }
    expect(ps.find((p) => p.code === "I201")?.severity).toBe("info");
  });

  test("v0.2 root fallback is a W119", () => {
    const b = loadMap({
      "index.md": '---\nokf_version: "0.2"\n---\n',
      "tables/orders.md": "---\ntype: Table\n---\n",
      "metrics/aov.md": "---\ntype: Metric\nresource: tables/orders.md\n---\n",
    });
    expect(hasFinding(b.validateAt(validateNow), "metrics/aov.md", "W119")).toBe(true);
    expect(b.outlinks("metrics/aov")).toEqual(["tables/orders"]);
  });

  test("a missing root index is a W125", () => {
    expect(hasFinding(loadMap({ "a.md": "---\ntype: Note\n---\n" }).validateAt(validateNow), ".", "W125")).toBe(true);
  });

  test("findings are ordered by file, then line", () => {
    const ps = loadMap({
      "b.md": "---\ntype: Note\n---\n[x](nope.md)\n[y](nope2.md)\n",
      "a.md": "---\ntype: Note\nstatus: odd\n---\n",
    }).validateAt(validateNow);
    expect(ps.map((p) => `${p.where}:${p.line}:${p.code}`)).toEqual([".:0:W125", "a.md:0:W105", "b.md:4:W115", "b.md:5:W115"]);
  });
});

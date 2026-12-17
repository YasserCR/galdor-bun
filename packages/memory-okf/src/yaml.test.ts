import { describe, expect, test } from "bun:test";
import { encodeYaml, parseYaml, valueNode, YamlError } from "./yaml.ts";

const roundTrip = (s: string) => encodeYaml(parseYaml(s)!);

describe("yaml", () => {
  test("resolves tags the way yaml.v3 does", () => {
    const m = parseYaml("a: 1\nb: 1.5\nc: true\nd: ~\ne: 2026-06-30\nf: 2026-02-30\ng: yes\nh: '1'\ni: 0x1F\n")!;
    const tags = Object.fromEntries(
      Array.from({ length: m.content.length / 2 }, (_, i) => [m.content[2 * i]!.value, m.content[2 * i + 1]!.tag]),
    );
    expect(tags).toEqual({
      a: "!!int",
      b: "!!float",
      c: "!!bool",
      d: "!!null",
      e: "!!timestamp",
      f: "!!str",
      g: "!!str",
      h: "!!str",
      i: "!!int",
    });
  });

  test("keeps positions, styles, anchors and aliases", () => {
    const m = parseYaml('# c\nk: &x "v"\nl: *x\nm: |\n  lit\n')!;
    expect([m.content[0]!.line, m.content[0]!.column]).toEqual([2, 1]);
    expect(m.content[1]!.anchor).toBe("x");
    expect(m.content[3]!.alias?.value).toBe("v");
    expect(m.content[5]!.value).toBe("lit\n");
  });

  test("rejects what yaml.v3 rejects", () => {
    for (const bad of ["a: [1, 2\n", "a: b: c\n", "a: 'x\n", "- 1\na: 2\n", 'a: "\\/"\n', "a: *nope\n"]) {
      expect(() => parseYaml(bad)).toThrow(YamlError);
    }
  });

  test("writes yaml.v3's layout", () => {
    expect(roundTrip("a:   1\nlist:\n- x\n- {k: v}\nflow: [a,  b]\n")).toBe("a: 1\nlist:\n  - x\n  - {k: v}\nflow: [a, b]\n");
    expect(roundTrip("e: 🎉\n")).toBe('e: "\\U0001F389"\n');
  });

  test("valueNode quotes strings that would read as another type", () => {
    const enc = (v: unknown) => encodeYaml({ ...parseYaml("k: x")!, content: [parseYaml("k: x")!.content[0]!, valueNode(v)] });
    expect(enc("2026")).toBe('k: "2026"\n');
    expect(enc("yes")).toBe('k: "yes"\n');
    expect(enc("human:ana")).toBe("k: human:ana\n");
    expect(enc("a: b")).toBe("k: 'a: b'\n");
    expect(enc("two\nlines")).toBe("k: |-\n  two\n  lines\n");
    expect(enc(1.5)).toBe("k: 1.5\n");
    expect(enc(1234567.5)).toBe("k: 1.2345675e+06\n");
    expect(enc({ k10: 1, k2: 2 })).toBe("k:\n  k2: 2\n  k10: 1\n");
  });
});

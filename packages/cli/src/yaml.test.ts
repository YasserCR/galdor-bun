import { describe, expect, test } from "bun:test";
import { parseYAML } from "./yaml.ts";

describe("parseYAML", () => {
  test("scalars: strings, numbers, bools, null", () => {
    expect(parseYAML("version: 1")).toEqual({ version: 1 });
    expect(parseYAML(["s: hello world", "n: 42", "f: 0.5", "b: true", "b2: false", "empty:", "tilde: ~"].join("\n"))).toEqual({
      s: "hello world",
      n: 42,
      f: 0.5,
      b: true,
      b2: false,
      empty: null,
      tilde: null,
    });
  });

  test("quoted strings keep colons and hashes", () => {
    expect(parseYAML('sys: "Answer: 42 # not a comment"')).toEqual({ sys: "Answer: 42 # not a comment" });
    expect(parseYAML("q: 'it''s fine'")).toEqual({ q: "it's fine" });
  });

  test("comments and blank lines are ignored", () => {
    const src = ["# header", "", "version: 1   # inline", "name: bob", ""].join("\n");
    expect(parseYAML(src)).toEqual({ version: 1, name: "bob" });
  });

  test("nested block mappings", () => {
    const src = ["agent:", "  provider: openai", "  model: gpt", "  temperature: 0.2"].join("\n");
    expect(parseYAML(src)).toEqual({ agent: { provider: "openai", model: "gpt", temperature: 0.2 } });
  });

  test("block sequence of scalars, both indentations", () => {
    const flush = ["builtins:", "- time", "- math"].join("\n");
    const indented = ["builtins:", "  - time", "  - math"].join("\n");
    expect(parseYAML(flush)).toEqual({ builtins: ["time", "math"] });
    expect(parseYAML(indented)).toEqual({ builtins: ["time", "math"] });
  });

  test("inline flow sequence", () => {
    expect(parseYAML("handoffs: [a, b, c]")).toEqual({ handoffs: ["a", "b", "c"] });
    expect(parseYAML("handoffs: []")).toEqual({ handoffs: [] });
  });

  test("sequence of maps with nested fields", () => {
    const src = [
      "workers:",
      "  - name: alice",
      "    description: does research",
      "    handoffs: [bob]",
      "  - name: bob",
      "    description: writes",
      "    handoffs: []",
    ].join("\n");
    expect(parseYAML(src)).toEqual({
      workers: [
        { name: "alice", description: "does research", handoffs: ["bob"] },
        { name: "bob", description: "writes", handoffs: [] },
      ],
    });
  });

  test("full trial-style config round-trips", () => {
    const src = [
      "version: 1",
      "dataset:",
      "  name: smoke",
      "  cases:",
      "    - id: a",
      "      input: hi",
      "      expected: hello",
      "subject:",
      "  provider: openai",
      "  model: mock",
      "scorers:",
      "  - type: contains",
      "  - type: regex",
      "    pattern: ^h",
      "min_pass: 0.5",
    ].join("\n");
    expect(parseYAML(src)).toEqual({
      version: 1,
      dataset: { name: "smoke", cases: [{ id: "a", input: "hi", expected: "hello" }] },
      subject: { provider: "openai", model: "mock" },
      scorers: [{ type: "contains" }, { type: "regex", pattern: "^h" }],
      min_pass: 0.5,
    });
  });
});

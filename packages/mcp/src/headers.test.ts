import { describe, expect, test } from "bun:test";
import { decodeHeaderValue, encodeHeaderValue, paramHeaders, paramHeaderValue } from "./headers.ts";

describe("header value encoding", () => {
  test("plain ASCII travels as is, anything else Base64-wrapped", () => {
    const cases: Array<[string, string]> = [
      ["us-west1", "us-west1"],
      ["Hello, 世界", "=?base64?SGVsbG8sIOS4lueVjA==?="],
      [" padded ", "=?base64?IHBhZGRlZCA=?="],
      ["line1\nline2", "=?base64?bGluZTEKbGluZTI=?="],
      ["=?base64?literal?=", "=?base64?PT9iYXNlNjQ/bGl0ZXJhbD89?="],
    ];
    for (const [input, want] of cases) {
      expect(encodeHeaderValue(input)).toBe(want);
      expect(decodeHeaderValue(want)).toBe(input);
    }
    expect(() => decodeHeaderValue("=?base64?not base64!?=")).toThrow();
  });
});

describe("x-mcp-header annotations", () => {
  test("valid annotations are collected", () => {
    const valid = {
      type: "object",
      properties: {
        region: { type: "string", "x-mcp-header": "Region" },
        opts: { type: "object", properties: { dry: { type: "boolean", "x-mcp-header": "Dry-Run" } } },
        "x-mcp-header": { type: "string" },
        query: { type: "string" },
      },
    };
    const got = paramHeaders(valid);
    expect(got).toEqual([
      { name: "Region", path: ["region"], type: "string" },
      { name: "Dry-Run", path: ["opts", "dry"], type: "boolean" },
    ]);
  });

  test("invalid annotations reject the schema", () => {
    const invalid: Record<string, unknown> = {
      "number type": { type: "object", properties: { n: { type: "number", "x-mcp-header": "N" } } },
      "under items": { type: "object", properties: { l: { type: "array", items: { type: "string", "x-mcp-header": "L" } } } },
      "under oneOf": { type: "object", oneOf: [{ properties: { a: { type: "string", "x-mcp-header": "A" } } }] },
      "duplicate name": {
        type: "object",
        properties: { a: { type: "string", "x-mcp-header": "X" }, b: { type: "string", "x-mcp-header": "x" } },
      },
      "empty name": { type: "object", properties: { a: { type: "string", "x-mcp-header": "" } } },
      "bad token": { type: "object", properties: { a: { type: "string", "x-mcp-header": "Bad Name" } } },
      "at the root": { type: "object", "x-mcp-header": "Root" },
    };
    for (const [name, schema] of Object.entries(invalid)) {
      let threw = false;
      try {
        paramHeaders(schema);
      } catch {
        threw = true;
      }
      expect({ name, threw }).toEqual({ name, threw: true });
    }
  });

  test("argument values", () => {
    const args = JSON.parse('{"region":"eu","n":42,"big":9007199254740993,"frac":1.5,"flag":true,"nil":null,"o":{"k":"v"}}');
    const cases: Array<[string[], string, string | undefined]> = [
      [["region"], "string", "eu"],
      [["n"], "integer", "42"],
      [["big"], "integer", undefined],
      [["frac"], "integer", undefined],
      [["flag"], "boolean", "true"],
      [["nil"], "string", undefined],
      [["missing"], "string", undefined],
      [["o", "k"], "string", "v"],
    ];
    for (const [path, type, want] of cases) {
      expect({ path, got: paramHeaderValue({ name: "X", path, type }, args) }).toEqual({ path, got: want });
    }
  });
});

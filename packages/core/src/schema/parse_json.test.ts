/**
 * Tests for parseJSON + BadOutputError: tolerant of prose/fences/whitespace,
 * but deliberately NOT a repairer of malformed JSON.
 */
import { describe, expect, test } from "bun:test";
import { BadOutputError } from "./errors.ts";
import { capRaw, looksLikeJSONStart, parseJSON } from "./parse_json.ts";

describe("parseJSON", () => {
  test("parses a bare object", () => {
    expect(parseJSON<{ a: number }>('{"a":1}')).toEqual({ a: 1 });
  });

  test("strips a ```json fence", () => {
    expect(parseJSON<{ a: number }>('```json\n{"a":1}\n```')).toEqual({ a: 1 });
  });

  test("strips a bare fence", () => {
    expect(parseJSON<number[]>("```\n[1,2,3]\n```")).toEqual([1, 2, 3]);
  });

  test("tolerates leading prose", () => {
    expect(parseJSON<{ a: number }>('Sure! Here is the JSON: {"a":1}')).toEqual({ a: 1 });
  });

  test("tolerates trailing prose after a valid value", () => {
    expect(parseJSON<{ a: number }>('{"a":1}\n\nHope that helps!')).toEqual({ a: 1 });
  });

  test("parses a top-level array", () => {
    expect(parseJSON<Array<Record<string, number>>>('[{"a":1},{"b":2}]')).toEqual([{ a: 1 }, { b: 2 }]);
  });

  test("does NOT repair trailing commas — throws BadOutputError", () => {
    expect(() => parseJSON('{"a":1,"b":[2,3,],}')).toThrow(BadOutputError);
  });

  test("throws BadOutputError 'no JSON payload found' for prose with no structure", () => {
    // Starts with a non-JSON token and has no braces/brackets at all.
    try {
      parseJSON("sorry, I have nothing for you");
      throw new Error("expected throw");
    } catch (err) {
      expect(err).toBeInstanceOf(BadOutputError);
      expect((err as BadOutputError).reason).toBe("no JSON payload found");
      expect((err as BadOutputError).provider).toBe("schema");
    }
  });

  test("BadOutputError captures the raw input and wraps the cause on invalid JSON", () => {
    try {
      parseJSON('{"a":}');
      throw new Error("expected throw");
    } catch (err) {
      expect(err).toBeInstanceOf(BadOutputError);
      const bad = err as BadOutputError;
      expect(bad.raw).toBe('{"a":}');
      expect(bad.reason).toMatch(/invalid JSON/);
      expect(bad.message).toMatch(/^schema: bad output: invalid JSON/);
    }
  });
});

describe("looksLikeJSONStart", () => {
  test("accepts JSON-ish first tokens", () => {
    for (const s of ["{", "[", '"x"', "-1", "true", "false", "null", "42"]) {
      expect(looksLikeJSONStart(s)).toBe(true);
    }
  });
  test("rejects prose and empty", () => {
    expect(looksLikeJSONStart("")).toBe(false);
    expect(looksLikeJSONStart("Sure!")).toBe(false);
  });
});

describe("capRaw", () => {
  test("truncates oversized payloads", () => {
    const big = "x".repeat(3000);
    const out = capRaw(big);
    expect(out.length).toBeLessThan(big.length);
    expect(out.endsWith("...(truncated)")).toBe(true);
  });
  test("leaves small payloads intact", () => {
    expect(capRaw("small")).toBe("small");
  });
});

describe("BadOutputError", () => {
  test("default prefix is schema", () => {
    expect(new BadOutputError({ reason: "x" }).message).toBe("schema: bad output: x");
  });
  test("honors a custom provider", () => {
    expect(new BadOutputError({ provider: "anthropic", reason: "x" }).message).toBe("anthropic: bad output: x");
  });
  test("message without a reason", () => {
    expect(new BadOutputError({}).message).toBe("schema: bad output");
  });
});

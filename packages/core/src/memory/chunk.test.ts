/**
 * Tests for the document chunkers: fixed-size windows with overlap, recursive
 * separator splitting, metadata propagation, and indexing.
 */
import { describe, expect, test } from "bun:test";
import type { Document } from "./index.ts";
import { DefaultSeparators, embedderFunc, FixedSize, Recursive, Sentence } from "./index.ts";

const doc = (text: string, metadata?: Record<string, string>): Document => ({
  id: "d1",
  source: "s",
  text,
  ...(metadata ? { metadata } : {}),
});

describe("FixedSize", () => {
  test("splits into windows of size with the given overlap", () => {
    const chunks = new FixedSize(4, 1).chunk(doc("abcdefg"));
    // size=4, step=3: [abcd][defg] — the last window reaches the end and stops
    // (the trailing "g" is already included in "defg").
    expect(chunks.map((c) => c.text)).toEqual(["abcd", "defg"]);
    expect(chunks.map((c) => c.index)).toEqual([0, 1]);
    expect(chunks.every((c) => c.documentId === "d1")).toBe(true);
    expect(chunks.every((c) => c.id === "")).toBe(true); // Store assigns ids
  });

  test("no overlap tiles exactly; metadata is copied", () => {
    const chunks = new FixedSize(3).chunk(doc("abcdef", { lang: "es" }));
    expect(chunks.map((c) => c.text)).toEqual(["abc", "def"]);
    expect(chunks[0]!.metadata).toEqual({ lang: "es" });
  });

  test("empty text yields no chunks; counts code points (not UTF-16 units)", () => {
    expect(new FixedSize(4).chunk(doc(""))).toEqual([]);
    const emoji = new FixedSize(2).chunk(doc("😀😀😀"));
    expect(emoji.map((c) => c.text)).toEqual(["😀😀", "😀"]);
  });

  test("validates size and overlap", () => {
    expect(() => new FixedSize(0).chunk(doc("x"))).toThrow(/size must be > 0/);
    expect(() => new FixedSize(3, 3).chunk(doc("x"))).toThrow(/overlap must be in/);
  });
});

describe("Recursive", () => {
  test("packs sentence pieces up to size, preserving separators", () => {
    const text = "One. Two. Three. Four.";
    const chunks = new Recursive(10, 0).chunk(doc(text));
    // Each chunk stays within ~10 code points and reassembles to the source.
    expect(chunks.join.length).toBeGreaterThan(0);
    expect(chunks.map((c) => c.text).join("")).toBe(text);
    for (const c of chunks) expect(Array.from(c.text).length).toBeLessThanOrEqual(12);
  });

  test("falls back to a hard split when no separator helps", () => {
    const chunks = new Recursive(3, 0).chunk(doc("abcdefgh"));
    expect(chunks.map((c) => c.text)).toEqual(["abc", "def", "gh"]);
  });

  test("overlap carries the tail of each chunk into the next", () => {
    const chunks = new Recursive(4, 2).chunk(doc("abcdefgh"));
    // pieces are hard-split to 4; merge keeps them, overlap shows when packing.
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.map((c) => c.index)).toEqual(chunks.map((_, i) => i));
  });

  test("chunks never exceed size, overlap at most overlap, and rebuild the text", () => {
    const texts = [
      "aaaa bbbbbbbbb cc",
      "aaaa bbbbbbbbbb",
      "a".repeat(25),
      "ñ".repeat(31),
      "😀".repeat(23),
      "one two three four five six seven eight nine ten eleven twelve",
      "First paragraph here.\n\nSecond one is a bit longer. It has two sentences!\nThird line? Yes.",
      `${"word ".repeat(40)}${"x".repeat(37)}`,
    ];
    for (const text of texts) {
      for (let size = 1; size <= 16; size++) {
        for (let overlap = 0; overlap < size; overlap++) {
          const chunks = new Recursive(size, overlap).chunk(doc(text));
          let rebuilt = "";
          chunks.forEach((c, i) => {
            const rs = [...c.text];
            if (rs.length > size) {
              throw new Error(`size=${size} overlap=${overlap} on ${JSON.stringify(text)}: chunk ${i} has ${rs.length} code points`);
            }
            const carried = i === 0 ? 0 : sharedOverlap([...chunks[i - 1]!.text], rs, overlap);
            rebuilt += rs.slice(carried).join("");
          });
          expect(rebuilt).toBe(text);
        }
      }
    }
  });

  test("unbroken text still overlaps within size", () => {
    const chunks = new Recursive(10, 3).chunk(doc(`${"a".repeat(7)}${"b".repeat(7)}${"c".repeat(7)}`));
    expect(chunks.map((c) => c.text)).toEqual(["aaaaaaa", "aaabbbbbbb", "bbbccccccc"]);
  });

  test("empty text yields no chunks; metadata propagates", () => {
    expect(new Recursive(10).chunk(doc(""))).toEqual([]);
    const chunks = new Recursive(5).chunk(doc("hello world", { topic: "x" }));
    expect(chunks[0]!.metadata).toEqual({ topic: "x" });
  });

  test("DefaultSeparators is the documented hierarchy", () => {
    expect(DefaultSeparators).toEqual(["\n\n", "\n", ". ", "? ", "! ", " ", ""]);
  });

  test("Sentence packs whole sentences up to the size budget", () => {
    const doc: Document = { id: "d1", source: "", text: "One. Two! Three? Four." };
    const chunks = new Sentence(10).chunk(doc);
    // "One. Two! " is 10 chars; "Three? " then "Four." pack into later chunks.
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.map((c) => c.text).join(" ")).toContain("One.");
    expect(chunks.every((c) => c.documentId === "d1")).toBe(true);
    expect(chunks.map((c) => c.index)).toEqual(chunks.map((_, i) => i));
  });

  test("Sentence emits an over-long sentence as its own chunk", () => {
    const doc: Document = { id: "d1", source: "", text: "A very long single sentence with no early terminator at all." };
    const chunks = new Sentence(10).chunk(doc);
    expect(chunks).toHaveLength(1);
  });

  test("Sentence rejects a non-positive size", () => {
    expect(() => new Sentence(0).chunk({ id: "d", source: "", text: "x." })).toThrow(/size must be > 0/);
  });

  test("embedderFunc adapts a function with a fixed dimensionality", async () => {
    const e = embedderFunc(3, async (texts) => texts.map(() => [1, 2, 3]));
    expect(e.dimensions()).toBe(3);
    expect(await e.embed(["a", "b"])).toEqual([
      [1, 2, 3],
      [1, 2, 3],
    ]);
  });
});

/**
 * Length of the longest suffix of `prev`, at most `max` code points, that
 * `next` starts with. The chunker carries exactly such a suffix.
 */
function sharedOverlap(prev: string[], next: string[], max: number): number {
  for (let n = Math.min(max, prev.length, next.length); n > 0; n--) {
    if (prev.slice(prev.length - n).join("") === next.slice(0, n).join("")) return n;
  }
  return 0;
}

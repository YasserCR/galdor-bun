/**
 * core/memory — document chunkers.
 *
 * A {@link Chunker} splits a {@link Document} into {@link Chunk}s small enough to
 * embed and rank. Two strategies are provided: {@link FixedSize} (a sliding
 * window with overlap) and {@link Recursive} (split on a hierarchy of
 * separators, then pack pieces up to a size budget). Both measure length in
 * Unicode code points, carry the document's metadata onto every chunk, and
 * number chunks by their order. The chunk `id` is left empty for the Store to
 * assign.
 */

import type { Chunk, Document } from "./index.ts";

/** Splits a {@link Document} into ordered {@link Chunk}s. */
export interface Chunker {
  /**
   * Split `doc` into chunks.
   *
   * @param doc - The document to split.
   * @returns The resulting chunks (empty when the document text is empty).
   */
  chunk(doc: Document): Chunk[];
}

/** Code points of a string (so multi-unit characters count and split as one). */
function runes(s: string): string[] {
  return Array.from(s);
}

/** Copy a document's metadata onto a chunk, or leave it unset when empty. */
function withMeta(base: Chunk, metadata: Record<string, string> | undefined): Chunk {
  if (metadata && Object.keys(metadata).length > 0) base.metadata = { ...metadata };
  return base;
}

/**
 * FixedSize splits text into fixed-length windows (in code points) that overlap
 * by a configurable amount. `step = size - overlap` controls the stride, so each
 * window repeats the trailing `overlap` code points of the previous one.
 *
 * @example
 * ```ts
 * const chunker = new FixedSize(200, 30);
 * const chunks = chunker.chunk({ id: "d1", source: "", text: longText });
 * ```
 */
export class FixedSize implements Chunker {
  /**
   * @param size - Maximum chunk length in code points; must be > 0.
   * @param overlap - Overlap in code points; must satisfy `0 <= overlap < size`.
   */
  constructor(
    readonly size: number,
    readonly overlap = 0,
  ) {}

  chunk(doc: Document): Chunk[] {
    if (this.size <= 0) throw new Error("chunk: FixedSize.size must be > 0");
    if (this.overlap < 0 || this.overlap >= this.size) {
      throw new Error(`chunk: FixedSize.overlap must be in [0, size); got ${this.overlap} (size=${this.size})`);
    }
    const rs = runes(doc.text);
    if (rs.length === 0) return [];
    const step = this.size - this.overlap;
    const out: Chunk[] = [];
    let idx = 0;
    for (let start = 0; start < rs.length; start += step) {
      const end = Math.min(start + this.size, rs.length);
      out.push(withMeta({ id: "", documentId: doc.id, index: idx, text: rs.slice(start, end).join("") }, doc.metadata));
      idx++;
      if (end === rs.length) break;
    }
    return out;
  }
}

/** Default separator hierarchy: paragraphs → lines → sentences → words → chars. */
export const DefaultSeparators: readonly string[] = ["\n\n", "\n", ". ", "? ", "! ", " ", ""];

/**
 * Recursive splits text by trying separators in order: if a piece still exceeds
 * `size` after splitting on the first separator, the next separator is applied
 * to it, and so on; the empty separator `""` forces a hard code-point split. The
 * resulting pieces are then packed greedily into chunks of at most `size` code
 * points. With `overlap > 0`, each chunk after the first starts with up to
 * `overlap` code points from the end of the previous one; the carried text is
 * shortened when the full overlap and the next piece would not fit in `size`.
 *
 * @example
 * ```ts
 * const chunker = new Recursive(180, 30);
 * const chunks = chunker.chunk({ id: "d1", source: "", text: article });
 * ```
 */
export class Recursive implements Chunker {
  readonly separators: readonly string[];

  /**
   * @param size - Maximum chunk length in code points; must be > 0.
   * @param overlap - Overlap in code points; must satisfy `0 <= overlap < size`.
   * @param separators - Separators to try in order; defaults to {@link DefaultSeparators}.
   */
  constructor(
    readonly size: number,
    readonly overlap = 0,
    separators?: readonly string[],
  ) {
    this.separators = separators && separators.length > 0 ? separators : DefaultSeparators;
  }

  chunk(doc: Document): Chunk[] {
    if (this.size <= 0) throw new Error("chunk: Recursive.size must be > 0");
    if (this.overlap < 0 || this.overlap >= this.size) {
      throw new Error(`chunk: Recursive.overlap must be in [0, size); got ${this.overlap} (size=${this.size})`);
    }
    if (doc.text === "") return [];
    // Code-point splits leave room for the overlap so the carried tail and the
    // next piece still fit in size.
    const pieces = recursiveSplit(doc.text, this.size, this.size - this.overlap, this.separators);
    const merged = mergePieces(pieces, this.size, this.overlap);
    return merged.map((text, i) => withMeta({ id: "", documentId: doc.id, index: i, text }, doc.metadata));
  }
}

/**
 * Split `text` so every piece is `<= size` code points, descending the separator
 * list. A piece that no separator breaks small enough is cut every `step` code
 * points.
 */
function recursiveSplit(text: string, size: number, step: number, seps: readonly string[]): string[] {
  if (runes(text).length <= size) return [text];
  if (seps.length === 0) return forceSplit(text, step);
  const sep = seps[0]!;
  const rest = seps.slice(1);
  let parts: string[];
  if (sep === "") {
    parts = forceSplit(text, step);
  } else {
    const raw = text.split(sep);
    // Re-attach the separator (except after the last part) to keep boundaries readable.
    parts = raw.map((p, i) => (i < raw.length - 1 ? p + sep : p));
  }
  const out: string[] = [];
  for (const p of parts) {
    if (runes(p).length <= size) out.push(p);
    else out.push(...recursiveSplit(p, size, step, rest));
  }
  return out;
}

/** Hard-split text into `<= size` code-point pieces. */
function forceSplit(text: string, size: number): string[] {
  const rs = runes(text);
  const out: string[] = [];
  for (let i = 0; i < rs.length; i += size) out.push(rs.slice(i, i + size).join(""));
  return out;
}

/**
 * Greedily pack pieces into `<= size` chunks, carrying up to `overlap` code
 * points between them. Every piece is at most `size` code points long, so a
 * shortened tail always leaves room for it.
 */
function mergePieces(pieces: string[], size: number, overlap: number): string[] {
  const out: string[] = [];
  let cur = "";
  let curLen = 0;
  for (const p of pieces) {
    const pLen = runes(p).length;
    if (curLen + pLen > size && curLen > 0) {
      out.push(cur);
      cur = "";
      curLen = 0;
      const keep = Math.min(overlap, size - pLen);
      if (keep > 0) {
        const tail = tailRunes(out[out.length - 1]!, keep);
        cur = tail;
        curLen = runes(tail).length;
      }
    }
    cur += p;
    curLen += pLen;
  }
  if (curLen > 0) out.push(cur);
  return out;
}

/** The last `n` code points of `s`. */
function tailRunes(s: string, n: number): string {
  const rs = runes(s);
  return rs.length <= n ? s : rs.slice(rs.length - n).join("");
}

/**
 * Sentence packs whole sentences into chunks of at most `size` code points.
 * Sentence boundaries are terminal punctuation (`.`, `!`, `?`) followed by
 * whitespace or end-of-text. A sentence longer than `size` is emitted as its
 * own chunk rather than split further (use {@link Recursive} for that).
 *
 * @example
 * ```ts
 * const chunker = new Sentence(200);
 * const chunks = chunker.chunk({ id: "d1", source: "", text: prose });
 * ```
 */
export class Sentence implements Chunker {
  /**
   * @param size - Maximum chunk length in code points; must be > 0.
   */
  constructor(readonly size: number) {}

  chunk(doc: Document): Chunk[] {
    if (this.size <= 0) throw new Error("chunk: Sentence.size must be > 0");
    if (doc.text === "") return [];
    const sentences = splitSentences(doc.text);
    const out: Chunk[] = [];
    let cur = "";
    let curLen = 0;
    const emit = (): void => {
      if (curLen === 0) return;
      out.push(withMeta({ id: "", documentId: doc.id, index: out.length, text: cur.trim() }, doc.metadata));
      cur = "";
      curLen = 0;
    };
    for (const sent of sentences) {
      const l = runes(sent).length;
      if (curLen + l > this.size && curLen > 0) emit();
      cur += sent;
      curLen += l;
    }
    emit();
    return out;
  }
}

/** Split text into sentences on terminal punctuation followed by whitespace/end. */
function splitSentences(text: string): string[] {
  const out: string[] = [];
  const rs = runes(text);
  let cur = "";
  for (let i = 0; i < rs.length; i++) {
    const r = rs[i]!;
    cur += r;
    if (r === "." || r === "!" || r === "?") {
      const next = i + 1 < rs.length ? rs[i + 1]! : "";
      if (next === "" || /\s/u.test(next)) {
        out.push(cur);
        cur = "";
      }
    }
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

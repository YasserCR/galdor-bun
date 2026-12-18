/**
 * A minimal Server-Sent Events reader for DeepSeek's stream, which sends one
 * `data: <json>` frame per chunk and a blank line between frames. `event:`,
 * `id:` and `retry:` lines and comments are accepted and ignored.
 */

/** Caps how much of a non-SSE body is kept for the error. */
const STRAY_LIMIT = 240;

/** Matches an SSE blank-line frame boundary under either LF or CRLF framing. */
const FRAME_BOUNDARY = /\r?\n\r?\n/;

/**
 * Reads the `data:` payloads of an SSE body. It counts the frames and keeps the
 * start of whatever arrived that was not SSE at all, so a 2xx body with no
 * stream in it (a plain JSON reply, an error envelope, an HTML page) fails with
 * that body instead of reading as an empty answer.
 */
export class SSEReader {
  #frames = 0;
  #stray = "";

  /**
   * Yield the payload of each frame, its `data:` lines joined with `\n`. A
   * last frame the server did not end with a blank line is yielded too.
   *
   * @param body - The response body.
   */
  async *payloads(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      let m: RegExpExecArray | null;
      while ((m = FRAME_BOUNDARY.exec(buffer)) !== null) {
        const block = buffer.slice(0, m.index);
        buffer = buffer.slice(m.index + m[0].length);
        const payload = this.#frame(block);
        if (payload !== undefined) yield payload;
      }
    }
    buffer += decoder.decode();
    const payload = this.#frame(buffer);
    if (payload !== undefined) yield payload;
  }

  /** @returns The start of the body when it held no SSE frame, else `undefined`. */
  noStream(): string | undefined {
    return this.#frames > 0 ? undefined : this.#stray.trim();
  }

  #frame(block: string): string | undefined {
    const data: string[] = [];
    for (const raw of block.split("\n")) {
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      if (line === "" || line.startsWith(":") || line.startsWith("event:")) continue;
      if (line.startsWith("data:")) {
        this.#frames++;
        data.push(line.startsWith("data: ") ? line.slice(6) : line.slice(5));
        continue;
      }
      if (line.startsWith("id:") || line.startsWith("retry:")) continue;
      this.#keepStray(line);
    }
    return data.length > 0 ? data.join("\n") : undefined;
  }

  #keepStray(line: string): void {
    if (this.#stray.length >= STRAY_LIMIT) return;
    if (this.#stray.length > 0) this.#stray += " ";
    const room = STRAY_LIMIT - this.#stray.length;
    this.#stray += line.length > room ? `${line.slice(0, room)}…` : line;
  }
}

/** Describe a successful response that was not a stream. */
export function noStreamError(name: string, body: string): Error {
  if (body === "") return new Error(`${name}: the endpoint answered without a stream and with an empty body`);
  return new Error(`${name}: the endpoint answered without a stream: ${body}`);
}

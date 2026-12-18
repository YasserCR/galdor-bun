/**
 * Shared helpers for this package's tests: a fake DeepSeek endpoint that
 * answers every request with one status and body.
 */

import { afterEach, expect } from "bun:test";
import { DeepSeekProvider } from "./index.ts";

/**
 * A request or response body as the tests read it: parsed JSON whose shape each
 * test asserts on directly.
 */
// biome-ignore lint/suspicious/noExplicitAny: wire bodies are read loosely in tests.
export type Wire = any;

const servers: { stop(force?: boolean): void }[] = [];

afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
});

/** Start a Bun server for the current test; it stops after the test. */
export function serve(handler: (req: Request) => Response | Promise<Response>): string {
  const s = Bun.serve({ port: 0, fetch: handler });
  servers.push(s);
  return `http://localhost:${s.port}`;
}

/**
 * A provider whose endpoint answers every request with `status` and `body`, and
 * hands each request body it got to `got`.
 */
export function server(status: number, body: string, got?: (body: Wire) => void): DeepSeekProvider {
  const url = serve(async (req) => {
    expect(new URL(req.url).pathname).toBe("/chat/completions");
    expect(req.headers.get("authorization")).toBe("Bearer k");
    const text = await req.text();
    got?.(JSON.parse(text));
    return new Response(body, { status });
  });
  return new DeepSeekProvider({ apiKey: "k", baseURL: `${url}/` });
}

/** Frame payloads as an SSE body. */
export function sse(...frames: string[]): string {
  return frames.map((f) => `data: ${f}\n\n`).join("");
}

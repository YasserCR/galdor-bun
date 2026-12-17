/**
 * A `node:http` request listener for a fetch handler, for serving the AG-UI
 * endpoint under Node.
 */

import type { IncomingMessage, ServerResponse } from "node:http";

/** A fetch-style handler, such as {@link Handler.fetch}. */
export type FetchHandler = (req: Request) => Response | Promise<Response>;

/**
 * Adapts a fetch handler to a `node:http` request listener. The request body
 * is passed on as a stream, the response body is written chunk by chunk as it
 * is produced, and a client that disconnects aborts the request's signal and
 * cancels the response body, which stops the run.
 *
 * @example
 * ```ts
 * import { createServer } from "node:http";
 * createServer(nodeListener(handler.fetch)).listen(8080);
 * ```
 */
export function nodeListener(handler: FetchHandler): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    void serve(handler, req, res);
  };
}

async function serve(handler: FetchHandler, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const abort = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) abort.abort();
  });
  let webRes: Response;
  try {
    webRes = await handler(toRequest(req, abort.signal));
  } catch (err) {
    if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(`internal error: ${err instanceof Error ? err.message : String(err)}\n`);
    return;
  }
  const headers: Record<string, string> = {};
  webRes.headers.forEach((value, key) => {
    headers[key] = value;
  });
  res.writeHead(webRes.status, headers);
  if (!webRes.body) {
    res.end();
    return;
  }
  const reader = webRes.body.getReader();
  const stop = (): void => {
    void reader.cancel().catch(() => {});
  };
  abort.signal.addEventListener("abort", stop, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (res.destroyed) break;
      res.write(value);
    }
  } catch {
    // The body failed or was cancelled; end what was written.
  } finally {
    abort.signal.removeEventListener("abort", stop);
    res.end();
  }
}

function toRequest(req: IncomingMessage, signal: AbortSignal): Request {
  const url = `http://${req.headers.host ?? "localhost"}${req.url ?? "/"}`;
  const method = req.method ?? "GET";
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) for (const e of v) headers.append(k, e);
    else headers.set(k, v);
  }
  if (method === "GET" || method === "HEAD") return new Request(url, { method, headers, signal });
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      req.on("data", (chunk: Buffer) => {
        if (!cancelled) controller.enqueue(new Uint8Array(chunk));
      });
      req.on("end", () => {
        if (!cancelled) controller.close();
      });
      req.on("error", (err) => {
        if (!cancelled) controller.error(err);
      });
    },
    cancel() {
      // Drain the rest so the response can still be written.
      cancelled = true;
      req.resume();
    },
  });
  // `duplex` is required for a streamed body but missing from the lib types.
  return new Request(url, { method, headers, body, signal, duplex: "half" } as RequestInit & { duplex: "half" });
}

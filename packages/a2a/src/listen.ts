/**
 * Serves an A2A {@link Server} over HTTP: `Bun.serve` under Bun, `node:http`
 * under Node. Event streams flow to the client as they are written.
 *
 * @module
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Server } from "./server.ts";

/** One byte past the server's request cap: enough for it to refuse the body. */
const MAX_BODY_BYTES = (4 << 20) + 1;

/** Options for {@link listen}. */
export interface ListenOptions {
  /** Port to bind; `0` (the default) picks a free one. */
  port?: number;
  /** Interface to bind; `"127.0.0.1"` by default. */
  hostname?: string;
}

/** A running listener. */
export interface Listener {
  /** The bound port. */
  readonly port: number;
  /** `http://<hostname>:<port>`. */
  readonly url: string;
  /** Closes the A2A server — running handlers and open streams — and stops listening. */
  close(): Promise<void>;
}

/**
 * Starts listening for A2A requests.
 *
 * @param server - The A2A server to expose.
 * @param opts - Port and interface.
 * @returns The listener, once it accepts connections.
 * @example
 * const l = await listen(newServer(card, handler), { port: 8080 });
 * console.log(`agent at ${l.url}`);
 */
export async function listen(server: Server, opts: ListenOptions = {}): Promise<Listener> {
  const hostname = opts.hostname ?? "127.0.0.1";
  const port = opts.port ?? 0;
  if (typeof Bun !== "undefined") {
    const s = Bun.serve({ hostname, port, fetch: server.fetch });
    const bound = s.port ?? port;
    return {
      port: bound,
      url: `http://${urlHost(hostname)}:${bound}`,
      async close() {
        await server.close();
        await s.stop(true);
      },
    };
  }
  const s = createServer((req, res) => {
    void drive(req, res, server);
  });
  await new Promise<void>((resolve, reject) => {
    s.once("error", reject);
    s.listen(port, hostname, () => {
      s.off("error", reject);
      resolve();
    });
  });
  const bound = (s.address() as AddressInfo).port;
  return {
    port: bound,
    url: `http://${urlHost(hostname)}:${bound}`,
    async close() {
      await server.close();
      s.closeAllConnections();
      await new Promise<void>((resolve) => s.close(() => resolve()));
    },
  };
}

function urlHost(hostname: string): string {
  return hostname.includes(":") ? `[${hostname}]` : hostname;
}

/** Runs one Node request through the server and streams the response back. */
async function drive(req: IncomingMessage, res: ServerResponse, server: Server): Promise<void> {
  // Aborts when the client goes away before the response is complete.
  const gone = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) gone.abort();
  });
  try {
    const response = await server.fetch(await toWebRequest(req, gone.signal));
    const headers: Record<string, string> = {};
    response.headers.forEach((v, k) => {
      headers[k] = v;
    });
    res.writeHead(response.status, headers);
    if (response.body === null) {
      res.end();
      return;
    }
    const reader = response.body.getReader();
    const onAbort = (): void => void reader.cancel().catch(() => {});
    gone.signal.addEventListener("abort", onAbort, { once: true });
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) res.write(value);
      }
    } catch {
      // The client went away or the stream failed.
    } finally {
      gone.signal.removeEventListener("abort", onAbort);
      res.end();
    }
  } catch (err) {
    if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain" });
    res.end(`internal error: ${String(err)}`);
  }
}

async function toWebRequest(req: IncomingMessage, signal: AbortSignal): Promise<Request> {
  const url = `http://${req.headers.host ?? "localhost"}${req.url ?? "/"}`;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) for (const x of v) headers.append(k, x);
    else headers.set(k, v);
  }
  const method = req.method ?? "GET";
  const init: RequestInit = { method, headers, signal };
  if (method !== "GET" && method !== "HEAD") {
    // The server refuses bodies over its cap: keep no more than one byte past
    // it, and drain the rest.
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      if (total > MAX_BODY_BYTES) continue;
      chunks.push(chunk as Buffer);
      total += (chunk as Buffer).byteLength;
    }
    init.body = new Uint8Array(Buffer.concat(chunks));
  }
  return new Request(url, init);
}

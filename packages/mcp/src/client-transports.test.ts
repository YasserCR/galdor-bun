import { describe, expect, test } from "bun:test";
import { defineTool, Registry } from "@galdor/core/tool";
import { z } from "zod";
import { Client } from "./client.ts";
import { Server } from "./server.ts";
import { type FetchLike, SSEClientTransport, SSETransport, StreamableHTTPClientTransport } from "./transports.ts";

const reply = `{"jsonrpc":"2.0","id":1,"result":{"ok":true}}`;
const ping = { jsonrpc: "2.0", id: 1, method: "ping" };

/** A fetch that answers every POST with `body` under `contentType`. */
function answering(body: string, contentType = "text/event-stream"): FetchLike {
  return async () => new Response(body, { status: 200, headers: { "Content-Type": contentType } });
}

/** Send one frame and collect every payload the transport queued for it. */
async function roundTrip(body: string, contentType?: string): Promise<string[]> {
  const t = StreamableHTTPClientTransport.create("http://mcp.test/", { fetch: answering(body, contentType) });
  await t.send(ping);
  t.close();
  const out: string[] = [];
  for (let f = await t.receive(); f !== null; f = await t.receive()) out.push(f);
  return out;
}

describe("Streamable HTTP client: replies framed as SSE", () => {
  test("a bare JSON body passes through", async () => {
    expect(await roundTrip(reply, "application/json")).toEqual([reply]);
  });

  test("a batch array passes through", async () => {
    expect(await roundTrip(`[${reply}]`, "application/json")).toEqual([`[${reply}]`]);
  });

  test("a frame opening with data: is unwrapped", async () => {
    expect(await roundTrip(`data: ${reply}\n\n`)).toEqual([reply]);
  });

  // The case that used to time out: the unwrapping keyed off a `data:` prefix
  // on the body, so a frame opening with `event:` fell through unparsed.
  test("a frame opening with event: is unwrapped", async () => {
    expect(await roundTrip(`event: message\r\ndata: ${reply}\r\n\r\n`)).toEqual([reply]);
  });

  test("id: and retry: lines ahead of the data are ignored", async () => {
    expect(await roundTrip(`id: 7\nretry: 3000\nevent: message\ndata: ${reply}\n\n`)).toEqual([reply]);
  });

  test("successive data: lines of one event join with a newline", async () => {
    expect(await roundTrip(`event: message\ndata: {\ndata: "id": 1\ndata: }\n\n`)).toEqual(['{\n"id": 1\n}']);
  });

  // A server reporting progress puts a notification on the POST's stream ahead
  // of the reply; delivering only the first event dropped the reply.
  test("every event reaches the dispatch loop, in order", async () => {
    const note = `{"jsonrpc":"2.0","method":"notifications/message"}`;
    const body = `event: message\ndata: ${note}\n\nevent: message\ndata: ${reply}\n\n`;
    expect(await roundTrip(body)).toEqual([note, reply]);
  });

  test("a comment-only body is handed on as-is", async () => {
    expect(await roundTrip(": keep-alive\n\n")).toEqual([": keep-alive"]);
  });

  test("an empty body (202 to a notification) delivers nothing", async () => {
    expect(await roundTrip("", "application/json")).toEqual([]);
  });

  test("a Client call completes when the reply follows a notification", async () => {
    const f: FetchLike = async (_url, init) => {
      const req = JSON.parse(String(init?.body)) as { id?: number; method: string };
      if (req.id === undefined) return new Response(null, { status: 202 });
      const result =
        req.method === "initialize"
          ? { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "sse-framed", version: "1" } }
          : { tools: [] };
      const note = `{"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}`;
      const res = JSON.stringify({ jsonrpc: "2.0", id: req.id, result });
      return new Response(`event: message\ndata: ${note}\n\nevent: message\ndata: ${res}\n\n`, {
        status: 200,
        headers: { "Content-Type": "text/event-stream", "Mcp-Session-Id": "s-1" },
      });
    };
    const client = new Client(StreamableHTTPClientTransport.create("http://mcp.test/", { fetch: f }), {
      callTimeoutMs: 2_000,
    });
    try {
      await client.initialize();
      expect(client.serverInfo().name).toBe("sse-framed");
      expect(await client.listTools()).toEqual([]);
    } finally {
      client.close();
    }
  });
});

/** Serve `handler` on an ephemeral port for the duration of `fn`. */
async function withServer(handler: (req: Request) => Response | Promise<Response>, fn: (base: string) => Promise<void>): Promise<void> {
  const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: handler });
  try {
    await fn(`http://localhost:${server.port}`);
  } finally {
    server.stop(true);
  }
}

/**
 * An SSE response that announces `endpoint` and then stays open, or closes
 * after `closeAfterMs`.
 */
function endpointStream(endpoint: string, opts: { closeAfterMs?: number } = {}): Response {
  return sseBody(`event: endpoint\ndata: ${endpoint}\n\n`, {
    keepOpen: opts.closeAfterMs === undefined,
    ...(opts.closeAfterMs !== undefined ? { closeAfterMs: opts.closeAfterMs } : {}),
  });
}

/** An SSE response carrying `text`, then closing (after `closeAfterMs`) or staying open. */
function sseBody(text: string, opts: { keepOpen?: boolean; closeAfterMs?: number } = {}): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      if (opts.keepOpen) return;
      if (opts.closeAfterMs === undefined) controller.close();
      else setTimeout(() => controller.close(), opts.closeAfterMs);
    },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
}

describe("SSE client transport", () => {
  test("client and server exchange initialize / list / call", async () => {
    const add = defineTool({
      name: "add",
      input: z.object({ a: z.number(), b: z.number() }),
      handler: ({ a, b }) => ({ sum: a + b }),
    });
    const serverT = new SSETransport(0);
    const server = new Server(new Registry(add), { name: "sse-server", version: "1" });
    const serveDone = server.serve(serverT);
    await serverT.ready;
    const client = new Client(new SSEClientTransport(`${serverT.url}/sse`), { callTimeoutMs: 5_000 });
    try {
      await client.initialize();
      expect(client.serverInfo().name).toBe("sse-server");
      expect(JSON.parse(await client.call("add", { a: 2, b: 3 }))).toEqual({ sum: 5 });
    } finally {
      client.close();
      serverT.close();
      await serveDone;
    }
  });

  // A transport that is built and never used must not dial.
  test("the constructor opens nothing", async () => {
    let hits = 0;
    await withServer(
      () => {
        hits++;
        return new Response("ok");
      },
      async (base) => {
        const t = new SSEClientTransport(`${base}/sse`);
        await Bun.sleep(100);
        t.close();
        expect(hits).toBe(0);
      },
    );
  });

  test("a relative endpoint resolves against the stream URL", async () => {
    const posted: string[] = [];
    await withServer(
      async (req) => {
        const u = new URL(req.url);
        if (u.pathname === "/sse") return endpointStream("messages?sessionId=abc");
        posted.push(u.pathname + u.search);
        return new Response(null, { status: 202 });
      },
      async (base) => {
        const t = new SSEClientTransport(`${base}/sse`);
        try {
          await t.send(ping, AbortSignal.timeout(5_000));
        } finally {
          t.close();
        }
      },
    );
    expect(posted).toEqual(["/messages?sessionId=abc"]);
  });

  // A server that refuses the stream (401: a token is missing) must fail the
  // send with the status, not leave it waiting on an endpoint that never comes.
  test("a refused stream fails send with the status", async () => {
    await withServer(
      () => new Response("token required", { status: 401 }),
      async (base) => {
        const t = new SSEClientTransport(`${base}/sse`);
        try {
          const err = await t.send(ping, AbortSignal.timeout(5_000)).catch((e: unknown) => e);
          expect(err).toBeInstanceOf(Error);
          expect((err as Error).message).toContain("401");
          expect((err as Error).message).toContain("token required");
        } finally {
          t.close();
        }
      },
    );
  });

  // The injected fetch must carry auth to both the stream and every POST.
  test("a custom fetch opens the stream and posts the frames", async () => {
    const seen: string[] = [];
    await withServer(
      (req) => {
        const u = new URL(req.url);
        seen.push(`${req.method} ${u.pathname} ${req.headers.get("authorization") ?? "-"}`);
        if (req.headers.get("authorization") !== "Bearer t0k") return new Response("token required", { status: 401 });
        if (u.pathname === "/sse") return endpointStream("/messages");
        return new Response(null, { status: 202 });
      },
      async (base) => {
        const authed: FetchLike = (url, init) => {
          const headers = new Headers(init?.headers);
          headers.set("Authorization", "Bearer t0k");
          return fetch(url, { ...init, headers });
        };
        const t = new SSEClientTransport(`${base}/sse`, { fetch: authed });
        try {
          await t.send(ping, AbortSignal.timeout(5_000));
        } finally {
          t.close();
        }
      },
    );
    expect(seen).toEqual(["GET /sse Bearer t0k", "POST /messages Bearer t0k"]);
  });

  // The URL is the stream's own: nothing is appended, the query string stays.
  test("the stream URL is used exactly as given", async () => {
    const seen: string[] = [];
    await withServer(
      (req) => {
        const u = new URL(req.url);
        seen.push(`${req.method} ${u.pathname}${u.search}`);
        if (req.method === "GET") return endpointStream("/messages");
        return new Response(null, { status: 202 });
      },
      async (base) => {
        const t = new SSEClientTransport(`${base}/v1/stream?key=abc`);
        try {
          await t.send(ping, AbortSignal.timeout(5_000));
        } finally {
          t.close();
        }
      },
    );
    expect(seen).toEqual(["GET /v1/stream?key=abc", "POST /messages"]);
  });

  test("a URL that is not absolute http or https is rejected", () => {
    expect(() => new SSEClientTransport("ftp://mcp.example.com/sse")).toThrow(/scheme must be http or https/);
    expect(() => new SSEClientTransport("/sse")).toThrow(/parse url/);
    expect(() => new SSEClientTransport("mailto:someone@example.com")).toThrow(/scheme must be http or https/);
  });

  // A server that restarts, or a proxy that cuts the GET, ends the session:
  // pending calls must fail at once instead of waiting out their deadline.
  test("a stream the server closes fails the pending call at once", async () => {
    await withServer(
      (req) => {
        if (req.method === "GET") return endpointStream("/messages", { closeAfterMs: 150 });
        return new Response(null, { status: 202 });
      },
      async (base) => {
        const client = new Client(new SSEClientTransport(`${base}/sse`), { callTimeoutMs: 10_000 });
        const started = Date.now();
        try {
          const err = await client.initialize().catch((e: unknown) => e);
          expect(err).toBeInstanceOf(Error);
          expect(Date.now() - started).toBeLessThan(3_000);
        } finally {
          client.close();
        }
      },
    );
  });

  test("a stream the server closes makes receive return null", async () => {
    await withServer(
      () => endpointStream("/messages", { closeAfterMs: 50 }),
      async (base) => {
        const t = new SSEClientTransport(`${base}/sse`);
        try {
          expect(await t.receive(AbortSignal.timeout(3_000))).toBeNull();
        } finally {
          t.close();
        }
      },
    );
  });

  test("an event not terminated by a blank line still arrives", async () => {
    await withServer(
      () => sseBody(`event: endpoint\ndata: /messages\n\nevent: message\ndata: ${reply}`),
      async (base) => {
        const t = new SSEClientTransport(`${base}/sse`);
        try {
          expect(await t.receive(AbortSignal.timeout(3_000))).toBe(reply);
          expect(await t.receive(AbortSignal.timeout(3_000))).toBeNull();
        } finally {
          t.close();
        }
      },
    );
  });

  test("a JSON reply in the POST body is delivered", async () => {
    await withServer(
      (req) => {
        if (req.method === "GET") return endpointStream("/messages");
        return new Response(reply, { status: 200, headers: { "Content-Type": "application/json" } });
      },
      async (base) => {
        const t = new SSEClientTransport(`${base}/sse`);
        try {
          await t.send(ping, AbortSignal.timeout(5_000));
          expect(await t.receive(AbortSignal.timeout(3_000))).toBe(reply);
        } finally {
          t.close();
        }
      },
    );
  });

  // An endpoint event with nothing in it is not an endpoint: posting to the
  // stream URL would only earn a 404 or 405.
  test("an empty endpoint event is ignored", async () => {
    const posted: string[] = [];
    await withServer(
      (req) => {
        const u = new URL(req.url);
        if (req.method === "GET") return sseBody("event: endpoint\ndata: \n\nevent: endpoint\ndata: /messages\n\n", { keepOpen: true });
        posted.push(u.pathname);
        return new Response(null, { status: 202 });
      },
      async (base) => {
        const t = new SSEClientTransport(`${base}/sse`);
        try {
          await t.send(ping, AbortSignal.timeout(5_000));
        } finally {
          t.close();
        }
      },
    );
    expect(posted).toEqual(["/messages"]);
  });

  test("close unblocks a waiting receive", async () => {
    await withServer(
      () => endpointStream("/messages"),
      async (base) => {
        const t = new SSEClientTransport(`${base}/sse`);
        const pending = t.receive();
        await Bun.sleep(50);
        t.close();
        expect(await pending).toBeNull();
      },
    );
  });
});

import { describe, expect, test } from "bun:test";
import { defineTool, Registry } from "@galdor/core/tool";
import { z } from "zod";
import { Client } from "./client.ts";
import {
  ErrCodeHeaderMismatch,
  ErrCodeInvalidParams,
  ErrCodeMethodNotFound,
  ErrCodeUnsupportedVersion,
  InputRequiredError,
  LegacyProtocolVersion,
  ProtocolVersion,
  RpcError,
  supportedProtocolVersions,
  toolDisplayName,
} from "./jsonrpc.ts";
import { Server } from "./server.ts";
import {
  type FetchLike,
  inMemoryTransportPair,
  StreamableHTTPClientTransport,
  StreamableHTTPTransport,
  type Transport,
} from "./transports.ts";

const modernMeta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
};

type Obj = Record<string, unknown>;

function newTestRegistry(): Registry {
  const add = defineTool({
    name: "add",
    description: "add two numbers",
    input: z.object({ a: z.number(), b: z.number() }),
    handler: ({ a, b }) => ({ sum: a + b }),
  });
  const echo = defineTool({
    name: "echo",
    description: "echo text",
    input: z.object({ text: z.string() }),
    handler: ({ text }) => text,
  });
  return new Registry(add, echo);
}

/** Send raw frames to a server over an in-memory pair and collect the replies to the requests. */
async function rawExchange(srv: Server, ...frames: Obj[]): Promise<Obj[]> {
  const [clientT, serverT] = inMemoryTransportPair();
  const done = srv.serve(serverT);
  const out: Obj[] = [];
  try {
    for (const f of frames) {
      await clientT.send(f);
      if (!("id" in f)) continue; // notification: no reply
      const b = await clientT.receive(AbortSignal.timeout(5_000));
      out.push(JSON.parse(b as string) as Obj);
    }
  } finally {
    clientT.close();
    await done;
  }
  return out;
}

function errCode(m: Obj | undefined): number {
  const e = m?.error as Obj | undefined;
  return typeof e?.code === "number" ? e.code : 0;
}

/** A tool that blocks until its signal aborts, reporting when it starts and when it is cancelled. */
function blockingRegistry(): { reg: Registry; started: Promise<void>; cancelled: Promise<void> } {
  let onStart!: () => void;
  let onCancel!: () => void;
  const started = new Promise<void>((r) => {
    onStart = r;
  });
  const cancelled = new Promise<void>((r) => {
    onCancel = r;
  });
  const block = defineTool({
    name: "block",
    description: "Blocks until cancelled",
    input: z.object({}),
    handler: async (_in, ctx) => {
      onStart();
      await new Promise<void>((resolve) => {
        const s = ctx?.signal;
        if (!s) return;
        if (s.aborted) resolve();
        else s.addEventListener("abort", () => resolve(), { once: true });
      });
      onCancel();
      throw new Error("cancelled");
    },
  });
  return { reg: new Registry(block), started, cancelled };
}

function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`timed out: ${what}`)), ms))]);
}

describe("MCP 2026-07-28 (stateless revision)", () => {
  test("a client against a modern server stays modern", async () => {
    const [clientT, serverT] = inMemoryTransportPair();
    const srv = new Server(newTestRegistry(), { name: "srv", version: "1.2" });
    srv.instructions = "Arithmetic and echo.";
    const done = srv.serve(serverT);
    const c = new Client(clientT);
    try {
      await c.initialize();
      expect(c.protocolVersion()).toBe(ProtocolVersion);
      expect(c.serverInfo()).toMatchObject({ name: "srv", version: "1.2" });
      expect(c.instructions()).toBe("Arithmetic and echo.");
      expect(c.serverCapabilities().tools).toBeDefined();
      expect(await c.call("add", { a: 2, b: 3 })).toContain('"sum":5');
    } finally {
      c.close();
      await done;
    }
  });

  test("result shapes: discover, modern and legacy tools/list", async () => {
    const srv = new Server(newTestRegistry(), { name: "srv", version: "1" });
    srv.toolsTtlMs = 60_000;
    const got = await rawExchange(
      srv,
      { jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: modernMeta } },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: modernMeta } },
      { jsonrpc: "2.0", id: 3, method: "tools/list" },
    );
    const disc = got[0]?.result as Obj;
    expect(disc.resultType).toBe("complete");
    expect(disc.cacheScope).toBe("public");
    expect(disc.ttlMs).toBe(0);
    const versions = disc.supportedVersions as string[];
    expect(versions[0]).toBe(ProtocolVersion);
    expect(versions).toEqual([...supportedProtocolVersions]);
    expect(((disc._meta as Obj)["io.modelcontextprotocol/serverInfo"] as Obj).name).toBe("srv");

    const list = got[1]?.result as Obj;
    expect(list.resultType).toBe("complete");
    expect(list.ttlMs).toBe(60_000);
    expect(list.cacheScope).toBe("public");

    const legacy = got[2]?.result as Obj;
    for (const k of ["resultType", "ttlMs", "cacheScope", "_meta"]) expect(legacy).not.toHaveProperty(k);
  });

  test("errors: unsupported version, missing capabilities, unknown tool, legacy-only methods", async () => {
    const srv = new Server(newTestRegistry(), { name: "srv", version: "" });
    const got = await rawExchange(
      srv,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {
          _meta: { "io.modelcontextprotocol/protocolVersion": "1900-01-01", "io.modelcontextprotocol/clientCapabilities": {} },
        },
      },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "nope", _meta: modernMeta } },
      { jsonrpc: "2.0", id: 4, method: "initialize", params: { _meta: modernMeta } },
      { jsonrpc: "2.0", id: 5, method: "ping", params: { _meta: modernMeta } },
      { jsonrpc: "2.0", id: 6, method: "ping" },
      { jsonrpc: "2.0", id: 7, method: "server/discover" },
    );
    expect(errCode(got[0])).toBe(ErrCodeUnsupportedVersion);
    const data = (got[0]!.error as Obj).data as Obj;
    expect(data.requested).toBe("1900-01-01");
    expect((data.supported as string[]).length).toBeGreaterThan(0);
    const want = [
      ErrCodeInvalidParams, // missing client capabilities
      ErrCodeInvalidParams, // unknown tool
      ErrCodeMethodNotFound, // initialize is not a stateless method
      ErrCodeMethodNotFound, // nor is ping
      0, // legacy ping
      ErrCodeInvalidParams, // discover needs _meta
    ];
    want.forEach((code, i) => {
      expect(errCode(got[i + 1])).toBe(code);
    });
  });

  test("Strict rejects a handshake-based request before initialize, never a modern one", async () => {
    const srv = new Server(newTestRegistry(), { name: "srv", version: "1" });
    srv.strict = true;
    const got = await rawExchange(
      srv,
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: modernMeta } },
    );
    expect(got[0]?.error).toBeDefined();
    expect(got[1]?.error).toBeUndefined();
    expect(got[1]?.result).toBeDefined();
  });

  test("a client falls back to initialize against a handshake-based server", async () => {
    const [clientT, serverT] = inMemoryTransportPair();
    const seen: Obj[] = [];
    void legacyServer(serverT, seen);
    const c = new Client(clientT);
    try {
      await c.initialize(AbortSignal.timeout(5_000));
      expect(c.protocolVersion()).toBe("2025-06-18");
      expect(c.serverInfo().name).toBe("old");
      const tools = await c.listTools();
      expect(tools.length).toBe(1);
    } finally {
      c.close();
    }
    expect(seen.map((m) => m.method)).toEqual(["server/discover", "initialize", "notifications/initialized", "tools/list"]);
    expect((seen[3]?.params as Obj | undefined)?._meta).toBeUndefined();
  });

  test("describeTool fills the description and a tool with an output schema returns structured content", async () => {
    const [clientT, serverT] = inMemoryTransportPair();
    const srv = new Server(newTestRegistry(), { name: "srv", version: "1" });
    srv.describeTool = (t, def) => {
      if (t.name() !== "add") return;
      def.title = "Add numbers";
      def.annotations = { readOnlyHint: true };
      def.outputSchema = { type: "object", properties: { sum: { type: "integer" } } };
    };
    const done = srv.serve(serverT);
    const c = new Client(clientT);
    try {
      const defs = await c.listTools();
      const add = defs.find((d) => d.name === "add");
      expect(add).toBeDefined();
      expect(toolDisplayName(add!)).toBe("Add numbers");
      expect(add?.annotations?.readOnlyHint).toBe(true);
      expect(add?.outputSchema).toBeDefined();

      const res = await c.callToolResult("add", { a: 1, b: 2 });
      expect(res.structuredContent).toEqual({ sum: 3 });

      const reg = await c.asRegistry();
      expect(await reg.get("add")!.executeJSON({ a: 4, b: 5 })).toEqual({ sum: 9 });
      // A tool without an output schema whose text is not a JSON container comes back wrapped.
      expect(await reg.get("echo")!.executeJSON({ text: "hi" })).toEqual({ text: '"hi"' });
    } finally {
      c.close();
      await done;
    }
  });

  test("aborting a call over stdio-like transports cancels the tool with notifications/cancelled", async () => {
    const [clientT, serverT] = inMemoryTransportPair();
    const { reg, started, cancelled } = blockingRegistry();
    const done = new Server(reg, { name: "srv", version: "1" }).serve(serverT);
    const c = new Client(clientT);
    try {
      const ac = new AbortController();
      const call = c.call("block", {}, ac.signal).catch((e: unknown) => e);
      await within(started, 5_000, "tool start");
      ac.abort();
      const err = await call;
      expect((err as Error).name).toBe("AbortError");
      await within(cancelled, 5_000, "notifications/cancelled to cancel the tool");
    } finally {
      c.close();
      await done;
    }
  });

  test("a no-reply notifications/cancelled suppresses the reply", async () => {
    const { reg, started, cancelled } = blockingRegistry();
    const [clientT, serverT] = inMemoryTransportPair();
    const done = new Server(reg, { name: "srv", version: "1" }).serve(serverT);
    try {
      await clientT.send({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "block", arguments: {}, _meta: modernMeta } });
      await within(started, 5_000, "tool start");
      await clientT.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7, reason: "user" } });
      await within(cancelled, 5_000, "cancel");
      await clientT.send({ jsonrpc: "2.0", id: 8, method: "ping" });
      // The next frame is the ping's reply: the cancelled call got none.
      const next = JSON.parse((await clientT.receive(AbortSignal.timeout(5_000))) as string) as Obj;
      expect(next.id).toBe(8);
    } finally {
      clientT.close();
      await done;
    }
  });

  test("an input_required result fails with InputRequiredError", async () => {
    const [clientT, serverT] = inMemoryTransportPair();
    void (async () => {
      for (;;) {
        const b = await serverT.receive();
        if (b === null) return;
        const m = JSON.parse(b) as Obj;
        await serverT.send({ jsonrpc: "2.0", id: m.id, result: { resultType: "input_required", requestState: "abc" } });
      }
    })();
    const c = new Client(clientT, { callTimeoutMs: 5_000 });
    try {
      await expect(c.call("x")).rejects.toBeInstanceOf(InputRequiredError);
    } finally {
      c.close();
    }
  });

  test("listTools follows pagination cursors", async () => {
    const [clientT, serverT] = inMemoryTransportPair();
    void (async () => {
      for (;;) {
        const b = await serverT.receive();
        if (b === null) return;
        const m = JSON.parse(b) as Obj;
        const cursor = (m.params as Obj | undefined)?.cursor;
        const page =
          cursor === "p2"
            ? { tools: [{ name: "b", inputSchema: { type: "object" } }] }
            : { tools: [{ name: "a", inputSchema: { type: "object" } }], nextCursor: "p2" };
        await serverT.send({ jsonrpc: "2.0", id: m.id, result: page });
      }
    })();
    const c = new Client(clientT, { callTimeoutMs: 5_000 });
    try {
      const tools = await c.listTools();
      expect(tools.map((t) => t.name)).toEqual(["a", "b"]);
    } finally {
      c.close();
    }
  });

  test("a server-initiated request with a reused id is not taken for the reply", async () => {
    const [clientT, serverT] = inMemoryTransportPair();
    const c = new Client(clientT, { callTimeoutMs: 5_000 });
    try {
      const init = c.initialize();
      const req = JSON.parse((await serverT.receive(AbortSignal.timeout(5_000))) as string) as Obj;
      expect(req.method).toBe("server/discover");
      await serverT.send({ jsonrpc: "2.0", id: req.id, method: "ping" });
      await serverT.send({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          resultType: "complete",
          supportedVersions: ["2026-07-28"],
          capabilities: { tools: {} },
          ttlMs: 0,
          cacheScope: "public",
          _meta: { "io.modelcontextprotocol/serverInfo": { name: "srv", version: "9" } },
        },
      });
      await init;
      expect(c.serverInfo().name).toBe("srv");
    } finally {
      c.close();
    }
  });
});

/**
 * Answers like a server of a handshake-based revision: it rejects anything
 * before initialize, as many do.
 */
async function legacyServer(tr: Transport, seen: Obj[]): Promise<void> {
  for (;;) {
    const b = await tr.receive();
    if (b === null) return;
    const m = JSON.parse(b) as Obj;
    seen.push(m);
    if (!("id" in m)) continue;
    let reply: Obj;
    switch (m.method) {
      case "initialize":
        reply = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "old", version: "0.9" } };
        break;
      case "tools/list":
        reply = { tools: [{ name: "t", inputSchema: { type: "object" } }] };
        break;
      default:
        await tr.send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } });
        continue;
    }
    await tr.send({ jsonrpc: "2.0", id: m.id, result: reply });
  }
}

/** Serve `reg` over a real Streamable HTTP listener for the duration of `fn`. */
async function withStreamable(reg: Registry, fn: (url: string) => Promise<void>): Promise<void> {
  const serverT = new StreamableHTTPTransport(0);
  const done = new Server(reg, { name: "http-srv", version: "1" }).serve(serverT);
  await serverT.ready;
  try {
    await fn(`${serverT.url}/`);
  } finally {
    serverT.close();
    await done;
  }
}

async function postModern(url: string, body: unknown, headers: Record<string, string>): Promise<[number, Obj, Headers]> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let m: Obj = {};
  try {
    m = JSON.parse(text) as Obj;
  } catch {
    // not JSON
  }
  return [res.status, m, res.headers];
}

describe("MCP 2026-07-28 over Streamable HTTP", () => {
  test("the server validates the headers against the body", async () => {
    await withStreamable(newTestRegistry(), async (url) => {
      const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo", arguments: { text: "hi" }, _meta: modernMeta } };
      const good = { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call", "Mcp-Name": "echo" };
      const [status, m, h] = await postModern(url, call, good);
      expect(status).toBe(200);
      expect(m.result).toBeDefined();
      expect(h.get("Mcp-Session-Id")).toBeNull();
      expect(m.id).toBe(1);

      const list = (version: string, meta: Obj = { ...modernMeta, "io.modelcontextprotocol/protocolVersion": version }) => ({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: { _meta: meta },
      });
      const cases: Array<[string, Record<string, string>, unknown, number, number]> = [
        ["missing version header", { "Mcp-Method": "tools/call", "Mcp-Name": "echo" }, call, 400, ErrCodeHeaderMismatch],
        [
          "version mismatch",
          { "MCP-Protocol-Version": "2025-11-25", "Mcp-Method": "tools/call", "Mcp-Name": "echo" },
          call,
          400,
          ErrCodeHeaderMismatch,
        ],
        [
          "method mismatch",
          { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/list", "Mcp-Name": "echo" },
          call,
          400,
          ErrCodeHeaderMismatch,
        ],
        [
          "name mismatch",
          { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call", "Mcp-Name": "add" },
          call,
          400,
          ErrCodeHeaderMismatch,
        ],
        ["missing name", { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call" }, call, 400, ErrCodeHeaderMismatch],
        [
          "base64 name",
          { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call", "Mcp-Name": "=?base64?ZWNobw==?=" },
          call,
          200,
          0,
        ],
        [
          "unsupported version",
          { "MCP-Protocol-Version": "1900-01-01", "Mcp-Method": "tools/list" },
          list("1900-01-01"),
          400,
          ErrCodeUnsupportedVersion,
        ],
        [
          "unknown method",
          { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "resources/list" },
          { jsonrpc: "2.0", id: 1, method: "resources/list", params: { _meta: modernMeta } },
          404,
          ErrCodeMethodNotFound,
        ],
        [
          "missing capabilities",
          { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/list" },
          list("2026-07-28", { "io.modelcontextprotocol/protocolVersion": "2026-07-28" }),
          400,
          ErrCodeInvalidParams,
        ],
        [
          "modern header, legacy body",
          { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/list" },
          { jsonrpc: "2.0", id: 1, method: "tools/list" },
          400,
          ErrCodeHeaderMismatch,
        ],
      ];
      for (const [name, headers, body, wantStatus, wantCode] of cases) {
        const [s, r] = await postModern(url, body, headers);
        expect({ name, status: s, code: errCode(r) }).toEqual({ name, status: wantStatus, code: wantCode });
      }
    });
  });

  test("two clients may reuse the same JSON-RPC id at once", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const slow = defineTool({
      name: "slow",
      input: z.object({ n: z.number() }),
      handler: async ({ n }) => {
        await gate;
        return { n };
      },
    });
    await withStreamable(new Registry(slow), async (url) => {
      const headers = { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call", "Mcp-Name": "slow" };
      const body = (n: number) => ({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "slow", arguments: { n }, _meta: modernMeta },
      });
      const a = postModern(url, body(1), headers);
      const b = postModern(url, body(2), headers);
      await Bun.sleep(50);
      release();
      const [[sa, ma], [sb, mb]] = await Promise.all([a, b]);
      expect([sa, sb]).toEqual([200, 200]);
      expect([ma.id, mb.id]).toEqual([1, 1]);
      const texts = [ma, mb].map((m) => (((m.result as Obj).content as Obj[])[0] as Obj).text);
      expect(texts.sort()).toEqual(['{"n":1}', '{"n":2}']);
    });
  });

  test("a client over HTTP stays modern", async () => {
    await withStreamable(newTestRegistry(), async (url) => {
      const c = new Client(StreamableHTTPClientTransport.create(url), { callTimeoutMs: 5_000 });
      try {
        await c.initialize();
        expect(c.protocolVersion()).toBe(ProtocolVersion);
        expect(await c.call("echo", { text: "over http" })).toContain("over http");
      } finally {
        c.close();
      }
    });
  });

  test("closing the request cancels the tool", async () => {
    const { reg, started, cancelled } = blockingRegistry();
    await withStreamable(reg, async (url) => {
      const ac = new AbortController();
      const req = fetch(url, {
        method: "POST",
        headers: { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call", "Mcp-Name": "block" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "block", arguments: {}, _meta: modernMeta } }),
        signal: ac.signal,
      }).catch(() => undefined);
      await within(started, 5_000, "tool start");
      ac.abort();
      await req;
      await within(cancelled, 5_000, "closing the request to cancel the tool");
    });
  });

  test("a Client call aborted over HTTP cancels the tool", async () => {
    const { reg, started, cancelled } = blockingRegistry();
    await withStreamable(reg, async (url) => {
      const c = new Client(StreamableHTTPClientTransport.create(url));
      try {
        const ac = new AbortController();
        const call = c.call("block", {}, ac.signal).catch((e: unknown) => e);
        await within(started, 5_000, "tool start");
        ac.abort();
        expect(((await call) as Error).name).toBe("AbortError");
        await within(cancelled, 5_000, "the aborted call to cancel the tool");
      } finally {
        c.close();
      }
    });
  });

  test("the client sends Mcp-Param headers and leaves out tools with invalid x-mcp-header", async () => {
    const headers: Headers[] = [];
    const f: FetchLike = async (_url, init) => {
      headers.push(new Headers(init?.headers));
      const m = JSON.parse(String(init?.body)) as Obj;
      const result =
        m.method === "tools/list"
          ? {
              resultType: "complete",
              ttlMs: 0,
              cacheScope: "public",
              tools: [
                {
                  name: "sql",
                  inputSchema: {
                    type: "object",
                    properties: { region: { type: "string", "x-mcp-header": "Region" }, query: { type: "string" } },
                  },
                },
                { name: "bad", inputSchema: { type: "object", properties: { n: { type: "number", "x-mcp-header": "N" } } } },
              ],
            }
          : { resultType: "complete", content: [{ type: "text", text: "ok" }] };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }), { headers: { "Content-Type": "application/json" } });
    };
    const c = new Client(StreamableHTTPClientTransport.create("http://mcp.test/", { fetch: f }), { callTimeoutMs: 5_000 });
    try {
      const tools = await c.listTools();
      expect(tools.map((t) => t.name)).toEqual(["sql"]);
      await c.call("sql", { region: "Zürich", query: "SELECT 1" });
    } finally {
      c.close();
    }
    const h = headers[headers.length - 1]!;
    expect(h.get("Mcp-Method")).toBe("tools/call");
    expect(h.get("Mcp-Name")).toBe("sql");
    expect(h.get("MCP-Protocol-Version")).toBe(ProtocolVersion);
    expect(h.get("Mcp-Param-Region")).toBe("=?base64?WsO8cmljaA==?=");
    expect(h.get("Mcp-Session-Id")).toBeNull();
  });

  test("the client delivers a JSON-RPC error carried by an error status", async () => {
    const f: FetchLike = async () =>
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32022, message: "Unsupported protocol version", data: { supported: ["2099-01-01"], requested: "2026-07-28" } },
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    const c = new Client(StreamableHTTPClientTransport.create("http://mcp.test/", { fetch: f }), { callTimeoutMs: 5_000 });
    try {
      const err = await c.listTools().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RpcError);
      expect((err as RpcError).code).toBe(ErrCodeUnsupportedVersion);
      await expect(c.initialize()).rejects.toThrow(/2099-01-01/);
    } finally {
      c.close();
    }
  });

  test("the client falls back to a legacy session over HTTP", async () => {
    const seen: Headers[] = [];
    const f: FetchLike = async (_url, init) => {
      const h = new Headers(init?.headers);
      seen.push(h);
      const m = JSON.parse(String(init?.body)) as Obj;
      if (m.method === "initialize") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: m.id,
            result: { protocolVersion: "2025-11-25", capabilities: {}, serverInfo: { name: "old", version: "1" } },
          }),
          { headers: { "Content-Type": "application/json", "Mcp-Session-Id": "sess-1" } },
        );
      }
      // A legacy server rejects sessionless requests with a plain body.
      if (h.get("Mcp-Session-Id") !== "sess-1") return new Response("Bad Request: No valid session ID provided", { status: 400 });
      if (m.id === undefined) return new Response(null, { status: 202 });
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: [] } }), {
        headers: { "Content-Type": "application/json" },
      });
    };
    const c = new Client(StreamableHTTPClientTransport.create("http://mcp.test/", { fetch: f }), { callTimeoutMs: 5_000 });
    try {
      await c.initialize();
      expect(c.protocolVersion()).toBe(LegacyProtocolVersion);
      await c.listTools();
    } finally {
      c.close();
    }
    const last = seen[seen.length - 1]!;
    expect(last.get("MCP-Protocol-Version")).toBe(LegacyProtocolVersion);
    expect(last.get("Mcp-Session-Id")).toBe("sess-1");
  });
});

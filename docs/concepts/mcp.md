# MCP

`@galdor/mcp` implements the [Model Context Protocol](https://modelcontextprotocol.io), the protocol for connecting LLM applications to external tools and data sources over JSON-RPC 2.0. One package has both sides: a **Client** that consumes a remote MCP server's tools (and exposes them as a galdor `Registry`), and a **Server** that wraps any galdor `Registry` and serves it to MCP clients like Claude Desktop. Three transports ship: **stdio** (child process), **Streamable HTTP**, and the deprecated **HTTP+SSE**.

The package speaks MCP **2026-07-28**, the stateless revision, by default, and stays compatible with the handshake-based revisions **2024-11-05** through **2025-11-25** on both sides.

What's in scope: `server/discover`, `tools/list`, `tools/call`, cancellation, and the `initialize` handshake for older peers. Not implemented: resources, prompts, completions, `subscriptions/listen`, and the client input a server may request mid-call (elicitation, sampling, roots).

```bash
bun add @galdor/mcp   # or: npm install @galdor/mcp
```

## Protocol revisions

In 2026-07-28 there is no handshake. Every request carries the protocol version, the client's identity and its capabilities in `_meta`:

```json
{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {
  "name": "add", "arguments": {"a": 2, "b": 3},
  "_meta": {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": {"name": "galdor", "version": "0"},
    "io.modelcontextprotocol/clientCapabilities": {}
  }}}
```

Every result carries `resultType: "complete"` and the server's identity in its `_meta`; list results add `ttlMs` and `cacheScope`.

The older revisions open a session with `initialize`, then send requests without `_meta`. Both sides of this package handle both eras:

- **Server.** A request that carries `_meta` is served on its own, with no prior handshake. A client that opens with `initialize` is served under the revision the two negotiate. One server, one endpoint, both eras at once.
- **Client.** `initialize()` probes with `server/discover`. A server that answers it is modern, and the client keeps using 2026-07-28 (or the newest version both sides support). A server that answers with any other error, or not at all within five seconds, is taken to be older: the client falls back to `initialize` and uses the negotiated revision for every later request.

```ts
import { LegacyProtocolVersion, ProtocolVersion, supportedProtocolVersions } from "@galdor/mcp";

ProtocolVersion;              // "2026-07-28"
LegacyProtocolVersion;        // "2025-11-25", what the client asks for in initialize
[...supportedProtocolVersions]; // every revision, newest first
```

## Core types

```ts
interface Transport {
  send(msg: unknown, signal?: AbortSignal): Promise<void>;
  receive(signal?: AbortSignal): Promise<string | null>; // null on a clean close
  close(): void | Promise<void>;
}

new StdioTransport(readable, writable);
new StreamableHTTPTransport(port);                      // server
StreamableHTTPClientTransport.create(url, { fetch });   // client
new SSETransport(port);                                 // deprecated
new SSEClientTransport(url, { fetch });                 // deprecated
inMemoryTransportPair();                                // both ends in one process

new Client(transport, { info, callTimeoutMs });

interface Implementation {
  name: string;
  version: string;
  title?: string;
  description?: string;
  websiteUrl?: string;
  icons?: Icon[];
}
type ServerInfo = Implementation;
type ClientInfo = Implementation;

const server = new Server(registry, info);
server.strict;        // reject handshake-based requests before initialize
server.instructions;  // guidance returned by server/discover and initialize
server.describeTool;  // add titles, annotations, output schemas, icons
server.toolsTtlMs;    // how long clients may cache the tool list
```

The server's identity defaults `name` to `"galdor-mcp"` and `version` to `"0"` when they are empty.

## Consuming an MCP server (client)

Connect, initialize, list, call:

```ts
import { spawn } from "node:child_process";
import { Client, StdioTransport } from "@galdor/mcp";

const child = spawn("./remote-mcp-server", [], { stdio: ["pipe", "pipe", "inherit"] });
const client = new Client(new StdioTransport(child.stdout, child.stdin), {
  info: { name: "my-app", version: "1.0.0" },
});

await client.initialize();
const defs = await client.listTools();
const out = await client.call("weather", { city: "Quito" });
client.close();
```

After `initialize()`, `client.protocolVersion()` is the revision in use, `client.serverInfo()` and `client.serverCapabilities()` describe the server, and `client.instructions()` holds its guidance for the model. `initialize()` is optional against a server you know speaks 2026-07-28.

Every call takes an optional `AbortSignal`. A call without one is bounded by `callTimeoutMs` (30 seconds unless set; `0` disables it).

`listTools` follows pagination cursors and returns each tool's full description:

```ts
interface ToolDef {
  name: string;
  title?: string;
  description?: string;
  inputSchema: JSONValue;
  outputSchema?: JSONValue;      // set when the tool returns structured content
  annotations?: ToolAnnotations; // readOnlyHint, destructiveHint, idempotentHint, openWorldHint
  icons?: Icon[];
  _meta?: Record<string, JSONValue>;
}

toolDisplayName(def); // title, then annotations.title, then name
```

Tool annotations are hints. Trust them only from a server you trust.

`call` returns the text content of the reply, or its structured content as JSON text when there is no text. When the server marks the result as `isError`, `call` throws a `ToolCallError` whose message is that text, so callers see what went wrong without parsing. `callToolResult` returns everything:

```ts
import { concatText } from "@galdor/mcp";

const res = await client.callToolResult("weather", { city: "Quito" });
res.content;           // ContentPart[]: text, image, audio, resource_link, resource
res.structuredContent; // when the tool returns one
res.isError;           // the tool ran and failed; content describes why
concatText(res.content); // the text parts, joined
```

A tool that fails does not make `callToolResult` throw: its result has `isError` set. A server error (unknown tool, unsupported version) throws an `RpcError`, whose `code` you can compare with `ErrCodeInvalidParams`, `ErrCodeUnsupportedVersion` and the other `ErrCode*` constants. A call that needs client input the client doesn't provide throws `InputRequiredError`.

Aborting the signal of a call cancels it on the server too: over stdio the client sends `notifications/cancelled`, over Streamable HTTP it closes the request.

## Plug a remote server straight into an agent

`asRegistry` adapts every advertised tool into a galdor `AnyTool` and bundles them in a `Registry`, ready for an agent's `tools`:

```ts
const client = new Client(new StdioTransport(child.stdout, child.stdin));
await client.initialize();
const tools = await client.asRegistry();
```

Each adapter tool's `executeJSON` proxies to the server; the agent's loop never knows the tools live in another process. It returns the tool's structured content when there is any. Otherwise it returns the reply text parsed when that text is one JSON object or array, as galdor's server and most servers that answer in JSON send it, and wraps any other text as `{ text: "..." }`, so the agent always gets JSON. A result marked `isError` is thrown as a `ToolCallError`.

## Exposing a galdor registry as an MCP server

```ts
import { z } from "zod";
import { defineTool, Registry } from "@galdor/core/tool";
import { Server, StdioTransport } from "@galdor/mcp";

const add = defineTool({
  name: "add",
  description: "Add two numbers.",
  input: z.object({ a: z.number(), b: z.number() }),
  handler: ({ a, b }) => ({ sum: a + b }),
});

const server = new Server(new Registry(add), { name: "my-tools", version: "0.1.0" });
server.instructions = "A calculator. Use add for any sum.";

await server.serve(new StdioTransport(process.stdin, process.stdout));
```

Point Claude Desktop's `claude_desktop_config.json` at the script and restart; the tools appear in the picker. The server runs requests concurrently (up to 64 at a time), so a slow tool doesn't block other calls. A tool's handler receives the request's `AbortSignal` in its context; it aborts when the client cancels the call.

A tool's failure, an invalid argument included, comes back as a result with `isError: true` and the error text, so the model sees it and can correct itself. A call to a tool the registry doesn't have is a protocol error (`-32602`).

### Describing tools

A galdor tool carries a name, a description and an input schema. `describeTool` fills in the rest of the MCP description:

```ts
server.describeTool = (tool, def) => {
  switch (tool.name()) {
    case "time":
      def.title = "Current time";
      def.annotations = { readOnlyHint: true };
      break;
    case "add":
      def.outputSchema = { type: "object", properties: { sum: { type: "number" } } };
      break;
  }
};
```

A tool with an `outputSchema` returns its JSON output as `structuredContent` as well as text.

## Strict mode

`server.strict = true` rejects requests from handshake-based clients that arrive before `initialize` completes, with a JSON-RPC `InvalidRequest` error. Requests that carry 2026-07-28 `_meta` are never affected: they need no handshake.

## Stdio framing

`StdioTransport` reads and writes one JSON object per line. A trailing `\r` is stripped (Windows pipes), empty lines are skipped, and a last line that ends without a newline is still read. A single frame over 4 MiB ends the stream.

## Streamable HTTP transport

`new StreamableHTTPTransport(port)` starts an HTTP server with a single endpoint, `POST /` (on Bun with `Bun.serve`, on Node with `node:http`). Pass `0` for a free port and await `ready` before reading `url`. Each request is its own POST, answered with its JSON-RPC response as `application/json`. Any number of clients can share the endpoint, and they may reuse each other's JSON-RPC ids.

```ts
const transport = new StreamableHTTPTransport(8080);
await transport.ready;
await server.serve(transport);
```

A 2026-07-28 request carries headers that mirror its body, so gateways can route without parsing JSON:

| Header | Value |
|---|---|
| `MCP-Protocol-Version` | the `_meta` protocol version |
| `Mcp-Method` | the JSON-RPC method |
| `Mcp-Name` | the tool name, on `tools/call` |
| `Mcp-Param-{Name}` | a tool argument whose schema property has `"x-mcp-header": "{Name}"` |

The server answers:

| Case | Status | JSON-RPC error |
|---|---|---|
| A header is missing or does not match the body | 400 | `-32020` (`ErrCodeHeaderMismatch`) |
| `_meta` lacks the client capabilities | 400 | `-32602` |
| The protocol version is not supported | 400 | `-32022` (`ErrCodeUnsupportedVersion`), with the supported versions in `data` |
| The method is not implemented | 404 | `-32601` |
| The `Origin` header is not a loopback origin | 403 | `-32600` |
| The body is over 4 MiB | 413 | — |
| `GET` | 405 | — |

A client that disconnects before its response cancels the request on the server.

Clients of the older revisions are served as before: the server mints a session id on the response to `initialize`, later requests echo it in `Mcp-Session-Id` (a wrong one gets 404), and `DELETE` ends the session.

On the client side, `StreamableHTTPClientTransport.create(url)` POSTs each request and queues the reply for `receive`, whether the server answers with JSON or an SSE stream. It sets the headers above from each request's body, including `Mcp-Param-*` for the tools it has listed, and leaves out of `tools/list` results any tool whose `x-mcp-header` annotations are invalid. Values that aren't plain ASCII travel Base64-encoded as `=?base64?…?=`. After a fallback to `initialize`, it echoes the server's session id and the negotiated `MCP-Protocol-Version` instead. An error status whose body is a JSON-RPC error reaches the caller as an `RpcError` with the server's code.

Pass `{ fetch }` to authenticate or to route through a proxy:

```ts
const transport = StreamableHTTPClientTransport.create("https://mcp.example.com/mcp", {
  fetch: (url, init) => {
    const headers = new Headers(init?.headers);
    headers.set("Authorization", `Bearer ${token}`);
    return fetch(url, { ...init, headers });
  },
});
```

## HTTP+SSE transport (deprecated)

The specification deprecates the HTTP+SSE transport of the 2024-11-05 revision. Use it only for peers that speak nothing newer.

`new SSETransport(port)` starts an HTTP server with two routes:

- `GET /sse`: the client opens a Server-Sent Events stream. The first event is `event: endpoint`, with the URL the client must POST requests to (e.g. `/messages?sessionId=xxx`). Later events are `event: message` carrying JSON-RPC reply frames.
- `POST /messages?sessionId=...`: the client POSTs JSON-RPC requests. The server returns `202 Accepted` and pushes the matching response down the SSE stream.

At most one SSE stream is active at a time: if a second client connects, the first session's stream is closed (its stale `POST /messages?sessionId=...` returns 404).

`new SSEClientTransport(url, { fetch })` dials such a server. Pass the stream's full URL, including any query string; the `fetch` you pass opens the stream and posts every request. `initialize()` falls back to the `initialize` handshake over it when the server needs it.

## Choosing a transport

- **stdio**: your script is spawned as a subprocess by the IDE. Single client per process, no networking. The default for Claude Desktop, Cursor and Zed.
- **Streamable HTTP**: your server is a long-lived daemon. One endpoint serves any number of clients of either era.
- **HTTP+SSE**: only for a peer that speaks nothing newer.

The same `Server` can `serve` any transport; run two `serve` loops to offer two.

## Gotchas

- Tool failures come back as a result with `isError: true` and the error text in `content`. JSON-RPC errors are for protocol failures: parse errors, unknown methods or tools, invalid params, unsupported versions.
- The client's dispatch loop ignores server-initiated requests and notifications (progress, log messages).
- A call whose server answers `resultType: "input_required"` throws `InputRequiredError`: the client does not provide elicitation, sampling or roots.
- `close()` is idempotent on both sides.
- An empty `Registry` is legal; `tools/list` returns `[]`.
- Against a server that silently ignores the `server/discover` probe, `initialize()` waits up to five seconds before falling back to `initialize`.

## See also

- [Tool](tool.md): the `Registry` both sides traffic in.
- [Agent](agent.md): `asRegistry` plugs straight into an agent's tools.

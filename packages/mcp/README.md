# @galdor/mcp

A [Model Context Protocol](https://modelcontextprotocol.io) (MCP) client and
server for [galdor](https://github.com/YasserCR/galdor-bun) — JSON-RPC 2.0 over
**stdio**, **Streamable HTTP**, and the deprecated **HTTP+SSE**. Expose galdor
tools to any MCP client, or consume a remote MCP server's tools as a galdor
`Registry`.

Speaks MCP `2026-07-28` (the stateless revision) by default and stays
compatible with the handshake-based revisions `2024-11-05` through `2025-11-25`
on both sides: the client probes with `server/discover` and falls back to
`initialize`; the server answers both eras on one endpoint. Tools carry titles,
annotations, output schemas and structured content; aborting a call cancels it
on the server. The server runs with panic recovery and bounded concurrency; the
client multiplexes requests by id with a per-call timeout. Includes an
anti-DNS-rebinding origin guard and an in-memory transport for tests.

**[Documentation](https://github.com/YasserCR/galdor-bun/blob/main/docs/README.md)** · [Quickstart](https://github.com/YasserCR/galdor-bun/blob/main/docs/quickstart.md)

## Install

```bash
bun add @galdor/mcp   # or: npm install @galdor/mcp
```

## Serve tools over stdio

```ts
import { z } from "zod";
import { defineTool, Registry } from "@galdor/core/tool";
import { Server, StdioTransport } from "@galdor/mcp";

const echo = defineTool({
  name: "echo",
  description: "Echo the given text back.",
  input: z.object({ text: z.string() }),
  handler: ({ text }) => ({ text }),
});

const server = new Server(new Registry(echo), { name: "my-mcp", version: "1.0.0" });
await server.serve(new StdioTransport(process.stdin, process.stdout));
```

Serve over Streamable HTTP instead with
`await server.serve(new StreamableHTTPTransport(8080))`.

## Consume a remote MCP server

```ts
import { Client, StreamableHTTPClientTransport } from "@galdor/mcp";

const client = new Client(StreamableHTTPClientTransport.create("http://localhost:8000/mcp"), {
  info: { name: "my-client", version: "1.0.0" },
});
await client.initialize();

const tools = await client.listTools();
const text = await client.call("echo", { text: "hi" });
const full = await client.callToolResult("echo", { text: "hi" }); // content, structuredContent, isError
client.close();
```

`StreamableHTTPClientTransport.create(url, { fetch })` accepts a custom `fetch`
for auth, proxies, or retries.

For a server that speaks only the older HTTP+SSE transport, which the
specification deprecates, use
`new SSEClientTransport(streamURL, { fetch })` with the full URL of the event
stream, exactly as the server publishes it (`https://mcp.example.com/sse`,
including any query string). The transport opens that stream and POSTs to the
endpoint the server announces; the `fetch` you pass is used for both, so an
`Authorization` header it adds reaches the stream and every request.

## License

Apache-2.0

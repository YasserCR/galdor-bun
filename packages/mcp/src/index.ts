/**
 * @galdor/mcp — Model Context Protocol (MCP) client and server.
 *
 * MCP is the open specification for connecting LLM applications to external
 * tools and data sources, carried over JSON-RPC 2.0. This package implements
 * both ends of that conversation.
 *
 * The package speaks the stateless 2026-07-28 revision by default: every
 * request carries its protocol version, client identity and capabilities in
 * `_meta`, and there is no handshake. It also serves and speaks the
 * handshake-based revisions (2024-11-05 through 2025-11-25), so it works with
 * clients and servers of either era.
 *
 * Supported:
 *   - `server/discover`, `tools/list` (titles, annotations, output schemas,
 *     icons, pagination) and `tools/call` (text, image, audio and resource
 *     content, structured content).
 *   - Cancellation: `notifications/cancelled` on stdio, closing the request on
 *     Streamable HTTP.
 *   - `initialize`, `notifications/initialized` and `ping` for peers of the
 *     handshake-based revisions.
 *   - Transports: in-memory (tests), stdio (newline-delimited JSON), Streamable
 *     HTTP with the `MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name` and
 *     `Mcp-Param-{Name}` headers, and the HTTP+SSE transport of the 2024-11-05
 *     revision, which the specification deprecates.
 *
 * Not implemented: resources, prompts, completions, subscriptions, and the
 * client input a server may request mid-call (elicitation, sampling, roots); a
 * call that needs such input throws {@link InputRequiredError}.
 *
 * {@link Client.asRegistry} converts a connected server's tools into core
 * `AnyTool` values, ready to plug straight into an agent.
 */

export { Client, type ClientOptions } from "./client.ts";
export * from "./jsonrpc.ts";
export { Server } from "./server.ts";
export * from "./transports.ts";

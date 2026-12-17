/**
 * mcp/internal — wire details shared by the client, the server and the
 * transports that are not part of the package's public API: the reserved
 * `_meta` keys, the protocol revision lists and the result types.
 *
 * Not re-exported from the package entry point.
 */

/** The stateless revisions, newest first. */
export const modernVersions: readonly string[] = ["2026-07-28"];

/** The handshake-based revisions, newest first. */
export const legacyVersions: readonly string[] = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

/** Whether `v` is a stateless revision. */
export function isModernVersion(v: string): boolean {
  return modernVersions.includes(v);
}

/** Whether `v` is a handshake-based revision. */
export function isLegacyVersion(v: string): boolean {
  return legacyVersions.includes(v);
}

/** Reserved `_meta` keys. */
export const metaProtocolVersion = "io.modelcontextprotocol/protocolVersion";
export const metaClientInfo = "io.modelcontextprotocol/clientInfo";
export const metaClientCapabilities = "io.modelcontextprotocol/clientCapabilities";
export const metaServerInfo = "io.modelcontextprotocol/serverInfo";

/** Result types. */
export const resultComplete = "complete";
export const resultInputRequired = "input_required";

/** Whether `v` is a plain JSON object (not null, not an array). */
export function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * The protocol version a request declares in its `_meta`, or "" when it
 * declares none (a client of a handshake-based revision).
 */
export function requestVersion(params: unknown): string {
  if (!isObject(params)) return "";
  const meta = params._meta;
  if (!isObject(meta)) return "";
  const v = meta[metaProtocolVersion];
  return typeof v === "string" ? v : "";
}

/** The `_meta` object of a request's params, or undefined. */
export function requestMeta(params: unknown): Record<string, unknown> | undefined {
  if (!isObject(params)) return undefined;
  const meta = params._meta;
  return isObject(meta) ? meta : undefined;
}

/**
 * Called by the Client on a Streamable HTTP client transport once an
 * initialize handshake has negotiated a handshake-based revision, so the
 * transport sends that revision in `MCP-Protocol-Version` from then on.
 */
export const setLegacyVersionKey: unique symbol = Symbol("mcp.setLegacyVersion");

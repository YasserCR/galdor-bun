/**
 * mcp/jsonrpc — JSON-RPC 2.0 framing for the Model Context Protocol.
 *
 * These are the wire types every transport carries and both the {@link Client}
 * and {@link Server} speak. Field names are the exact JSON keys MCP requires
 * (`inputSchema`, `protocolVersion`, `clientInfo`, …) so an object can be
 * `JSON.stringify`d straight onto the wire.
 */

import type { JSONValue } from "@galdor/core/schema";
import { legacyVersions, modernVersions } from "./internal.ts";

/**
 * The MCP revision this package speaks by default: the stateless revision, in
 * which every request carries its protocol version, client identity and
 * capabilities in `_meta` and there is no initialize handshake.
 */
export const ProtocolVersion = "2026-07-28";

/**
 * The newest revision that uses the initialize handshake. A {@link Client}
 * falls back to it against servers that do not understand per-request
 * metadata.
 */
export const LegacyProtocolVersion = "2025-11-25";

/**
 * Every MCP revision this package serves and speaks: the stateless revisions,
 * then the handshake-based ones. Iteration order is newest first.
 */
export const supportedProtocolVersions: ReadonlySet<string> = new Set([...modernVersions, ...legacyVersions]);

/** JSON-RPC 2.0 method names. */
export const MethodDiscover = "server/discover";
export const MethodToolsList = "tools/list";
export const MethodToolsCall = "tools/call";
export const MethodCancelled = "notifications/cancelled";
/** Handshake-based revisions only. */
export const MethodInitialize = "initialize";
/** Handshake-based revisions only. */
export const MethodInitialized = "notifications/initialized";
/** Handshake-based revisions only. */
export const MethodPing = "ping";

/** JSON-RPC 2.0 standard error codes. */
export const ErrCodeParseError = -32700;
export const ErrCodeInvalidRequest = -32600;
export const ErrCodeMethodNotFound = -32601;
export const ErrCodeInvalidParams = -32602;
export const ErrCodeInternalError = -32603;

/** MCP error: HTTP headers that are missing or do not match the request body. */
export const ErrCodeHeaderMismatch = -32020;
/** MCP error: a request that needs a client capability the request did not declare. */
export const ErrCodeMissingClientCapability = -32021;
/** MCP error: a protocol version the server does not serve. Its data lists the supported versions. */
export const ErrCodeUnsupportedVersion = -32022;

/** A JSON-RPC id: a number for our requests, null for unattributable errors. */
export type JsonId = string | number | null;

/** The JSON-RPC 2.0 error envelope. */
export interface RpcErrorBody {
  code: number;
  message: string;
  data?: JSONValue;
}

/**
 * The union of JSON-RPC request, response and notification shapes —
 * distinguishable by which fields are present. Every inbound frame decodes
 * into this type and is routed on the non-empty fields.
 */
export interface RpcMessage {
  jsonrpc: string;
  id?: JsonId;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: RpcErrorBody;
}

/**
 * Thrown when a peer answers a request with a JSON-RPC error envelope. Test
 * {@link RpcError.code} to tell the errors apart, e.g.
 * {@link ErrCodeUnsupportedVersion}.
 */
export class RpcError extends Error {
  override name = "RpcError";
  readonly code: number;
  readonly data?: JSONValue;
  constructor(body: RpcErrorBody) {
    super(`mcp: JSON-RPC ${body.code}: ${body.message}`);
    this.code = body.code;
    if (body.data !== undefined) this.data = body.data;
  }
}

/** Thrown when a `tools/call` result is flagged `isError`. */
export class ToolCallError extends Error {
  override name = "ToolCallError";
  readonly tool: string;
  constructor(tool: string, text: string) {
    super(`mcp: tool ${JSON.stringify(tool)} returned error: ${text}`);
    this.tool = tool;
  }
}

/**
 * Thrown when a server answers a request with a request for more input
 * (elicitation, sampling or roots), which this client does not provide.
 */
export class InputRequiredError extends Error {
  override name = "InputRequiredError";
  constructor() {
    super("mcp: server requires client input, which this client does not provide");
  }
}

/** The data of an {@link ErrCodeUnsupportedVersion} error. */
export interface UnsupportedVersionData {
  supported: string[];
  requested: string;
}

/** An image a client can display for a tool or implementation. */
export interface Icon {
  src: string;
  mimeType?: string;
  sizes?: string[];
  /** "light" or "dark". */
  theme?: string;
}

/** Identifies a client or server. */
export interface Implementation {
  name: string;
  title?: string;
  version: string;
  description?: string;
  websiteUrl?: string;
  icons?: Icon[];
}

/**
 * Identifies the calling application. It is sent with every request (and in
 * the initialize request to servers of a handshake-based revision).
 */
export type ClientInfo = Implementation;

/**
 * Identifies the server. It is returned in the `_meta` of every result (and in
 * the initialize result to clients of a handshake-based revision).
 */
export type ServerInfo = Implementation;

/**
 * Advertises which optional protocol features a side supports. A server
 * returns its capabilities from `server/discover`; a client sends its own with
 * every request.
 */
export interface Capabilities {
  /** Present when the server offers tools. */
  tools?: ToolsCapability;
  /** Extension identifiers mapped to their settings. */
  extensions?: Record<string, JSONValue>;
  /** Non-standard capabilities. */
  experimental?: Record<string, JSONValue>;
}

/** Inner shape of {@link Capabilities.tools}. */
export interface ToolsCapability {
  listChanged?: boolean;
}

/** Params payload for the `initialize` method of the handshake-based revisions. */
export interface InitializeParams {
  protocolVersion: string;
  capabilities: Capabilities;
  clientInfo: ClientInfo;
}

/** Response payload for the `initialize` method of the handshake-based revisions. */
export interface InitializeResult {
  protocolVersion: string;
  capabilities: Capabilities;
  serverInfo: ServerInfo;
  instructions?: string;
}

/** Response payload for `server/discover`. */
export interface DiscoverResult {
  resultType?: string;
  _meta?: Record<string, JSONValue>;
  supportedVersions: string[];
  capabilities: Capabilities;
  instructions?: string;
  ttlMs?: number;
  cacheScope?: string;
}

/**
 * Hints about a tool's behavior. They are not guarantees: a client should
 * trust them only from a trusted server. An absent hint takes the
 * specification's default: readOnly false, destructive true, idempotent false,
 * openWorld true.
 */
export interface ToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/**
 * The MCP description of a tool. Conceptually identical to core's schema
 * `ToolDef` but with the JSON key layout MCP requires (`inputSchema`).
 */
export interface ToolDef {
  name: string;
  title?: string;
  description?: string;
  /** A JSON Schema object (2020-12 unless it names another dialect in `$schema`). */
  inputSchema: JSONValue;
  /**
   * When set, describes the structured content the tool returns. A server that
   * sets it returns structured content that conforms to it.
   */
  outputSchema?: JSONValue;
  annotations?: ToolAnnotations;
  icons?: Icon[];
  _meta?: Record<string, JSONValue>;
}

/**
 * The name to show a person for a tool: its `title`, then
 * `annotations.title`, then `name`.
 */
export function toolDisplayName(def: ToolDef): string {
  if (def.title) return def.title;
  if (def.annotations?.title) return def.annotations.title;
  return def.name;
}

/** Params payload for `tools/list`. */
export interface ToolsListParams {
  _meta?: Record<string, JSONValue>;
  cursor?: string;
}

/** Response payload for `tools/list`. */
export interface ToolsListResult {
  resultType?: string;
  _meta?: Record<string, JSONValue>;
  tools: ToolDef[];
  nextCursor?: string;
  ttlMs?: number;
  cacheScope?: string;
}

/** Params payload for `tools/call`. */
export interface ToolsCallParams {
  _meta?: Record<string, JSONValue>;
  name: string;
  arguments?: JSONValue;
}

/** The content of an embedded resource: `text` for a text resource, `blob` (base64) for a binary one. */
export interface ResourceContents {
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
  _meta?: Record<string, JSONValue>;
}

/** Tell a client how to use or display a content part. */
export interface Annotations {
  /** "user", "assistant". */
  audience?: string[];
  /** 0 to 1. */
  priority?: number;
  lastModified?: string;
}

/**
 * One element of a tool result's content list. `type` selects which fields
 * apply:
 *
 *   - "text": `text`
 *   - "image", "audio": `data` (base64) and `mimeType`
 *   - "resource_link": `uri`, `name`, and optionally `title`, `description`,
 *     `mimeType` and `size`
 *   - "resource": `resource`, an embedded resource
 */
export interface ContentPart {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
  uri?: string;
  name?: string;
  title?: string;
  description?: string;
  size?: number;
  resource?: ResourceContents;
  annotations?: Annotations;
  _meta?: Record<string, JSONValue>;
}

/** The result of a tool call, as {@link Client.callToolResult} returns it. */
export interface ToolResult {
  /** The unstructured result, as a list of typed parts. */
  content: ContentPart[];
  /**
   * The structured result, when the tool returns one. It conforms to the
   * tool's `outputSchema` if the tool has one.
   */
  structuredContent?: JSONValue;
  /** The tool ran and failed. The content then describes the failure, for the model to read. */
  isError?: boolean;
  _meta?: Record<string, JSONValue>;
}

/** Response payload for `tools/call`, as it travels on the wire. */
export interface ToolsCallResult extends ToolResult {
  resultType?: string;
}

/** Params payload for `notifications/cancelled`. */
export interface CancelledParams {
  requestId: JsonId;
  reason?: string;
}

/**
 * Builds a successful JSON-RPC 2.0 reply carrying `result`.
 *
 * @param id - The id echoed back from the request being answered.
 * @param result - The method's result payload.
 * @returns A well-formed {@link RpcMessage} ready to serialize.
 * @example
 * const reply = successReply(req.id ?? null, { tools });
 */
export function successReply(id: JsonId, result: unknown): RpcMessage {
  return { jsonrpc: "2.0", id, result };
}

/**
 * Builds a JSON-RPC 2.0 error reply.
 *
 * @param id - The request id; pass `undefined` (or `null`) when none can be
 *   recovered, in which case the reply carries `id: null`.
 * @param code - One of the JSON-RPC error codes, e.g. {@link ErrCodeInvalidParams}.
 * @param message - Short human-readable error summary.
 * @param detail - Optional extra context, attached under `error.data.detail`.
 * @returns A well-formed error {@link RpcMessage}.
 */
export function errorReply(id: JsonId | undefined, code: number, message: string, detail?: string): RpcMessage {
  const error: RpcErrorBody = detail ? { code, message, data: { detail } } : { code, message };
  return { jsonrpc: "2.0", id: id ?? null, error };
}

/**
 * Joins the non-empty "text" parts of a content list with newlines. Non-text
 * parts (e.g. "image", "resource") are skipped.
 *
 * @param parts - The `content` array from a {@link ToolResult}.
 * @returns The concatenated text, or an empty string when there is none.
 */
export function concatText(parts: readonly ContentPart[]): string {
  const texts: string[] = [];
  for (const p of parts) {
    if (p.type === "text" && p.text) texts.push(p.text);
  }
  return texts.join("\n");
}

/**
 * mcp/client — the MCP client.
 *
 * A {@link Client} speaks MCP to a single remote server over a
 * {@link Transport}, multiplexing many outstanding requests: each gets a unique
 * numeric id and a background dispatch loop routes the matching reply back to
 * the awaiting caller.
 */

import type { RunContext } from "@galdor/core/provider";
import type { JSONValue } from "@galdor/core/schema";
import { type AnyTool, Registry } from "@galdor/core/tool";
import {
  isLegacyVersion,
  isModernVersion,
  isObject,
  metaClientCapabilities,
  metaClientInfo,
  metaProtocolVersion,
  metaServerInfo,
  resultComplete,
  resultInputRequired,
  setLegacyVersionKey,
} from "./internal.ts";
import {
  type Capabilities,
  type ClientInfo,
  concatText,
  type DiscoverResult,
  ErrCodeHeaderMismatch,
  ErrCodeMissingClientCapability,
  ErrCodeUnsupportedVersion,
  type InitializeParams,
  type InitializeResult,
  InputRequiredError,
  LegacyProtocolVersion,
  MethodCancelled,
  MethodDiscover,
  MethodInitialize,
  MethodInitialized,
  MethodToolsCall,
  MethodToolsList,
  ProtocolVersion,
  RpcError,
  type RpcMessage,
  type ServerInfo,
  supportedProtocolVersions,
  ToolCallError,
  type ToolDef,
  type ToolResult,
  type ToolsCallParams,
  type ToolsCallResult,
  type ToolsListParams,
  type ToolsListResult,
  type UnsupportedVersionData,
} from "./jsonrpc.ts";
import { StreamableHTTPClientTransport, type Transport } from "./transports.ts";

/** Options for {@link Client}. */
export interface ClientOptions {
  /** Identity sent with every request (and in the initialize handshake). */
  info?: ClientInfo;
  /**
   * Default per-call timeout (ms) applied when a call carries no `signal`.
   * Without it a stalled server leaves a call blocked forever. A value `<= 0`
   * disables the default. Defaults to 30000.
   */
  callTimeoutMs?: number;
}

/** Bounds a call whose caller passed no AbortSignal of its own. */
const defaultCallTimeoutMs = 30_000;

/**
 * Bounds the `server/discover` probe {@link Client.initialize} sends: a server
 * of a handshake-based revision may never answer it.
 */
const probeTimeoutMs = 5_000;

/** Bounds the best-effort `notifications/cancelled` sent for an abandoned call. */
const cancelNotifyTimeoutMs = 1_000;

/**
 * Bounds how many pages {@link Client.listTools} follows, so a server that
 * keeps returning cursors cannot loop the client forever.
 */
const maxListPages = 100;

interface Pending {
  resolve: (msg: RpcMessage) => void;
  reject: (err: unknown) => void;
  cleanup?: () => void;
}

/** The newest version in `supported` that this client speaks, or "". */
function pickVersion(supported: readonly string[]): string {
  for (const v of supportedProtocolVersions) {
    if (supported.includes(v)) return v;
  }
  return "";
}

/**
 * Rejects results the client cannot use. An absent `resultType` comes from a
 * server of an earlier revision and means complete.
 */
function checkResultType(rt: unknown): void {
  if (rt === undefined || rt === null || rt === "" || rt === resultComplete) return;
  if (rt === resultInputRequired) throw new InputRequiredError();
  throw new Error(`mcp: unknown result type ${JSON.stringify(rt)}`);
}

/** The server identity carried in a result's `_meta`, if any. */
function serverInfoFrom(meta: unknown): ServerInfo | undefined {
  if (!isObject(meta)) return undefined;
  const info = meta[metaServerInfo];
  if (!isObject(info) || typeof info.name !== "string") return undefined;
  return info as unknown as ServerInfo;
}

/**
 * Text that is one JSON object or array, parsed. Scalars stay wrapped: "42" or
 * "true" as a tool's whole reply is more likely prose than data.
 */
function jsonContainer(text: string): JSONValue | undefined {
  const t = text.trim();
  if (t === "" || (t[0] !== "{" && t[0] !== "[")) return undefined;
  try {
    return JSON.parse(t) as JSONValue;
  } catch {
    return undefined;
  }
}

/** The text of an abort reason, for `notifications/cancelled`. */
function reasonText(signal: AbortSignal): string {
  const r: unknown = signal.reason;
  if (r instanceof Error) return r.message;
  return r === undefined ? "aborted" : String(r);
}

/**
 * An MCP client bound to one server over a {@link Transport}.
 *
 * By default every request uses the stateless revision
 * ({@link ProtocolVersion}) and carries its version, client identity and
 * capabilities in `_meta`. Call {@link Client.initialize} first to detect a
 * server of a handshake-based revision and fall back to it. Then
 * {@link Client.listTools} / {@link Client.call} drive the server — or
 * {@link Client.asRegistry} surfaces its tools as a core `Registry` an agent
 * can consume. A background loop dispatches replies, so calls may overlap.
 *
 * Aborting a call's signal cancels it on the server too: over Streamable HTTP
 * the request is closed, over any other transport the client sends
 * `notifications/cancelled`.
 *
 * @example
 * const [clientT, serverT] = inMemoryTransportPair();
 * void server.serve(serverT);
 * const client = new Client(clientT, { info: { name: "app", version: "1.0" } });
 * await client.initialize();
 * const sum = await client.call("add", { a: 2, b: 3 });
 * client.close();
 */
export class Client {
  readonly #transport: Transport;
  readonly #info: ClientInfo;
  readonly #callTimeoutMs: number;
  readonly #pending = new Map<number, Pending>();
  #nextID = 0;
  #closed = false;
  #recvErr: unknown;

  // Negotiated state: written by initialize, read by every request.
  #version: string = ProtocolVersion;
  #legacy = false;
  #serverCap: Capabilities = {};
  #serverInfo: ServerInfo = { name: "", version: "" };
  #instructions = "";

  /**
   * Bind a client to `transport` and start its background dispatch loop.
   *
   * @param transport - The connected medium to the server. The client takes
   *   ownership and closes it on {@link Client.close}.
   * @param opts - Optional client info and call-timeout overrides.
   */
  constructor(transport: Transport, opts: ClientOptions = {}) {
    this.#transport = transport;
    this.#info = opts.info ?? { name: "galdor", version: "0" };
    this.#callTimeoutMs = opts.callTimeoutMs ?? defaultCallTimeoutMs;
    void this.#dispatchLoop();
  }

  /**
   * The server's identity, as reported by `server/discover`, `initialize`, or
   * the latest result that carried it. Empty before then.
   */
  serverInfo(): ServerInfo {
    return this.#serverInfo;
  }

  /** The capabilities the server reported from `server/discover` or `initialize`. Empty before {@link initialize}. */
  serverCapabilities(): Capabilities {
    return this.#serverCap;
  }

  /** The server's guidance about itself and its tools, as reported by `server/discover` or `initialize`. */
  instructions(): string {
    return this.#instructions;
  }

  /**
   * The protocol version the client uses for its requests:
   * {@link ProtocolVersion} until {@link initialize} negotiates another.
   */
  protocolVersion(): string {
    return this.#version;
  }

  /**
   * Find out which protocol revision the server speaks and what it offers.
   *
   * Sends `server/discover`; a server of the stateless revision answers it,
   * and the client keeps using that revision (or the newest one both sides
   * support). A server that answers with anything else, or not at all within
   * five seconds, is taken to be of a handshake-based revision: the client then
   * performs the `initialize` handshake and uses the revision negotiated there
   * for every later request.
   *
   * Optional against a server known to speak the stateless revision.
   *
   * @param signal - Optional cancellation/timeout for the whole negotiation.
   * @throws {RpcError} If the server rejects the probe itself or the handshake.
   */
  async initialize(signal?: AbortSignal): Promise<void> {
    let version = "";
    let probeFailed = false;
    let probeErr: unknown;
    try {
      version = await this.#discover(ProtocolVersion, signal);
    } catch (err) {
      probeFailed = true;
      probeErr = err;
    }
    if (!probeFailed) {
      if (isModernVersion(version)) return;
      // The server is modern but shares only a handshake-based revision.
      return await this.#initializeLegacy(version, signal);
    }
    if (probeErr instanceof RpcError) {
      switch (probeErr.code) {
        case ErrCodeUnsupportedVersion: {
          const data = (isObject(probeErr.data) ? probeErr.data : {}) as Partial<UnsupportedVersionData>;
          const supported = Array.isArray(data.supported) ? data.supported.filter((v) => typeof v === "string") : [];
          const v = pickVersion(supported);
          if (v === "") {
            throw new Error(`mcp: server supports protocol versions [${supported.join(" ")}], none of which this client speaks`);
          }
          if (isModernVersion(v)) {
            await this.#discover(v, signal);
            return;
          }
          return await this.#initializeLegacy(v, signal);
        }
        case ErrCodeHeaderMismatch:
        case ErrCodeMissingClientCapability:
          // A modern server rejecting the probe itself: do not fall back.
          throw probeErr;
      }
    }
    if (signal?.aborted) throw signal.reason ?? probeErr;
    if (this.#closed) throw probeErr;
    return await this.#initializeLegacy(LegacyProtocolVersion, signal);
  }

  /** Send `server/discover` declaring `version` and record the result. Returns the version to use. */
  async #discover(version: string, signal?: AbortSignal): Promise<string> {
    const probe = AbortSignal.timeout(probeTimeoutMs);
    const bounded = signal ? AbortSignal.any([signal, probe]) : probe;
    const msg = await this.#request(MethodDiscover, { _meta: this.#requestMeta(version) }, bounded);
    const out = (isObject(msg.result) ? msg.result : {}) as Partial<DiscoverResult>;
    checkResultType(out.resultType);
    const supported = Array.isArray(out.supportedVersions) ? out.supportedVersions : [];
    if (supported.length === 0) throw new Error("mcp: server/discover result lists no supported versions");
    let use = version;
    if (!supported.includes(version)) {
      use = pickVersion(supported);
      if (use === "") {
        throw new Error(`mcp: server supports protocol versions [${supported.join(" ")}], none of which this client speaks`);
      }
    }
    this.#version = use;
    this.#legacy = false;
    this.#serverCap = isObject(out.capabilities) ? out.capabilities : {};
    this.#instructions = typeof out.instructions === "string" ? out.instructions : "";
    const info = serverInfoFrom(out._meta);
    if (info) this.#serverInfo = info;
    return use;
  }

  /** Perform the initialize handshake of a handshake-based revision, requesting `version`. */
  async #initializeLegacy(version: string, signal?: AbortSignal): Promise<void> {
    const params: InitializeParams = { protocolVersion: version, capabilities: {}, clientInfo: this.#info };
    const msg = await this.#request(MethodInitialize, params, signal);
    const out = (isObject(msg.result) ? msg.result : {}) as Partial<InitializeResult>;
    const negotiated = typeof out.protocolVersion === "string" ? out.protocolVersion : "";
    if (!isLegacyVersion(negotiated)) {
      throw new Error(`mcp: server negotiated protocol version ${JSON.stringify(negotiated)}, which this client does not speak`);
    }
    this.#version = negotiated;
    this.#legacy = true;
    this.#serverCap = isObject(out.capabilities) ? out.capabilities : {};
    if (out.serverInfo) this.#serverInfo = out.serverInfo;
    this.#instructions = typeof out.instructions === "string" ? out.instructions : "";
    if (this.#transport instanceof StreamableHTTPClientTransport) {
      this.#transport[setLegacyVersionKey](negotiated);
    }
    // Clients MUST send notifications/initialized after initialize.
    await this.#notify(MethodInitialized, {}, signal);
  }

  /** The `_meta` a stateless-revision request carries. */
  #requestMeta(version: string): Record<string, JSONValue> {
    return {
      [metaProtocolVersion]: version,
      [metaClientInfo]: this.#info as unknown as JSONValue,
      [metaClientCapabilities]: {},
    };
  }

  /** The `_meta` for the next request: none after a legacy handshake. */
  #meta(): Record<string, JSONValue> | undefined {
    return this.#legacy ? undefined : this.#requestMeta(this.#version);
  }

  /** Record the server identity carried by a result. */
  #noteServerInfo(meta: unknown): void {
    const info = serverInfoFrom(meta);
    if (info) this.#serverInfo = info;
  }

  /** Fetch the tool catalog from the server, following pagination cursors. */
  async listTools(signal?: AbortSignal): Promise<ToolDef[]> {
    const all: ToolDef[] = [];
    let cursor = "";
    const seen = new Set<string>();
    for (let page = 0; page < maxListPages; page++) {
      const params: ToolsListParams = {};
      const meta = this.#meta();
      if (meta) params._meta = meta;
      if (cursor !== "") params.cursor = cursor;
      const msg = await this.#request(MethodToolsList, params, signal);
      const out = (isObject(msg.result) ? msg.result : {}) as Partial<ToolsListResult>;
      checkResultType(out.resultType);
      this.#noteServerInfo(out._meta);
      if (Array.isArray(out.tools)) all.push(...out.tools);
      const next = typeof out.nextCursor === "string" ? out.nextCursor : "";
      if (next === "") return all;
      if (seen.has(next)) throw new Error(`mcp: tools/list returned cursor ${JSON.stringify(next)} twice`);
      seen.add(next);
      cursor = next;
    }
    throw new Error(`mcp: tools/list did not finish within ${maxListPages} pages`);
  }

  /**
   * Invoke a remote tool and return its full result. A tool that ran and failed
   * is not an error here: the result has `isError` set and its content
   * describes the failure.
   *
   * @param toolName - Name of the tool to invoke, as advertised by the server.
   * @param args - Optional JSON arguments matching the tool's input schema.
   * @param signal - Optional cancellation/timeout for this call.
   * @throws {RpcError} When the server answers with a JSON-RPC error (unknown
   *   tool, unsupported version).
   * @throws {InputRequiredError} When the server needs client input to go on.
   */
  async callToolResult(toolName: string, args?: JSONValue, signal?: AbortSignal): Promise<ToolResult> {
    const params: ToolsCallParams = { name: toolName };
    const meta = this.#meta();
    if (meta) params._meta = meta;
    if (args !== undefined) params.arguments = args;
    const msg = await this.#request(MethodToolsCall, params, signal);
    const out = (isObject(msg.result) ? msg.result : {}) as Partial<ToolsCallResult>;
    checkResultType(out.resultType);
    this.#noteServerInfo(out._meta);
    const res: ToolResult = { content: Array.isArray(out.content) ? out.content : [] };
    if (out.structuredContent !== undefined && out.structuredContent !== null) res.structuredContent = out.structuredContent;
    if (out.isError) res.isError = true;
    if (out._meta) res._meta = out._meta;
    return res;
  }

  /**
   * Invoke a remote tool and return the text content of the reply, or its
   * structured content as JSON text when the reply has no text.
   *
   * @param toolName - Name of the tool to invoke, as advertised by the server.
   * @param args - Optional JSON arguments matching the tool's input schema.
   * @param signal - Optional cancellation/timeout for this call.
   * @returns The joined text content of the tool's result.
   * @throws {ToolCallError} When the server flags the result `isError`.
   * @throws {RpcError} When the server answers with a JSON-RPC error.
   */
  async call(toolName: string, args?: JSONValue, signal?: AbortSignal): Promise<string> {
    const res = await this.callToolResult(toolName, args, signal);
    let text = concatText(res.content);
    if (text === "" && res.structuredContent !== undefined) text = JSON.stringify(res.structuredContent);
    if (res.isError) {
      throw new ToolCallError(toolName, text || "(server returned isError with no text content)");
    }
    return text;
  }

  /**
   * Convert every tool advertised by the server into an `AnyTool` and return
   * a {@link Registry} holding them. Each adapter's `executeJSON` proxies to
   * {@link callToolResult}, so invocations flow over the transport
   * transparently. It returns the tool's structured content when there is
   * any; otherwise the reply text itself when that text is one JSON object or
   * array, and any other text wrapped as `{ text }`.
   */
  async asRegistry(signal?: AbortSignal): Promise<Registry> {
    const defs = await this.listTools(signal);
    const reg = new Registry();
    for (const d of defs) {
      reg.add(this.#adapt(d));
    }
    return reg;
  }

  #adapt(def: ToolDef): AnyTool {
    const client = this;
    const description = def.description ?? "";
    return {
      name: () => def.name,
      description: () => description,
      schema: () => def.inputSchema,
      async executeJSON(input: JSONValue, ctx?: RunContext): Promise<JSONValue> {
        const res = await client.callToolResult(def.name, input, ctx?.signal);
        const text = concatText(res.content);
        if (res.isError) {
          throw new ToolCallError(def.name, text || "(server returned isError with no text content)");
        }
        if (res.structuredContent !== undefined) return res.structuredContent;
        const parsed = jsonContainer(text);
        if (parsed !== undefined) return parsed;
        return { text };
      },
    };
  }

  /** Shut down the dispatcher and close the transport. */
  close(): void {
    this.#fail(new Error("mcp: client closed"));
  }

  // ── request plumbing ──────────────────────────────────────────────────────

  async #request(method: string, params: unknown, callerSignal?: AbortSignal): Promise<RpcMessage> {
    if (this.#closed) {
      throw this.#recvErr instanceof Error
        ? new Error(`mcp: connection closed: ${this.#recvErr.message}`)
        : new Error("mcp: connection closed");
    }

    // Apply the default timeout only when the caller gave no signal of its own.
    let signal = callerSignal;
    if (!signal && this.#callTimeoutMs > 0) signal = AbortSignal.timeout(this.#callTimeoutMs);

    const id = ++this.#nextID;
    const result = new Promise<RpcMessage>((resolve, reject) => {
      const entry: Pending = { resolve, reject };
      if (signal) {
        if (signal.aborted) {
          reject(signal.reason ?? new DOMException("aborted", "AbortError"));
          return;
        }
        const onAbort = (): void => {
          this.#pending.delete(id);
          reject(signal!.reason ?? new DOMException("aborted", "AbortError"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        entry.cleanup = () => signal!.removeEventListener("abort", onAbort);
      }
      this.#pending.set(id, entry);
    });

    // An abort while the send is still in flight rejects the reply wait before
    // anything awaits it; the send then fails with the same reason.
    void result.catch(() => {});

    const req: RpcMessage = { jsonrpc: "2.0", id, method, params };
    try {
      // Send under the same (possibly timeout-derived) signal that bounds the
      // reply wait, so a stalled transport can't hang the call forever.
      await this.#transport.send(req, signal);
    } catch (err) {
      const entry = this.#pending.get(id);
      entry?.cleanup?.();
      this.#pending.delete(id);
      throw err;
    }

    let msg: RpcMessage;
    try {
      msg = await result;
    } catch (err) {
      // Over Streamable HTTP, abandoning the request is the cancellation: the
      // aborted fetch closes it. Elsewhere, tell the server (best effort).
      if (signal?.aborted && !this.#closed && !(this.#transport instanceof StreamableHTTPClientTransport)) {
        void this.#notify(MethodCancelled, { requestId: id, reason: reasonText(signal) }, AbortSignal.timeout(cancelNotifyTimeoutMs)).catch(
          () => {},
        );
      }
      throw err;
    }
    if (msg.error) {
      throw new RpcError(msg.error);
    }
    return msg;
  }

  /** Send a notification: a request with no id, which never gets a reply. */
  async #notify(method: string, params: unknown, signal?: AbortSignal): Promise<void> {
    await this.#transport.send({ jsonrpc: "2.0", method, params }, signal);
  }

  async #dispatchLoop(): Promise<void> {
    for (;;) {
      let frame: string | null;
      try {
        frame = await this.#transport.receive();
      } catch (err) {
        this.#fail(err);
        return;
      }
      if (frame === null) {
        this.#fail(new Error("mcp: connection closed"));
        return;
      }
      let msg: RpcMessage;
      try {
        msg = JSON.parse(frame) as RpcMessage;
      } catch {
        continue; // malformed frame — drop and keep going
      }
      // A frame carrying a method is a server-initiated request/notification,
      // never a reply to one of our calls. We don't service those yet.
      if (msg.method !== undefined && msg.method !== "") continue;
      if (msg.id === undefined || msg.id === null) continue;
      const id = typeof msg.id === "number" ? msg.id : Number(msg.id);
      if (Number.isNaN(id)) continue;
      const entry = this.#pending.get(id);
      if (entry) {
        this.#pending.delete(id);
        entry.cleanup?.();
        entry.resolve(msg);
      }
    }
  }

  #fail(err: unknown): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#recvErr = err;
    for (const entry of this.#pending.values()) {
      entry.cleanup?.();
      entry.reject(err);
    }
    this.#pending.clear();
    this.#transport.close();
  }
}

/**
 * mcp/server — the MCP server.
 *
 * A {@link Server} exposes a core `Registry` over the MCP wire. It serves one
 * transport at a time; the Streamable HTTP transport carries any number of
 * clients through it, the stdio transport one.
 *
 * The server is dual-era. A request that carries the stateless revision's
 * `_meta` (protocol version, client capabilities) is served on its own, with no
 * prior handshake. A client of a handshake-based revision that opens with
 * `initialize` is served under the revision the two negotiate. Tool errors come
 * back as a normal result flagged `isError` (so a model can see them) rather
 * than as JSON-RPC errors.
 */

import type { RunContext } from "@galdor/core/provider";
import type { JSONValue } from "@galdor/core/schema";
import type { AnyTool, Registry } from "@galdor/core/tool";
import {
  isLegacyVersion,
  isModernVersion,
  isObject,
  metaClientCapabilities,
  metaProtocolVersion,
  metaServerInfo,
  requestMeta,
  requestVersion,
  resultComplete,
} from "./internal.ts";
import {
  type CancelledParams,
  type ContentPart,
  type DiscoverResult,
  ErrCodeInternalError,
  ErrCodeInvalidParams,
  ErrCodeInvalidRequest,
  ErrCodeMethodNotFound,
  ErrCodeParseError,
  ErrCodeUnsupportedVersion,
  errorReply,
  type InitializeResult,
  LegacyProtocolVersion,
  MethodCancelled,
  MethodDiscover,
  MethodInitialize,
  MethodInitialized,
  MethodPing,
  MethodToolsCall,
  MethodToolsList,
  type RpcMessage,
  type ServerInfo,
  successReply,
  supportedProtocolVersions,
  type ToolDef,
  type ToolsCallResult,
  type ToolsListResult,
  type UnsupportedVersionData,
} from "./jsonrpc.ts";
import type { Transport } from "./transports.ts";

/**
 * Bounds how many requests a single {@link Server.serve} loop handles
 * concurrently, capping unbounded concurrent growth under a flood of frames.
 */
const maxConcurrentDispatch = 64;

/**
 * A counting semaphore. {@link Semaphore.acquire} resolves once a permit is
 * free, parking the caller behind any earlier waiters when none is;
 * {@link Semaphore.release} returns a permit, handing it straight to the oldest
 * parked waiter if one exists. A pending acquire can be abandoned via its
 * {@link AbortSignal}, in which case it resolves `false` without taking a permit.
 */
class Semaphore {
  #permits: number;
  readonly #waiters: Array<(ok: boolean) => void> = [];

  constructor(permits: number) {
    this.#permits = permits;
  }

  acquire(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);
    if (this.#permits > 0) {
      this.#permits--;
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      const waiter = (ok: boolean): void => {
        if (signal) signal.removeEventListener("abort", onAbort);
        resolve(ok);
      };
      const onAbort = (): void => {
        const i = this.#waiters.indexOf(waiter);
        if (i >= 0) this.#waiters.splice(i, 1);
        resolve(false);
      };
      this.#waiters.push(waiter);
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  release(): void {
    const waiter = this.#waiters.shift();
    if (waiter) waiter(true);
    else this.#permits++;
  }
}

/**
 * Validates the `_meta` of a request that declares a protocol version. Returns
 * an error reply, or undefined when the request may proceed.
 */
function checkModernMeta(req: RpcMessage, version: string): RpcMessage | undefined {
  if (!isModernVersion(version) && !isLegacyVersion(version)) {
    const data: UnsupportedVersionData = { supported: [...supportedProtocolVersions], requested: version };
    return {
      jsonrpc: "2.0",
      id: req.id ?? null,
      error: { code: ErrCodeUnsupportedVersion, message: "Unsupported protocol version", data: data as unknown as JSONValue },
    };
  }
  const caps = requestMeta(req.params)?.[metaClientCapabilities];
  if (!isObject(caps)) {
    return errorReply(req.id, ErrCodeInvalidParams, "invalid params", `_meta.${metaClientCapabilities} must be an object`);
  }
  return undefined;
}

/** Whether `params` may be decoded as a params object: absent, null, or an object. */
function paramsObject(params: unknown): Record<string, unknown> | undefined {
  if (params === undefined || params === null) return {};
  return isObject(params) ? params : undefined;
}

/**
 * An MCP server that publishes a tool registry to connected peers.
 *
 * Construct it with the registry to expose and the identity to advertise, set
 * the public fields, then call {@link Server.serve} with a {@link Transport} to
 * handle frames until the peer disconnects.
 *
 * @example
 * const server = new Server(registry, { name: "my-server", version: "1.0" });
 * server.instructions = "Clock and calculator.";
 * const [clientT, serverT] = inMemoryTransportPair();
 * await server.serve(serverT);
 */
export class Server {
  readonly #reg: Registry;
  readonly #info: ServerInfo;

  /**
   * When true, rejects requests from clients of a handshake-based revision that
   * arrive before the initialize handshake completes. Requests that carry the
   * stateless revision's `_meta` are never affected.
   */
  strict = false;

  /** Natural-language guidance about the server and its tools, returned by `server/discover` and `initialize`. */
  instructions = "";

  /**
   * When set, called for each tool listed so it can fill the parts of the MCP
   * description an `AnyTool` does not carry: `title`, `annotations`,
   * `outputSchema`, `icons`. `name` and `inputSchema` should be left as they
   * are. A tool given an `outputSchema` also returns its output as
   * `structuredContent`.
   */
  describeTool: ((tool: AnyTool, def: ToolDef) => void) | undefined;

  /** How long (ms) a client may cache the tool list. Zero means the list should be considered stale at once. */
  toolsTtlMs = 0;

  /**
   * @param reg - The tool registry whose tools are exposed to peers.
   * @param info - Server identity advertised to clients; a blank name or
   *   version falls back to a default.
   */
  constructor(reg: Registry, info: ServerInfo) {
    this.#reg = reg;
    this.#info = {
      ...info,
      name: info.name || "galdor-mcp",
      version: info.version || "0",
    };
  }

  /**
   * Handle MCP frames over `transport` until `signal` aborts, the peer closes
   * the medium cleanly, or a fatal transport error occurs. Requests are
   * dispatched concurrently so a slow tool doesn't block the receive loop. A
   * `notifications/cancelled` naming an in-flight request aborts the signal
   * its tool runs under, and no reply is sent for it. The transport is closed
   * when this resolves.
   *
   * @param transport - The connected medium to the peer.
   * @param signal - Optional signal to stop serving and return.
   * @returns A promise that resolves once the peer disconnects or `signal` aborts.
   * @throws If the transport's `receive` fails for a reason other than abort.
   */
  async serve(transport: Transport, signal?: AbortSignal): Promise<void> {
    const inflight = new Set<Promise<void>>();
    const cancels = new Map<string, AbortController>();
    // Bound concurrent in-flight dispatches so a peer can't flood the server
    // into spawning unbounded work. A full semaphore applies backpressure: the
    // loop blocks on acquire before reading the next frame.
    const sem = new Semaphore(maxConcurrentDispatch);
    let initialized = false;
    try {
      for (;;) {
        if (signal?.aborted) break;
        let frame: string | null;
        try {
          frame = await transport.receive(signal);
        } catch (err) {
          if (signal?.aborted) break;
          throw err;
        }
        if (frame === null) break; // clean EOF

        let msg: RpcMessage;
        try {
          msg = JSON.parse(frame) as RpcMessage;
        } catch (err) {
          // Can't recover an id from an unparseable frame; reply with id=null.
          await transport.send(errorReply(null, ErrCodeParseError, "parse error", String(err)));
          continue;
        }

        // Notifications (no id) get no reply; just route by method.
        if (msg.id === undefined || msg.id === null) {
          if (msg.method === MethodInitialized) initialized = true;
          if (msg.method === MethodCancelled) {
            const p = msg.params as Partial<CancelledParams> | undefined;
            if (isObject(p) && p.requestId !== undefined && p.requestId !== null) {
              cancels.get(JSON.stringify(p.requestId))?.abort(new Error(p.reason || "cancelled by the client"));
            }
          }
          continue;
        }

        if (this.strict && !initialized && msg.method !== MethodInitialize && requestVersion(msg.params) === "") {
          await transport.send(errorReply(msg.id, ErrCodeInvalidRequest, "server not initialized", "send initialize first"));
          continue;
        }

        // Acquire a dispatch slot before handing off: when maxConcurrentDispatch
        // requests are already running this blocks, applying backpressure rather
        // than reading the next frame.
        const acquired = await sem.acquire(signal);
        if (!acquired) break; // aborted while waiting for a slot

        const key = JSON.stringify(msg.id);
        const cancel = new AbortController();
        cancels.set(key, cancel);
        const reqSignal = signal ? AbortSignal.any([signal, cancel.signal]) : cancel.signal;
        const p = (async () => {
          try {
            const reply = await this.#dispatchSafe(msg, reqSignal);
            // Cancelled by the client: it will not read a reply.
            if (cancel.signal.aborted && !signal?.aborted) return;
            try {
              await transport.send(reply);
            } catch {
              // Best-effort: nothing we can do if the peer is gone.
            }
          } finally {
            if (cancels.get(key) === cancel) cancels.delete(key);
            sem.release();
          }
        })();
        inflight.add(p);
        void p.finally(() => inflight.delete(p));
      }
    } finally {
      await Promise.all(inflight);
      transport.close();
    }
  }

  async #dispatchSafe(req: RpcMessage, signal: AbortSignal): Promise<RpcMessage> {
    try {
      return await this.#dispatch(req, signal);
    } catch (err) {
      return errorReply(req.id ?? null, ErrCodeInternalError, `tool panicked: ${String(err)}`);
    }
  }

  async #dispatch(req: RpcMessage, signal: AbortSignal): Promise<RpcMessage> {
    if (req.jsonrpc !== "2.0") {
      return errorReply(req.id ?? null, ErrCodeInvalidRequest, "invalid request", '"jsonrpc" must be "2.0"');
    }
    const version = requestVersion(req.params);
    if (version !== "") {
      const reply = checkModernMeta(req, version);
      if (reply) return reply;
    }
    // A request that declares a stateless revision gets that revision's result
    // shape; a request that declares a handshake-based revision in _meta, or
    // none, gets the legacy shape.
    const modern = isModernVersion(version);

    switch (req.method) {
      case MethodDiscover:
        if (version === "") {
          return errorReply(req.id, ErrCodeInvalidParams, "invalid params", `_meta.${metaProtocolVersion} is required`);
        }
        return this.#handleDiscover(req);
      case MethodToolsList:
        return this.#handleToolsList(req, modern);
      case MethodToolsCall:
        return this.#handleToolsCall(req, modern, signal);
      case MethodInitialize:
        if (!modern) return this.#handleInitialize(req);
        break;
      case MethodPing:
        if (!modern) return successReply(req.id ?? null, {});
        break;
    }
    return errorReply(req.id ?? null, ErrCodeMethodNotFound, "method not found", req.method);
  }

  /** The `_meta` of a complete stateless-revision result. */
  #resultMeta(): Record<string, JSONValue> {
    return { [metaServerInfo]: this.#info as unknown as JSONValue };
  }

  #handleDiscover(req: RpcMessage): RpcMessage {
    const out: DiscoverResult = {
      resultType: resultComplete,
      _meta: this.#resultMeta(),
      supportedVersions: [...supportedProtocolVersions],
      capabilities: { tools: {} },
      ttlMs: 0,
      cacheScope: "public",
    };
    if (this.instructions) out.instructions = this.instructions;
    return successReply(req.id ?? null, out);
  }

  #handleInitialize(req: RpcMessage): RpcMessage {
    // Echo the client's requested protocol version only when it is a
    // handshake-based revision we serve; otherwise answer with the newest one,
    // which the client may accept or reject.
    const params = isObject(req.params) ? req.params : {};
    const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
    const out: InitializeResult = {
      protocolVersion: isLegacyVersion(requested) ? requested : LegacyProtocolVersion,
      capabilities: { tools: {} },
      serverInfo: this.#info,
    };
    if (this.instructions) out.instructions = this.instructions;
    return successReply(req.id ?? null, out);
  }

  /** The MCP descriptions of the registry's tools. */
  #toolDefs(): ToolDef[] {
    return this.#reg.tools().map((t) => {
      const def: ToolDef = { name: t.name(), inputSchema: t.schema() };
      const description = t.description();
      if (description) def.description = description;
      this.describeTool?.(t, def);
      return def;
    });
  }

  #handleToolsList(req: RpcMessage, modern: boolean): RpcMessage {
    const params = paramsObject(req.params);
    if (!params) return errorReply(req.id ?? null, ErrCodeInvalidParams, "invalid params", "params must be an object");
    if (params.cursor !== undefined && params.cursor !== null && params.cursor !== "") {
      // The whole list goes out in one page, so no cursor is ever valid.
      return errorReply(req.id ?? null, ErrCodeInvalidParams, "invalid params", "unknown cursor");
    }
    const out: ToolsListResult = { tools: this.#toolDefs() };
    if (modern) {
      out.resultType = resultComplete;
      out._meta = this.#resultMeta();
      out.ttlMs = Math.max(0, Math.floor(this.toolsTtlMs));
      out.cacheScope = "public";
    }
    return successReply(req.id ?? null, out);
  }

  async #handleToolsCall(req: RpcMessage, modern: boolean, signal: AbortSignal): Promise<RpcMessage> {
    const params = paramsObject(req.params);
    if (!params) return errorReply(req.id ?? null, ErrCodeInvalidParams, "invalid params", "params must be an object");
    const name = typeof params.name === "string" ? params.name : "";
    const t = this.#reg.get(name);
    if (!t) {
      return errorReply(req.id ?? null, ErrCodeInvalidParams, `Unknown tool: ${name}`);
    }
    let structured = false;
    if (this.describeTool) {
      const def: ToolDef = { name: t.name(), inputSchema: {} };
      this.describeTool(t, def);
      structured = def.outputSchema !== undefined && def.outputSchema !== null;
    }
    const res: ToolsCallResult = { content: [] };
    if (modern) {
      res.resultType = resultComplete;
      res._meta = this.#resultMeta();
    }
    const ctx: RunContext = { signal };
    let out: JSONValue;
    try {
      out = await t.executeJSON((params.arguments ?? null) as JSONValue, ctx);
    } catch (err) {
      // Tool failures, invalid arguments included, are results with isError
      // set, so the model sees them and can correct itself.
      const text = err instanceof Error ? err.message : String(err);
      const content: ContentPart[] = [{ type: "text", text }];
      res.content = content;
      res.isError = true;
      return successReply(req.id ?? null, res);
    }
    const text = out === undefined ? "null" : JSON.stringify(out);
    res.content = [{ type: "text", text }];
    if (structured && out !== undefined) res.structuredContent = out;
    return successReply(req.id ?? null, res);
  }
}

/**
 * The A2A HTTP surface as a Bun.serve-compatible fetch handler.
 *
 * Routes:
 *   - GET  /.well-known/agent-card.json  → the Agent Card (also at the
 *     pre-1.0 path /.well-known/agent.json)
 *   - POST <any other path>              → JSON-RPC
 *
 * Tasks live in an in-memory store keyed by id. The turns of one task are
 * serialized through a per-entry promise chain, while the handler itself runs
 * on a detached copy of the task — so GetTask and ListTasks keep answering,
 * and see each change published through {@link setStatus},
 * {@link addArtifact} and {@link appendArtifact}. The single-threaded event
 * loop keeps each synchronous section atomic.
 */

import { createHash } from "node:crypto";
import type { RunContext } from "@galdor/core";
import { fromLegacyMessage, toLegacyTask } from "./legacy.ts";
import { type CallSpan, handlerContext, startServerSpan, type Tracer } from "./tracing.ts";
import {
  AGENT_CARD_PATH,
  type AgentCapabilities,
  type AgentCard,
  type AgentSkill,
  agentText,
  appendMessage,
  BAD_REQUEST_TYPE,
  BINDING_JSONRPC,
  cardInterface,
  ERR_EXTENDED_AGENT_CARD_NOT_CONFIGURED,
  ERR_EXTENSION_SUPPORT_REQUIRED,
  ERR_INTERNAL_ERROR,
  ERR_INVALID_PARAMS,
  ERR_INVALID_REQUEST,
  ERR_INVALID_TASK_STATE,
  ERR_METHOD_NOT_FOUND,
  ERR_PARSE_ERROR,
  ERR_PUSH_NOTIFICATION_NOT_SUPPORTED,
  ERR_TASK_NOT_CANCELABLE,
  ERR_TASK_NOT_FOUND,
  ERR_UNSUPPORTED_OPERATION,
  ERR_VERSION_NOT_SUPPORTED,
  ERROR_DOMAIN,
  ERROR_INFO_TYPE,
  ERROR_REASONS,
  HEADER_EXTENSIONS,
  HEADER_VERSION,
  isInterruptedState,
  isObject,
  isTerminalState,
  KNOWN_STATES,
  LEGACY_AGENT_CARD_PATH,
  METHOD_CANCEL_TASK,
  METHOD_CREATE_PUSH_CONFIG,
  METHOD_DELETE_PUSH_CONFIG,
  METHOD_GET_EXTENDED_AGENT_CARD,
  METHOD_GET_PUSH_CONFIG,
  METHOD_GET_TASK,
  METHOD_LIST_PUSH_CONFIGS,
  METHOD_LIST_TASKS,
  METHOD_SEND_MESSAGE,
  METHOD_SEND_STREAMING_MESSAGE,
  METHOD_SUBSCRIBE_TO_TASK,
  METHOD_TASKS_GET,
  METHOD_TASKS_SEND,
  type Message,
  normalizeState,
  PROTOCOL_VERSION,
  Role,
  type RPCErrorObject,
  type RPCId,
  type RPCResponse,
  readMessage,
  type SendMessageConfiguration,
  type StreamResponse,
  sameVersion,
  type Task,
  TaskState,
  taskEmitters,
  wireStreamResponse,
  wireTask,
} from "./types.ts";

/**
 * Processes one turn of a task. The handler receives the task in its current
 * state, with the client's message already appended to `history`, and changes
 * it in place: it adds artifacts, appends agent messages, and sets the status.
 *
 * {@link setStatus}, {@link addArtifact} and {@link appendArtifact} also send
 * each change to the clients streaming the task. A handler may instead assign
 * `status` and `artifacts` directly; the changes are then sent when it returns.
 *
 * A handler that returns without setting a final state (completed, failed,
 * canceled, rejected) or an interrupted state (input required, auth required)
 * completes the task. Throwing fails the task with the error's message as the
 * status message. The signal aborts when a client cancels the task or the
 * server closes.
 */
export interface Handler {
  /**
   * @param task - The task to advance; mutate it in place.
   * @param signal - Aborts when the task is canceled or the server closes.
   * @param ctx - The run's context: the same signal and, on a server with a
   * tracer, the server span under `OTEL_CONTEXT_KEY`. Pass it to the agent so
   * its spans join the caller's trace.
   */
  handle(task: Task, signal?: AbortSignal, ctx?: RunContext): Promise<void>;
}

/** Plain-function form of a {@link Handler}. */
export type HandlerFn = (task: Task, signal?: AbortSignal, ctx?: RunContext) => Promise<void>;

/**
 * Adapts a plain function into a {@link Handler}.
 *
 * @param fn - The task-handling function.
 * @returns A {@link Handler} that delegates to `fn`.
 */
export function handlerFunc(fn: HandlerFn): Handler {
  return { handle: fn };
}

// Inbound-request and store limits. The server accepts unauthenticated input,
// so every growth vector is bounded.
const MAX_REQUEST_BYTES = 4 << 20; // 4 MiB
const MAX_TASK_ID_LEN = 512;
const DEFAULT_MAX_TASKS = 4096;
/** How many events a stream may fall behind before the server ends it. */
const SUBSCRIBER_BUFFER = 256;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;

/** One open stream of a task's events. */
interface Subscriber {
  controller: ReadableStreamDefaultController<Uint8Array>;
  /** The JSON-RPC id the stream's frames answer, as JSON. */
  idJSON: string;
  /** Ends the stream when the running turn ends, as a SendStreamingMessage stream does. */
  untilIdle: boolean;
  closed: boolean;
  onClose?: () => void;
}

interface TaskEntry {
  task: Task;
  updated: number;
  /** Promise chain that serializes the turns of this task. */
  lock: Promise<void>;
  canceled: boolean;
  /** Aborts the running handler. */
  abort: AbortController | undefined;
  subs: Set<Subscriber>;
}

/** An error answer before it is shaped for the wire. */
class Failure {
  constructor(
    readonly code: number,
    readonly message: string,
    /** The offending parameter, for {@link ERR_INVALID_PARAMS}. */
    readonly field = "",
    readonly md: Record<string, string> = {},
  ) {}

  /** Shapes the failure as an A2A 1.0 error. */
  reply(id: RPCId): RPCResponse {
    const e: RPCErrorObject = { code: this.code, message: this.message };
    let detail: Record<string, unknown> | undefined;
    const reason = ERROR_REASONS[this.code];
    if (this.code === ERR_INVALID_PARAMS && this.field !== "") {
      detail = { "@type": BAD_REQUEST_TYPE, fieldViolations: [{ field: this.field, description: this.md.description ?? "" }] };
    } else if (reason !== undefined) {
      detail = { "@type": ERROR_INFO_TYPE, reason, domain: ERROR_DOMAIN };
      if (Object.keys(this.md).length > 0) detail.metadata = this.md;
    }
    if (detail !== undefined) e.data = [detail];
    return errorReply(id, e);
  }

  /** Shapes the failure as a pre-1.0 error. */
  legacyReply(id: RPCId): RPCResponse {
    const code = this.code === ERR_UNSUPPORTED_OPERATION ? ERR_INVALID_TASK_STATE : this.code;
    const e: RPCErrorObject = { code, message: this.md.description ? `${this.message}: ${this.md.description}` : this.message };
    if (this.md.taskId) e.data = { detail: this.md.taskId };
    return errorReply(id, e);
  }
}

function fail(code: number, message: string, md: Record<string, string> = {}): Failure {
  return new Failure(code, message, "", md);
}

function invalid(field: string, description: string): Failure {
  return new Failure(ERR_INVALID_PARAMS, "Invalid parameters", field, { description });
}

function notFound(id: string): Failure {
  return fail(ERR_TASK_NOT_FOUND, "Task not found", { taskId: id });
}

/** One incoming message. */
interface SendArgs {
  msg: Message;
  metadata: Record<string, unknown> | undefined;
  cfg: SendMessageConfiguration | undefined;
  /** tasks/send: the client names the task, creating it when absent, and may change its context. */
  legacy: boolean;
  legacyID: string;
}

/** A turn that has started: the detached copy the handler runs on. */
interface Started {
  wc: Task;
  ctrl: AbortController;
  sub: Subscriber | undefined;
  stream: ReadableStream<Uint8Array> | undefined;
}

/** What a request handler answers: a JSON-RPC reply or an event stream. */
type Answer = { reply: RPCResponse } | { stream: ReadableStream<Uint8Array> };

/**
 * Exposes an agent over A2A's JSON-RPC binding.
 *
 * Prefer {@link newServer} for construction. Wire {@link Server.fetch} into
 * Bun.serve, or call {@link listen}, to start listening.
 *
 * @example
 * const server = newServer(card, async (task) => {
 *   addArtifact(task, { name: "answer", parts: [textPart("hi")] });
 *   setStatus(task, TaskState.Completed);
 * });
 * Bun.serve({ port: 8080, fetch: server.fetch });
 */
export class Server {
  /**
   * The card the server publishes, with defaults filled in: a JSON-RPC
   * interface derived from the deprecated `url` when `supportedInterfaces` is
   * empty, `text/plain` input and output modes when none are given, empty
   * lists for the required fields, and `pushNotifications` off.
   */
  readonly card: AgentCard;
  /**
   * Returned by GetExtendedAgentCard when the card declares
   * `capabilities.extendedAgentCard`. Authenticate that request in front of
   * the server: it returns the card to any caller.
   */
  extendedCard?: AgentCard;
  /**
   * When set, runs each JSON-RPC request in a server span that continues the
   * trace named by the request's W3C `traceparent` header, as a client with a
   * tracer sends it. The handler's context carries the span, so the spans the
   * agent starts join the caller's trace. Set it before the server takes
   * requests.
   */
  tracer?: Tracer;
  /** Maximum number of tasks retained in the in-memory store. */
  maxTasks = DEFAULT_MAX_TASKS;

  private readonly handler: Handler;
  private readonly cardJSON: string;
  private readonly cardETag: string;
  private readonly tasks = new Map<string, TaskEntry>();
  private readonly running = new Set<Promise<void>>();
  private closed = false;

  /**
   * @param card - The Agent Card to advertise.
   * @param handler - The handler that runs every message. Without one, every
   * task completes.
   */
  constructor(card: AgentCard, handler?: Handler) {
    this.card = normalizeCard(card);
    this.handler =
      handler ??
      handlerFunc(async (t) => {
        t.status.state = TaskState.Completed;
      });
    this.cardJSON = JSON.stringify(this.card);
    this.cardETag = `"${createHash("sha256").update(this.cardJSON).digest("hex").slice(0, 32)}"`;
  }

  /**
   * Aborts running handlers, ends open streams and waits for the handlers to
   * return. Requests that would start work fail afterwards.
   */
  async close(): Promise<void> {
    this.closed = true;
    for (const e of this.tasks.values()) {
      e.abort?.abort(new Error("a2a: server closed"));
      closeSubs(e, false);
    }
    while (this.running.size > 0) {
      await Promise.allSettled([...this.running]);
    }
  }

  /**
   * Bun.serve-compatible request handler, pre-bound so it can be passed by
   * reference. Routes GETs of the card paths to the Agent Card, POSTs to the
   * JSON-RPC dispatcher, and rejects other methods with HTTP 405. Under
   * Bun.serve, event streams are exempted from the server's idle timeout.
   *
   * @param req - The incoming HTTP request.
   * @param bunServer - The Bun server, which Bun.serve passes; optional.
   * @returns The HTTP response.
   */
  fetch = async (req: Request, bunServer?: unknown): Promise<Response> => {
    const url = new URL(req.url);
    if (req.method === "GET" && (url.pathname === AGENT_CARD_PATH || url.pathname === LEGACY_AGENT_CARD_PATH)) {
      return this.serveAgentCard(req);
    }
    if (req.method !== "POST") {
      return new Response("method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
    }
    const res = await this.serveJSONRPC(req, url);
    if (res.headers.get("content-type") === "text/event-stream") {
      const timeout = (bunServer as { timeout?: (r: Request, seconds: number) => void } | undefined)?.timeout;
      if (typeof timeout === "function") timeout.call(bunServer, req, 0);
    }
    return res;
  };

  private serveAgentCard(req: Request): Response {
    const headers: Record<string, string> = { "Cache-Control": "public, max-age=300", ETag: this.cardETag };
    if (req.headers.get("if-none-match") === this.cardETag) {
      return new Response(null, { status: 304, headers });
    }
    return new Response(this.cardJSON, { status: 200, headers: { ...headers, "Content-Type": "application/json" } });
  }

  private async serveJSONRPC(req: Request, url: URL): Promise<Response> {
    // Bound the body: an unauthenticated peer must not drive unbounded
    // allocation with a giant POST. Reject early on a declared Content-Length
    // over the cap, and otherwise count bytes as the body streams in so an
    // unsized body is also rejected once it crosses the cap.
    const declared = req.headers.get("content-length");
    if (declared !== null) {
      const n = Number(declared);
      if (Number.isFinite(n) && n > MAX_REQUEST_BYTES) {
        return jsonResponse(errorReply(null, { code: ERR_PARSE_ERROR, message: "Invalid JSON payload" }));
      }
    }
    const body = await readRequestCapped(req, MAX_REQUEST_BYTES);
    let msg: unknown;
    try {
      if (body === null) throw new Error("request body too large");
      msg = JSON.parse(body);
      if (!isObject(msg)) throw new Error("not an object");
    } catch {
      return jsonResponse(errorReply(null, { code: ERR_PARSE_ERROR, message: "Invalid JSON payload" }));
    }
    const id = (msg.id ?? null) as RPCId;
    const method = typeof msg.method === "string" ? msg.method : "";
    if (msg.jsonrpc !== "2.0" || method === "") {
      return jsonResponse(errorReply(id, { code: ERR_INVALID_REQUEST, message: "Request payload validation error" }));
    }
    const { span, otel } = startServerSpan(this.tracer, req, method);
    let answer: Answer;
    try {
      answer = await this.dispatch(req, url, id, method, msg.params, otel, span);
    } catch (err) {
      span.end();
      throw err;
    }
    if ("reply" in answer) {
      span.end();
      return jsonResponse(answer.reply);
    }
    return new Response(answer.stream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
    });
  }

  private async dispatch(
    req: Request,
    url: URL,
    id: RPCId,
    method: string,
    params: unknown,
    otel: unknown,
    span: CallSpan,
  ): Promise<Answer> {
    const ctxOtel = otel as Parameters<typeof handlerContext>[1];
    switch (method) {
      case METHOD_TASKS_SEND:
        return { reply: await this.legacySend(req, id, params, ctxOtel) };
      case METHOD_TASKS_GET:
        return { reply: this.legacyGet(id, params) };
    }
    const f = this.checkServiceParams(req, url);
    if (f !== undefined) return { reply: f.reply(id) };
    switch (method) {
      case METHOD_SEND_MESSAGE:
        return { reply: await this.handleSendMessage(req, id, params, ctxOtel) };
      case METHOD_SEND_STREAMING_MESSAGE:
        return this.handleSendStreamingMessage(id, params, ctxOtel, span);
      case METHOD_SUBSCRIBE_TO_TASK:
        return this.handleSubscribeToTask(id, params, span);
      case METHOD_GET_TASK:
        return { reply: this.handleGetTask(id, params) };
      case METHOD_LIST_TASKS:
        return { reply: this.handleListTasks(id, params) };
      case METHOD_CANCEL_TASK:
        return { reply: this.handleCancelTask(id, params) };
      case METHOD_CREATE_PUSH_CONFIG:
      case METHOD_GET_PUSH_CONFIG:
      case METHOD_LIST_PUSH_CONFIGS:
      case METHOD_DELETE_PUSH_CONFIG:
        return { reply: fail(ERR_PUSH_NOTIFICATION_NOT_SUPPORTED, "Push notifications are not supported").reply(id) };
      case METHOD_GET_EXTENDED_AGENT_CARD:
        return { reply: this.handleGetExtendedAgentCard(id) };
      default:
        return { reply: errorReply(id, { code: ERR_METHOD_NOT_FOUND, message: "Method not found" }) };
    }
  }

  /** Validates the A2A-Version and A2A-Extensions service parameters. */
  private checkServiceParams(req: Request, url: URL): Failure | undefined {
    const v = req.headers.get(HEADER_VERSION) || url.searchParams.get(HEADER_VERSION) || "0.3";
    if (!sameVersion(v, PROTOCOL_VERSION)) {
      return fail(ERR_VERSION_NOT_SUPPORTED, `A2A version ${v} is not supported`, {
        requestedVersion: v,
        supportedVersions: PROTOCOL_VERSION,
      });
    }
    const declared = new Set((req.headers.get(HEADER_EXTENSIONS) ?? "").split(",").map((u) => u.trim()));
    const missing = (this.card.capabilities.extensions ?? [])
      .filter((ext) => ext.required && !declared.has(ext.uri ?? ""))
      .map((ext) => ext.uri ?? "");
    if (missing.length > 0) {
      return fail(ERR_EXTENSION_SUPPORT_REQUIRED, "Required extensions were not declared", { extensions: missing.join(",") });
    }
    return undefined;
  }

  /** Validates a message and finds or creates its task. */
  private begin(a: SendArgs): { entry: TaskEntry; created: boolean } | Failure {
    const m = a.msg;
    if (m.parts.length === 0) return invalid("message.parts", "At least one part is required");
    if (!a.legacy) {
      if (!m.messageId) return invalid("message.messageId", "A message id is required");
      if (m.role !== Role.User) return invalid("message.role", "A client message must have role ROLE_USER");
    }
    if ((m.taskId ?? "").length > MAX_TASK_ID_LEN || a.legacyID.length > MAX_TASK_ID_LEN) {
      return invalid("message.taskId", "The task id is too long");
    }
    if ((m.contextId ?? "").length > MAX_TASK_ID_LEN) return invalid("message.contextId", "The context id is too long");
    let id = a.legacy ? a.legacyID : (m.taskId ?? "");
    if (this.closed) return fail(ERR_INTERNAL_ERROR, "Server is closed");
    const existing = id !== "" ? this.tasks.get(id) : undefined;
    if (existing !== undefined) return { entry: existing, created: false };
    if (id !== "" && !a.legacy) return notFound(id);
    if (this.tasks.size >= this.maxTasks && !this.evictOne()) return fail(ERR_INTERNAL_ERROR, "Task store is full");
    if (id === "") id = crypto.randomUUID();
    const now = new Date().toISOString();
    const task: Task = {
      id,
      contextId: m.contextId || crypto.randomUUID(),
      status: { state: TaskState.Submitted, timestamp: now },
      ...(a.metadata !== undefined ? { metadata: { ...a.metadata } } : {}),
    };
    const entry: TaskEntry = { task, updated: Date.now(), lock: Promise.resolve(), canceled: false, abort: undefined, subs: new Set() };
    this.tasks.set(id, entry);
    return { entry, created: true };
  }

  /**
   * Records the message on the task, marks it working, and returns the
   * detached copy the handler runs on. The caller holds the entry's lock.
   */
  private start(
    e: TaskEntry,
    a: SendArgs,
    created: boolean,
    base: AbortSignal | undefined,
    subscribeID: RPCId | undefined,
  ): Started | Failure {
    if (this.closed) return fail(ERR_INTERNAL_ERROR, "Server is closed");
    const t = e.task;
    if (isTerminalState(t.status.state)) {
      return fail(ERR_UNSUPPORTED_OPERATION, "Task is in a terminal state and accepts no further messages", {
        taskId: t.id,
        state: t.status.state,
      });
    }
    if (a.msg.contextId && a.msg.contextId !== t.contextId) {
      if (!a.legacy) return invalid("message.contextId", "The context id does not match the task's");
      t.contextId = a.msg.contextId;
    }
    appendMessage(t, { ...a.msg, taskId: t.id, contextId: t.contextId });
    if (!created && a.metadata !== undefined && Object.keys(a.metadata).length > 0) {
      t.metadata = { ...(t.metadata ?? {}), ...a.metadata };
    }
    t.status = { state: TaskState.Working, timestamp: new Date().toISOString() };
    e.updated = Date.now();
    broadcast(e, { statusUpdate: { taskId: t.id, contextId: t.contextId, status: t.status } });

    let sub: Subscriber | undefined;
    let stream: ReadableStream<Uint8Array> | undefined;
    if (subscribeID !== undefined) [sub, stream] = subscribe(e, true, subscribeID);
    const wc = snapshot(t);
    const ctrl = new AbortController();
    if (base !== undefined) {
      if (base.aborted) ctrl.abort(base.reason);
      else base.addEventListener("abort", () => ctrl.abort(base.reason), { once: true });
    }
    e.abort = ctrl;
    return { wc, ctrl, sub, stream };
  }

  /** Runs the handler on the detached copy and commits the result. The caller holds the entry's lock. */
  private async run(e: TaskEntry, wc: Task, ctrl: AbortController, otel: Parameters<typeof handlerContext>[1]): Promise<void> {
    let sentState = wc.status.state;
    let sentMsg = wc.status.message;
    let sentTS = wc.status.timestamp;
    const sentArtifacts = new Set((wc.artifacts ?? []).map((a) => a.artifactId));
    taskEmitters.set(wc, (ev) => {
      if (ev.statusUpdate !== undefined) {
        sentState = wc.status.state;
        sentMsg = wc.status.message;
        sentTS = wc.status.timestamp;
      }
      if (ev.artifactUpdate !== undefined) sentArtifacts.add(ev.artifactUpdate.artifact.artifactId);
      if (e.canceled) return;
      e.task = snapshot(wc);
      e.updated = Date.now();
      broadcast(e, ev);
    });

    let err: unknown;
    let threw = false;
    try {
      await this.handler.handle(wc, ctrl.signal, handlerContext(ctrl.signal, otel));
    } catch (x) {
      threw = true;
      err = x;
    } finally {
      taskEmitters.delete(wc);
    }
    const now = new Date().toISOString();
    if (wc.status === undefined || wc.status === null) wc.status = { state: TaskState.Working };
    wc.status.state = normalizeState(wc.status.state);
    if (threw) {
      const text = err instanceof Error ? err.message : String(err);
      const msg = agentText(text);
      msg.taskId = wc.id;
      msg.contextId = wc.contextId;
      wc.status = { state: TaskState.Failed, message: msg, timestamp: now };
    } else if (!isTerminalState(wc.status.state) && !isInterruptedState(wc.status.state)) {
      wc.status.state = TaskState.Completed;
    }
    const changed = wc.status.state !== sentState || wc.status.message !== sentMsg;
    if (changed && wc.status.timestamp === sentTS) wc.status.timestamp = now;
    const events: StreamResponse[] = [];
    for (const a of wc.artifacts ?? []) {
      if (!a.artifactId) a.artifactId = crypto.randomUUID();
      if (!sentArtifacts.has(a.artifactId)) {
        events.push({ artifactUpdate: { taskId: wc.id, contextId: wc.contextId, artifact: a, lastChunk: true } });
      }
    }
    if (changed || wc.status.timestamp !== sentTS) {
      events.push({ statusUpdate: { taskId: wc.id, contextId: wc.contextId, status: wc.status } });
    }
    let snap: Task;
    try {
      snap = snapshot(wc);
    } catch (x) {
      // The handler left a value in the task that cannot be copied.
      const msg = agentText(`a2a: handler result: ${x instanceof Error ? x.message : String(x)}`);
      msg.taskId = wc.id;
      msg.contextId = wc.contextId;
      const status = { state: TaskState.Failed, message: msg, timestamp: now };
      snap = {
        id: wc.id,
        contextId: wc.contextId,
        status,
        sessionId: wc.contextId,
        ...(e.task.history !== undefined ? { history: e.task.history } : {}),
      };
      events.length = 0;
      events.push({ statusUpdate: { taskId: wc.id, contextId: wc.contextId, status } });
    }

    e.abort = undefined;
    // Release what the handler may still hold on to, as the end of its turn.
    ctrl.abort(new Error("a2a: turn ended"));
    if (e.canceled) return;
    e.task = snap;
    e.updated = Date.now();
    for (const ev of events) broadcast(e, ev);
    closeSubs(e, !isTerminalState(snap.status.state));
  }

  /** Tracks a running turn so {@link Server.close} can wait for it. */
  private track(p: Promise<void>): Promise<void> {
    const tracked = p.finally(() => {
      this.running.delete(tracked);
    });
    this.running.add(tracked);
    return tracked;
  }

  /** Runs one message to the end of its turn, or, with returnImmediately, until it starts, and returns the task. */
  private async send(a: SendArgs, reqSignal: AbortSignal, otel: Parameters<typeof handlerContext>[1]): Promise<Task | Failure> {
    const b = this.begin(a);
    if (b instanceof Failure) return b;
    const e = b.entry;
    const release = await acquire(e);
    const immediate = a.cfg?.returnImmediately === true;
    const st = this.start(e, a, b.created, immediate ? undefined : reqSignal, undefined);
    if (st instanceof Failure) {
      release();
      return st;
    }
    const turn = this.track(this.run(e, st.wc, st.ctrl, otel).finally(release));
    if (immediate) {
      return snapshot(e.task);
    }
    await turn;
    return snapshot(e.task);
  }

  private async handleSendMessage(
    req: Request,
    id: RPCId,
    params: unknown,
    otel: Parameters<typeof handlerContext>[1],
  ): Promise<RPCResponse> {
    const p = decodeSendParams(params);
    if (p instanceof Failure) return p.reply(id);
    const t = await this.send(
      { msg: p.message, metadata: p.metadata, cfg: p.configuration, legacy: false, legacyID: "" },
      req.signal,
      otel,
    );
    if (t instanceof Failure) return t.reply(id);
    trimHistory(t, p.configuration?.historyLength);
    return successReply(id, { task: wireTask(t) });
  }

  private async handleSendStreamingMessage(
    id: RPCId,
    params: unknown,
    otel: Parameters<typeof handlerContext>[1],
    span: CallSpan,
  ): Promise<Answer> {
    if (this.card.capabilities.streaming !== true) {
      return { reply: fail(ERR_UNSUPPORTED_OPERATION, "Streaming is not supported").reply(id) };
    }
    const p = decodeSendParams(params);
    if (p instanceof Failure) return { reply: p.reply(id) };
    const a: SendArgs = { msg: p.message, metadata: p.metadata, cfg: p.configuration, legacy: false, legacyID: "" };
    const b = this.begin(a);
    if (b instanceof Failure) return { reply: b.reply(id) };
    const e = b.entry;
    const release = await acquire(e);
    // The task outlives the stream: a client that disconnects does not
    // cancel it.
    const st = this.start(e, a, b.created, undefined, id);
    if (st instanceof Failure) {
      release();
      return { reply: st.reply(id) };
    }
    const sub = st.sub as Subscriber;
    sub.onClose = () => span.end();
    if (sub.closed) span.end();
    void this.track(this.run(e, st.wc, st.ctrl, otel).finally(release));
    return { stream: st.stream as ReadableStream<Uint8Array> };
  }

  private handleSubscribeToTask(id: RPCId, params: unknown, span: CallSpan): Answer {
    if (this.card.capabilities.streaming !== true) {
      return { reply: fail(ERR_UNSUPPORTED_OPERATION, "Streaming is not supported").reply(id) };
    }
    if (!isObject(params)) return { reply: invalid("params", "params must be an object").reply(id) };
    const tid = typeof params.id === "string" ? params.id : "";
    if (tid === "") return { reply: invalid("id", "A task id is required").reply(id) };
    const e = this.lookup(tid);
    if (e instanceof Failure) return { reply: e.reply(id) };
    const st = e.task.status.state;
    if (isTerminalState(st)) {
      return { reply: fail(ERR_UNSUPPORTED_OPERATION, "Task is in a terminal state", { taskId: tid, state: st }).reply(id) };
    }
    const [sub, stream] = subscribe(e, false, id);
    sub.onClose = () => span.end();
    return { stream };
  }

  private lookup(id: string): TaskEntry | Failure {
    if (this.closed) return fail(ERR_INTERNAL_ERROR, "Server is closed");
    return this.tasks.get(id) ?? notFound(id);
  }

  private handleGetTask(id: RPCId, params: unknown): RPCResponse {
    if (!isObject(params)) return invalid("params", "params must be an object").reply(id);
    const tid = typeof params.id === "string" ? params.id : "";
    if (tid === "") return invalid("id", "A task id is required").reply(id);
    const hl = optInt(params.historyLength);
    if (hl === null) return invalid("params", "historyLength must be an integer").reply(id);
    if (hl !== undefined && hl < 0) return invalid("historyLength", "Must not be negative").reply(id);
    const e = this.lookup(tid);
    if (e instanceof Failure) return e.reply(id);
    const t = snapshot(e.task);
    trimHistory(t, hl);
    return successReply(id, wireTask(t));
  }

  private handleCancelTask(id: RPCId, params: unknown): RPCResponse {
    if (!isObject(params)) return invalid("params", "params must be an object").reply(id);
    const tid = typeof params.id === "string" ? params.id : "";
    if (tid === "") return invalid("id", "A task id is required").reply(id);
    const e = this.lookup(tid);
    if (e instanceof Failure) return e.reply(id);
    const t = e.task;
    if (isTerminalState(t.status.state)) {
      return fail(ERR_TASK_NOT_CANCELABLE, "Task is in a terminal state and cannot be canceled", {
        taskId: t.id,
        state: t.status.state,
      }).reply(id);
    }
    e.canceled = true;
    t.status = { state: TaskState.Canceled, timestamp: new Date().toISOString() };
    e.updated = Date.now();
    e.abort?.abort(new Error("a2a: task canceled"));
    broadcast(e, { statusUpdate: { taskId: t.id, contextId: t.contextId, status: t.status } });
    closeSubs(e, false);
    return successReply(id, wireTask(snapshot(t)));
  }

  private handleListTasks(id: RPCId, params: unknown): RPCResponse {
    const p = params === undefined || params === null ? {} : params;
    if (!isObject(p)) return invalid("params", "params must be an object").reply(id);
    const pageSize = optInt(p.pageSize);
    if (pageSize === null) return invalid("params", "pageSize must be an integer").reply(id);
    let size = DEFAULT_PAGE_SIZE;
    if (pageSize !== undefined) {
      if (pageSize < 1 || pageSize > MAX_PAGE_SIZE) return invalid("pageSize", "Must be between 1 and 100").reply(id);
      size = pageSize;
    }
    const status = typeof p.status === "string" ? p.status : "";
    if (status !== "" && !KNOWN_STATES.has(status)) return invalid("status", "Unknown task state").reply(id);
    const hl = optInt(p.historyLength);
    if (hl === null) return invalid("params", "historyLength must be an integer").reply(id);
    if (hl !== undefined && hl < 0) return invalid("historyLength", "Must not be negative").reply(id);
    let after: { ts: number; id: string } | undefined;
    if (typeof p.pageToken === "string" && p.pageToken !== "") {
      after = decodeCursor(p.pageToken);
      if (after === undefined) return invalid("pageToken", "Invalid page token").reply(id);
    }
    let since: number | undefined;
    if (p.statusTimestampAfter !== undefined && p.statusTimestampAfter !== null) {
      since = typeof p.statusTimestampAfter === "string" ? Date.parse(p.statusTimestampAfter) : Number.NaN;
      if (Number.isNaN(since)) return invalid("params", "statusTimestampAfter must be an RFC 3339 timestamp").reply(id);
    }
    const contextId = typeof p.contextId === "string" ? p.contextId : "";

    const matched: Array<{ t: Task; ts: number }> = [];
    for (const e of this.tasks.values()) {
      const t = e.task;
      const ts = Date.parse(t.status.timestamp ?? "") || 0;
      if (contextId !== "" && t.contextId !== contextId) continue;
      if (status !== "" && normalizeState(t.status.state) !== status) continue;
      if (since !== undefined && !(ts > since)) continue;
      matched.push({ t, ts });
    }
    // Newest first, then by id.
    matched.sort((a, b) => (a.ts !== b.ts ? b.ts - a.ts : a.t.id < b.t.id ? -1 : a.t.id > b.t.id ? 1 : 0));
    let from = 0;
    if (after !== undefined) {
      const c = after;
      from = matched.findIndex((m) => m.ts < c.ts || (m.ts === c.ts && m.t.id > c.id));
      if (from < 0) from = matched.length;
    }
    const to = Math.min(from + size, matched.length);
    const page = matched.slice(from, to);
    let next = "";
    const last = page[page.length - 1];
    if (to < matched.length && to > from && last !== undefined) next = encodeCursor(last.ts, last.t.id);
    const tasks = page.map(({ t }) => {
      const s = snapshot(t);
      if (p.includeArtifacts !== true) delete s.artifacts;
      trimHistory(s, hl);
      return wireTask(s);
    });
    return successReply(id, { tasks, nextPageToken: next, pageSize: size, totalSize: matched.length });
  }

  private handleGetExtendedAgentCard(id: RPCId): RPCResponse {
    if (this.card.capabilities.extendedAgentCard !== true) {
      return fail(ERR_UNSUPPORTED_OPERATION, "The agent has no extended agent card").reply(id);
    }
    if (this.extendedCard === undefined) {
      return fail(ERR_EXTENDED_AGENT_CARD_NOT_CONFIGURED, "The extended agent card is not configured").reply(id);
    }
    return successReply(id, normalizeCard(this.extendedCard));
  }

  private async legacySend(req: Request, id: RPCId, params: unknown, otel: Parameters<typeof handlerContext>[1]): Promise<RPCResponse> {
    if (!isObject(params)) return errorReply(id, { code: ERR_INVALID_PARAMS, message: "decode params: params must be an object" });
    let m: Message;
    try {
      m = fromLegacyMessage(params.message);
    } catch (err) {
      return errorReply(id, { code: ERR_INVALID_PARAMS, message: `message: ${(err as Error).message}` });
    }
    m.messageId = crypto.randomUUID();
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    if (sessionId !== "") m.contextId = sessionId;
    const metadata = isObject(params.metadata) ? params.metadata : undefined;
    const legacyID = typeof params.id === "string" ? params.id : "";
    const t = await this.send({ msg: m, metadata, cfg: undefined, legacy: true, legacyID }, req.signal, otel);
    if (t instanceof Failure) return t.legacyReply(id);
    return successReply(id, toLegacyTask(t));
  }

  private legacyGet(id: RPCId, params: unknown): RPCResponse {
    if (!isObject(params)) return errorReply(id, { code: ERR_INVALID_PARAMS, message: "decode params: params must be an object" });
    const tid = typeof params.id === "string" ? params.id : "";
    if (tid === "") return errorReply(id, { code: ERR_INVALID_PARAMS, message: "id is required" });
    const e = this.lookup(tid);
    if (e instanceof Failure) return e.legacyReply(id);
    const t = snapshot(e.task);
    const hl = typeof params.historyLength === "number" ? params.historyLength : 0;
    if (hl > 0) trimHistory(t, hl);
    return successReply(id, toLegacyTask(t));
  }

  /** Removes the finished task updated longest ago; `false` when every task is still active. */
  private evictOne(): boolean {
    let oldestID = "";
    let oldest = Number.POSITIVE_INFINITY;
    for (const [tid, e] of this.tasks) {
      if (!isTerminalState(e.task.status.state)) continue;
      if (oldestID === "" || e.updated < oldest) {
        oldestID = tid;
        oldest = e.updated;
      }
    }
    if (oldestID === "") return false;
    this.tasks.delete(oldestID);
    return true;
  }
}

/**
 * Constructs a {@link Server}, accepting either a {@link Handler} object or a
 * plain {@link HandlerFn}. Without a handler, every task completes.
 *
 * @param card - The Agent Card to advertise.
 * @param handler - The task handler, as an object or a function.
 * @returns A ready-to-serve {@link Server}.
 */
export function newServer(card: AgentCard, handler?: Handler | HandlerFn): Server {
  const h: Handler | undefined = typeof handler === "function" ? { handle: handler } : handler;
  return new Server(card, h);
}

/** Fills in the card's defaults, in the field order of the protocol. */
function normalizeCard(c: AgentCard): AgentCard {
  let interfaces = c.supportedInterfaces ?? [];
  if (interfaces.length === 0 && c.url) {
    interfaces = [{ url: c.url, protocolBinding: BINDING_JSONRPC, protocolVersion: PROTOCOL_VERSION }];
  }
  let url = c.url ?? "";
  if (url === "") url = cardInterface({ ...c, supportedInterfaces: interfaces }, BINDING_JSONRPC)?.url ?? "";
  const capabilities: AgentCapabilities = { ...(c.capabilities ?? {}) };
  delete capabilities.pushNotifications;
  const skills: AgentSkill[] = (c.skills ?? []).map((s) => ({ ...s, description: s.description ?? "", tags: s.tags ?? [] }));
  const out: AgentCard = {
    name: c.name ?? "",
    description: c.description ?? "",
    supportedInterfaces: interfaces,
    ...(c.provider !== undefined ? { provider: c.provider } : {}),
    version: c.version ?? "",
    ...(c.documentationUrl ? { documentationUrl: c.documentationUrl } : {}),
    capabilities,
    ...(c.securitySchemes !== undefined && Object.keys(c.securitySchemes).length > 0 ? { securitySchemes: c.securitySchemes } : {}),
    ...(c.securityRequirements !== undefined && c.securityRequirements.length > 0 ? { securityRequirements: c.securityRequirements } : {}),
    defaultInputModes: c.defaultInputModes !== undefined && c.defaultInputModes.length > 0 ? c.defaultInputModes : ["text/plain"],
    defaultOutputModes: c.defaultOutputModes !== undefined && c.defaultOutputModes.length > 0 ? c.defaultOutputModes : ["text/plain"],
    skills,
    ...(c.signatures !== undefined && c.signatures.length > 0 ? { signatures: c.signatures } : {}),
    ...(c.iconUrl ? { iconUrl: c.iconUrl } : {}),
  };
  if (url !== "") out.url = url;
  return out;
}

/** Decodes the params of SendMessage and SendStreamingMessage. */
function decodeSendParams(
  params: unknown,
): { message: Message; metadata: Record<string, unknown> | undefined; configuration: SendMessageConfiguration | undefined } | Failure {
  if (!isObject(params)) return invalid("params", "params must be an object");
  let message: Message;
  try {
    message = readMessage(params.message ?? {});
  } catch (err) {
    return invalid("params", (err as Error).message);
  }
  let metadata: Record<string, unknown> | undefined;
  if (params.metadata !== undefined && params.metadata !== null) {
    if (!isObject(params.metadata)) return invalid("params", "metadata must be an object");
    metadata = params.metadata;
  }
  let configuration: SendMessageConfiguration | undefined;
  if (params.configuration !== undefined && params.configuration !== null) {
    const c = params.configuration;
    if (!isObject(c)) return invalid("params", "configuration must be an object");
    const hl = optInt(c.historyLength);
    if (hl === null) return invalid("params", "historyLength must be an integer");
    configuration = {
      ...(hl !== undefined ? { historyLength: hl } : {}),
      ...(c.returnImmediately === true ? { returnImmediately: true } : {}),
    };
  }
  return { message, metadata, configuration };
}

/** Reads an optional integer: `undefined` when absent, `null` when not an integer. */
function optInt(v: unknown): number | undefined | null {
  if (v === undefined || v === null) return undefined;
  return typeof v === "number" && Number.isInteger(v) ? v : null;
}

/** Waits for the entry's previous turn and returns the function that releases this one. */
async function acquire(e: TaskEntry): Promise<() => void> {
  const prev = e.lock;
  let release!: () => void;
  e.lock = new Promise<void>((res) => {
    release = res;
  });
  await prev;
  return release;
}

/** A copy of the task safe to hand out; `sessionId` mirrors `contextId`. */
function snapshot(t: Task): Task {
  const cp = structuredClone(t);
  cp.sessionId = cp.contextId;
  return cp;
}

/** Applies a historyLength: `undefined` keeps all, 0 none, n the last n. */
function trimHistory(t: Task, n: number | undefined): void {
  if (n === undefined) return;
  if (n <= 0) {
    delete t.history;
  } else if (t.history !== undefined && t.history.length > n) {
    t.history = t.history.slice(t.history.length - n);
  }
}

const encoder = new TextEncoder();

/** Opens a stream whose first event is the task as it is now. */
function subscribe(e: TaskEntry, untilIdle: boolean, id: RPCId): [Subscriber, ReadableStream<Uint8Array>] {
  let sub!: Subscriber;
  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        sub = { controller, idJSON: JSON.stringify(id ?? null), untilIdle, closed: false };
      },
      cancel() {
        // The client went away.
        endSub(e, sub, false);
      },
    },
    new CountQueuingStrategy({ highWaterMark: SUBSCRIBER_BUFFER }),
  );
  enqueue(sub, JSON.stringify(wireStreamResponse({ task: snapshot(e.task) })));
  e.subs.add(sub);
  return [sub, stream];
}

/** Writes one event to a stream; a stream that has fallen too far behind is ended. */
function enqueue(sub: Subscriber, eventJSON: string): boolean {
  if (sub.closed) return false;
  const desired = sub.controller.desiredSize;
  if (desired !== null && desired <= 0) return false;
  sub.controller.enqueue(encoder.encode(`data: {"jsonrpc":"2.0","id":${sub.idJSON},"result":${eventJSON}}\n\n`));
  return true;
}

/** Sends an event to every stream of the task. */
function broadcast(e: TaskEntry, ev: StreamResponse): void {
  if (e.subs.size === 0) return;
  let json: string;
  try {
    json = JSON.stringify(wireStreamResponse(ev));
  } catch {
    // A value the handler set cannot be encoded; the task itself still answers.
    return;
  }
  for (const sub of [...e.subs]) {
    if (!enqueue(sub, json)) endSub(e, sub, true);
  }
}

/** Ends one stream; `close` closes its body, as opposed to a body the client already canceled. */
function endSub(e: TaskEntry, sub: Subscriber, close: boolean): void {
  if (sub.closed) return;
  sub.closed = true;
  e.subs.delete(sub);
  if (close) {
    try {
      sub.controller.close();
    } catch {
      // Already closed or errored.
    }
  }
  sub.onClose?.();
}

/** Ends the task's streams: only those that last one turn when `onlyUntilIdle`, otherwise all. */
function closeSubs(e: TaskEntry, onlyUntilIdle: boolean): void {
  for (const sub of [...e.subs]) {
    if (onlyUntilIdle && !sub.untilIdle) continue;
    endSub(e, sub, true);
  }
}

function encodeCursor(ts: number, id: string): string {
  return btoa(`${ts}:${id}`).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeCursor(s: string): { ts: number; id: string } | undefined {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) return undefined;
  let raw: string;
  try {
    const t = s.replace(/-/g, "+").replace(/_/g, "/");
    raw = atob(t + "=".repeat((4 - (t.length % 4)) % 4));
  } catch {
    return undefined;
  }
  const i = raw.indexOf(":");
  if (i < 0) return undefined;
  const ts = raw.slice(0, i);
  if (!/^-?\d+$/.test(ts)) return undefined;
  return { ts: Number(ts), id: raw.slice(i + 1) };
}

/**
 * Reads a request body, counting bytes as they arrive and aborting once the
 * cap is exceeded — so an oversized body is rejected without first being fully
 * buffered.
 *
 * @param req - The incoming request.
 * @param cap - Maximum number of body bytes to accept.
 * @returns The decoded body text, or `null` if the body exceeds `cap`.
 */
async function readRequestCapped(req: Request, cap: number): Promise<string | null> {
  const stream = req.body;
  if (stream === null) {
    return "";
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (value) {
      total += value.byteLength;
      if (total > cap) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  }
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    buf.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(buf);
}

function successReply(id: RPCId, result: unknown): RPCResponse {
  return { jsonrpc: "2.0", id, result };
}

function errorReply(id: RPCId, error: RPCErrorObject): RPCResponse {
  return { jsonrpc: "2.0", id: id ?? null, error };
}

function jsonResponse(msg: RPCResponse): Response {
  // The JSON-RPC binding answers HTTP 200 even for errors: the error lives in
  // the envelope.
  let body: string;
  try {
    body = JSON.stringify(msg);
  } catch {
    body = JSON.stringify(errorReply(msg.id, { code: ERR_INTERNAL_ERROR, message: "Internal error" }));
  }
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

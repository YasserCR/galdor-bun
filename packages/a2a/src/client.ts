/**
 * A2A client speaking A2A 1.0's JSON-RPC binding to a single remote agent.
 *
 * Each {@link Client} instance issues auto-incrementing JSON-RPC ids that are
 * unique within that client. Response bodies and streamed events are
 * size-capped so a hostile agent cannot exhaust memory with an oversized
 * reply, every request is bound by a default deadline, and redirects are
 * confined to the original host so card discovery cannot be turned into a
 * server-side request forgery pivot.
 */

import type { RunContext } from "@galdor/core";
import { startClientSpan, type Tracer } from "./tracing.ts";
import {
  A2AError,
  AGENT_CARD_PATH,
  type AgentCard,
  BINDING_JSONRPC,
  cardInterface,
  type GetTaskPushNotificationConfigRequest,
  HEADER_EXTENSIONS,
  HEADER_VERSION,
  isObject,
  type ListTaskPushNotificationConfigsRequest,
  type ListTaskPushNotificationConfigsResponse,
  type ListTasksRequest,
  type ListTasksResponse,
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
  type Message,
  PROTOCOL_VERSION,
  Role,
  RPCError,
  readMessage,
  readStreamResponse,
  readTask,
  type SendMessageRequest,
  type SendMessageResponse,
  type StreamResponse,
  type Task,
  type TaskPushNotificationConfig,
  wireMessage,
} from "./types.ts";

/**
 * Upper bound, in bytes, on how much of a remote agent's response, or of one
 * streamed event, is buffered. A hostile or compromised agent could otherwise
 * stream an arbitrarily large body and exhaust client memory.
 */
const MAX_RESPONSE_BYTES = 4 << 20;

/**
 * Default per-request deadline, in milliseconds. A request that has not
 * completed within this window is aborted. Callers can pass their own
 * {@link AbortSignal}; both bounds are honored together.
 */
const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * Maximum number of HTTP redirects followed for a single request before the
 * client gives up. Bounds the same-host redirect loop so a server cannot pin
 * the client in an endless redirect cycle.
 */
const MAX_REDIRECTS = 10;

/** HTTP status codes that request a redirect to the `Location` header. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** A `fetch`-compatible function, so callers can inject a custom HTTP client. */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** Construction options for {@link Client}. */
export interface ClientOptions {
  /**
   * Override the `fetch` used for every request — a custom agent, auth wrapper,
   * proxy, or retry layer. Same-host redirect confinement and the body cap still
   * apply. Defaults to the global `fetch`.
   */
  fetch?: FetchLike;
  /**
   * Per-request deadline in milliseconds, combined with any caller signal.
   * Defaults to 60000, and covers a stream for as long as it lasts. Set 0 to
   * disable the built-in deadline, for instance for streams that follow long
   * tasks, and bound each call with its own signal instead.
   */
  timeoutMs?: number;
  /** The tenant sent in every request. */
  tenant?: string;
  /** Extension URIs the client supports, declared in the `A2A-Extensions` header of every request. */
  extensions?: string[];
  /**
   * Traces each JSON-RPC call in a client span named after its method — a
   * stream until it ends — and sends the span's trace context in the W3C
   * `traceparent` header. A server with a tracer continues that trace, so the
   * remote agent's spans join the caller's. Off when unset.
   */
  tracer?: Tracer;
}

/** Per-call options. */
export interface CallOptions {
  /** Abort signal to cancel the in-flight request, or to close a stream. */
  signal?: AbortSignal;
  /**
   * The caller's run context. Its signal is honored like `signal`, and, with a
   * tracer, the span it carries under `OTEL_CONTEXT_KEY` becomes the parent of
   * the call's span.
   */
  ctx?: RunContext;
}

/** Options for {@link Client.sendTask}. */
export interface SendOptions extends CallOptions {
  /**
   * Continue an existing task, for instance one waiting for input. The agent
   * answers an unknown id with `ERR_TASK_NOT_FOUND`.
   */
  taskId?: string;
  /** Place the message in an existing conversation context. */
  contextId?: string;
  /**
   * Place the message in an existing conversation context.
   *
   * @deprecated Use `contextId`.
   */
  sessionId?: string;
  /** Metadata to attach to the request. */
  metadata?: Record<string, unknown>;
  /** Return the task as soon as the agent creates it, instead of when it finishes or needs input. */
  returnImmediately?: boolean;
}

/**
 * Client for one remote A2A agent, identified by its JSON-RPC endpoint.
 *
 * @example
 * const client = new Client("https://agent.example.com/a2a");
 * const task = await client.sendTask(userText("hello"));
 * console.log(task.status.state, task.artifacts?.map(artifactText));
 */
export class Client {
  private readonly baseURL: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly tenant: string;
  private readonly extensions: string;
  private readonly tracer: Tracer | undefined;
  private id = 0;

  /**
   * Overrides the default card-discovery URL ({@link AGENT_CARD_PATH} appended
   * to the base URL). Set this when the Agent Card is served from a different
   * host than the JSON-RPC endpoint.
   */
  agentCardURL?: string;

  /**
   * @param baseURL - The agent's JSON-RPC endpoint; any trailing slashes are stripped.
   * @param opts - Optional transport, deadline, tenant, extensions and tracer.
   */
  constructor(baseURL: string, opts: ClientOptions = {}) {
    this.baseURL = baseURL.replace(/\/+$/, "");
    this.fetchImpl = opts.fetch ?? ((url, init) => fetch(url, init));
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.tenant = opts.tenant ?? "";
    this.extensions = (opts.extensions ?? [])
      .map((u) => u.trim())
      .filter((u) => u !== "")
      .join(",");
    this.tracer = opts.tracer;
  }

  /**
   * Builds a client for the card's first JSON-RPC interface that speaks
   * {@link PROTOCOL_VERSION}, sending that interface's tenant in every request
   * unless `opts.tenant` is set.
   *
   * @param card - The agent's card, as {@link Client.fetchAgentCard} returns it.
   * @param opts - Client options.
   * @returns A client for the card's JSON-RPC endpoint.
   * @throws {A2AError} When the card declares no JSON-RPC interface for A2A 1.0.
   */
  static fromCard(card: AgentCard, opts: ClientOptions = {}): Client {
    const i = cardInterface(card, BINDING_JSONRPC);
    if (i === undefined) {
      throw new A2AError(`a2a: agent ${JSON.stringify(card.name ?? "")} declares no JSON-RPC interface for A2A ${PROTOCOL_VERSION}`);
    }
    const tenant = opts.tenant || i.tenant;
    return new Client(i.url, { ...opts, ...(tenant ? { tenant } : {}) });
  }

  /**
   * Fetches and parses the agent's card from {@link Client.agentCardURL}, or
   * from the base URL + {@link AGENT_CARD_PATH}.
   *
   * @param opts - An abort signal or call options, combined with the default deadline.
   * @returns The parsed {@link AgentCard}.
   * @throws {A2AError} On a non-2xx HTTP status, an oversized body, a
   * cross-host redirect, or invalid JSON.
   */
  async fetchAgentCard(opts?: AbortSignal | CallOptions): Promise<AgentCard> {
    const url = this.agentCardURL ?? this.baseURL + AGENT_CARD_PATH;
    const resp = await sameHostFetch(
      url,
      { method: "GET", headers: { Accept: "application/json" } },
      callSignal(opts),
      this.fetchImpl,
      this.timeoutMs,
    );
    const raw = await readCapped(resp);
    if (resp.status < 200 || resp.status >= 300) {
      throw new A2AError(`a2a: agent card HTTP ${resp.status}: ${raw}`);
    }
    try {
      return JSON.parse(raw) as AgentCard;
    } catch (e) {
      throw new A2AError(`a2a: decode agent card: ${String(e)}`);
    }
  }

  /**
   * Sends a message and returns the agent's answer: a task, or a direct
   * message. A message without an id gets one, and one without a role is sent
   * as the user's.
   *
   * @param req - The message and its options.
   * @param opts - Abort signal and run context.
   * @returns Exactly one of `task` and `message`.
   * @throws {RPCError} If the agent returns a JSON-RPC error.
   * @throws {A2AError} On a transport or decoding failure.
   */
  async sendMessage(req: SendMessageRequest, opts: CallOptions = {}): Promise<SendMessageResponse> {
    const result = await this.call(METHOD_SEND_MESSAGE, this.prepare(req), opts);
    if (!isObject(result)) throw new A2AError("a2a: SendMessage: the response must hold exactly one of task or message");
    const hasTask = result.task !== undefined && result.task !== null;
    const hasMessage = result.message !== undefined && result.message !== null;
    if (hasTask === hasMessage) throw new A2AError("a2a: SendMessage: the response must hold exactly one of task or message");
    return hasTask ? { task: readTask(result.task) } : { message: readMessage(result.message) };
  }

  /**
   * Sends a message and yields the agent's events as they happen: first a task
   * or a message, then the task's status and artifact updates. The iteration
   * ends when the agent closes the stream; an error ends it early by throwing.
   * Breaking out of the loop closes the stream without canceling the task.
   *
   * @param req - The message and its options.
   * @param opts - Abort signal and run context.
   * @returns The stream's events.
   * @example
   * for await (const ev of client.sendStreamingMessage({ message: userText("Write the report") })) {
   *   if (ev.artifactUpdate) process.stdout.write(artifactText(ev.artifactUpdate.artifact));
   * }
   */
  sendStreamingMessage(req: SendMessageRequest, opts: CallOptions = {}): AsyncGenerator<StreamResponse, void, undefined> {
    let params: Record<string, unknown>;
    try {
      params = this.prepare(req);
    } catch (err) {
      return failing(err);
    }
    return this.stream(METHOD_SEND_STREAMING_MESSAGE, params, opts);
  }

  /**
   * Streams the events of a task that has not finished: first the task as it
   * is now, then its updates.
   *
   * @param id - The task's id.
   * @param opts - Abort signal and run context.
   * @returns The stream's events.
   */
  subscribeToTask(id: string, opts: CallOptions = {}): AsyncGenerator<StreamResponse, void, undefined> {
    if (!id) return failing(new A2AError("a2a: subscribeToTask: id is required"));
    return this.stream(METHOD_SUBSCRIBE_TO_TASK, { ...this.tenantParam(), id }, opts);
  }

  /**
   * Sends a message and returns the resulting task, once it finishes or needs
   * input. Without `taskId` the agent starts a new task; pass the returned
   * task's id to continue it, for instance to answer an input-required state.
   *
   * @param message - The message to send; must contain at least one part.
   * @param opts - Task continuation, context, metadata, returnImmediately and abort controls.
   * @returns The task after the agent has processed this turn.
   * @throws {A2AError} If the message has no parts, the agent answers with a
   * message rather than a task, or on a transport or decoding failure.
   * @throws {RPCError} If the agent returns a JSON-RPC error.
   * @example
   * const task = await client.sendTask(userText("hi"), { contextId: "conversation-1" });
   */
  async sendTask(message: Message, opts: SendOptions = {}): Promise<Task> {
    if (!message.parts || message.parts.length === 0) {
      throw new A2AError("a2a: sendTask: message has no parts");
    }
    const m: Message = { ...message };
    if (opts.taskId !== undefined) m.taskId = opts.taskId;
    const contextId = opts.contextId ?? opts.sessionId;
    if (contextId !== undefined) m.contextId = contextId;
    const req: SendMessageRequest = {
      message: m,
      ...(opts.metadata !== undefined ? { metadata: opts.metadata } : {}),
      ...(opts.returnImmediately ? { configuration: { returnImmediately: true } } : {}),
    };
    const resp = await this.sendMessage(req, opts);
    if (resp.task === undefined) {
      throw new A2AError("a2a: sendTask: the agent answered with a message, not a task; use sendMessage");
    }
    return resp.task;
  }

  /**
   * Fetches the current state of a task.
   *
   * @param taskId - The task's id; required.
   * @param historyLength - Greater than 0 returns at most that many recent
   * messages, 0 the agent's default (usually all), and a negative value none.
   * @param opts - An abort signal or call options.
   * @returns The task.
   * @throws {A2AError} If `taskId` is empty, or on a transport or decoding failure.
   * @throws {RPCError} If the agent returns a JSON-RPC error, such as an unknown id.
   */
  async getTask(taskId: string, historyLength = 0, opts?: AbortSignal | CallOptions): Promise<Task> {
    if (!taskId) {
      throw new A2AError("a2a: getTask: id is required");
    }
    const params: Record<string, unknown> = { ...this.tenantParam(), id: taskId };
    if (historyLength > 0) params.historyLength = historyLength;
    else if (historyLength < 0) params.historyLength = 0;
    return readTask(await this.call(METHOD_GET_TASK, params, callOptions(opts)));
  }

  /**
   * Lists the tasks visible to the client, most recently updated first. Pass
   * the response's `nextPageToken` as `pageToken` for the next page; it is
   * empty on the last.
   *
   * @param req - Filters and paging.
   * @param opts - Abort signal and run context.
   * @returns One page of tasks.
   */
  async listTasks(req: ListTasksRequest = {}, opts: CallOptions = {}): Promise<ListTasksResponse> {
    const params: Record<string, unknown> = { ...req };
    if (!params.tenant && this.tenant) params.tenant = this.tenant;
    if (req.statusTimestampAfter !== undefined) {
      const d = req.statusTimestampAfter instanceof Date ? req.statusTimestampAfter : new Date(req.statusTimestampAfter);
      params.statusTimestampAfter = Number.isNaN(d.getTime()) ? req.statusTimestampAfter : d.toISOString();
    }
    const result = await this.call(METHOD_LIST_TASKS, params, opts);
    if (!isObject(result)) throw new A2AError("a2a: decode ListTasks result: not an object");
    return {
      tasks: Array.isArray(result.tasks) ? result.tasks.map(readTask) : [],
      nextPageToken: typeof result.nextPageToken === "string" ? result.nextPageToken : "",
      pageSize: typeof result.pageSize === "number" ? result.pageSize : 0,
      totalSize: typeof result.totalSize === "number" ? result.totalSize : 0,
    };
  }

  /**
   * Asks the agent to cancel a task.
   *
   * @param id - The task's id.
   * @param opts - Abort signal and run context.
   * @returns The task in its new state.
   */
  async cancelTask(id: string, opts: CallOptions = {}): Promise<Task> {
    if (!id) throw new A2AError("a2a: cancelTask: id is required");
    return readTask(await this.call(METHOD_CANCEL_TASK, { ...this.tenantParam(), id }, opts));
  }

  /**
   * Fetches the card the agent shows authenticated clients. Authenticate
   * through the `fetch` given in {@link ClientOptions}.
   *
   * @param opts - Abort signal and run context.
   * @returns The extended card.
   */
  async getExtendedAgentCard(opts: CallOptions = {}): Promise<AgentCard> {
    return (await this.call(METHOD_GET_EXTENDED_AGENT_CARD, this.tenantParam(), opts)) as AgentCard;
  }

  /**
   * Registers a webhook for a task's updates, on agents that send push notifications.
   *
   * @param cfg - The webhook.
   * @param opts - Abort signal and run context.
   * @returns The registered configuration.
   */
  async createTaskPushNotificationConfig(cfg: TaskPushNotificationConfig, opts: CallOptions = {}): Promise<TaskPushNotificationConfig> {
    const params = { ...cfg, ...(cfg.tenant ? {} : this.tenantParam()) };
    return (await this.call(METHOD_CREATE_PUSH_CONFIG, params, opts)) as TaskPushNotificationConfig;
  }

  /**
   * Fetches one webhook of a task.
   *
   * @param taskId - The task's id.
   * @param id - The webhook configuration's id.
   * @param opts - Abort signal and run context.
   * @returns The configuration.
   */
  async getTaskPushNotificationConfig(taskId: string, id: string, opts: CallOptions = {}): Promise<TaskPushNotificationConfig> {
    const params: GetTaskPushNotificationConfigRequest = { ...this.tenantParam(), taskId, id };
    return (await this.call(METHOD_GET_PUSH_CONFIG, params, opts)) as TaskPushNotificationConfig;
  }

  /**
   * Lists the webhooks of a task.
   *
   * @param req - The task and paging.
   * @param opts - Abort signal and run context.
   * @returns One page of configurations.
   */
  async listTaskPushNotificationConfigs(
    req: ListTaskPushNotificationConfigsRequest,
    opts: CallOptions = {},
  ): Promise<ListTaskPushNotificationConfigsResponse> {
    const params = { ...req, ...(req.tenant ? {} : this.tenantParam()) };
    return (await this.call(METHOD_LIST_PUSH_CONFIGS, params, opts)) as ListTaskPushNotificationConfigsResponse;
  }

  /**
   * Removes a webhook of a task.
   *
   * @param taskId - The task's id.
   * @param id - The webhook configuration's id.
   * @param opts - Abort signal and run context.
   */
  async deleteTaskPushNotificationConfig(taskId: string, id: string, opts: CallOptions = {}): Promise<void> {
    const params: GetTaskPushNotificationConfigRequest = { ...this.tenantParam(), taskId, id };
    await this.call(METHOD_DELETE_PUSH_CONFIG, params, opts);
  }

  private tenantParam(): { tenant?: string } {
    return this.tenant ? { tenant: this.tenant } : {};
  }

  /** Shapes a SendMessageRequest for the wire, filling the message id, the role and the tenant. */
  private prepare(req: SendMessageRequest): Record<string, unknown> {
    if (!req.message?.parts || req.message.parts.length === 0) {
      throw new A2AError("a2a: message has no parts");
    }
    const m: Message = { ...req.message };
    if (!m.messageId) m.messageId = crypto.randomUUID();
    if (!m.role) m.role = Role.User;
    const params: Record<string, unknown> = {};
    const tenant = req.tenant || this.tenant;
    if (tenant) params.tenant = tenant;
    params.message = wireMessage(m);
    if (req.configuration !== undefined) params.configuration = req.configuration;
    if (req.metadata !== undefined) params.metadata = req.metadata;
    return params;
  }

  /** Builds the HTTP request of one JSON-RPC call. */
  private request(method: string, params: unknown, accept: string, inject: (h: Headers) => void): RequestInit {
    this.id += 1;
    const headers = new Headers({ "Content-Type": "application/json", Accept: accept, [HEADER_VERSION]: PROTOCOL_VERSION });
    if (this.extensions !== "") headers.set(HEADER_EXTENSIONS, this.extensions);
    inject(headers);
    return { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: this.id, method, params }) };
  }

  /** Issues a JSON-RPC request and returns its result. */
  private async call(method: string, params: unknown, opts: CallOptions): Promise<unknown> {
    const span = startClientSpan(this.tracer, method, this.baseURL, opts.ctx);
    try {
      const init = this.request(method, params, "application/json", (h) => span.inject(h));
      const resp = await sameHostFetch(this.baseURL, init, callSignal(opts), this.fetchImpl, this.timeoutMs);
      const raw = await readCapped(resp);
      if (resp.status < 200 || resp.status >= 300) {
        throw new A2AError(`a2a: HTTP ${resp.status}: ${raw}`);
      }
      const result = decodeResult(raw);
      span.end();
      return result;
    } catch (err) {
      span.end(err);
      throw err;
    }
  }

  /** Issues a streaming JSON-RPC request and yields its events. */
  private async *stream(method: string, params: unknown, opts: CallOptions): AsyncGenerator<StreamResponse, void, undefined> {
    const span = startClientSpan(this.tracer, method, this.baseURL, opts.ctx);
    let failure: unknown;
    try {
      const init = this.request(method, params, "text/event-stream", (h) => span.inject(h));
      const resp = await sameHostFetch(this.baseURL, init, callSignal(opts), this.fetchImpl, this.timeoutMs);
      if (resp.status < 200 || resp.status >= 300) {
        const body = await readCapped(resp).catch(() => "");
        throw new A2AError(`a2a: HTTP ${resp.status}: ${body}`);
      }
      const ctype = resp.headers.get("content-type") ?? "";
      if (!ctype.startsWith("text/event-stream")) {
        // An error before the stream starts comes back as plain JSON.
        decodeResult(await readCapped(resp));
        throw new A2AError(`a2a: ${method}: expected an event stream, got ${JSON.stringify(ctype)}`);
      }
      for await (const data of sseEvents(resp)) {
        yield readStreamResponse(decodeResult(data));
      }
    } catch (err) {
      failure = err;
      throw err;
    } finally {
      span.end(failure);
    }
  }
}

/** An iterator that throws `err` on its first step. */
async function* failing(err: unknown): AsyncGenerator<StreamResponse, void, undefined> {
  throw err;
}

function callOptions(opts: AbortSignal | CallOptions | undefined): CallOptions {
  if (opts === undefined) return {};
  return opts instanceof AbortSignal ? { signal: opts } : opts;
}

/** The signal a call honors: its own and its run context's. */
function callSignal(opts: AbortSignal | CallOptions | undefined): AbortSignal | undefined {
  const o = callOptions(opts);
  const signals = [o.signal, o.ctx?.signal].filter((s): s is AbortSignal => s !== undefined);
  if (signals.length <= 1) return signals[0];
  return AbortSignal.any(signals);
}

/** Decodes a JSON-RPC response and returns its result. */
function decodeResult(raw: string): unknown {
  let msg: unknown;
  try {
    msg = JSON.parse(raw);
  } catch (e) {
    throw new A2AError(`a2a: decode response: ${String(e)}`);
  }
  if (!isObject(msg)) throw new A2AError("a2a: decode response: not a JSON-RPC response");
  if (isObject(msg.error)) {
    const e = msg.error;
    throw new RPCError(typeof e.code === "number" ? e.code : 0, typeof e.message === "string" ? e.message : "", e.data);
  }
  return msg.result;
}

/**
 * Yields the data of each Server-Sent Event of a response body, refusing an
 * event larger than {@link MAX_RESPONSE_BYTES}. Ending the iteration early
 * cancels the body.
 */
async function* sseEvents(resp: Response): AsyncGenerator<string, void, undefined> {
  const body = resp.body;
  if (body === null) return;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let data: string[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (value) buf += decoder.decode(value, { stream: true });
      if (done) buf += decoder.decode();
      for (;;) {
        const nl = buf.search(/\r\n|\r|\n/);
        if (nl < 0) break;
        const line = buf.slice(0, nl);
        buf = buf.slice(buf[nl] === "\r" && buf[nl + 1] === "\n" ? nl + 2 : nl + 1);
        if (line === "") {
          if (data.length > 0) yield data.join("\n");
          data = [];
          size = 0;
        } else if (line.startsWith("data:")) {
          const v = line.slice(5).replace(/^ /, "");
          size += v.length;
          if (size > MAX_RESPONSE_BYTES) throw new A2AError(`a2a: stream event exceeds ${MAX_RESPONSE_BYTES} bytes`);
          data.push(v);
        }
      }
      if (buf.length > MAX_RESPONSE_BYTES) throw new A2AError(`a2a: stream event exceeds ${MAX_RESPONSE_BYTES} bytes`);
      if (done) break;
    }
    if (buf.startsWith("data:")) data.push(buf.slice(5).replace(/^ /, ""));
    if (data.length > 0) yield data.join("\n");
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/**
 * Issues a fetch that follows only same-host 3xx redirects and is bound by the
 * default deadline together with any caller-supplied signal.
 *
 * Redirects are resolved manually: a redirect whose target host differs from
 * the previous request's host is refused, so a semi-trusted discovery URL
 * cannot bounce the client onto an internal address (a 302 to 169.254.169.254
 * or localhost). Same-host redirects are followed, up to {@link MAX_REDIRECTS}.
 *
 * @param url - The initial request URL.
 * @param init - Request init, applied to every hop; `redirect` is forced to
 * `"manual"`.
 * @param signal - Optional caller signal, combined with the default deadline
 * via {@link AbortSignal.any}.
 * @returns The first non-redirect {@link Response}.
 * @throws {A2AError} On a cross-host redirect or after too many redirects.
 */
async function sameHostFetch(
  url: string,
  init: RequestInit,
  signal: AbortSignal | undefined,
  fetchImpl: FetchLike = (u, i) => fetch(u, i),
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<Response> {
  // A positive timeout installs a default deadline; 0 disables it so a
  // caller-supplied signal alone controls the deadline (and can extend it).
  const timeout = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
  const combined = signal && timeout ? AbortSignal.any([signal, timeout]) : (signal ?? timeout);

  let current = url;
  for (let hop = 0; ; hop++) {
    const resp = await fetchImpl(current, { ...init, redirect: "manual", ...(combined ? { signal: combined } : {}) });
    if (!REDIRECT_STATUSES.has(resp.status)) {
      return resp;
    }
    const location = resp.headers.get("location");
    if (location === null || location === "") {
      // A redirect status without a usable target: treat as final.
      return resp;
    }
    if (hop >= MAX_REDIRECTS) {
      throw new A2AError(`a2a: too many redirects (>${MAX_REDIRECTS})`);
    }
    const next = new URL(location, current);
    if (next.host !== new URL(current).host) {
      throw new A2AError(`a2a: refusing cross-host redirect to "${next.host}"`);
    }
    current = next.toString();
  }
}

/**
 * Reads a response body, counting bytes as they arrive and aborting once the
 * size cap is exceeded — so an oversized body is rejected without first being
 * fully buffered.
 *
 * @param resp - The response whose body to read.
 * @returns The decoded body text.
 * @throws {A2AError} If the body exceeds {@link MAX_RESPONSE_BYTES}.
 */
async function readCapped(resp: Response): Promise<string> {
  const stream = resp.body;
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
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new A2AError(`a2a: response exceeds ${MAX_RESPONSE_BYTES} bytes`);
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

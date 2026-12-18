/**
 * The AG-UI endpoint: a fetch handler that runs a ReAct agent for each posted
 * `RunAgentInput` and streams the run back as server-sent events.
 */

import type { Logger, RunContext } from "@galdor/core";
import {
  type Config as AgentConfig,
  type Approval,
  ApprovalPendingError,
  newReAct,
  pendingToolCalls,
  type State,
} from "@galdor/core/agent";
import { InterruptedError, MaxStepsError, RunTimeoutError } from "@galdor/core/graph";
import { type Event as ProviderEvent, EventType as ProviderEventType } from "@galdor/core/provider";
import {
  ContentType,
  type Message as CoreMessage,
  type ContentPart as CorePart,
  type ToolCall as CoreToolCall,
  imagePartData,
  imagePartURL,
  type JSONValue,
  messageText,
  Role,
  systemMessage,
  type ToolDef,
  textPart,
  toolResultMessage,
  usageTotal,
} from "@galdor/core/schema";
import {
  decodeContent,
  decodeRunAgentInput,
  type Event,
  EventType,
  encodeEvent,
  type Interrupt,
  type Message,
  type Outcome,
  PROTOCOL_VERSION,
  type ResumeEntry,
  type RunAgentInput,
} from "./protocol.ts";

/** Caps a request body, in bytes. */
const MAX_BODY = 8 << 20;

/** The reason given on interrupts that ask the client to approve a tool call. */
export const INTERRUPT_REASON_APPROVAL = "tool_approval";

const INPUT_KEY = "galdor.agui.input";

/** Configures a {@link Handler}. */
export interface Config {
  /**
   * The agent each run uses. Its `tools` run on the server; tools the client
   * sends with a run are added to its `clientTools`. Its `onStream` is
   * replaced.
   */
  agent: AgentConfig;
  /** System prompts placed before the conversation the client sends. Optional. */
  system?: string[];
  /**
   * Sends the error text of a failed run to the client in `RUN_ERROR`. By
   * default the client gets a generic message and the details go to
   * {@link Config.logger} only, since errors can carry internal details.
   */
  exposeErrors?: boolean;
  /** Receives failed runs. Optional. */
  logger?: Logger;
}

/**
 * Returns the run input of the request a tool is running for, so tools can
 * read the client's `state` and `forwardedProps`.
 *
 * @param ctx - The context the tool received.
 * @returns The input, or undefined outside an AG-UI run.
 */
export function inputFromContext(ctx: RunContext | undefined): RunAgentInput | undefined {
  return ctx?.values?.get(INPUT_KEY) as RunAgentInput | undefined;
}

/**
 * Serves the AG-UI protocol over HTTP with server-sent events. Mount
 * {@link Handler.fetch} at any path; each POST runs the agent once and streams
 * the run's events back.
 *
 * @example
 * ```ts
 * const h = newHandler({ agent: { provider, model: "m", tools } });
 * Bun.serve({ port: 8080, idleTimeout: 0, fetch: h.fetch });
 * ```
 */
export class Handler {
  readonly #cfg: Config;

  /** Prefer {@link newHandler}, which checks the configuration. */
  constructor(cfg: Config) {
    this.#cfg = cfg;
  }

  /** Runs the agent for one `RunAgentInput`. */
  fetch = async (req: Request): Promise<Response> => {
    if (req.method !== "POST") return httpError("method not allowed", 405, { Allow: "POST" });
    const ct = req.headers.get("content-type");
    if (ct && !ct.toLowerCase().startsWith("application/json")) {
      return httpError("content type must be application/json", 415);
    }
    let input: RunAgentInput;
    try {
      const body = await readBody(req, MAX_BODY);
      input = decodeRunAgentInput(JSON.parse(body));
    } catch (err) {
      return httpError(`invalid RunAgentInput: ${errorText(err)}`, 400);
    }
    if (input.threadId === "" || input.runId === "") return httpError("threadId and runId are required", 400);
    const v = input.protocolVersion;
    if (v && v !== "1" && !v.startsWith("1.")) return httpError(`unsupported protocolVersion ${v}`, 400);
    let messages: CoreMessage[];
    let approvals: Record<string, Approval> | undefined;
    try {
      messages = this.#conversation(input);
      approvals = approvalsFrom(input.resume);
    } catch (err) {
      return httpError(errorText(err), 400);
    }

    const cfg: AgentConfig = { ...this.#cfg.agent, clientTools: [...(this.#cfg.agent.clientTools ?? [])] };
    for (const t of input.tools ?? []) {
      const schema: JSONValue = t.parameters ?? { type: "object", properties: {} };
      cfg.clientTools!.push({ name: t.name, description: t.description, schema } satisfies ToolDef);
    }

    const cancel = new AbortController();
    const signal = req.signal ? AbortSignal.any([req.signal, cancel.signal]) : cancel.signal;
    let s!: Stream;
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        s = new Stream(controller);
      },
      cancel: () => cancel.abort(),
    });
    void this.#run(s, input, cfg, messages, approvals, signal);
    return new Response(body, {
      status: 200,
      headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" },
    });
  };

  async #run(
    s: Stream,
    input: RunAgentInput,
    cfg: AgentConfig,
    messages: CoreMessage[],
    approvals: Record<string, Approval> | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    s.emit({
      type: EventType.RunStarted,
      threadId: input.threadId,
      runId: input.runId,
      ...(input.parentRunId ? { parentRunId: input.parentRunId } : {}),
      protocolVersion: PROTOCOL_VERSION,
    });
    try {
      cfg.onStream = (ev) => s.onStream(ev);
      let runner: ReturnType<typeof newReAct>;
      try {
        runner = newReAct(cfg);
      } catch (err) {
        this.#fail(s, err);
        return;
      }
      const state: State = { messages, finalText: "", iterations: 0, stoppedAtIterationCap: false };
      if (approvals) state.approvals = approvals;
      let seen = messages.length;
      let iterations = 0;
      let final: State | undefined;
      let failure: unknown;
      try {
        final = await runner.invoke(state, {
          runId: input.runId,
          signal,
          values: new Map([[INPUT_KEY, input]]),
          hooks: {
            afterNode: (_ctx, _runId, node, _step, st, nodeErr) => {
              if (nodeErr !== undefined) return;
              if (node === "model" && st.iterations > iterations) {
                // Each model call appends one reply and counts one
                // iteration; a paused turn makes several in one node. The
                // node may also have compacted the history, so only those
                // trailing replies are known to be new.
                const n = Math.min(st.iterations - iterations, st.messages.length);
                iterations = st.iterations;
                for (const m of st.messages.slice(st.messages.length - n)) s.assistant(m);
              } else if (node === "tools" && seen <= st.messages.length) {
                for (const m of st.messages.slice(seen)) {
                  if (m.role === Role.Tool) {
                    s.emit({
                      type: EventType.ToolCallResult,
                      messageId: crypto.randomUUID(),
                      ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
                      content: messageText(m),
                      role: "tool",
                    });
                  }
                }
              }
              seen = st.messages.length;
            },
          },
        });
      } catch (err) {
        failure = err;
      }
      s.closeOpen();
      if (failure instanceof InterruptedError) {
        const paused = failure.state as State;
        s.finish(input, paused, interruptOutcome(paused, cfg.needsApproval));
      } else if (failure !== undefined) {
        if (signal.aborted) return; // the client went away; nobody is listening
        this.#fail(s, failure);
      } else if (final) {
        // Calls left for the client to run. A run stopped by the iteration
        // cap can also leave server calls unanswered; those are not the
        // client's to run.
        const client = new Set((cfg.clientTools ?? []).map((d) => d.name));
        let out: Outcome | undefined;
        for (const c of pendingToolCalls(final)) {
          if (!client.has(c.name)) continue;
          out ??= { type: "success", pendingToolCallIds: [] };
          out.pendingToolCallIds!.push(c.id);
        }
        s.finish(input, final, out);
      }
    } finally {
      s.close();
    }
  }

  #fail(s: Stream, err: unknown): void {
    this.#cfg.logger?.warn("agui: run failed", { error: errorText(err) });
    const message = this.#cfg.exposeErrors ? errorText(err) : "the agent run failed";
    s.emit({ type: EventType.RunError, message, code: errorCode(err) });
  }

  /**
   * Converts the client's messages, context and the configured system
   * prompts into the agent's conversation.
   */
  #conversation(input: RunAgentInput): CoreMessage[] {
    const out: CoreMessage[] = [];
    for (const s of this.#cfg.system ?? []) if (s !== "") out.push(systemMessage(s));
    if (input.context && input.context.length > 0) {
      let b = "Context from the application:";
      for (const c of input.context) b += `\n- ${c.description}: ${c.value}`;
      out.push(systemMessage(b));
    }
    input.messages.forEach((m, i) => {
      let msg: CoreMessage | undefined;
      try {
        msg = toCore(m);
      } catch (err) {
        throw new Error(`message ${i}: ${errorText(err)}`);
      }
      if (msg) out.push(msg);
    });
    return out;
  }
}

/**
 * Checks the configuration and returns a {@link Handler}.
 *
 * @param cfg - The agent and options; see {@link Config}.
 * @throws Error when the agent configuration is invalid.
 */
export function newHandler(cfg: Config): Handler {
  // Build the agent once to surface configuration errors early.
  newReAct(cfg.agent);
  return new Handler(cfg);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Answers with a plain-text error before any stream opens. */
function httpError(message: string, status: number, headers: Record<string, string> = {}): Response {
  return new Response(`${message}\n`, {
    status,
    headers: { ...headers, "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff" },
  });
}

/** Reads a request body as text, failing past `max` bytes. */
async function readBody(req: Request, max: number): Promise<string> {
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      void reader.cancel().catch(() => {});
      throw new Error("http: request body too large");
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

/** Walks an error and its causes. */
function* causes(err: unknown): Generator<unknown> {
  for (let e = err, depth = 0; e !== undefined && e !== null && depth < 16; depth++) {
    yield e;
    e = e instanceof Error ? e.cause : undefined;
  }
}

function errorCode(err: unknown): string {
  const chain = [...causes(err)];
  if (chain.some((e) => e instanceof ApprovalPendingError)) return "approval_pending";
  if (chain.some((e) => e instanceof RunTimeoutError || (e instanceof Error && e.name === "TimeoutError"))) return "timeout";
  if (chain.some((e) => e instanceof MaxStepsError)) return "max_steps";
  return "agent_error";
}

const APPROVAL_RESPONSE_SCHEMA: JSONValue = {
  type: "object",
  properties: { approved: { type: "boolean" }, reason: { type: "string" } },
  required: ["approved"],
};

/** Turns an approval pause into interrupts, one per call waiting for a decision. */
function interruptOutcome(st: State, needs: ((call: CoreToolCall) => boolean) | undefined): Outcome {
  const out: Outcome = { type: "interrupt" };
  for (const c of pendingToolCalls(st)) {
    if (st.approvals?.[c.id] !== undefined || (needs && !needs(c))) continue;
    const i: Interrupt = {
      id: c.id,
      reason: INTERRUPT_REASON_APPROVAL,
      message: `Approve the call to ${c.name}?`,
      toolCallId: c.id,
      responseSchema: APPROVAL_RESPONSE_SCHEMA,
    };
    (out.interrupts ??= []).push(i);
  }
  return out;
}

/**
 * Reads tool approvals from resume entries: `resolved` approves unless the
 * payload says `{"approved": false}`; `cancelled` denies.
 */
function approvalsFrom(entries: ResumeEntry[] | undefined): Record<string, Approval> | undefined {
  if (!entries || entries.length === 0) return undefined;
  const out: Record<string, Approval> = {};
  for (const e of entries) {
    if (e.interruptId === "") throw new Error("resume entry without interruptId");
    let approved: boolean | undefined;
    let reason = "";
    if (e.payload !== undefined && e.payload !== null) {
      const p = e.payload;
      if (typeof p !== "object" || Array.isArray(p)) {
        throw new Error(`resume payload for ${e.interruptId}: cannot decode ${Array.isArray(p) ? "array" : typeof p} as an object`);
      }
      const a = p.approved;
      if (a !== undefined && a !== null && typeof a !== "boolean") {
        throw new Error(`resume payload for ${e.interruptId}: approved must be a boolean`);
      }
      if (typeof a === "boolean") approved = a;
      const r = p.reason;
      if (r !== undefined && r !== null && typeof r !== "string") {
        throw new Error(`resume payload for ${e.interruptId}: reason must be a string`);
      }
      if (typeof r === "string") reason = r;
    }
    switch (e.status) {
      case "resolved":
        out[e.interruptId] = { approved: approved ?? true, ...(reason ? { reason } : {}) };
        break;
      case "cancelled":
        out[e.interruptId] = { approved: false, ...(reason ? { reason } : {}) };
        break;
      default:
        throw new Error(`resume status ${JSON.stringify(e.status)} is not resolved or cancelled`);
    }
  }
  return out;
}

/** Converts one AG-UI message; undefined for roles the model does not see. */
function toCore(m: Message): CoreMessage | undefined {
  switch (m.role) {
    case "activity":
    case "reasoning":
      // Activity messages are UI state; reasoning cannot be replayed to a
      // model without the provider's signature.
      return undefined;
    case "system":
    case "developer": {
      // An absent content is an error; an explicit null reads as empty.
      if (m.content === undefined || (m.content !== null && typeof m.content !== "string")) {
        throw new Error(`${m.role} content must be a string`);
      }
      return systemMessage(m.content ?? "");
    }
    case "user": {
      const msg: CoreMessage = { role: Role.User, content: contentParts(m.content) };
      if (m.name) msg.name = m.name;
      return msg;
    }
    case "assistant": {
      const msg: CoreMessage = { role: Role.Assistant, content: [] };
      if (m.content !== undefined && m.content !== null) {
        if (typeof m.content !== "string") throw new Error("assistant content must be a string");
        if (m.content !== "") msg.content = [textPart(m.content)];
      }
      for (const c of m.toolCalls ?? []) {
        if (c.id === "" || c.function.name === "") throw new Error("tool call without id or name");
        let args: JSONValue;
        try {
          args = JSON.parse(c.function.arguments) as JSONValue;
        } catch {
          args = {};
        }
        (msg.toolCalls ??= []).push({ id: c.id, name: c.function.name, arguments: args });
      }
      return msg;
    }
    case "tool": {
      if (!m.toolCallId) throw new Error("tool message without toolCallId");
      let text = messageText({ role: Role.Tool, content: contentParts(m.content) });
      if (m.error) text = `error: ${m.error}\n${text}`.trim();
      return toolResultMessage(m.toolCallId, text);
    }
  }
  throw new Error(`unknown role ${JSON.stringify(m.role)}`);
}

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function contentParts(content: JSONValue | undefined): CorePart[] {
  const { text, parts } = decodeContent(content);
  if (!parts) return [textPart(text)];
  const out: CorePart[] = [];
  for (const p of parts) {
    if (p.type === "text") {
      out.push(textPart(p.text ?? ""));
      continue;
    }
    // decodeContent admits only image parts with a data or url source here.
    const src = p.source!;
    if (src.type === "url") {
      out.push(imagePartURL(src.value));
      continue;
    }
    const b64 = src.value.replace(/[\r\n]/g, "");
    if (!BASE64.test(b64)) throw new Error("image data is not valid base64");
    out.push(
      imagePartData(
        Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0)),
        src.mimeType ?? "",
      ),
    );
  }
  return out;
}

const encoder = new TextEncoder();

/**
 * Writes events and tracks which messages and tool calls are open. Model
 * calls, stream callbacks and hooks of one run happen in order, so no
 * locking is needed.
 */
class Stream {
  readonly #c: ReadableStreamDefaultController<Uint8Array>;
  #closed = false;
  #textId = ""; // open text message, if any
  #toolOpen = new Set<string>(); // tool calls opened while streaming
  #toolOrder: string[] = [];
  #parentId = ""; // message id the current model call's events use
  #streamed = 0; // replies streamed and not yet passed to assistant

  constructor(c: ReadableStreamDefaultController<Uint8Array>) {
    this.#c = c;
  }

  emit(ev: Event): void {
    if (this.#closed) return;
    ev.timestamp = Date.now();
    try {
      this.#c.enqueue(encoder.encode(`data: ${encodeEvent(ev)}\n\n`));
    } catch {
      this.#closed = true; // the reader cancelled
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.#c.close();
    } catch {
      // already closed or cancelled
    }
  }

  /** Maps provider stream events to text and tool-call events. */
  onStream(ev: ProviderEvent): void {
    switch (ev.type) {
      case ProviderEventType.MessageStart:
        this.#parentId = crypto.randomUUID();
        this.#streamed++;
        break;
      case ProviderEventType.ContentDelta: {
        if (!ev.contentDelta) return;
        if (this.#textId === "") {
          this.#textId = this.#messageId();
          this.emit({ type: EventType.TextMessageStart, messageId: this.#textId, role: "assistant" });
        }
        this.emit({ type: EventType.TextMessageContent, messageId: this.#textId, delta: ev.contentDelta });
        break;
      }
      case ProviderEventType.ToolCallDelta: {
        const d = ev.toolCallDelta;
        if (!d || d.id === "") return;
        if (!this.#toolOpen.has(d.id)) {
          this.#toolOpen.add(d.id);
          this.#toolOrder.push(d.id);
          this.emit({ type: EventType.ToolCallStart, toolCallId: d.id, toolCallName: d.name, parentMessageId: this.#messageId() });
        }
        if (d.argumentsDelta) this.emit({ type: EventType.ToolCallArgs, toolCallId: d.id, delta: d.argumentsDelta });
        break;
      }
      case ProviderEventType.MessageStop:
        this.closeOpen();
        break;
    }
  }

  #messageId(): string {
    if (this.#parentId === "") this.#parentId = crypto.randomUUID();
    return this.#parentId;
  }

  /** Ends the text message and tool calls left open. */
  closeOpen(): void {
    if (this.#textId !== "") {
      this.emit({ type: EventType.TextMessageEnd, messageId: this.#textId });
      this.#textId = "";
    }
    for (const id of this.#toolOrder) this.emit({ type: EventType.ToolCallEnd, toolCallId: id });
    this.#toolOpen = new Set();
    this.#toolOrder = [];
  }

  /** Handles a new assistant reply: a streamed one is already out, any other is sent whole. */
  assistant(m: CoreMessage): void {
    if (this.#streamed > 0) {
      this.#streamed--;
      this.#parentId = "";
      return;
    }
    this.#replay(m);
  }

  /** Emits a whole assistant message that was not streamed. */
  #replay(m: CoreMessage): void {
    const id = crypto.randomUUID();
    let reasoning = "";
    for (const p of m.content) if (p.type === ContentType.Thinking && p.text) reasoning += p.text;
    if (reasoning !== "") {
      const rid = crypto.randomUUID();
      this.emit({ type: EventType.ReasoningStart, messageId: rid });
      this.emit({ type: EventType.ReasoningMessageStart, messageId: rid, role: "reasoning" });
      this.emit({ type: EventType.ReasoningMessageContent, messageId: rid, delta: reasoning });
      this.emit({ type: EventType.ReasoningMessageEnd, messageId: rid });
      this.emit({ type: EventType.ReasoningEnd, messageId: rid });
    }
    const text = messageText(m);
    if (text !== "") {
      this.emit({ type: EventType.TextMessageStart, messageId: id, role: "assistant" });
      this.emit({ type: EventType.TextMessageContent, messageId: id, delta: text });
      this.emit({ type: EventType.TextMessageEnd, messageId: id });
    }
    for (const c of m.toolCalls ?? []) {
      this.emit({ type: EventType.ToolCallStart, toolCallId: c.id, toolCallName: c.name, parentMessageId: id });
      const args = JSON.stringify(c.arguments) as string | undefined;
      if (args) this.emit({ type: EventType.ToolCallArgs, toolCallId: c.id, delta: args });
      this.emit({ type: EventType.ToolCallEnd, toolCallId: c.id });
    }
  }

  finish(input: RunAgentInput, st: State, out: Outcome | undefined): void {
    const ev: Event = { type: EventType.RunFinished, threadId: input.threadId, runId: input.runId };
    if (out) ev.outcome = out;
    const u = st.usage;
    if (u && usageTotal(u) > 0) {
      ev.usage = [
        {
          inputTokens: u.inputTokens,
          outputTokens: u.outputTokens,
          totalTokens: usageTotal(u),
          reasoningTokens: u.reasoningTokens ?? 0,
          cachedInputTokens: u.cacheReadTokens,
          cacheWriteInputTokens: u.cacheCreationTokens,
        },
      ];
    }
    this.emit(ev);
  }
}

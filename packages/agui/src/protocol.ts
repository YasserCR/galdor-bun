/**
 * AG-UI 1.0 wire types and the decoding of a run request.
 *
 * The types follow the protocol's JSON field names. Decoding is strict about
 * the type of every field the handler reads and ignores fields it does not
 * know, so a malformed request is answered with `400` before a stream opens.
 */

import type { JSONValue } from "@galdor/core/schema";

/** The AG-UI protocol version this package speaks. */
export const PROTOCOL_VERSION = "1.0";

/** The body of a run request. */
export interface RunAgentInput {
  threadId: string;
  runId: string;
  protocolVersion?: string;
  parentRunId?: string;
  /** The client's application state, as sent. */
  state?: JSONValue;
  messages: Message[];
  tools?: Tool[];
  context?: Context[];
  /** Properties the client forwards to the agent, as sent. */
  forwardedProps?: JSONValue;
  resume?: ResumeEntry[];
}

/**
 * One conversation message. `role` selects which fields apply: user and tool
 * content may be a string or a list of content parts; developer, system and
 * assistant content is a string.
 */
export interface Message {
  id: string;
  role: string;
  content?: JSONValue;
  name?: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  error?: string;
}

/** One part of multimodal content. */
export interface ContentPart {
  type: string;
  text?: string;
  source?: ContentSource;
}

/** Locates the data of an image, audio, video or document part. */
export interface ContentSource {
  /** `data`, `url` or `file`. */
  type: string;
  value: string;
  mimeType?: string;
}

/** A call an assistant message made. */
export interface ToolCall {
  id: string;
  type: string;
  function: FunctionCall;
}

/** Names the tool and carries its arguments as a JSON string. */
export interface FunctionCall {
  name: string;
  arguments: string;
}

/** A tool the client offers and runs itself. */
export interface Tool {
  name: string;
  description: string;
  parameters?: JSONValue;
}

/** A piece of application context for the agent. */
export interface Context {
  description: string;
  value: string;
}

/** Answers an interrupt from the previous run. */
export interface ResumeEntry {
  interruptId: string;
  /** `resolved` or `cancelled`. */
  status: string;
  payload?: JSONValue;
}

/** Asks the client for input before the run can continue. */
export interface Interrupt {
  id: string;
  reason: string;
  message?: string;
  toolCallId?: string;
  responseSchema?: JSONValue;
}

/** How a finished run ended. */
export interface Outcome {
  /** `success`, `interrupt` or `cancelled`. */
  type: string;
  pendingToolCallIds?: string[];
  interrupts?: Interrupt[];
}

/** The tokens a run used. */
export interface TokenUsage {
  provider?: string;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  reasoningTokens?: number;
  cachedInputTokens?: number;
  cacheWriteInputTokens?: number;
}

/** The event types this package emits. */
export const EventType = {
  RunStarted: "RUN_STARTED",
  RunFinished: "RUN_FINISHED",
  RunError: "RUN_ERROR",
  TextMessageStart: "TEXT_MESSAGE_START",
  TextMessageContent: "TEXT_MESSAGE_CONTENT",
  TextMessageEnd: "TEXT_MESSAGE_END",
  ToolCallStart: "TOOL_CALL_START",
  ToolCallArgs: "TOOL_CALL_ARGS",
  ToolCallEnd: "TOOL_CALL_END",
  ToolCallResult: "TOOL_CALL_RESULT",
  ReasoningStart: "REASONING_START",
  ReasoningEnd: "REASONING_END",
  ReasoningMessageStart: "REASONING_MESSAGE_START",
  ReasoningMessageContent: "REASONING_MESSAGE_CONTENT",
  ReasoningMessageEnd: "REASONING_MESSAGE_END",
} as const;
/** One of the {@link EventType} values. */
export type EventType = (typeof EventType)[keyof typeof EventType];

/**
 * One protocol event. `type` selects which fields are set; optional fields
 * are left out when empty, as the protocol requires.
 */
export interface Event {
  type: EventType;
  timestamp?: number;
  threadId?: string;
  runId?: string;
  parentRunId?: string;
  protocolVersion?: string;
  messageId?: string;
  role?: string;
  delta?: string;
  toolCallId?: string;
  toolCallName?: string;
  parentMessageId?: string;
  content?: string;
  outcome?: Outcome;
  usage?: TokenUsage[];
  message?: string;
  code?: string;
}

/**
 * Serialize an event with its fields in protocol order, leaving out empty
 * strings and absent values. `delta` and `content` are kept when empty.
 */
export function encodeEvent(ev: Event): string {
  const out: Record<string, unknown> = {};
  const str = (k: keyof Event, v: string | undefined): void => {
    if (v !== undefined && v !== "") out[k] = v;
  };
  out.type = ev.type;
  if (ev.timestamp) out.timestamp = ev.timestamp;
  str("threadId", ev.threadId);
  str("runId", ev.runId);
  str("parentRunId", ev.parentRunId);
  str("protocolVersion", ev.protocolVersion);
  str("messageId", ev.messageId);
  str("role", ev.role);
  if (ev.delta !== undefined) out.delta = ev.delta;
  str("toolCallId", ev.toolCallId);
  str("toolCallName", ev.toolCallName);
  str("parentMessageId", ev.parentMessageId);
  if (ev.content !== undefined) out.content = ev.content;
  if (ev.outcome) out.outcome = encodeOutcome(ev.outcome);
  if (ev.usage && ev.usage.length > 0) out.usage = ev.usage.map(encodeUsage);
  str("message", ev.message);
  str("code", ev.code);
  return JSON.stringify(out);
}

function encodeOutcome(o: Outcome): Record<string, unknown> {
  const out: Record<string, unknown> = { type: o.type };
  if (o.pendingToolCallIds && o.pendingToolCallIds.length > 0) out.pendingToolCallIds = o.pendingToolCallIds;
  if (o.interrupts && o.interrupts.length > 0) {
    out.interrupts = o.interrupts.map((i) => {
      const e: Record<string, unknown> = { id: i.id, reason: i.reason };
      if (i.message) e.message = i.message;
      if (i.toolCallId) e.toolCallId = i.toolCallId;
      if (i.responseSchema !== undefined && i.responseSchema !== null) e.responseSchema = i.responseSchema;
      return e;
    });
  }
  return out;
}

function encodeUsage(u: TokenUsage): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (u.provider) out.provider = u.provider;
  if (u.model) out.model = u.model;
  for (const k of [
    "inputTokens",
    "outputTokens",
    "totalTokens",
    "reasoningTokens",
    "cachedInputTokens",
    "cacheWriteInputTokens",
  ] as const) {
    if (u[k]) out[k] = u[k];
  }
  return out;
}

// ── Decoding ─────────────────────────────────────────────────────────────────

/** A request body that does not decode as a {@link RunAgentInput}. */
export class DecodeError extends Error {
  override name = "DecodeError";
}

type Obj = Record<string, unknown>;

function kind(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

/** An object, or an empty one for `null`, as a JSON decoder fills a struct. */
function object(v: unknown, at: string): Obj {
  if (v === null || v === undefined) return {};
  if (typeof v !== "object" || Array.isArray(v)) throw new DecodeError(`${at}: cannot decode ${kind(v)} as an object`);
  return v as Obj;
}

/** A string field; absent and `null` read as `""`. */
function string(o: Obj, key: string, at: string): string {
  const v = o[key];
  if (v === undefined || v === null) return "";
  if (typeof v !== "string") throw new DecodeError(`${at}${key}: cannot decode ${kind(v)} as a string`);
  return v;
}

/** A list field; absent and `null` read as undefined. */
function list<T>(o: Obj, key: string, at: string, each: (v: unknown, at: string) => T): T[] | undefined {
  const v = o[key];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) throw new DecodeError(`${at}${key}: cannot decode ${kind(v)} as a list`);
  return v.map((e, i) => each(e, `${at}${key}[${i}]`));
}

/** A raw JSON field; absent reads as undefined, `null` is kept. */
function raw(o: Obj, key: string): JSONValue | undefined {
  return key in o ? (o[key] as JSONValue) : undefined;
}

/**
 * Decode a parsed request body. Absent and `null` fields read as empty;
 * fields of the wrong type are a {@link DecodeError}.
 */
export function decodeRunAgentInput(body: unknown): RunAgentInput {
  const o = object(body, "body");
  const out: RunAgentInput = {
    threadId: string(o, "threadId", ""),
    runId: string(o, "runId", ""),
    messages: list(o, "messages", "", decodeMessage) ?? [],
  };
  const pv = string(o, "protocolVersion", "");
  if (pv) out.protocolVersion = pv;
  const parent = string(o, "parentRunId", "");
  if (parent) out.parentRunId = parent;
  const state = raw(o, "state");
  if (state !== undefined && state !== null) out.state = state;
  const fwd = raw(o, "forwardedProps");
  if (fwd !== undefined && fwd !== null) out.forwardedProps = fwd;
  const tools = list(o, "tools", "", (v, at) => {
    const t = object(v, at);
    const tool: Tool = { name: string(t, "name", `${at}.`), description: string(t, "description", `${at}.`) };
    const params = raw(t, "parameters");
    if (params !== undefined && params !== null) tool.parameters = params;
    return tool;
  });
  if (tools) out.tools = tools;
  const context = list(o, "context", "", (v, at) => {
    const c = object(v, at);
    return { description: string(c, "description", `${at}.`), value: string(c, "value", `${at}.`) };
  });
  if (context) out.context = context;
  const resume = list(o, "resume", "", (v, at) => {
    const r = object(v, at);
    const e: ResumeEntry = { interruptId: string(r, "interruptId", `${at}.`), status: string(r, "status", `${at}.`) };
    const payload = raw(r, "payload");
    if (payload !== undefined && payload !== null) e.payload = payload;
    return e;
  });
  if (resume) out.resume = resume;
  return out;
}

function decodeMessage(v: unknown, at: string): Message {
  const o = object(v, at);
  const p = `${at}.`;
  const m: Message = { id: string(o, "id", p), role: string(o, "role", p) };
  const content = raw(o, "content");
  if (content !== undefined) m.content = content;
  const name = string(o, "name", p);
  if (name) m.name = name;
  const calls = list(o, "toolCalls", p, (cv, cat) => {
    const c = object(cv, cat);
    const f = object(c.function, `${cat}.function`);
    return {
      id: string(c, "id", `${cat}.`),
      type: string(c, "type", `${cat}.`),
      function: { name: string(f, "name", `${cat}.function.`), arguments: string(f, "arguments", `${cat}.function.`) },
    };
  });
  if (calls && calls.length > 0) m.toolCalls = calls;
  const tcid = string(o, "toolCallId", p);
  if (tcid) m.toolCallId = tcid;
  const error = string(o, "error", p);
  if (error) m.error = error;
  return m;
}

/**
 * Read a string-or-parts content field as text or as text and image parts.
 * Parts of other kinds are an error.
 */
export function decodeContent(content: JSONValue | undefined): { text: string; parts?: ContentPart[] } {
  if (content === undefined || content === null) return { text: "" };
  if (typeof content === "string") return { text: content };
  const bad = (): never => {
    throw new Error("content must be a string or a list of content parts");
  };
  if (!Array.isArray(content)) return bad();
  const parts: ContentPart[] = [];
  for (const v of content) {
    let part: ContentPart;
    try {
      const o = object(v, "part");
      part = { type: string(o, "type", ""), text: string(o, "text", "") };
      if (o.source !== undefined && o.source !== null) {
        const s = object(o.source, "source");
        const src: ContentSource = { type: string(s, "type", ""), value: string(s, "value", "") };
        const mime = string(s, "mimeType", "");
        if (mime) src.mimeType = mime;
        part.source = src;
      }
    } catch {
      return bad();
    }
    parts.push(part);
  }
  for (const p of parts) {
    switch (p.type) {
      case "text":
        break;
      case "image":
        if (!p.source || p.source.value === "") throw new Error("image part without a source");
        if (p.source.type !== "data" && p.source.type !== "url") {
          throw new Error(`image source type ${JSON.stringify(p.source.type)} is not supported`);
        }
        break;
      default:
        throw new Error(`content part type ${JSON.stringify(p.type)} is not supported`);
    }
  }
  return { text: "", parts };
}

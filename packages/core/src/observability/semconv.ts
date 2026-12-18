/**
 * Mappings to the OpenTelemetry GenAI semantic conventions, and the codec for
 * the content attributes (`gen_ai.input.messages`, `gen_ai.output.messages`,
 * `gen_ai.tool.definitions`).
 *
 * @module
 */

import { APIError } from "../provider/errors.ts";
import {
  type Citation,
  type ContentPart,
  ContentType,
  type Grounding,
  type ImageContent,
  type JSONValue,
  type Message,
  type ProviderToolContent,
  type ProviderToolKind,
  Role,
  type Source,
  StopReason,
  type ToolCall,
  type ToolDef,
} from "../schema/index.ts";

/**
 * Maps an adapter's `name()` to the `gen_ai.provider.name` value the GenAI
 * semantic conventions define for it. Names with no well-known value pass
 * through unchanged.
 */
export function semconvProviderName(name: string): string {
  switch (name.toLowerCase()) {
    case "google":
    case "gemini":
      return "gcp.gemini";
    case "vertex":
    case "vertex_ai":
      return "gcp.vertex_ai";
    case "bedrock":
      return "aws.bedrock";
    case "xai":
    case "grok":
      return "x_ai";
    case "moonshot":
      return "moonshot_ai";
  }
  return name;
}

/** Maps a galdor stop reason to the finish reason the conventions define. Unknown reasons pass through. */
export function semconvFinishReason(r: string): string {
  switch (r) {
    case StopReason.EndTurn:
    case StopReason.StopSequence:
      return "stop";
    case StopReason.MaxTokens:
      return "length";
    case StopReason.ToolUse:
      return "tool_call";
    case StopReason.Refusal:
      return "content_filter";
  }
  return r;
}

const API_ERROR_TYPES: Record<string, string> = {
  auth: "auth",
  rate_limited: "rate_limited",
  context_window: "context_window_exceeded",
  invalid_request: "invalid_request",
  server: "server_error",
  unsupported: "unsupported",
};

/**
 * Names a failure for `error.type`: the provider error kind when there is one
 * (looked up through the `cause` chain), `"canceled"` / `"timeout"` for an
 * aborted signal, or `"_OTHER"`.
 */
export function errorType(err: unknown): string {
  let cur: unknown = err;
  for (let depth = 0; depth < 8 && cur !== undefined && cur !== null; depth++) {
    if (cur instanceof APIError) {
      const t = API_ERROR_TYPES[cur.kind];
      if (t !== undefined) return t;
    }
    if (typeof cur === "object") {
      const name = (cur as { name?: unknown }).name;
      if (name === "AbortError") return "canceled";
      if (name === "TimeoutError") return "timeout";
    }
    cur = typeof cur === "object" ? (cur as { cause?: unknown }).cause : undefined;
  }
  return "_OTHER";
}

/**
 * The `gen_ai.token.modality` of a request's input tokens: `"text"`, or
 * `"unknown"` when the request also carries images, whose share of the count
 * the providers don't report.
 */
export function inputModality(msgs: readonly Message[]): string {
  for (const m of msgs) {
    for (const p of m.content ?? []) {
      if (p.type === ContentType.Image) return "unknown";
    }
  }
  return "text";
}

// Part types galdor writes beyond the ones the conventions define.
const PART_REDACTED_REASONING = "galdor.redacted_reasoning";
const PART_PROVIDER_TOOL_CALL = "galdor.provider_tool_call";
const PART_PROVIDER_TOOL_RESULT = "galdor.provider_tool_result";
const PART_OTHER = "_OTHER";

/** A message in the conventions' format. `cache_control` is a galdor extension. */
interface SemconvMessage {
  role: string;
  parts: SemconvPart[];
  name?: string;
  cache_control?: { type: string };
}

/**
 * One part of a message. `signature`, `arguments_raw`, `type_original`,
 * `provider_tool` and `grounding` are galdor extensions: `provider_tool`
 * carries a provider tool part, `grounding` a text part's citations.
 */
interface SemconvPart {
  type: string;
  type_original?: string;
  content?: string;
  id?: string;
  name?: string;
  arguments?: JSONValue;
  arguments_raw?: string;
  response?: JSONValue;
  modality?: string;
  mime_type?: string;
  uri?: string;
  signature?: string;
  provider_tool?: { [key: string]: JSONValue };
  grounding?: { [key: string]: JSONValue };
}

interface SemconvToolDef {
  type: string;
  name: string;
  description?: string;
  parameters?: JSONValue;
  parameters_raw?: string;
}

/**
 * Builds a part with its properties in a fixed order, leaving out the empty
 * ones, so the encoding is stable.
 */
function part(fields: SemconvPart): SemconvPart {
  const out: SemconvPart = { type: fields.type };
  if (fields.type_original) out.type_original = fields.type_original;
  if (fields.content) out.content = fields.content;
  if (fields.id) out.id = fields.id;
  if (fields.name) out.name = fields.name;
  if (fields.arguments !== undefined) out.arguments = fields.arguments;
  if (fields.arguments_raw) out.arguments_raw = fields.arguments_raw;
  if (fields.response !== undefined) out.response = fields.response;
  if (fields.modality) out.modality = fields.modality;
  if (fields.mime_type) out.mime_type = fields.mime_type;
  if (fields.uri) out.uri = fields.uri;
  if (fields.signature) out.signature = fields.signature;
  if (fields.provider_tool !== undefined) out.provider_tool = fields.provider_tool;
  if (fields.grounding !== undefined) out.grounding = fields.grounding;
  return out;
}

// Provider tool content and grounding are written with snake_case keys in a
// fixed order, empty fields left out, so the encoding is stable and matches
// the Go library's.

function encodeSource(src: Source): { [key: string]: JSONValue } {
  const out: { [key: string]: JSONValue } = { url: src.url };
  if (src.title) out.title = src.title;
  return out;
}

function encodeProviderTool(c: ProviderToolContent): { [key: string]: JSONValue } {
  const out: { [key: string]: JSONValue } = {};
  if (c.id) out.id = c.id;
  if (c.kind) out.kind = c.kind;
  if (c.name) out.name = c.name;
  if (c.input !== undefined) out.input = c.input;
  if (c.sources && c.sources.length > 0) out.sources = c.sources.map(encodeSource);
  if (c.output) out.output = c.output;
  if (c.error) out.error = c.error;
  if (c.container) out.container = c.container;
  if (c.provider) out.provider = c.provider;
  if (c.raw !== undefined) out.raw = c.raw;
  return out;
}

function encodeGrounding(g: Grounding): { [key: string]: JSONValue } {
  const citations = (g.citations ?? []).map((c): { [key: string]: JSONValue } => {
    const out: { [key: string]: JSONValue } = { url: c.url };
    if (c.title) out.title = c.title;
    if (c.citedText) out.cited_text = c.citedText;
    if (c.start) out.start = c.start;
    if (c.end) out.end = c.end;
    return out;
  });
  const out: { [key: string]: JSONValue } = { citations };
  if (g.provider) out.provider = g.provider;
  if (g.raw !== undefined) out.raw = g.raw;
  return out;
}

function str(v: JSONValue | undefined): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}

function num(v: JSONValue | undefined): number | undefined {
  return typeof v === "number" && v !== 0 ? v : undefined;
}

function decodeSources(v: JSONValue | undefined): Source[] | undefined {
  if (!Array.isArray(v) || v.length === 0) return undefined;
  return v.map((x) => {
    const o = (x ?? {}) as { [key: string]: JSONValue };
    const src: Source = { url: str(o.url) ?? "" };
    const title = str(o.title);
    if (title !== undefined) src.title = title;
    return src;
  });
}

function decodeProviderTool(o: { [key: string]: JSONValue } | undefined): ProviderToolContent | undefined {
  if (o === undefined || o === null || typeof o !== "object") return undefined;
  const c: ProviderToolContent = {};
  const id = str(o.id);
  if (id !== undefined) c.id = id;
  const kind = str(o.kind);
  if (kind !== undefined) c.kind = kind as ProviderToolKind;
  const name = str(o.name);
  if (name !== undefined) c.name = name;
  if (o.input !== undefined) c.input = o.input;
  const sources = decodeSources(o.sources);
  if (sources !== undefined) c.sources = sources;
  const output = str(o.output);
  if (output !== undefined) c.output = output;
  const error = str(o.error);
  if (error !== undefined) c.error = error;
  const container = str(o.container);
  if (container !== undefined) c.container = container;
  const provider = str(o.provider);
  if (provider !== undefined) c.provider = provider;
  if (o.raw !== undefined) c.raw = o.raw;
  return c;
}

function decodeGrounding(o: { [key: string]: JSONValue } | undefined): Grounding | undefined {
  if (o === undefined || o === null || typeof o !== "object") return undefined;
  const citations = (Array.isArray(o.citations) ? o.citations : []).map((x) => {
    const r = (x ?? {}) as { [key: string]: JSONValue };
    const c: Citation = { url: str(r.url) ?? "" };
    const title = str(r.title);
    if (title !== undefined) c.title = title;
    const cited = str(r.cited_text);
    if (cited !== undefined) c.citedText = cited;
    // A zero start is left out of the encoding; a span with an end starts at 0.
    const end = num(r.end);
    const start = num(r.start) ?? (end !== undefined ? 0 : undefined);
    if (start !== undefined) c.start = start;
    if (end !== undefined) c.end = end;
    return c;
  });
  const g: Grounding = { citations };
  const provider = str(o.provider);
  if (provider !== undefined) g.provider = provider;
  if (o.raw !== undefined) g.raw = o.raw;
  return g;
}

function toBase64(data: Uint8Array): string {
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64");
}

function fromBase64(s: string): Uint8Array {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s) || s.length % 4 !== 0) {
    throw new Error("blob part: invalid base64 content");
  }
  return new Uint8Array(Buffer.from(s, "base64"));
}

/** Converts content parts. Reasoning is dropped unless `withReasoning` is set. */
function contentParts(content: readonly ContentPart[], withReasoning: boolean): SemconvPart[] {
  const out: SemconvPart[] = [];
  for (const p of content) {
    switch (p.type) {
      case ContentType.Text:
        out.push(part({ type: "text", content: p.text ?? "", ...(p.grounding ? { grounding: encodeGrounding(p.grounding) } : {}) }));
        break;
      case ContentType.ProviderToolCall:
        out.push(part({ type: PART_PROVIDER_TOOL_CALL, ...(p.providerTool ? { provider_tool: encodeProviderTool(p.providerTool) } : {}) }));
        break;
      case ContentType.ProviderToolResult:
        out.push(
          part({ type: PART_PROVIDER_TOOL_RESULT, ...(p.providerTool ? { provider_tool: encodeProviderTool(p.providerTool) } : {}) }),
        );
        break;
      case ContentType.Thinking:
        if (withReasoning) out.push(part({ type: "reasoning", content: p.text ?? "", signature: p.signature ?? "" }));
        break;
      case ContentType.RedactedThinking:
        if (withReasoning) out.push(part({ type: PART_REDACTED_REASONING, signature: p.signature ?? "" }));
        break;
      case ContentType.Image: {
        const img = p.image;
        if (!img) break;
        if (img.data && img.data.length > 0) {
          out.push(part({ type: "blob", content: toBase64(img.data), modality: "image", mime_type: img.media ?? "", uri: img.url ?? "" }));
        } else {
          out.push(part({ type: "uri", modality: "image", mime_type: img.media ?? "", uri: img.url ?? "" }));
        }
        break;
      }
      default:
        out.push(part({ type: PART_OTHER, type_original: String(p.type), content: p.text ?? "", signature: p.signature ?? "" }));
    }
  }
  return out;
}

/**
 * Converts a message. A tool message becomes a single `tool_call_response`
 * part whose response is the text, or the list of parts when the result is
 * not a single text part.
 */
function toSemconv(m: Message, withReasoning: boolean): SemconvMessage {
  const content = m.content ?? [];
  let parts: SemconvPart[];
  if (m.role === Role.Tool) {
    let response: JSONValue | undefined;
    const only = content[0];
    if (content.length === 1 && only !== undefined && only.type === ContentType.Text) {
      response = only.text ?? "";
    } else if (content.length > 0) {
      response = contentParts(content, withReasoning) as unknown as JSONValue;
    }
    parts = [part({ type: "tool_call_response", id: m.toolCallId ?? "", ...(response !== undefined ? { response } : {}) })];
  } else {
    parts = contentParts(content, withReasoning);
  }
  for (const tc of m.toolCalls ?? []) {
    parts.push(
      part({
        type: "tool_call",
        id: tc.id,
        name: tc.name,
        ...(tc.arguments !== undefined ? { arguments: tc.arguments } : {}),
        signature: tc.signature ?? "",
      }),
    );
  }
  const sm: SemconvMessage = { role: m.role, parts };
  if (m.name) sm.name = m.name;
  if (m.cacheControl) sm.cache_control = m.cacheControl;
  return sm;
}

/** Rebuilds content parts and tool calls. */
function fromParts(parts: readonly SemconvPart[]): { content: ContentPart[]; calls: ToolCall[] } {
  const content: ContentPart[] = [];
  const calls: ToolCall[] = [];
  for (const p of parts) {
    switch (p.type) {
      case "text": {
        const text: ContentPart = { type: ContentType.Text, text: p.content ?? "" };
        const grounding = decodeGrounding(p.grounding);
        if (grounding !== undefined) text.grounding = grounding;
        content.push(text);
        break;
      }
      case PART_PROVIDER_TOOL_CALL:
      case PART_PROVIDER_TOOL_RESULT: {
        const pt: ContentPart = {
          type: p.type === PART_PROVIDER_TOOL_CALL ? ContentType.ProviderToolCall : ContentType.ProviderToolResult,
        };
        const providerTool = decodeProviderTool(p.provider_tool);
        if (providerTool !== undefined) pt.providerTool = providerTool;
        content.push(pt);
        break;
      }
      case "reasoning":
        content.push({ type: ContentType.Thinking, text: p.content ?? "", ...(p.signature ? { signature: p.signature } : {}) });
        break;
      case PART_REDACTED_REASONING:
        content.push({ type: ContentType.RedactedThinking, ...(p.signature ? { signature: p.signature } : {}) });
        break;
      case "blob": {
        const image: ImageContent = { data: fromBase64(p.content ?? "") };
        if (p.uri) image.url = p.uri;
        if (p.mime_type) image.media = p.mime_type;
        content.push({ type: ContentType.Image, image });
        break;
      }
      case "uri": {
        const image: ImageContent = {};
        if (p.uri) image.url = p.uri;
        if (p.mime_type) image.media = p.mime_type;
        content.push({ type: ContentType.Image, image });
        break;
      }
      case "tool_call": {
        const args: JSONValue = p.arguments_raw ? p.arguments_raw : (p.arguments ?? null);
        const call: ToolCall = { id: p.id ?? "", name: p.name ?? "", arguments: args };
        if (p.signature) call.signature = p.signature;
        calls.push(call);
        break;
      }
      case PART_OTHER:
        content.push({
          type: (p.type_original ?? "") as ContentType,
          ...(p.content ? { text: p.content } : {}),
          ...(p.signature ? { signature: p.signature } : {}),
        });
        break;
    }
  }
  return { content, calls };
}

function isPartList(v: unknown): v is SemconvPart[] {
  return Array.isArray(v) && v.every((x) => x !== null && typeof x === "object" && typeof (x as { type?: unknown }).type === "string");
}

function fromSemconv(sm: SemconvMessage): Message {
  if (sm === null || typeof sm !== "object" || typeof sm.role !== "string") {
    throw new Error("message has no role");
  }
  const m: Message = { role: sm.role as Role, content: [] };
  if (sm.name) m.name = sm.name;
  if (sm.cache_control) m.cacheControl = sm.cache_control;
  let parts = Array.isArray(sm.parts) ? sm.parts : [];
  if (m.role === Role.Tool) {
    const rest: SemconvPart[] = [];
    for (const p of parts) {
      if (p.type !== "tool_call_response") {
        rest.push(p);
        continue;
      }
      if (p.id) m.toolCallId = p.id;
      const r = p.response;
      if (r === undefined || r === null) continue;
      if (typeof r === "string") {
        m.content.push({ type: ContentType.Text, text: r });
      } else if (isPartList(r)) {
        m.content.push(...fromParts(r).content);
      } else {
        // A response written by another instrumentation.
        m.content.push({ type: ContentType.Text, text: JSON.stringify(r) });
      }
    }
    parts = rest;
  }
  const { content, calls } = fromParts(parts);
  m.content.push(...content);
  if (calls.length > 0) m.toolCalls = calls;
  return m;
}

/**
 * Renders a request's messages as `gen_ai.input.messages`. System messages
 * stay in place with role `"system"`: galdor carries them in the chat history,
 * which the conventions record there rather than in
 * `gen_ai.system_instructions`. Reasoning sent back with earlier assistant
 * turns is included only with `withReasoning` (default `true`).
 */
export function encodeInputMessages(msgs: readonly Message[], withReasoning = true): string {
  return encodeJSON(msgs.map((m) => toSemconv(m, withReasoning)));
}

/**
 * Renders the response message as `gen_ai.output.messages`, or `""` when it has
 * nothing to record. Reasoning is included only with `withReasoning`.
 */
export function encodeOutputMessage(m: Message, withReasoning: boolean): string {
  const sm = toSemconv({ ...m, role: m.role || Role.Assistant }, withReasoning);
  if (sm.parts.length === 0) return "";
  return encodeJSON([sm]);
}

/** Renders the request's tools as `gen_ai.tool.definitions`, or `""` when there are none. */
export function encodeToolDefinitions(tools: readonly ToolDef[]): string {
  return encodeJSON(
    tools.map((t) => {
      const d: SemconvToolDef = { type: "function", name: t.name };
      if (t.description) d.description = t.description;
      if (t.schema !== undefined) d.parameters = t.schema;
      return d;
    }),
  );
}

function encodeJSON(v: readonly unknown[]): string {
  if (v.length === 0) return "";
  try {
    return JSON.stringify(v);
  } catch {
    return "";
  }
}

function decodeMessages(raw: string): Message[] {
  let sms: unknown;
  try {
    sms = JSON.parse(raw);
  } catch (err) {
    throw new Error(`observability: decode messages: ${(err as Error).message}`);
  }
  if (!Array.isArray(sms)) throw new Error("observability: decode messages: not a JSON array");
  try {
    return sms.map((sm) => fromSemconv(sm as SemconvMessage));
  } catch (err) {
    throw new Error(`observability: decode messages: ${(err as Error).message}`);
  }
}

/**
 * Rebuilds the request messages from a recorded `gen_ai.input.messages`
 * attribute.
 *
 * @param raw - The attribute value.
 * @returns The request messages.
 * @throws Error if `raw` is not a JSON array of messages.
 */
export function decodeInputMessages(raw: string): Message[] {
  return decodeMessages(raw);
}

/**
 * Rebuilds the response messages from a recorded `gen_ai.output.messages`
 * attribute. galdor records one.
 *
 * @param raw - The attribute value.
 * @returns The response messages.
 * @throws Error if `raw` is not a JSON array of messages.
 */
export function decodeOutputMessages(raw: string): Message[] {
  return decodeMessages(raw);
}

/**
 * Rebuilds the request's tools from a recorded `gen_ai.tool.definitions`
 * attribute.
 *
 * @param raw - The attribute value.
 * @returns The tool definitions. A definition recorded without parameters gets a `null` schema.
 * @throws Error if `raw` is not a JSON array of tool definitions.
 */
export function decodeToolDefinitions(raw: string): ToolDef[] {
  let defs: unknown;
  try {
    defs = JSON.parse(raw);
  } catch (err) {
    throw new Error(`observability: decode tool definitions: ${(err as Error).message}`);
  }
  if (!Array.isArray(defs)) throw new Error("observability: decode tool definitions: not a JSON array");
  return defs.map((d: SemconvToolDef) => ({
    name: d?.name ?? "",
    description: d?.description ?? "",
    schema: d?.parameters_raw ? d.parameters_raw : (d?.parameters ?? null),
  }));
}

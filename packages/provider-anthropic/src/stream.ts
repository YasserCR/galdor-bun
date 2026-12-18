/**
 * Anthropic streaming over Server-Sent Events.
 *
 * Translates Anthropic's SSE event sequence (`message_start`, `content_block_*`,
 * `message_delta`, `message_stop`) into galdor's provider {@link Event} stream
 * ({@link EventType.MessageStart}, {@link EventType.ContentDelta},
 * {@link EventType.ToolCallDelta}, {@link EventType.MessageStop}). The bytes
 * arrive in arbitrary chunks, so the reader buffers and splits on the blank-line
 * delimiter that separates SSE messages. A 2xx body that carries no SSE frame
 * at all (a plain message, an error envelope, an HTML page) fails with the start
 * of the body instead of reading as an empty answer. Consume the result with
 * `for await`, or fold it back into a single Response with `collectStream`.
 *
 * Thinking, server tool blocks and citations are not forwarded live: they ride
 * the terminal {@link EventType.MessageStop}. When the reply holds a server tool
 * block or cited text, that event's message carries the whole reply, every
 * block but client tool calls, in the order the API sent them.
 */

import { type Event, EventType, fetchWithHeaderTimeout } from "@galdor/core/provider";
import {
  type ContentPart,
  ContentType,
  type JSONValue,
  type Message,
  type ProviderToolKind,
  Role,
  type StopReason,
  type Usage,
} from "@galdor/core/schema";
import { type MessageRequest, messageFromWire, serverToolKinds, type WireBlock } from "./convert.ts";
import { classifyStreamError, normalizeHTTPError } from "./errors.ts";
import { isServerToolResult } from "./providertools.ts";

/**
 * Token-count fields shared by the `message_start` and `message_delta` usage
 * objects. Cache counts are reported only when prompt caching is in play, so
 * every field is optional.
 */
interface WireUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  /** Server tool calls, billed apart from tokens. */
  server_tool_use?: { web_search_requests?: number } | null;
}

/** The code execution container a response runs code in. */
interface WireContainer {
  id?: string;
}

/**
 * Decoded payload of a single SSE `data:` line. Fields are populated selectively
 * depending on `type`; the inline comments note which event each group belongs to.
 */
interface SSEEvent {
  type: string;
  // message_start
  message?: { id?: string; model?: string; usage?: WireUsage; container?: WireContainer | null };
  // content_block_start
  index?: number;
  content_block?: {
    type?: string;
    id?: string;
    name?: string;
    thinking?: string;
    signature?: string;
    data?: string;
    [key: string]: JSONValue | undefined;
  };
  // content_block_delta, message_delta
  delta?: {
    type?: string;
    text?: string;
    partial_json?: string;
    stop_reason?: string;
    thinking?: string;
    signature?: string;
    citation?: JSONValue;
    container?: WireContainer | null;
  };
  // message_delta
  usage?: WireUsage;
  // error
  error?: { type?: string; message?: string };
}

/** A zero-valued usage accumulator to fill in as the stream reports token counts. */
function emptyUsage(): Usage {
  return { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 };
}

/**
 * Fold any cache token counts from a wire usage object into the running usage,
 * so streamed usage matches the non-streaming path. Counts are reported only
 * when present, so each is applied only when non-zero.
 */
function foldCacheUsage(usage: Usage, wire: WireUsage | undefined): void {
  if (wire?.cache_creation_input_tokens) usage.cacheCreationTokens = wire.cache_creation_input_tokens;
  if (wire?.cache_read_input_tokens) usage.cacheReadTokens = wire.cache_read_input_tokens;
  if (wire?.server_tool_use?.web_search_requests) usage.webSearches = wire.server_tool_use.web_search_requests;
}

/**
 * One streamed content block. `start` is the block as `content_block_start`
 * sent it; the other fields gather its deltas across the stream. Thinking and
 * signature fragments are kept here rather than forwarded as live events;
 * `data` is a redacted block's opaque payload. `text`, `input` and `citations`
 * rebuild the whole block when the reply holds server tool blocks or
 * citations, which go back to the API as it sent them.
 */
interface BlockState {
  kind: string;
  start: { [key: string]: JSONValue | undefined };
  thinking: string;
  signature: string;
  data: string;
  text: string;
  input: string;
  citations: JSONValue[];
}

/** Report whether the streamed reply holds a server tool block or a cited text block. */
function structured(blocks: Map<number, BlockState>): boolean {
  for (const b of blocks.values()) {
    if (b.kind === "server_tool_use" || isServerToolResult(b.kind) || b.citations.length > 0) return true;
  }
  return false;
}

/**
 * Rebuild a streamed block as a non-streamed reply would hold it, or
 * `undefined` for a client tool call, which the tool call deltas carry, and for
 * a block kind this adapter does not decode.
 */
function rebuild(b: BlockState): WireBlock | undefined {
  if (b.kind === "text") {
    const wb: WireBlock = { type: "text", text: b.text };
    if (b.citations.length > 0) wb.citations = b.citations;
    return wb;
  }
  if (b.kind === "thinking") return { type: "thinking", thinking: b.thinking, signature: b.signature };
  if (b.kind === "redacted_thinking") return { type: "redacted_thinking", data: b.data };
  if (b.kind === "server_tool_use" || isServerToolResult(b.kind)) {
    const raw: WireBlock = { ...b.start, type: b.kind };
    if (b.kind === "server_tool_use" && b.input !== "") {
      try {
        raw.input = JSON.parse(b.input) as JSONValue;
      } catch {
        // Input that is not valid JSON leaves the block as it started.
      }
    }
    return raw;
  }
  return undefined;
}

/**
 * Build the terminal assistant {@link Message}, or `undefined` when it would be
 * empty.
 *
 * When the reply holds a server tool block or cited text, the message carries
 * every streamed block but client tool calls, decoded as a non-streamed reply's
 * are, in wire order. Otherwise the assistant text rides the content deltas,
 * so the message holds only the turn's thinking parts; downstream
 * `collectStream` harvests them from here. Each thinking block stays a separate
 * part with its own signature, in wire order: the API verifies every signature
 * when the turn is sent back, so blocks can't be merged. A signed block is kept
 * even when its text is empty, which is what models that omit the thinking text
 * by default stream.
 */
function stopMessage(blocks: Map<number, BlockState>, kinds: Map<string, ProviderToolKind>, container: string): Message | undefined {
  const order = [...blocks.keys()].sort((a, b) => a - b);
  if (structured(blocks)) {
    const wire: WireBlock[] = [];
    for (const i of order) {
      const wb = rebuild(blocks.get(i)!);
      if (wb) wire.push(wb);
    }
    const message = messageFromWire(wire, kinds, container);
    return message.content.length > 0 ? message : undefined;
  }
  const content: ContentPart[] = [];
  for (const i of order) {
    const b = blocks.get(i)!;
    if (b.kind === "redacted_thinking" && b.data !== "") {
      content.push({ type: ContentType.RedactedThinking, signature: b.data });
    } else if (b.kind === "thinking" && (b.thinking !== "" || b.signature !== "")) {
      content.push({ type: ContentType.Thinking, text: b.thinking, signature: b.signature });
    }
  }
  return content.length > 0 ? { role: Role.Assistant, content } : undefined;
}

/**
 * Map a raw Anthropic stop-reason string to a {@link StopReason}. Known reasons
 * map to themselves; empty and unknown values pass through unchanged (matching
 * the non-streaming path) rather than being coerced to `end_turn`.
 */
function normalizeStopReason(s: string | undefined): StopReason {
  switch (s) {
    case "end_turn":
    case "max_tokens":
    case "tool_use":
    case "stop_sequence":
    case "refusal":
    case "pause_turn":
      return s;
    default:
      return (s ?? "") as StopReason;
  }
}

/**
 * POST a streaming `/v1/messages` request and yield galdor provider events.
 *
 * Sends the request with `stream: true` already set on `body`, then reads the
 * SSE response incrementally: each complete event block is parsed and converted
 * into zero or more {@link Event}s. Running token usage, the model name, and the
 * stop reason are accumulated across the stream and emitted as a final
 * {@link EventType.MessageStop} once the body is exhausted.
 *
 * @param url - Full messages endpoint to POST to.
 * @param headers - Request headers, including auth and content type.
 * @param body - The wire request; its `stream` flag should already be true.
 * @param signal - Optional abort signal to cancel the in-flight request.
 * @returns An async generator of provider events, ending with a MessageStop.
 * @throws {APIError} When the response status is not 2xx (see {@link normalizeHTTPError}).
 * @throws {Error} When a 2xx response carries no body, or a body without a
 * single SSE frame (the message holds the start of that body).
 * @example
 * for await (const ev of streamMessages(url, headers, wire, signal)) {
 *   if (ev.type === EventType.ContentDelta) process.stdout.write(ev.contentDelta);
 * }
 */
export async function* streamMessages(
  url: string,
  headers: Record<string, string>,
  body: MessageRequest,
  signal: AbortSignal | undefined,
  timeoutMs = 0,
): AsyncGenerator<Event> {
  const res = await fetchWithHeaderTimeout(
    url,
    { method: "POST", headers: { ...headers, accept: "text/event-stream" }, body: JSON.stringify(body) },
    timeoutMs,
    signal,
  );
  if (Math.floor(res.status / 100) !== 2) throw await normalizeHTTPError(res);
  if (!res.body) throw new Error("anthropic: streaming response had no body");

  // Maps a content-block index to its tool-call id so later input_json_delta
  // events (which carry only the index) can be attributed to the right call.
  const toolIndex = new Map<number, string>();
  const usage = emptyUsage();
  // Content blocks by index; thinking, server tool blocks and citations ride
  // the terminal message rather than the live stream.
  const blocks = new Map<number, BlockState>();
  const kinds = serverToolKinds(body);
  // The code execution container the response runs code in.
  const container = { id: "" };
  let model = "";
  // Empty until a message_delta reports one; passed through as-is (a stream
  // that ends without a stop_reason emits an empty reason).
  let stopReason = "" as StopReason;

  const decoder = new TextDecoder();
  const witness = new StreamWitness();
  let buffer = "";

  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    // SSE messages are separated by a blank line. Accept both LF and CRLF
    // framing, so a gateway or proxy that re-emits the stream with \r\n
    // boundaries parses cleanly.
    let m: RegExpExecArray | null;
    while ((m = FRAME_BOUNDARY.exec(buffer)) !== null) {
      const rawEvent = buffer.slice(0, m.index);
      buffer = buffer.slice(m.index + m[0].length);
      FRAME_BOUNDARY.lastIndex = 0;
      witness.observe(rawEvent);
      const data = parseDataLine(rawEvent);
      if (data === undefined) continue;
      // handleEvent throws on a mid-stream `error` frame; the throw propagates
      // through `yield*` to the `for await` consumer.
      yield* handleEvent(
        data,
        { toolIndex, usage, blocks, container },
        (m) => (model = m),
        (sr) => (stopReason = sr),
      );
    }
  }

  // A connection closed without a blank line after the final frame still
  // delivers that frame, so the closing message_delta (stop reason, usage) is
  // not dropped.
  buffer += decoder.decode();
  witness.observe(buffer);
  const tail = parseDataLine(buffer);
  if (tail !== undefined) {
    yield* handleEvent(
      tail,
      { toolIndex, usage, blocks, container },
      (m) => (model = m),
      (sr) => (stopReason = sr),
    );
  }

  // A 2xx that carried no stream at all is a failure with the body in it, not
  // an empty answer.
  const stray = witness.noStream();
  if (stray !== undefined) throw noStreamError(stray);

  const message = stopMessage(blocks, kinds, container.id);
  yield { type: EventType.MessageStop, stopReason, usage, model, ...(message ? { message } : {}) };
}

/** A blank line between SSE frames, under LF or CRLF line endings. */
const FRAME_BOUNDARY = /\r?\n\r?\n/g;

/** Caps how much of a non-SSE body is kept for the error. */
const STRAY_LIMIT = 240;

/**
 * Watches the lines of a response body: counts the SSE `event:`/`data:` frames and keeps
 * the start of whatever arrived that was not SSE at all, so a 2xx body with no
 * stream in it can fail with that body in the message.
 */
class StreamWitness {
  #frames = 0;
  #stray = "";

  /** Fold one block of raw body text into the tally. */
  observe(block: string): void {
    for (const raw of block.split("\n")) {
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      if (line === "" || line.startsWith(":")) continue;
      if (line.startsWith("event:") || line.startsWith("data:")) {
        this.#frames++;
        continue;
      }
      if (line.startsWith("id:") || line.startsWith("retry:")) continue;
      this.#keepStray(line);
    }
  }

  /** @returns The start of the body when it held no SSE frame, else `undefined`. */
  noStream(): string | undefined {
    return this.#frames > 0 ? undefined : this.#stray.trim();
  }

  #keepStray(line: string): void {
    if (this.#stray.length >= STRAY_LIMIT) return;
    if (this.#stray.length > 0) this.#stray += " ";
    const room = STRAY_LIMIT - this.#stray.length;
    this.#stray += line.length > room ? `${line.slice(0, room)}…` : line;
  }
}

/** Describe a successful response that was not a stream. */
function noStreamError(body: string): Error {
  if (body === "") return new Error("anthropic: the endpoint answered without a stream and with an empty body");
  return new Error(`anthropic: the endpoint answered without a stream: ${body}`);
}

/**
 * Extract and JSON-parse the `data:` payload from one SSE event block.
 *
 * Concatenates multiple `data:` lines within the block, ignores the terminal
 * `[DONE]` sentinel and empty payloads, and swallows parse failures.
 *
 * @returns The decoded event, or `undefined` when there is nothing to emit.
 */
function parseDataLine(rawEvent: string): SSEEvent | undefined {
  const dataParts: string[] = [];
  for (const raw of rawEvent.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw; // strip CR under CRLF framing
    if (line.startsWith("data:")) dataParts.push(line.slice(5).trimStart());
  }
  if (dataParts.length === 0) return undefined;
  const payload = dataParts.join("\n");
  if (payload === "" || payload === "[DONE]") return undefined;
  try {
    return JSON.parse(payload) as SSEEvent;
  } catch {
    return undefined;
  }
}

/**
 * Convert one decoded SSE event into galdor provider events, mutating the shared
 * accumulator state (tool-index map, usage, content blocks and container) and reporting the
 * model and stop reason through the supplied setters. Block-stop, message-stop
 * and ping events produce nothing mid-stream. Thinking and signature deltas are
 * accumulated silently rather than forwarded. An `error` frame throws.
 *
 * @throws {APIError} When the frame is a mid-stream `error` event.
 */
function* handleEvent(
  ev: SSEEvent,
  state: { toolIndex: Map<number, string>; usage: Usage; blocks: Map<number, BlockState>; container: { id: string } },
  setModel: (m: string) => void,
  setStop: (sr: StopReason) => void,
): Generator<Event> {
  switch (ev.type) {
    case "message_start": {
      const model = ev.message?.model ?? "";
      if (model) setModel(model);
      if (ev.message?.usage?.input_tokens) state.usage.inputTokens = ev.message.usage.input_tokens;
      foldCacheUsage(state.usage, ev.message?.usage);
      if (ev.message?.container?.id) state.container.id = ev.message.container.id;
      const responseId = ev.message?.id;
      yield { type: EventType.MessageStart, model, ...(responseId ? { responseId } : {}), usage: { ...state.usage } };
      break;
    }
    case "content_block_start": {
      const cb = ev.content_block;
      // A block start replaces whatever was tracked at its index.
      state.blocks.set(ev.index ?? 0, {
        kind: cb?.type ?? "",
        start: cb ?? {},
        thinking: cb?.thinking ?? "",
        signature: cb?.signature ?? "",
        data: cb?.data ?? "",
        text: "",
        input: "",
        citations: [],
      });
      if (cb?.type === "tool_use" && typeof ev.index === "number") {
        const id = cb.id ?? "";
        state.toolIndex.set(ev.index, id);
        yield { type: EventType.ToolCallDelta, toolCallDelta: { id, name: cb.name ?? "", argumentsDelta: "" } };
      }
      break;
    }
    case "content_block_delta": {
      const d = ev.delta;
      const b = state.blocks.get(ev.index ?? 0);
      if (d?.type === "text_delta" && d.text) {
        if (b) b.text += d.text;
        yield { type: EventType.ContentDelta, contentDelta: d.text };
      } else if (d?.type === "citations_delta" && d.citation !== undefined && d.citation !== null) {
        // A source the text block cites; it rides the terminal message.
        if (b) b.citations.push(d.citation);
      } else if (d?.type === "input_json_delta" && typeof ev.index === "number") {
        // A server tool's input is the provider's to run, not a call for the
        // caller: keep it for the terminal message.
        if (b && b.kind !== "tool_use") {
          b.input += d.partial_json ?? "";
          break;
        }
        const id = state.toolIndex.get(ev.index) ?? "";
        yield { type: EventType.ToolCallDelta, toolCallDelta: { id, name: "", argumentsDelta: d.partial_json ?? "" } };
      } else if (d?.type === "thinking_delta" && d.thinking) {
        // Thinking text; gather it on its block for the terminal message, not live.
        if (b && b.kind === "thinking") b.thinking += d.thinking;
      } else if (d?.type === "signature_delta" && d.signature) {
        // The provider-issued signature for the thinking block, gathered silently.
        if (b && b.kind === "thinking") b.signature += d.signature;
      }
      break;
    }
    case "message_delta": {
      if (ev.delta?.stop_reason) setStop(normalizeStopReason(ev.delta.stop_reason));
      if (ev.usage?.output_tokens) state.usage.outputTokens = ev.usage.output_tokens;
      // Anthropic can also report input_tokens here (not just at message_start);
      // track the latest so the terminal event carries them.
      if (ev.usage?.input_tokens) state.usage.inputTokens = ev.usage.input_tokens;
      foldCacheUsage(state.usage, ev.usage);
      if (ev.delta?.container?.id) state.container.id = ev.delta.container.id;
      break;
    }
    case "error": {
      // A mid-stream failure: classify by error type and propagate by throwing,
      // which surfaces to the `for await` consumer rather than being swallowed.
      throw classifyStreamError(ev.error?.type, ev.error?.message ?? "anthropic: stream error");
    }
    // content_block_stop / message_stop / ping: nothing to emit mid-stream.
  }
}

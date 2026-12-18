/**
 * DeepSeek streaming over Server-Sent Events.
 *
 * Text and function call arguments are forwarded as they arrive. The model's
 * thinking is kept for the terminal MessageStop, as are the web tool steps and
 * citations, which the last chunk carries: when the reply ran web tools or
 * cites sources, the terminal event's message holds the whole reply's content
 * in order, as a non-streamed reply's would be.
 */

import { type Event, EventType, fetchWithHeaderTimeout, type Request, type RunContext } from "@galdor/core/provider";
import { type Message, Role, thinkingPart, type Usage, usageAdd } from "@galdor/core/schema";
import { messageFromWire, stopReason, usageFromWire } from "./convert.ts";
import { continueAfterRound, type Generate, runRound, SEARCH_FUNC_NAME, splitSearchCalls } from "./delegate.ts";
import { normalizeHTTPError, serverError } from "./errors.ts";
import { noStreamError, SSEReader } from "./sse.ts";
import { type ChatChunk, type ChatRequest, PROVIDER_NAME, type WireMessage, type WireToolCall } from "./wire.ts";

/** Where and how a turn's stream is requested. */
export interface StreamTarget {
  url: string;
  headers: Record<string, string>;
  timeoutMs: number;
  signal?: AbortSignal | undefined;
}

function emptyUsage(): Usage {
  return { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 };
}

/**
 * One streamed model turn: it decodes DeepSeek's chunks into galdor events and
 * keeps what the turn said, so the turn can go back in the history as a
 * non-streamed reply's message would.
 */
export class TurnStream {
  readonly #target: StreamTarget;
  readonly #wire: ChatRequest;
  /** Names a function whose calls are not forwarded: the search function, which the adapter answers itself. */
  readonly #hide: string;

  #started = false;
  #model = "";
  #finish = "";
  #usage: Usage = emptyUsage();
  #text = "";
  #reasoning = "";
  #steps: WireMessage["server_tool_calls"];
  #notes: WireMessage["annotations"];
  /** Function call ids, names and arguments by index, in first-seen order. */
  readonly #calls = new Map<number, { id: string; name: string; args: string }>();

  /**
   * @param target - The endpoint, headers, timeout and cancellation signal.
   * @param wire - The request; serialized when the stream opens.
   * @param hide - A function whose call deltas are not forwarded, or `""`.
   */
  constructor(target: StreamTarget, wire: ChatRequest, hide = "") {
    this.#target = target;
    this.#wire = wire;
    this.#hide = hide;
  }

  /**
   * Open the stream and yield its events, ending with MessageStop.
   *
   * @throws {APIError} When the response is non-2xx, or the stream ends with an
   * error chunk (a server error carrying DeepSeek's message).
   * @throws {Error} When a 2xx response carries no event stream; the message
   * holds the start of the body.
   */
  async *events(): AsyncGenerator<Event> {
    const t = this.#target;
    const res = await fetchWithHeaderTimeout(
      t.url,
      { method: "POST", headers: { ...t.headers, accept: "text/event-stream" }, body: JSON.stringify(this.#wire) },
      t.timeoutMs,
      t.signal,
    );
    if (Math.floor(res.status / 100) !== 2) throw await normalizeHTTPError(res);
    if (!res.body) throw new Error(`${PROVIDER_NAME}: streaming response had no body`);

    const sse = new SSEReader();
    for await (const payload of sse.payloads(res.body)) {
      if (payload === "[DONE]") {
        yield this.#stopEvent();
        return;
      }
      let c: ChatChunk;
      try {
        c = JSON.parse(payload) as ChatChunk;
      } catch {
        continue;
      }
      // A generation that failed after the stream began.
      if (c.error) throw serverError(c.error.message || "stream error");
      yield* this.#handle(c);
    }
    const stray = sse.noStream();
    if (stray !== undefined) throw noStreamError(PROVIDER_NAME, stray);
    // The connection closed without [DONE]: end with what came.
    yield this.#stopEvent();
  }

  *#handle(c: ChatChunk): Generator<Event> {
    if (c.model) this.#model = c.model;
    if (!this.#started) {
      this.#started = true;
      yield { type: EventType.MessageStart, model: c.model ?? "", ...(c.id ? { responseId: c.id } : {}) };
    }
    if (c.usage) this.#usage = usageFromWire(c.usage);
    for (const ch of c.choices ?? []) {
      const d = ch.delta ?? {};
      if (d.reasoning_content) this.#reasoning += d.reasoning_content;
      if (d.content) {
        this.#text += d.content;
        yield { type: EventType.ContentDelta, contentDelta: d.content };
      }
      for (const tc of d.tool_calls ?? []) {
        const idx = tc.index ?? 0;
        let call = this.#calls.get(idx);
        if (call === undefined) {
          call = { id: tc.id || `call_${idx}`, name: "", args: "" };
          this.#calls.set(idx, call);
        }
        if (tc.function?.name) call.name = tc.function.name;
        call.args += tc.function?.arguments ?? "";
        if (this.#hide !== "" && call.name === this.#hide) continue;
        yield {
          type: EventType.ToolCallDelta,
          toolCallDelta: { id: call.id, name: tc.function?.name ?? "", argumentsDelta: tc.function?.arguments ?? "" },
        };
      }
      if (d.server_tool_calls && d.server_tool_calls.length > 0) this.#steps = d.server_tool_calls;
      if (d.annotations !== undefined && d.annotations !== null) this.#notes = d.annotations;
      if (ch.finish_reason) this.#finish = ch.finish_reason;
    }
  }

  /**
   * The terminal event. Its message holds the thinking and, when the reply ran
   * web tools or cites sources, the whole reply's content as a non-streamed
   * reply's would be.
   */
  #stopEvent(): Event {
    const ev: Event = {
      type: EventType.MessageStop,
      stopReason: stopReason(this.#finish, this.#calls.size > 0),
      usage: this.#usage,
      model: this.#model,
    };
    if (this.#steps !== undefined || this.#notes !== undefined) {
      const m: WireMessage = { role: "assistant" };
      if (this.#reasoning !== "") m.reasoning_content = this.#reasoning;
      if (this.#steps !== undefined) m.server_tool_calls = this.#steps;
      if (this.#notes !== undefined) m.annotations = this.#notes;
      if (this.#text !== "") m.content = this.#text;
      ev.message = messageFromWire(m);
    } else if (this.#reasoning !== "") {
      ev.message = { role: Role.Assistant, content: [thinkingPart(this.#reasoning)] };
    }
    return ev;
  }

  /** The streamed turn as a non-streamed reply's message would be. */
  turn(): WireMessage {
    const m: WireMessage = { role: "assistant" };
    if (this.#text !== "") m.content = this.#text;
    if (this.#reasoning !== "") m.reasoning_content = this.#reasoning;
    if (this.#steps !== undefined) m.server_tool_calls = this.#steps;
    if (this.#notes !== undefined) m.annotations = this.#notes;
    const calls: WireToolCall[] = [];
    for (const c of this.#calls.values()) {
      calls.push({
        id: c.id,
        type: "function",
        function: { ...(c.name ? { name: c.name } : {}), ...(c.args ? { arguments: c.args } : {}) },
      });
    }
    if (calls.length > 0) m.tool_calls = calls;
    return m;
  }
}

/**
 * Stream a reply whose web search runs through the search function (see
 * delegate.ts). Each turn streams as it comes; when a turn ends calling the
 * search function, the searches run and the next turn streams on. The reply
 * has one MessageStart and one MessageStop, whose message holds the searches
 * as provider tool parts followed by the answer.
 *
 * @param target - The endpoint, headers, timeout and cancellation signal.
 * @param wire - The first turn's request; each search round is added to it.
 * @param generate - Runs each search request.
 * @param req - The caller's request.
 * @param ctx - The caller's run context.
 */
export async function* searchStream(
  target: StreamTarget,
  wire: ChatRequest,
  generate: Generate,
  req: Request,
  ctx?: RunContext,
): AsyncGenerator<Event> {
  let cur = new TurnStream(target, wire, SEARCH_FUNC_NAME);
  let started = false;
  let usage = emptyUsage();
  const parts: Message["content"] = [];
  for (let round = 1; ; round++) {
    let stop: Event | undefined;
    for await (const ev of cur.events()) {
      if (ev.type === EventType.MessageStart) {
        if (!started) {
          started = true;
          yield ev;
        }
        continue;
      }
      if (ev.type === EventType.MessageStop) {
        stop = ev;
        break;
      }
      yield ev;
    }
    if (stop === undefined) return;

    usage = usageAdd(usage, stop.usage ?? emptyUsage());
    const msg = cur.turn();
    const { search, others } = splitSearchCalls(msg.tool_calls);
    if (search.length === 0) {
      if (parts.length > 0) {
        const { tool_calls: _, ...answer } = msg;
        stop = { ...stop, message: { role: Role.Assistant, content: [...parts, ...messageFromWire(answer).content] } };
      }
      yield { ...stop, usage };
      return;
    }
    const outcome = await runRound(generate, req, msg, search, round, ctx);
    usage = usageAdd(usage, outcome.usage);
    parts.push(...outcome.parts);
    if (others.length > 0) {
      yield { ...stop, message: { role: Role.Assistant, content: parts }, stopReason: "tool_use", usage };
      return;
    }
    continueAfterRound(wire, outcome.rec);
    cur = new TurnStream(target, wire, SEARCH_FUNC_NAME);
  }
}

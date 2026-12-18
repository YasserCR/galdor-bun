/**
 * Streaming over the OpenAI Responses API.
 *
 * Unlike Chat Completions, the stream has no `[DONE]` sentinel: it ends with
 * `response.completed` or `response.incomplete`, which carry the final usage and
 * status. A stream that closes before either fails rather than reading as a
 * complete answer. Encrypted reasoning arrives on finished reasoning items and is
 * carried on the terminal MessageStop as signed thinking parts. When the reply
 * has built-in tool items or citations, the terminal MessageStop carries the
 * reply's whole content instead, read from the finished response in output order.
 */

import { APIError, classify, type Event, EventType, fetchWithHeaderTimeout } from "@galdor/core/provider";
import { type ContentPart, Role } from "@galdor/core/schema";
import { errorCodeText, kindForType, normalizeHTTPError } from "./errors.ts";
import { hasBuiltinContent, orderedContent } from "./providertools.ts";
import { type RespItem, type RespResponse, reasoningPart, respFailure, respStopReason, respUsageFromWire } from "./responses.ts";
import { noStreamError, parseDataLine, StreamWitness, sseBlocks } from "./stream.ts";

/** One streaming event. Which fields are set depends on `type`. */
interface RespEvent {
  type?: string;
  output_index?: number;
  delta?: string;
  item?: RespItem;
  response?: RespResponse;
  /** Set on type `error`. A string per the API; gateways may send a number. */
  code?: unknown;
  message?: string;
}

interface RespCall {
  id: string;
  /** Whether any argument text has been emitted. */
  sent: boolean;
}

interface RespStreamState {
  name: string;
  /** Function calls by output_index. */
  calls: Map<number, RespCall>;
  thinking: ContentPart[];
  refused: boolean;
  started: boolean;
  stopped: boolean;
}

/**
 * POST a streaming `/responses` request and yield galdor provider events.
 *
 * @param url - The fully-qualified `/responses` endpoint.
 * @param headers - Request headers; an SSE `Accept` header is added.
 * @param body - The request payload, serialized to JSON.
 * @param signal - Optional abort signal to cancel the in-flight request.
 * @param timeoutMs - Response-header timeout in milliseconds; `0` disables it.
 * @param providerName - Identity carried on every error.
 * @returns An async generator of provider {@link Event}s ending in MessageStop.
 * @throws {APIError} When the HTTP response is non-2xx, or the stream reports an
 * error or a failed response.
 * @throws {Error} When the stream ends before the response completed, or a 2xx
 * response carries no event stream.
 */
export async function* streamResponses(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  providerName: string,
): AsyncGenerator<Event> {
  const res = await fetchWithHeaderTimeout(
    url,
    { method: "POST", headers: { ...headers, accept: "text/event-stream" }, body: JSON.stringify(body) },
    timeoutMs,
    signal,
  );
  if (Math.floor(res.status / 100) !== 2) throw await normalizeHTTPError(res, providerName);
  if (!res.body) throw new Error(`${providerName}: streaming response had no body`);

  const state: RespStreamState = {
    name: providerName,
    calls: new Map(),
    thinking: [],
    refused: false,
    started: false,
    stopped: false,
  };
  const witness = new StreamWitness();
  for await (const rawEvent of sseBlocks(res.body, witness)) {
    const ev = parseDataLine<RespEvent>(rawEvent);
    if (ev === undefined) continue;
    yield* handleEvent(ev, state);
    if (state.stopped) return;
  }

  const stray = witness.noStream();
  if (stray !== undefined) throw noStreamError(providerName, stray);
  throw new Error(`${providerName}: stream ended before the response completed`);
}

/** Map one event into zero or more provider events. */
function* handleEvent(ev: RespEvent, state: RespStreamState): Generator<Event> {
  switch (ev.type) {
    case "response.created":
    case "response.in_progress":
      if (!state.started && ev.response) {
        state.started = true;
        yield {
          type: EventType.MessageStart,
          model: ev.response.model ?? "",
          ...(ev.response.id ? { responseId: ev.response.id } : {}),
        };
      }
      return;

    case "response.output_text.delta":
    case "response.refusal.delta":
      if (ev.type === "response.refusal.delta") state.refused = true;
      if (ev.delta) yield { type: EventType.ContentDelta, contentDelta: ev.delta };
      return;

    case "response.output_item.added":
      if (ev.item?.type === "function_call") {
        const id = ev.item.call_id ?? "";
        state.calls.set(ev.output_index ?? 0, { id, sent: false });
        yield { type: EventType.ToolCallDelta, toolCallDelta: { id, name: ev.item.name ?? "", argumentsDelta: "" } };
      }
      return;

    case "response.function_call_arguments.delta": {
      const c = state.calls.get(ev.output_index ?? 0);
      if (c && ev.delta) {
        c.sent = true;
        yield { type: EventType.ToolCallDelta, toolCallDelta: { id: c.id, name: "", argumentsDelta: ev.delta } };
      }
      return;
    }

    case "response.output_item.done": {
      const item = ev.item;
      if (!item) return;
      if (item.type === "reasoning") {
        const p = reasoningPart(item);
        if (p) state.thinking.push(p);
      } else if (item.type === "function_call") {
        // Arguments that arrived only on the finished item.
        const c = state.calls.get(ev.output_index ?? 0);
        if (c && !c.sent && item.arguments) {
          c.sent = true;
          yield {
            type: EventType.ToolCallDelta,
            toolCallDelta: { id: c.id, name: "", argumentsDelta: item.arguments },
          };
        }
      }
      return;
    }

    case "response.completed":
    case "response.incomplete": {
      state.stopped = true;
      const stop: Event = { type: EventType.MessageStop };
      if (ev.response) {
        stop.stopReason = respStopReason(ev.response, state.calls.size > 0, state.refused);
        stop.usage = respUsageFromWire(ev.response.usage);
        stop.model = ev.response.model ?? "";
      }
      if (state.thinking.length > 0) stop.message = { role: Role.Assistant, content: state.thinking };
      // Built-in tool items and citations are read from the finished response,
      // which holds every output item in order.
      if (ev.response && hasBuiltinContent(ev.response.output)) {
        const { content, refused } = orderedContent(ev.response.output);
        stop.message = { role: Role.Assistant, content };
        if (refused) stop.stopReason = "refusal";
      }
      yield stop;
      return;
    }

    case "response.failed": {
      state.stopped = true;
      const err = ev.response ? respFailure(state.name, ev.response) : undefined;
      throw err ?? classify(new APIError({ kind: "server", provider: state.name, statusCode: 0, message: "response failed" }));
    }

    case "error": {
      state.stopped = true;
      const kind = kindForType(undefined, errorCodeText(ev.code)) ?? "server";
      const message = ev.message?.trim() ? ev.message : "stream error";
      throw classify(new APIError({ kind, provider: state.name, statusCode: 0, message }));
    }
  }
}

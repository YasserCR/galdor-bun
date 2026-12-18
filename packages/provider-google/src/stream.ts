/**
 * Gemini streaming over Server-Sent Events.
 *
 * Calls streamGenerateContent with {@code alt=sse}: each frame is a
 * {@link GenerateResponse}-shaped JSON object describing the latest candidate
 * delta plus, on the terminal frame, a finishReason and usageMetadata. The SSE
 * stream carries no {@code [DONE]} sentinel — the connection simply closes after
 * the final frame — so the closing MessageStop event is synthesized from the
 * accumulated stop reason, usage and reasoning; a turn that streamed a function
 * call closes with "tool_use", since Gemini ends it with STOP. When the reply
 * holds built-in tool parts or grounding metadata, the closing message carries
 * the whole content as a non-streamed reply's would be, in Gemini's order and
 * with the citations attached. Function call IDs are the ones `generate` gives
 * for the same reply. A 2xx body that carries no SSE
 * frame at all (a plain JSON reply, an error envelope, an HTML page) fails with
 * the start of the body instead of reading as an empty answer. Consume with
 * {@code for await}, or fold the events into a single Response via
 * {@code collectStream}.
 */

import { APIError, type Event, EventType, fetchWithHeaderTimeout } from "@galdor/core/provider";
import { type Message, Role, type StopReason, thinkingPart, type Usage } from "@galdor/core/schema";
import type { GenerateRequest, WireGrounding, WirePart, WireURLContext } from "./convert.ts";
import { type GenerateResponse, normalizeFinishReason, toolAwareStop, usageFromWire } from "./convert.ts";
import { classifyStreamError, normalizeHTTPError } from "./errors.ts";
import { candidateMessage, isBuiltinWirePart, synthToolID } from "./providertools.ts";

/** A zeroed {@link Usage} record used as the running accumulator until the stream reports counts. */
function emptyUsage(): Usage {
  return { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 };
}

/** True when a usageMetadata block carries any non-zero token count worth adopting. */
function hasUsage(u: GenerateResponse["usageMetadata"]): boolean {
  if (!u) return false;
  return (
    (u.promptTokenCount ?? 0) > 0 ||
    (u.candidatesTokenCount ?? 0) > 0 ||
    (u.cachedContentTokenCount ?? 0) > 0 ||
    (u.thoughtsTokenCount ?? 0) > 0
  );
}

/**
 * POST a streamGenerateContent request and yield galdor provider {@link Event}s
 * as the SSE frames arrive.
 *
 * Emits one MessageStart, then ContentDelta and ToolCallDelta events for each
 * candidate part, and finally a synthesized MessageStop carrying the stop
 * reason, usage and any accumulated reasoning. Thought parts are accumulated and
 * attached to the closing message rather than streamed live.
 *
 * @param url - Fully-qualified streamGenerateContent endpoint, including {@code ?alt=sse}.
 * @param headers - Request headers (auth, content type); an SSE accept header is added.
 * @param body - The already-built Gemini request payload.
 * @param signal - Optional abort signal to cancel the in-flight request.
 * @returns An async generator of provider events.
 * @throws {APIError} On a non-2xx response, an in-stream error frame, or a prompt blocked by the safety filter.
 * @throws {Error} When the response has no readable body, or a body without a
 * single SSE frame (the message holds the start of that body).
 * @example
 * for await (const ev of streamGenerateContent(url, headers, body, signal)) {
 *   if (ev.type === EventType.ContentDelta) process.stdout.write(ev.contentDelta);
 * }
 */
export async function* streamGenerateContent(
  url: string,
  headers: Record<string, string>,
  body: GenerateRequest,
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
  if (!res.body) throw new Error("google: streaming response had no body");

  let usage = emptyUsage();
  let model = "";
  let stopReason: StopReason = "" as StopReason;
  let started = false;
  let calledTool = false; // a function call was streamed
  let reasoning = "";

  // Every streamed part, consecutive text joined, and the latest grounding and
  // URL context metadata. When the reply holds built-in tool parts or metadata,
  // the terminal message is rebuilt from them as a non-streamed reply's would be.
  const parts: WirePart[] = [];
  let grounding: WireGrounding | undefined;
  let urlContext: WireURLContext | undefined;

  // Record a streamed part, joining text to the text before it.
  const keep = (p: WirePart): void => {
    if (p.text && !p.functionCall) {
      const last = parts.at(-1);
      if (last?.text && !!last.thought === !!p.thought && !last.functionCall) {
        last.text += p.text;
        return;
      }
      parts.push({ text: p.text, ...(p.thought ? { thought: true } : {}) });
      return;
    }
    if (!p.text && !p.functionCall && !isBuiltinWirePart(p)) return;
    parts.push(p);
  };

  // The place of the function call just kept among the content parts and calls
  // the terminal message will hold, as candidateMessage counts them.
  const position = (): number => {
    let n = 0;
    for (const p of parts.slice(0, -1)) {
      if (isBuiltinWirePart(p) || p.functionCall || p.text) n++;
    }
    return n;
  };

  // Whether the reply holds built-in tool parts or grounding metadata.
  const structured = (): boolean => grounding !== undefined || urlContext !== undefined || parts.some((p) => isBuiltinWirePart(p));

  // Process one SSE block: parse its data payload, surface error/blocked
  // frames, fold usage/model/stop state and yield the deltas it carries. Shared
  // by the streaming loop and the end-of-stream flush so a final frame without a
  // trailing blank line is handled identically.
  const handleFrame = function* (rawEvent: string): Generator<Event> {
    const frame = parseDataLine(rawEvent);
    if (frame === undefined) return;

    // Surface an in-stream error frame instead of synthesizing a clean stop.
    if (frame.error) throw classifyStreamError(frame.error);
    // A prompt blocked by Gemini's safety filter arrives as a frame with no
    // candidates and a blockReason; fail instead of silently terminating.
    if ((frame.candidates ?? []).length === 0 && frame.promptFeedback?.blockReason) {
      throw new APIError({
        kind: "invalid_request",
        provider: "google",
        statusCode: 0,
        message: `prompt blocked by safety filter: ${frame.promptFeedback.blockReason}`,
      });
    }

    if (frame.modelVersion) model = frame.modelVersion;
    if (hasUsage(frame.usageMetadata)) usage = usageFromWire(frame.usageMetadata);

    if (!started) {
      started = true;
      yield { type: EventType.MessageStart, model, ...(frame.responseId ? { responseId: frame.responseId } : {}) };
    }

    const c = (frame.candidates ?? [])[0];
    if (!c) return;
    if (c.groundingMetadata) grounding = c.groundingMetadata;
    if (c.urlContextMetadata) urlContext = c.urlContextMetadata;
    for (const p of c.content?.parts ?? []) {
      keep(p);
      if (p.functionCall) {
        calledTool = true;
        const id = synthToolID(p.functionCall.name, position());
        const argsDelta = p.functionCall.args === undefined ? "" : JSON.stringify(p.functionCall.args);
        yield {
          type: EventType.ToolCallDelta,
          toolCallDelta: {
            id,
            name: p.functionCall.name,
            argumentsDelta: argsDelta,
            ...(p.thoughtSignature ? { signature: p.thoughtSignature } : {}),
          },
        };
      } else if (p.thought && p.text) {
        // Accumulate reasoning; do not forward it on the live stream.
        reasoning += p.text;
      } else if (p.text) {
        yield { type: EventType.ContentDelta, contentDelta: p.text };
      }
    }
    if (c.finishReason) stopReason = normalizeFinishReason(c.finishReason);
  };

  const decoder = new TextDecoder();
  const witness = new StreamWitness();
  let buffer = "";

  // SSE frames are separated by a blank line. Tolerate both LF ("\n\n") and
  // CRLF ("\r\n\r\n") framing so a CRLF-framed stream is not silently swallowed.
  const FRAME_SEP = /\r?\n\r?\n/;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let m: RegExpExecArray | null;
    while ((m = FRAME_SEP.exec(buffer)) !== null) {
      const rawEvent = buffer.slice(0, m.index);
      buffer = buffer.slice(m.index + m[0].length);
      witness.observe(rawEvent);
      yield* handleFrame(rawEvent);
    }
  }

  // Flush a trailing frame that arrived without a terminating blank line: the
  // upstream connection may close immediately after the final data line.
  buffer += decoder.decode();
  witness.observe(buffer);
  if (buffer.trim() !== "") {
    yield* handleFrame(buffer);
  }

  // A 2xx that carried no stream at all is a failure with the body in it, not
  // an empty answer.
  const stray = witness.noStream();
  if (stray !== undefined) throw noStreamError(stray);

  // Synthesize the terminal MessageStop, carrying the reply's whole content
  // when it holds built-in tool parts or metadata, else any accumulated
  // reasoning.
  const stop: Event = { type: EventType.MessageStop, stopReason: toolAwareStop(stopReason, calledTool), usage, model };
  if (structured()) {
    const message = candidateMessage(parts, grounding, urlContext);
    delete message.toolCalls; // they rode the tool call deltas
    stop.message = message;
  } else if (reasoning !== "") {
    const message: Message = { role: Role.Assistant, content: [thinkingPart(reasoning)] };
    stop.message = message;
  }
  yield stop;
}

/**
 * Extract and JSON-parse the {@code data:} payload from one SSE event block.
 * Comment and {@code event:} lines are ignored, multi-line data is rejoined, and
 * empty or {@code [DONE]} payloads (as well as malformed JSON) yield undefined so
 * the caller can skip them without aborting the stream.
 *
 * @param rawEvent - One SSE block, the text between two blank-line separators.
 * @returns The decoded frame, or undefined when there is nothing to process.
 */
function parseDataLine(rawEvent: string): GenerateResponse | undefined {
  const dataParts: string[] = [];
  // Split on CR?LF so trailing carriage returns from CRLF framing are stripped.
  for (const line of rawEvent.split(/\r?\n/)) {
    if (line.startsWith(":")) continue; // comment
    if (line.startsWith("event:")) continue;
    if (line.startsWith("data: ")) dataParts.push(line.slice(6));
    else if (line.startsWith("data:")) dataParts.push(line.slice(5));
  }
  if (dataParts.length === 0) return undefined;
  const payload = dataParts.join("\n");
  if (payload === "" || payload === "[DONE]") return undefined;
  try {
    return JSON.parse(payload) as GenerateResponse;
  } catch {
    // Skip malformed lines without surfacing transport hiccups.
    return undefined;
  }
}

/** Caps how much of a non-SSE body is kept for the error. */
const STRAY_LIMIT = 240;

/**
 * Watches the lines of a response body: counts the SSE `data:` frames and keeps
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
      if (line.startsWith("event:")) continue;
      if (line.startsWith("data:")) {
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
  if (body === "") return new Error("google: the endpoint answered without a stream and with an empty body");
  return new Error(`google: the endpoint answered without a stream: ${body}`);
}

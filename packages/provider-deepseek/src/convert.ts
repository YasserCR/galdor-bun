/**
 * Conversion between galdor's shared schema and DeepSeek's Chat Completions
 * wire shape: {@link buildRequest} lowers a galdor request, and
 * {@link responseFromWire} lifts a reply.
 */

import type { Request, Response } from "@galdor/core/provider";
import {
  type ContentPart,
  ContentType,
  type JSONValue,
  type Message,
  messageText,
  Role,
  type StopReason,
  type ToolCall,
  textPart,
  thinkingPart,
  type Usage,
} from "@galdor/core/schema";
import { delegatesSearch, roundFromPart, SEARCH_FUNC_DECL, SEARCH_FUNC_NAME } from "./delegate.ts";
import { serverError } from "./errors.ts";
import { annotationsGrounding, invalidRequest, isWebSearch, joinThinking, stepParts, stepsFromParts, webTools } from "./providertools.ts";
import type { ChatRequest, ChatResponse, WireContentPart, WireMessage, WireToolCall, WireUsage } from "./wire.ts";

/**
 * Translate a galdor {@link Request} into DeepSeek's wire request.
 *
 * Thinking is sent off unless `req.reasoning.enabled`; with it on, the effort
 * goes as `reasoning_effort`, and a `required` tool choice goes as `auto`
 * (thinking mode rejects a forced choice). Provider tools go as DeepSeek's web
 * tools; with function tools, web search goes as the search function instead
 * (see delegate.ts). A JSON schema response format goes as JSON object output
 * with the schema in a leading system message.
 *
 * @param req - The galdor request.
 * @param stream - Request a streamed reply, with usage on its last chunk.
 * @returns The wire request.
 * @throws {InvalidRequestError} When the model is missing, a message cannot be
 * lowered, a provider tool is malformed, or a function tool is named like the
 * search function this adapter declares.
 * @throws {UnsupportedError} For a provider tool kind DeepSeek has no tool for.
 */
export function buildRequest(req: Request, stream: boolean): ChatRequest {
  if (!req.model) throw invalidRequest("model is required");
  const out: ChatRequest = { model: req.model, messages: [] };

  // DeepSeek thinks unless told not to; galdor reasons only when the request
  // asks. Effort goes as is: DeepSeek takes galdor's levels, mapping the ones
  // it lacks to its nearest.
  const thinking = req.reasoning?.enabled === true;
  if (thinking) {
    out.thinking = { type: "enabled" };
    if (req.reasoning?.effort) out.reasoning_effort = req.reasoning.effort;
  } else {
    out.thinking = { type: "disabled" };
  }
  if (req.maxTokens !== undefined) out.max_tokens = req.maxTokens;
  if (req.temperature !== undefined) out.temperature = req.temperature;
  if (req.topP !== undefined) out.top_p = req.topP;
  if (req.stopSequences && req.stopSequences.length > 0) out.stop = req.stopSequences;
  if (stream) {
    out.stream = true;
    out.stream_options = { include_usage: true };
  }

  for (const m of req.messages) out.messages.push(...messageToWire(m));

  const tools: NonNullable<ChatRequest["tools"]> = [];
  for (const t of req.tools ?? []) {
    tools.push({
      type: "function",
      function: { name: t.name, ...(t.description ? { description: t.description } : {}), parameters: t.schema },
    });
  }
  webTools(req.providerTools);
  let declared = req.providerTools ?? [];
  if (delegatesSearch(req)) {
    // With function tools, web search runs through the search function; see
    // delegate.ts.
    for (const t of req.tools ?? []) {
      if (t.name === SEARCH_FUNC_NAME) {
        throw invalidRequest(
          `function ${JSON.stringify(SEARCH_FUNC_NAME)} clashes with the web search function this adapter declares alongside function tools`,
        );
      }
    }
    tools.push(SEARCH_FUNC_DECL);
    declared = declared.filter((t) => !isWebSearch(t));
  }
  tools.push(...webTools(declared));
  if (tools.length > 0) out.tools = tools;

  switch (req.toolChoice) {
    case "auto":
      out.tool_choice = "auto";
      break;
    case "none":
      out.tool_choice = "none";
      break;
    case "required":
      // Thinking mode rejects a forced tool choice: the call is then the
      // model's decision.
      out.tool_choice = thinking ? "auto" : "required";
      break;
  }

  const rf = req.responseFormat;
  if (rf) {
    switch (rf.type) {
      case "json_object":
        out.response_format = { type: "json_object" };
        break;
      case "json_schema":
        // DeepSeek constrains output to a JSON object, not to a schema; its
        // JSON mode expects the prompt to describe the object, so the schema
        // goes in a system message.
        out.response_format = { type: "json_object" };
        out.messages.unshift({
          role: "system",
          content: `Reply with one JSON object that conforms to this JSON Schema:\n${JSON.stringify(rf.schema ?? null)}`,
        });
        break;
    }
  }

  const uid = req.metadata?.user_id;
  if (uid) out.user_id = uid;
  return out;
}

/**
 * Translate one message. An assistant message that ran searches through the
 * search function becomes several: each search round as it ran, then the rest
 * of the turn.
 *
 * @param m - The galdor message.
 * @returns The wire messages, in order.
 * @throws {InvalidRequestError} For a tool message without `toolCallId`, an
 * image part that cannot be sent, or an unknown role.
 */
export function messageToWire(m: Message): WireMessage[] {
  switch (m.role) {
    case Role.System:
      return [{ role: "system", content: messageText(m) }];
    case Role.User:
      return [{ role: "user", content: userContent(m.content) }];
    case Role.Assistant:
      return assistantToWire(m);
    case Role.Tool:
      if (!m.toolCallId) throw invalidRequest("tool message without toolCallId");
      return [{ role: "tool", tool_call_id: m.toolCallId, content: messageText(m) }];
  }
  throw invalidRequest(`unknown role ${JSON.stringify(m.role)}`);
}

function assistantToWire(m: Message): WireMessage[] {
  const out: WireMessage[] = [];
  let rest = m.content;
  let mixed = false;
  m.content.forEach((p, i) => {
    const r = roundFromPart(p);
    if (r === undefined) return;
    out.push(r.assistant, ...r.results);
    rest = m.content.slice(i + 1);
    mixed = (r.assistant.tool_calls?.length ?? 0) > r.results.length;
  });
  // A round that also called the caller's functions ended the turn, and it
  // already holds those calls.
  if (mixed && rest.length === 0) return out;

  const wm: WireMessage = { role: "assistant" };
  const text = messageText({ role: Role.Assistant, content: rest });
  if (text !== "") wm.content = text;
  const thinking = joinThinking(rest);
  if (thinking !== "") wm.reasoning_content = thinking;
  // Steps of web tool calls go back unchanged, or the pages they read leave
  // the model's context.
  const steps = stepsFromParts(rest);
  if (steps.length > 0) wm.server_tool_calls = steps;
  const calls: WireToolCall[] = (m.toolCalls ?? []).map((tc) => ({
    id: tc.id,
    type: "function",
    function: { name: tc.name, arguments: stringifyArguments(tc.arguments) },
  }));
  if (calls.length > 0) wm.tool_calls = calls;
  out.push(wm);
  return out;
}

function stringifyArguments(args: JSONValue | undefined): string {
  if (args === undefined || args === null) return "{}";
  if (typeof args === "string") return args === "" ? "{}" : args;
  return JSON.stringify(args);
}

/** A plain string when every part is text, and the list form when an image is present. */
function userContent(parts: ContentPart[]): string | WireContentPart[] {
  if (!parts.some((p) => p.type === ContentType.Image)) {
    let s = "";
    for (const p of parts) if (p.type === ContentType.Text) s += p.text ?? "";
    return s;
  }
  const out: WireContentPart[] = [];
  for (const p of parts) {
    switch (p.type) {
      case ContentType.Text:
        // Skip a blank part rather than send a text part with no text: the API
        // rejects the whole turn, and since the turn stays in the history, every
        // later request of the thread too. This happens with an image sent with
        // no caption. Text with content is sent verbatim.
        if ((p.text ?? "").trim() === "") continue;
        out.push({ type: "text", text: p.text ?? "" });
        break;
      case ContentType.Image: {
        if (!p.image) throw invalidRequest("image part without image");
        let url = p.image.url ?? "";
        if (url === "") {
          if (!p.image.data || p.image.data.length === 0 || !p.image.media) {
            throw invalidRequest("image part needs a url, or data with its media type");
          }
          url = `data:${p.image.media};base64,${Buffer.from(p.image.data).toString("base64")}`;
        }
        out.push({ type: "image_url", image_url: { url } });
        break;
      }
    }
  }
  return out;
}

/**
 * Decode a tool call's raw JSON arguments.
 *
 * @param raw - The arguments string as the API sent it.
 * @returns The parsed value; `{}` when empty, the raw string when not JSON.
 */
export function parseArguments(raw: string | undefined): JSONValue {
  if (!raw) return {};
  try {
    return JSON.parse(raw) as JSONValue;
  } catch {
    return raw;
  }
}

/** The galdor tool calls of wire tool calls. */
export function toolCallsFromWire(calls: WireToolCall[] | undefined): ToolCall[] {
  return (calls ?? []).map((tc) => ({
    id: tc.id ?? "",
    name: tc.function?.name ?? "",
    arguments: parseArguments(tc.function?.arguments),
  }));
}

/**
 * Build the assistant message of a reply: the web tool calls, the thinking,
 * then the answer with its citations, and the function calls.
 *
 * @param m - The reply's wire message.
 * @returns The galdor message.
 */
export function messageFromWire(m: WireMessage): Message {
  const msg: Message = { role: Role.Assistant, content: stepParts(m.server_tool_calls) };
  if (m.reasoning_content) msg.content.push(thinkingPart(m.reasoning_content));
  const text = typeof m.content === "string" ? m.content : "";
  if (text !== "") {
    const p = textPart(text);
    const g = annotationsGrounding(text, m.annotations);
    if (g !== undefined) p.grounding = g;
    msg.content.push(p);
  }
  const calls = toolCallsFromWire(m.tool_calls);
  if (calls.length > 0) msg.toolCalls = calls;
  return msg;
}

/**
 * Collapse a non-streaming reply into a galdor {@link Response}.
 *
 * @param r - The decoded reply.
 * @param raw - The reply's bytes, kept as `providerRaw`.
 * @returns The response.
 * @throws {APIError} A server error when the reply has no choices.
 */
export function responseFromWire(r: ChatResponse, raw?: Uint8Array): Response {
  const c = r.choices?.[0];
  if (c === undefined) throw serverError("response has no choices");
  const message = messageFromWire(c.message ?? { role: "assistant" });
  return {
    message,
    stopReason: stopReason(c.finish_reason, (message.toolCalls?.length ?? 0) > 0),
    usage: usageFromWire(r.usage),
    model: r.model ?? "",
    ...(r.id ? { id: r.id } : {}),
    ...(raw ? { providerRaw: raw } : {}),
  };
}

/**
 * Convert DeepSeek's usage block: prompt cache hits are cache reads, and the
 * searches its web tools ran are `webSearches`.
 */
export function usageFromWire(u: WireUsage | null | undefined): Usage {
  const out: Usage = {
    inputTokens: u?.prompt_tokens ?? 0,
    outputTokens: u?.completion_tokens ?? 0,
    cacheCreationTokens: 0,
    cacheReadTokens: u?.prompt_cache_hit_tokens ?? 0,
  };
  const reasoning = u?.completion_tokens_details?.reasoning_tokens;
  if (typeof reasoning === "number") out.reasoningTokens = reasoning;
  const searches = u?.server_tool_use?.tool_search;
  if (typeof searches === "number") out.webSearches = searches;
  return out;
}

/**
 * Map a `finish_reason` to a galdor {@link StopReason}. A reply that stops with
 * function calls is a tool use whatever DeepSeek reports. An absent reason is
 * an end of turn, or a tool use when the reply has function calls; an unknown
 * one passes through.
 */
export function stopReason(finish: string | null | undefined, toolCalls: boolean): StopReason {
  switch (finish) {
    case "stop":
      return toolCalls ? "tool_use" : "end_turn";
    case "tool_calls":
      return "tool_use";
    case "length":
      return "max_tokens";
    case "content_filter":
      return "refusal";
    case undefined:
    case null:
    case "":
      return toolCalls ? "tool_use" : "end_turn";
  }
  return finish as StopReason;
}

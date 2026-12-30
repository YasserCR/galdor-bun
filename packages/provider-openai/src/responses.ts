/**
 * The OpenAI Responses API (`/v1/responses`), selected with
 * `Config.api = API.Responses`.
 *
 * Requests are sent with `store: false`, so OpenAI keeps no conversation state:
 * the whole history goes with every request. Reasoning comes back encrypted and
 * is surfaced as thinking parts (the summary as the text, the encrypted content
 * as the signature); sending the assistant message back as returned lets the
 * model continue from its own reasoning across tool calls. The two APIs share no
 * request or response shapes, so the wire types live here, apart from the Chat
 * Completions ones in `convert.ts`.
 */

import { APIError, classify, type Request, type Response } from "@galdor/core/provider";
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
import { imageToURL, invalidRequest, parseArguments, toolChoiceToWire } from "./convert.ts";
import { errorCodeText, kindForType } from "./errors.ts";
import { builtinItem, builtinTools, hasBuiltinContent, type NativeTool, orderedContent } from "./providertools.ts";

/** Selects which OpenAI endpoint an `OpenAIProvider` talks to. */
export const API = {
  /** `/v1/chat/completions`, the default. Every OpenAI-compatible server speaks it. */
  ChatCompletions: "chat_completions",
  /**
   * `/v1/responses`. OpenAI's newer models need it to combine function tools
   * with reasoning. Requests are sent with `store: false`, so OpenAI keeps no
   * conversation state.
   */
  Responses: "responses",
} as const;
/** Union of the endpoint selectors: `"chat_completions" | "responses"`. */
export type API = (typeof API)[keyof typeof API];

// ── Wire types (Responses API JSON, snake_case) ──────────────────────────────

/** One reasoning summary entry. */
interface RespSummary {
  type: string;
  text?: string;
}

/** One part of a role message's content list, on the way in or out. */
export interface RespContent {
  type: string;
  text?: string;
  image_url?: string;
  refusal?: string;
  /** An output_text's citations, as the API sent them. */
  annotations?: unknown[];
}

/**
 * One entry of the input list, and one entry of a response's output list.
 * `type` is absent on a role message on the way in; it is `message`,
 * `function_call`, `function_call_output` or `reasoning` otherwise.
 */
export interface RespItem {
  type?: string;
  id?: string;
  /** Role messages. `content` is a string or a list of {@link RespContent}. */
  role?: string;
  content?: string | RespContent[];
  /** function_call and function_call_output. */
  call_id?: string;
  name?: string;
  arguments?: string;
  output?: string;
  /** reasoning. The summary is always sent, even empty: the API requires it. */
  summary?: RespSummary[];
  encrypted_content?: string;
  /** Built-in tool items (web_search_call, code_interpreter_call) carry more fields, kept as sent. */
  [key: string]: unknown;
}

interface RespTool {
  type: string;
  name: string;
  description?: string;
  parameters: unknown;
}

interface RespFormat {
  type: string;
  name?: string;
  schema?: unknown;
  strict?: boolean;
}

/** Serialized request body for the `/responses` endpoint. */
export interface RespRequest {
  model: string;
  input: RespItem[];
  max_output_tokens?: number;
  temperature?: number;
  top_p?: number;
  /** Function tools, then built-in tool declarations sent as is. */
  tools?: (RespTool | NativeTool)[];
  tool_choice?: string;
  text?: { format: RespFormat };
  reasoning?: { effort?: string; summary?: string };
  store: boolean;
  stream?: boolean;
  include?: string[];
  user?: string;
}

/** Token accounting as the Responses API reports it. */
export interface RespUsage {
  input_tokens?: number;
  output_tokens?: number;
  input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
  output_tokens_details?: { reasoning_tokens?: number };
}

/**
 * The body of a successful non-streaming call, and the response object carried
 * by the terminal stream events.
 */
export interface RespResponse {
  id?: string;
  model?: string;
  status?: string;
  output?: RespItem[];
  usage?: RespUsage;
  incomplete_details?: { reason?: string } | null;
  /** `code` is a string per the API; gateways may send a number. */
  error?: { code?: unknown; message?: string } | null;
}

// ── Request building ─────────────────────────────────────────────────────────

/** Model ID prefixes of OpenAI models that do not reason. They reject a request that asks for encrypted reasoning. */
const NON_REASONING_FAMILIES = ["gpt-4", "gpt-3.5", "chatgpt-"];

/**
 * Whether `model` reasons, so its reasoning can be asked back encrypted. A
 * gateway prefix (`openai/gpt-4.1-mini`) is ignored. Model IDs outside the
 * known non-reasoning families count as reasoning models, as current OpenAI
 * models are.
 */
export function reasons(model: string): boolean {
  const id = model.slice(model.lastIndexOf("/") + 1).toLowerCase();
  return !NON_REASONING_FAMILIES.some((family) => id.startsWith(family));
}

/**
 * Translate a galdor {@link Request} into the Responses API wire shape.
 *
 * Messages become input items (an assistant turn can become several: its
 * encrypted reasoning, its text and the built-in tool items it produced, in
 * order, then one `function_call` per tool call), the token cap goes as
 * `max_output_tokens`, and a reasoning model's encrypted reasoning is requested
 * back. Provider tools are declared after the function tools, and the output
 * they need (search sources, code output) is requested back too. With reasoning on, the effort is sent (default `medium`) with
 * an `auto` summary, and `temperature` / `top_p` are dropped: reasoning models
 * reject them.
 *
 * @param req - The provider-neutral galdor request to translate.
 * @param stream - When true, request a streamed response.
 * @returns The wire-ready {@link RespRequest}.
 * @throws {InvalidRequestError} When `req.model` is empty, stop sequences are
 * set (the Responses API has none), a message cannot be lowered, or a provider
 * tool has no kind or an invalid `native` declaration.
 * @throws {UnsupportedError} When a provider tool's kind has no Responses tool
 * (web fetch) and no `native` declaration is given.
 */
export function buildResponsesRequest(req: Request, stream: boolean): RespRequest {
  if (req.model === "") throw invalidRequest("openai: model is required");
  if (req.stopSequences && req.stopSequences.length > 0) {
    throw invalidRequest("openai: the Responses API does not support stop sequences");
  }

  const out: RespRequest = {
    model: req.model,
    input: [],
    // Nothing is stored server-side, so reasoning comes back encrypted to be
    // replayed on the next turn.
    store: false,
  };
  if (reasons(req.model)) out.include = ["reasoning.encrypted_content"];
  if (req.maxTokens !== undefined) out.max_output_tokens = req.maxTokens;
  if (req.temperature !== undefined) out.temperature = req.temperature;
  if (req.topP !== undefined) out.top_p = req.topP;
  if (stream) out.stream = true;

  for (const m of req.messages) out.input.push(...messageToItems(m));

  if (req.tools && req.tools.length > 0) {
    out.tools = req.tools.map((t) => ({
      type: "function",
      name: t.name,
      ...(t.description ? { description: t.description } : {}),
      parameters: t.schema,
    }));
  }
  const builtin = builtinTools(req.providerTools);
  if (builtin.tools.length > 0) out.tools = [...(out.tools ?? []), ...builtin.tools];
  if (builtin.include.length > 0) out.include = [...(out.include ?? []), ...builtin.include];
  const tc = toolChoiceToWire(req.toolChoice);
  if (tc) out.tool_choice = tc;

  const rf = req.responseFormat;
  if (rf) {
    switch (rf.type) {
      case "json_object":
        out.text = { format: { type: "json_object" } };
        break;
      case "json_schema":
        out.text = { format: { type: "json_schema", name: rf.name || "response", schema: rf.schema, strict: true } };
        break;
    }
  }

  if (req.reasoning?.enabled) {
    out.reasoning = { effort: req.reasoning.effort || "medium", summary: "auto" };
    // Reasoning models reject sampling parameters.
    delete out.temperature;
    delete out.top_p;
  }

  const uid = req.metadata?.user_id;
  if (uid) out.user = uid;
  return out;
}

/** Convert one galdor message into Responses input items. */
function messageToItems(m: Message): RespItem[] {
  switch (m.role) {
    case Role.System:
    case Role.User:
      return [{ role: m.role, content: inputContent(m.content) }];

    case Role.Assistant: {
      const items: RespItem[] = [];
      let text = "";
      // Sends the text gathered so far as one assistant message, so text and
      // the items around it keep their order.
      const flush = () => {
        if (text === "") return;
        items.push({ role: "assistant", content: text });
        text = "";
      };
      for (const p of m.content) {
        if (p.type === ContentType.Text) {
          text += p.text ?? "";
        } else if (p.type === ContentType.ProviderToolCall || p.type === ContentType.ProviderToolResult) {
          // Only items this API produced go back; another API's are left out.
          const it = builtinItem(p);
          if (it) {
            flush();
            items.push(it);
          }
        } else if (p.type === ContentType.Thinking) {
          // Only reasoning this API produced can be replayed: it carries the
          // encrypted content as its signature.
          if (!p.signature) continue;
          flush();
          items.push({
            type: "reasoning",
            summary: p.text ? [{ type: "summary_text", text: p.text }] : [],
            encrypted_content: p.signature,
          });
        }
      }
      flush();
      for (const tc of m.toolCalls ?? []) {
        items.push({ type: "function_call", call_id: tc.id, name: tc.name, arguments: stringifyArguments(tc.arguments) });
      }
      return items;
    }

    case Role.Tool:
      if (!m.toolCallId) throw invalidRequest("openai: tool message without toolCallId");
      return [{ type: "function_call_output", call_id: m.toolCallId, output: messageText(m) }];

    default:
      throw invalidRequest(`openai: unknown role ${m.role}`);
  }
}

function stringifyArguments(args: JSONValue): string {
  if (args === undefined || args === null) return "{}";
  if (typeof args === "string") return args;
  return JSON.stringify(args);
}

/** A plain string when every part is text, and the list form when an image is present. */
function inputContent(parts: ContentPart[]): string | RespContent[] {
  if (!parts.some((p) => p.type === ContentType.Image)) {
    let text = "";
    for (const p of parts) if (p.type === ContentType.Text) text += p.text ?? "";
    return text;
  }
  const out: RespContent[] = [];
  for (const p of parts) {
    if (p.type === ContentType.Text) {
      // Skip a blank part rather than send an input_text with no text: the
      // API rejects the whole turn, and since the turn stays in the history,
      // every later request of the thread too. This happens with an image
      // sent with no caption. Text with content is sent verbatim.
      if ((p.text ?? "").trim() === "") continue;
      out.push({ type: "input_text", text: p.text ?? "" });
    } else if (p.type === ContentType.Image) {
      if (!p.image) throw invalidRequest("openai: image part with nil image");
      out.push({ type: "input_image", image_url: imageToURL(p.image) });
    }
  }
  return out;
}

// ── Response decoding ────────────────────────────────────────────────────────

/**
 * Collapse a Responses API response into a galdor {@link Response}: reasoning
 * items become signed thinking parts, the text of every message item becomes one
 * text part after them, and function calls become tool calls. A reply with
 * built-in tool items or citations keeps each part in output order instead:
 * reasoning, provider tool parts and each `output_text` as its own part, with
 * its citations as grounding.
 *
 * @param r - The decoded wire response.
 * @returns The galdor response, without `providerRaw`.
 */
export function responseFromResponses(r: RespResponse): Response {
  const message: Message = { role: Role.Assistant, content: [] };
  let refused = false;
  let text = "";
  const toolCalls: ToolCall[] = [];
  const structured = hasBuiltinContent(r.output);
  if (structured) ({ content: message.content, refused } = orderedContent(r.output));
  for (const it of r.output ?? []) {
    if (structured && it.type !== "function_call") continue;
    switch (it.type) {
      case "reasoning": {
        const p = reasoningPart(it);
        if (p) message.content.push(p);
        break;
      }
      case "message": {
        const [t, refusal] = outputText(it.content);
        text += t;
        refused = refused || refusal;
        break;
      }
      case "function_call":
        toolCalls.push({ id: it.call_id ?? "", name: it.name ?? "", arguments: parseArguments(it.arguments) });
        break;
    }
  }
  if (text !== "") message.content.push(textPart(text));
  if (toolCalls.length > 0) message.toolCalls = toolCalls;
  return {
    message,
    stopReason: respStopReason(r, toolCalls.length > 0, refused),
    usage: respUsageFromWire(r.usage),
    model: r.model ?? "",
    ...(r.id ? { id: r.id } : {}),
  };
}

/**
 * Turn a reasoning item into a thinking part: the summary as its text, the
 * encrypted content as its signature.
 *
 * @returns The part, or `undefined` for an item with neither.
 */
export function reasoningPart(it: RespItem): ContentPart | undefined {
  let text = "";
  for (const s of it.summary ?? []) {
    if (text !== "" && s.text) text += "\n\n";
    text += s.text ?? "";
  }
  const enc = it.encrypted_content ?? "";
  if (text === "" && enc === "") return undefined;
  const p = thinkingPart(text);
  if (enc !== "") p.signature = enc;
  return p;
}

/** Concatenate the output_text parts of a message item; a refusal is returned as text too, and reported. */
function outputText(content: RespItem["content"]): [string, boolean] {
  if (!Array.isArray(content)) return ["", false];
  let out = "";
  let refused = false;
  for (const p of content) {
    if (p.type === "output_text") out += p.text ?? "";
    else if (p.type === "refusal") {
      out += p.refusal ?? "";
      refused = true;
    }
  }
  return [out, refused];
}

/** Map a response's status to a galdor {@link StopReason}. */
export function respStopReason(r: RespResponse, toolUse: boolean, refused: boolean): StopReason {
  if (refused) return "refusal";
  if (r.status === "incomplete" && r.incomplete_details) {
    switch (r.incomplete_details.reason) {
      case "max_output_tokens":
        return "max_tokens";
      case "content_filter":
        return "refusal";
      default:
        return (r.incomplete_details.reason ?? "") as StopReason;
    }
  }
  return toolUse ? "tool_use" : "end_turn";
}

/** Convert the Responses API usage block into galdor's {@link Usage}. */
export function respUsageFromWire(u: RespUsage | undefined): Usage {
  const out: Usage = {
    inputTokens: u?.input_tokens ?? 0,
    outputTokens: u?.output_tokens ?? 0,
    cacheCreationTokens: u?.input_tokens_details?.cache_write_tokens ?? 0,
    cacheReadTokens: u?.input_tokens_details?.cached_tokens ?? 0,
  };
  const reasoning = u?.output_tokens_details?.reasoning_tokens;
  if (typeof reasoning === "number") out.reasoningTokens = reasoning;
  return out;
}

/**
 * Report a response whose status is `failed` as a typed error.
 *
 * @returns The classified error, or `undefined` when the response did not fail.
 */
export function respFailure(name: string, r: RespResponse): APIError | undefined {
  if (r.status !== "failed") return undefined;
  const message = r.error?.message || "response failed";
  const kind = kindForType(undefined, errorCodeText(r.error?.code)) ?? "server";
  return classify(new APIError({ kind, provider: name, statusCode: 0, message }));
}

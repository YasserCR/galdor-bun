/**
 * Conversion between galdor's shared schema and the Anthropic Messages API
 * wire shape.
 *
 * One direction, {@link buildRequest}, lowers a galdor {@link Request} into the
 * snake_case JSON the Messages API expects: system messages are hoisted into a
 * dedicated `system` array, content parts and tool calls become typed blocks,
 * extended thinking and structured output are expressed in Anthropic's own
 * terms, and prompt-caching markers are attached to the final block of a span.
 * The other direction, {@link responseFromWire} (with
 * {@link extractStructuredOutput} and {@link usageFromWire}), collapses a wire
 * response back into a galdor {@link Response}. Server tools (web search, web
 * fetch, code execution) are declared and decoded by the helpers in
 * `providertools.ts`.
 */

import { InvalidRequestError, type Request, type Response, type ToolChoice } from "@galdor/core/provider";
import {
  type ContentPart,
  ContentType,
  type ImageContent,
  type JSONValue,
  type Message,
  messageText,
  type ProviderToolKind,
  Role,
  type StopReason,
  type ToolCall,
  textPart,
  type Usage,
} from "@galdor/core/schema";
import { budgetThinkingOnly, forcedToolChoiceUnsupported } from "./models.ts";
import { ContentDecoder, citationsToWire, lastContainer, providerToolToWire, serverTools } from "./providertools.ts";

/**
 * Default `max_tokens` sent when the caller leaves {@link Request.maxTokens}
 * unset. The Messages API requires the field, so a concrete value is always
 * supplied.
 */
export const DEFAULT_MAX_TOKENS = 4096;

/**
 * Build an {@link InvalidRequestError} for a request that cannot be lowered to
 * the wire shape (empty model, unknown role, unconvertible content). Typed so
 * callers can discriminate a local build failure from a transport error.
 */
function invalidRequest(message: string): InvalidRequestError {
  return new InvalidRequestError({ kind: "invalid_request", provider: "anthropic", statusCode: 0, message });
}

// ── Wire types (Anthropic JSON, snake_case) ──────────────────────────────────

/**
 * A single Anthropic content block in its on-the-wire JSON form. A server tool
 * block goes back as the API sent it, so it can carry fields this shape does not
 * name.
 */
export interface WireBlock {
  type: string;
  text?: string;
  /**
   * The sources a text block cites, after a server tool such as web search
   * supplied them. Kept in wire form: they go back verbatim on the next request.
   */
  citations?: JSONValue;
  source?: { type: string; media_type?: string; data?: string; url?: string };
  id?: string;
  name?: string;
  input?: unknown;
  thinking?: string;
  signature?: string;
  data?: string;
  tool_use_id?: string;
  content?: WireBlock[];
  is_error?: boolean;
  cache_control?: { type: string };
  [key: string]: unknown;
}

/** One turn in the Anthropic conversation array (role plus content blocks). */
interface WireMessage {
  role: string;
  content: WireBlock[];
}

/** Request body of the Anthropic Messages API in its JSON wire shape. */
export interface MessageRequest {
  model: string;
  messages: WireMessage[];
  system?: Array<{ type: string; text: string; cache_control?: { type: string } }>;
  max_tokens: number;
  temperature?: number;
  top_p?: number;
  stop_sequences?: string[];
  stream?: boolean;
  /** Client tools, then server tool declarations as the caller or the adapter wrote them. */
  tools?: Array<{ name: string; description?: string; input_schema: unknown } | { [key: string]: JSONValue }>;
  tool_choice?: { type: string; name?: string };
  thinking?: WireThinking;
  output_config?: WireOutputConfig;
  metadata?: { user_id?: string };
  /**
   * The code execution container to run in, so code sees the files and state
   * earlier code left.
   */
  container?: string;
}

/** The kind of each declared server tool by name, per built request. */
const declaredKinds = new WeakMap<MessageRequest, Map<string, ProviderToolKind>>();

/**
 * The kinds of the server tools a request built by {@link buildRequest}
 * declares, by tool name; they tell the kind of the calls the reply holds.
 */
export function serverToolKinds(wire: MessageRequest): Map<string, ProviderToolKind> {
  return declaredKinds.get(wire) ?? new Map();
}

/**
 * Thinking configuration. Type `"adaptive"` lets the model decide how much to
 * think (depth is set by `output_config.effort`), and display `"summarized"`
 * returns readable reasoning instead of empty thinking text. Type `"enabled"`
 * is the budget form older models take: `budget_tokens` caps the reasoning
 * tokens and must be >= 1024 and less than `max_tokens`.
 */
export interface WireThinking {
  type: string;
  budget_tokens?: number;
  display?: string;
}

/** Effort level and native structured-output format. */
export interface WireOutputConfig {
  effort?: string;
  /** Constrains the reply to a JSON schema; the JSON arrives as the text content. */
  format?: { type: string; schema: unknown };
}

/** Response body of a non-streaming Anthropic Messages API call. */
export interface MessageResponse {
  id: string;
  type: string;
  role: string;
  model: string;
  content: WireBlock[];
  stop_reason: string;
  stop_sequence?: string;
  usage: WireUsage;
  /** The code execution container the response ran code in. */
  container?: { id: string; expires_at?: string } | null;
}

/** Token-usage block reported by the Messages API, including cache counters. */
export interface WireUsage {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  /** Server tool calls, billed apart from tokens. */
  server_tool_use?: { web_search_requests?: number; web_fetch_requests?: number } | null;
}

/** Resolve the tool name used for forced structured output, defaulting when unnamed. */
function structuredToolName(name: string | undefined): string {
  return name && name !== "" ? name : "structured_output";
}

/** Encode raw image bytes as a base64 string for inline transport. */
function toBase64(data: Uint8Array): string {
  return Buffer.from(data).toString("base64");
}

/** The non-null `source` shape of an image block. */
type WireImageSource = NonNullable<WireBlock["source"]>;

/**
 * Build the `source` of an image block, preferring a URL reference and otherwise
 * encoding inline bytes as base64.
 *
 * @throws {InvalidRequestError} When inline data is present but its MIME type is missing, or
 * when the part carries neither a URL nor data.
 */
function imageToWire(img: ImageContent): WireImageSource {
  if (img.url && img.url !== "") return { type: "url", url: img.url };
  if (img.data && img.data.length > 0) {
    if (!img.media) throw invalidRequest("anthropic: inline image missing media (MIME type)");
    return { type: "base64", media_type: img.media, data: toBase64(img.data) };
  }
  throw invalidRequest("anthropic: image part with no url or data");
}

/**
 * Convert galdor content parts into Anthropic content blocks, attaching the
 * message's cache-control marker to the final emitted block.
 *
 * Unsigned reasoning parts are dropped because they cannot be replayed without a
 * signature.
 *
 * @throws {InvalidRequestError} On an image part missing its image, or an unsupported part type.
 */
function partsToWire(parts: ContentPart[], cc: Message["cacheControl"]): WireBlock[] {
  const out: WireBlock[] = [];
  for (const p of parts) {
    switch (p.type) {
      case ContentType.Text: {
        // Skip a blank part rather than send an empty text block: the API
        // rejects the whole turn with "text: Field required". A model that
        // answers with tool calls alone produces exactly this, so the failure
        // landed on an entirely normal exchange. A part that is only
        // whitespace carries nothing either and is skipped the same way; text
        // with content is sent verbatim.
        if (!p.text || p.text.trim() === "") continue;
        const block: WireBlock = { type: "text", text: p.text };
        // Citations go back as the API sent them, with their encrypted index;
        // another API's citations are left out.
        const citations = citationsToWire(p);
        if (citations !== undefined) block.citations = citations;
        out.push(block);
        break;
      }
      case ContentType.ProviderToolCall:
      case ContentType.ProviderToolResult: {
        const block = providerToolToWire(p);
        if (block) out.push(block);
        break;
      }
      case ContentType.Image:
        if (!p.image) throw invalidRequest("anthropic: image part with nil image");
        out.push({ type: "image", source: imageToWire(p.image) });
        break;
      case ContentType.Thinking:
        if (!p.signature) continue; // unsigned reasoning can't be resent
        // The thinking field is always sent, even empty: models that omit
        // their reasoning text return blocks with an empty "thinking", and the
        // API rejects such a block sent back without the field.
        out.push({ type: "thinking", thinking: p.text ?? "", signature: p.signature });
        break;
      case ContentType.RedactedThinking:
        if (!p.signature) continue;
        out.push({ type: "redacted_thinking", data: p.signature });
        break;
      default:
        throw invalidRequest(`anthropic: unsupported content type ${p.type}`);
    }
  }
  applyCacheControl(out, cc);
  return out;
}

/** Stamp the cache-control marker, if any, onto the last block of a span. */
function applyCacheControl(blocks: WireBlock[], cc: Message["cacheControl"]): void {
  if (cc && blocks.length > 0) blocks[blocks.length - 1]!.cache_control = { type: cc.type };
}

/**
 * Translate a galdor {@link ToolChoice} into the Anthropic `tool_choice` object.
 *
 * @returns The wire choice, or `undefined` to leave the field unset (provider default).
 */
function toolChoiceToWire(c: ToolChoice | undefined): MessageRequest["tool_choice"] {
  switch (c) {
    case "none":
      return { type: "none" };
    case "required":
      return { type: "any" };
    case "auto":
      return { type: "auto" };
    default:
      return undefined;
  }
}

/**
 * Translate a galdor {@link Request} into an Anthropic {@link MessageRequest}.
 *
 * System messages are hoisted into the `system` array; user, assistant and tool
 * messages become conversation turns, with consecutive tool results folded into
 * the preceding user turn. Enabling reasoning turns on adaptive thinking (with
 * the effort in `output_config.effort`) on Claude 4.6 and later and on model
 * IDs the adapter doesn't recognize; older models get a thinking budget
 * (clamped to a minimum) and `max_tokens` grown to cover it. Either way the
 * sampling controls incompatible with thinking are dropped. On models that
 * reject a forced tool choice, `"required"` is sent as `"auto"` and a
 * `json_schema` response format goes in `output_config.format`; on the others
 * the format is realized as a single forced tool call whose input schema is the
 * requested one.
 *
 * @param req - The galdor request to lower.
 * @param stream - Whether to set the wire `stream` flag.
 * @returns The fully-formed Anthropic request body.
 * @throws {InvalidRequestError} When the model is empty, a role is unknown, or content cannot be converted.
 * @example
 * const wire = buildRequest({ model: "claude-haiku-4-5", messages }, false);
 */
export function buildRequest(req: Request, stream: boolean): MessageRequest {
  if (req.model === "") throw invalidRequest("anthropic: model is required");

  const maxTokens = req.maxTokens ?? DEFAULT_MAX_TOKENS;
  const out: MessageRequest = { model: req.model, messages: [], max_tokens: maxTokens, stream };
  if (req.temperature !== undefined) out.temperature = req.temperature;
  if (req.topP !== undefined) out.top_p = req.topP;
  if (req.stopSequences) out.stop_sequences = req.stopSequences;

  if (req.reasoning?.enabled) {
    if (budgetThinkingOnly(req.model)) {
      // Models before 4.6 take a token budget. budget_tokens must be >= 1024
      // and strictly less than max_tokens; default to the minimum and grow
      // max_tokens if it can't fit both the reasoning and an answer.
      let budget = req.reasoning.budget ?? 0;
      if (budget < 1024) budget = 1024;
      if (out.max_tokens <= budget) out.max_tokens = budget + maxTokens;
      out.thinking = { type: "enabled", budget_tokens: budget };
    } else {
      // From 4.6 on thinking is adaptive: the model decides how much to think
      // and the effort sets the depth. A budget is rejected or deprecated
      // there, so it is not sent. Summarized display returns readable
      // reasoning; the default leaves the thinking text empty on current
      // models.
      out.thinking = { type: "adaptive", display: "summarized" };
      if (req.reasoning.effort) out.output_config = { effort: req.reasoning.effort };
    }
    // Thinking is incompatible with temperature / top_p tuning; drop them so
    // the request isn't rejected.
    delete out.temperature;
    delete out.top_p;
  }

  for (const m of req.messages) {
    switch (m.role) {
      case Role.System: {
        // An empty text block is rejected outright ("text: Field required").
        // A blank system message carries nothing anyway, so it is dropped
        // rather than sent; one that is only whitespace carries nothing either.
        const text = messageText(m);
        if (text.trim() === "") break;
        (out.system ??= []).push({
          type: "text",
          text,
          ...(m.cacheControl ? { cache_control: { type: m.cacheControl.type } } : {}),
        });
        break;
      }
      case Role.User: {
        const blocks = partsToWire(m.content, m.cacheControl);
        if (blocks.length === 0) throw invalidRequest("anthropic: user message has no content to send");
        out.messages.push({ role: "user", content: blocks });
        break;
      }
      case Role.Assistant: {
        const blocks = partsToWire(m.content, undefined);
        for (const tc of m.toolCalls ?? []) {
          const input = tc.arguments === undefined || tc.arguments === null ? {} : tc.arguments;
          blocks.push({ type: "tool_use", id: tc.id, name: tc.name, input });
        }
        if (blocks.length === 0) {
          throw invalidRequest("anthropic: assistant message has neither content nor tool calls");
        }
        applyCacheControl(blocks, m.cacheControl);
        out.messages.push({ role: "assistant", content: blocks });
        break;
      }
      case Role.Tool: {
        const block: WireBlock = { type: "tool_result", tool_use_id: m.toolCallId ?? "" };
        // A tool that ran and returned nothing is ordinary; wrapping that in
        // an empty text block is not, since the API requires the text. content
        // is optional on a tool_result, so it is left off instead — also when
        // the result is only whitespace.
        const text = messageText(m);
        if (text.trim() !== "") block.content = [{ type: "text", text }];
        const last = out.messages.at(-1);
        if (last && last.role === "user") last.content.push(block);
        else out.messages.push({ role: "user", content: [block] });
        break;
      }
      default:
        throw invalidRequest(`anthropic: unknown role ${m.role}`);
    }
  }

  if (req.tools && req.tools.length > 0) {
    out.tools = req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema }));
  }
  const { declared, kinds } = serverTools(req.providerTools);
  if (declared.length > 0) {
    out.tools = [...(out.tools ?? []), ...declared];
    const container = lastContainer(req.messages);
    if (container !== "") out.container = container;
  }
  declaredKinds.set(out, kinds);
  const noForcedTool = forcedToolChoiceUnsupported(req.model);
  const tc = toolChoiceToWire(req.toolChoice);
  // Models that reject a forced tool_choice get "auto": the call is then the
  // model's decision, not a guarantee.
  if (tc) out.tool_choice = noForcedTool && tc.type === "any" ? { type: "auto" } : tc;

  // Structured output. Models that reject a forced tool_choice take the schema
  // natively in output_config.format, and the JSON arrives as the reply text;
  // caller-supplied tools stay available.
  if (req.responseFormat?.type === "json_schema" && noForcedTool) {
    out.output_config = { ...out.output_config, format: { type: "json_schema", schema: req.responseFormat.schema } };
  }
  // Other models express a schema-constrained request as a single forced tool
  // whose input_schema is the requested schema. The model "calls" the tool
  // with the structured result, which generate unwraps back into the message
  // text. This overrides any caller-supplied function tools and tool_choice.
  // Server tools stay declared: the forced call keeps them from running, but
  // a history holding their blocks is only accepted alongside them.
  if (req.responseFormat?.type === "json_schema" && !noForcedTool) {
    const name = structuredToolName(req.responseFormat.name);
    out.tools = [
      { name, description: "Respond by calling this tool with the structured result.", input_schema: req.responseFormat.schema },
      ...declared,
    ];
    out.tool_choice = { type: "tool", name };
  }

  const uid = req.metadata?.user_id;
  if (uid) out.metadata = { user_id: uid };

  return out;
}

/** Map a wire stop-reason string to a galdor {@link StopReason}; empty and unknown reasons pass through. */
export function normalizeStopReason(s: string): StopReason {
  switch (s) {
    case "end_turn":
      return "end_turn";
    case "max_tokens":
      return "max_tokens";
    case "tool_use":
      return "tool_use";
    case "stop_sequence":
      return "stop_sequence";
    case "refusal":
      return "refusal";
    case "pause_turn":
      return "pause_turn";
    default:
      // Empty and unknown reasons pass through as-is rather than being
      // coerced to end_turn.
      return s as StopReason;
  }
}

/**
 * Convert a wire usage block into galdor's usage shape.
 *
 * @returns Token counts with cache-creation and cache-read figures, each
 * defaulting to zero when the field is absent, and the web searches a server
 * tool ran, when it ran any.
 */
export function usageFromWire(u: WireUsage): Usage {
  const out: Usage = {
    inputTokens: u.input_tokens ?? 0,
    outputTokens: u.output_tokens ?? 0,
    cacheCreationTokens: u.cache_creation_input_tokens ?? 0,
    cacheReadTokens: u.cache_read_input_tokens ?? 0,
  };
  const searches = u.server_tool_use?.web_search_requests;
  if (searches) out.webSearches = searches;
  return out;
}

/**
 * Collapse a non-streaming Anthropic {@link MessageResponse} into a galdor {@link Response}.
 *
 * The message is built by {@link messageFromWire}. The message ID is kept as `id`.
 *
 * @param r - The decoded wire response.
 * @param raw - Optional raw response bytes, attached as `providerRaw` when given.
 * @param declared - The request's server tools by name, from {@link serverToolKinds}.
 * @returns The assembled response with message, stop reason, usage and model.
 */
export function responseFromWire(r: MessageResponse, raw?: Uint8Array, declared?: Map<string, ProviderToolKind>): Response {
  return {
    message: messageFromWire(r.content, declared, r.container?.id ?? ""),
    stopReason: normalizeStopReason(r.stop_reason),
    usage: usageFromWire(r.usage),
    model: r.model,
    ...(r.id ? { id: r.id } : {}),
    ...(raw ? { providerRaw: raw } : {}),
  };
}

/**
 * Build the assistant message from a response's content blocks, in their order.
 *
 * Text and thinking blocks become assistant content parts; `tool_use` blocks
 * become tool calls; `redacted_thinking` is preserved via its signature.
 * `server_tool_use` and server tool result blocks become provider tool parts,
 * and cited text a text part with {@link ContentPart.grounding}, each keeping
 * the block as the API sent it. Empty blocks are skipped, except a signed
 * thinking block, which is kept for the next turn even when its text is empty.
 *
 * @param blocks - The response's content blocks.
 * @param declared - The request's server tools by name, which tell the kind of their calls.
 * @param container - The code execution container the response used, or `""`.
 * @returns The assistant message.
 */
export function messageFromWire(blocks: WireBlock[], declared: Map<string, ProviderToolKind> | undefined, container: string): Message {
  const message: Message = { role: Role.Assistant, content: [] };
  const toolCalls: ToolCall[] = [];
  const dec = new ContentDecoder(declared, container);
  for (const b of blocks) {
    const part = dec.part(b);
    if (part) {
      message.content.push(part);
      continue;
    }
    switch (b.type) {
      case "text":
        if (b.text) message.content.push(textPart(b.text));
        break;
      case "tool_use":
        toolCalls.push({ id: b.id ?? "", name: b.name ?? "", arguments: (b.input ?? {}) as never });
        break;
      case "thinking":
        // Keep the signature for the round-trip the next turn needs;
        // messageText skips this part, so the answer stays clean. A signed
        // block is kept even with empty text: models that omit the thinking
        // text by default (and think without being asked) return exactly
        // that, and the block must still be sent back unchanged.
        if (b.thinking || b.signature)
          message.content.push({ type: ContentType.Thinking, text: b.thinking ?? "", ...(b.signature ? { signature: b.signature } : {}) });
        break;
      case "redacted_thinking":
        if (b.data) message.content.push({ type: ContentType.RedactedThinking, signature: b.data });
        break;
    }
  }
  if (toolCalls.length > 0) message.toolCalls = toolCalls;
  return message;
}

/**
 * Rewrite a forced structured-output tool call into plain message text.
 *
 * When the response contains the tool call that backs structured output, its
 * arguments are serialized to JSON and become the assistant message body, so
 * callers receive the structured result as text rather than a tool invocation.
 * If no matching call is found, the response is returned unchanged.
 *
 * @param resp - The response produced by {@link responseFromWire}.
 * @param schemaName - The configured schema name, resolved the same way as in {@link buildRequest}.
 * @returns The (possibly rewritten) response.
 */
export function extractStructuredOutput(resp: Response, schemaName: string | undefined): Response {
  const name = structuredToolName(schemaName);
  for (const tc of resp.message.toolCalls ?? []) {
    if (tc.name === name) {
      resp.message = { role: Role.Assistant, content: [textPart(JSON.stringify(tc.arguments))] };
      return resp;
    }
  }
  return resp;
}

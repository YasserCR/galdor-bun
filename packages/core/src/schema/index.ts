/**
 * Shared message and wire types for galdor.
 *
 * This module defines the common vocabulary every other package speaks:
 * conversation {@link Message}s, their {@link ContentPart}s, {@link ToolDef}
 * and {@link ToolCall} structures, {@link CacheControl}, and token
 * {@link Usage} accounting. Keeping these types in one place lets providers,
 * agents, and stores exchange data without depending on one another.
 *
 * Tool arguments and JSON Schemas are represented as already-parsed JSON via
 * {@link JSONValue} rather than raw byte strings, so callers work with native
 * objects and never re-parse. Message constructors are plain functions
 * ({@link userMessage}, {@link systemMessage}, and friends) to keep the type
 * definitions free of behavior.
 */

/**
 * Any value expressible as JSON: primitives, arrays, and string-keyed objects.
 *
 * Used for tool arguments and JSON Schema payloads, which are stored in
 * already-parsed form so consumers never need to deserialize them again.
 */
export type JSONValue = string | number | boolean | null | JSONValue[] | { [key: string]: JSONValue };

// ── Roles ────────────────────────────────────────────────────────────────────

/**
 * The four conversational roles a {@link Message} can take.
 *
 * Acts as both a value namespace (`Role.User`) and, via the companion type
 * below, the union of its string values.
 */
export const Role = {
  System: "system",
  User: "user",
  Assistant: "assistant",
  Tool: "tool",
} as const;
/** Union of the valid role string values: `"system" | "user" | "assistant" | "tool"`. */
export type Role = (typeof Role)[keyof typeof Role];

/**
 * Type guard reporting whether an arbitrary string is a recognized {@link Role}.
 *
 * @param r - The candidate role string, typically from untrusted input.
 * @returns `true` if `r` is one of the four known roles, narrowing it to {@link Role}.
 * @example
 * if (isValidRole(raw)) {
 *   // raw is now typed as Role
 * }
 */
export function isValidRole(r: string): r is Role {
  return r === Role.System || r === Role.User || r === Role.Assistant || r === Role.Tool;
}

// ── Content parts ──────────────────────────────────────────────────────────────

/**
 * The kinds of content a single {@link ContentPart} can carry, from plain text
 * to images and model thinking blocks.
 */
export const ContentType = {
  Text: "text",
  Image: "image",
  Thinking: "thinking",
  RedactedThinking: "redacted_thinking",
  /**
   * A call the model made to a provider tool (see {@link ProviderTool}), which
   * the provider ran itself. The call is in {@link ContentPart.providerTool}.
   * {@link messageText} ignores it.
   */
  ProviderToolCall: "provider_tool_call",
  /**
   * What a provider tool returned. The result is in
   * {@link ContentPart.providerTool}. {@link messageText} ignores it.
   */
  ProviderToolResult: "provider_tool_result",
} as const;
/** Union of the valid content-type string values. */
export type ContentType = (typeof ContentType)[keyof typeof ContentType];

/**
 * Image payload for an {@link ContentPart} of type {@link ContentType.Image}.
 *
 * An image is supplied either by reference ({@link ImageContent.url}) or by
 * value ({@link ImageContent.data}); the two forms are mutually exclusive.
 */
export interface ImageContent {
  /** Remote URL of the image; mutually exclusive with {@link ImageContent.data}. */
  url?: string;
  /** Inline image bytes, base64-encoded when serialized for transport. */
  data?: Uint8Array;
  /** IANA media type of the image, e.g. `"image/png"`. */
  media?: string;
}

/**
 * One discrete piece of a {@link Message}'s content.
 *
 * The active field is determined by {@link ContentPart.type}: text parts use
 * {@link ContentPart.text}, image parts use {@link ContentPart.image}, and
 * thinking parts may carry a {@link ContentPart.signature}.
 */
export interface ContentPart {
  /** Discriminator selecting which payload field is meaningful. */
  type: ContentType;
  /** Text payload for text and thinking parts. */
  text?: string;
  /** Image payload for image parts. */
  image?: ImageContent;
  /** Cryptographic signature attached to a provider-issued thinking block. */
  signature?: string;
  /**
   * The provider tool's call or result, on {@link ContentType.ProviderToolCall}
   * and {@link ContentType.ProviderToolResult} parts.
   */
  providerTool?: ProviderToolContent;
  /**
   * The sources a provider cited for this text, on a text part that a provider
   * tool such as web search fed. Absent for text without citations.
   */
  grounding?: Grounding;
}

// ── Provider tools ─────────────────────────────────────────────────────────────

/**
 * A kind of tool that the model provider runs on its own servers: Anthropic
 * calls them server tools, OpenAI built-in tools, and Gemini grounding and code
 * execution tools. The caller only declares the tool; the provider decides when
 * to run it, runs it, and returns what it did alongside the reply.
 */
export const ProviderToolKind = {
  /** Searches the web and grounds the reply in the results, citing them. */
  WebSearch: "web_search",
  /** Reads the pages at URLs the conversation mentions or a search returned. */
  WebFetch: "web_fetch",
  /** Runs code the model writes in a sandbox the provider hosts. */
  CodeExecution: "code_execution",
} as const;
/** Union of the valid provider-tool kinds. */
export type ProviderToolKind = (typeof ProviderToolKind)[keyof typeof ProviderToolKind];

/**
 * A provider tool declared on a request. `kind` alone selects the adapter's
 * default declaration for that kind. `native` replaces it with the provider's
 * own declaration, to choose a tool version or set options galdor does not
 * model, such as domain lists, a cap on uses or the user's location.
 */
export interface ProviderTool {
  /**
   * The kind of tool. Required, also with `native`: the adapter uses it to
   * recognize the tool's calls and results.
   */
  kind: ProviderToolKind;
  /**
   * The tool's declaration in the provider's wire format, a JSON object sent as
   * is in place of the adapter's default. Specific to one provider API.
   */
  native?: { [key: string]: JSONValue };
}

/**
 * What a provider tool did during a reply: a call
 * ({@link ContentType.ProviderToolCall}) or its result
 * ({@link ContentType.ProviderToolResult}). The caller does not execute or
 * answer either; they are part of the assistant's turn and go back to the same
 * provider unchanged on the next request.
 */
export interface ProviderToolContent {
  /** Pairs a call with its result. */
  id?: string;
  /** The kind of tool, or absent when the provider ran a tool galdor has no kind for. */
  kind?: ProviderToolKind;
  /** The provider's own name for the tool, such as `"web_search"`, `"google_search"` or `"deepseek_web_search"`. */
  name?: string;
  /** The call's arguments: the query, the URL or the code. Set on calls. */
  input?: JSONValue;
  /** The pages a search or fetch returned. Set on results. */
  sources?: Source[];
  /** The text a code execution printed. Set on results. */
  output?: string;
  /** The provider's error code when the tool failed, such as `"max_uses_exceeded"`. Set on results. */
  error?: string;
  /**
   * The sandbox a code execution ran in, when the provider keeps one across
   * requests. The adapter sends it back so later code sees the files and state
   * earlier code left. Set on code execution calls and results.
   */
  container?: string;
  /**
   * The API that produced this content, such as `"anthropic"` or `"google"`. An
   * adapter sends {@link ProviderToolContent.raw} back only to the API it names,
   * and leaves out content another API produced.
   */
  provider?: string;
  /**
   * The content in that API's own wire format, which it may require back
   * verbatim (it can hold encrypted page content).
   */
  raw?: JSONValue;
}

/** A page a provider tool returned. */
export interface Source {
  url: string;
  title?: string;
}

/**
 * The sources a provider cited for a text part, after a provider tool such as
 * web search fed them into the reply.
 */
export interface Grounding {
  /** The cited sources, in the order the provider gave them. */
  citations: Citation[];
  /** The API that produced the citations; see {@link ProviderToolContent.provider}. */
  provider?: string;
  /** The citations in that API's own wire format, which it may require back verbatim. */
  raw?: JSONValue;
}

/** One source behind a text part. */
export interface Citation {
  url: string;
  title?: string;
  /** The passage of the source the text relies on, when the provider reports it. */
  citedText?: string;
  /**
   * Start of the span of the part's text the source backs, as a string index
   * (UTF-16 code units), so `text.slice(start, end)` is the span. `start` and
   * `end` both absent or both 0 mean the source backs the whole part.
   */
  start?: number;
  /** End of the span, exclusive; see {@link Citation.start}. */
  end?: number;
}

/**
 * Build a part recording a provider tool call.
 *
 * @param c - The call.
 * @returns A content part of type {@link ContentType.ProviderToolCall}.
 */
export function providerToolCallPart(c: ProviderToolContent): ContentPart {
  return { type: ContentType.ProviderToolCall, providerTool: c };
}

/**
 * Build a part recording a provider tool's result.
 *
 * @param c - The result.
 * @returns A content part of type {@link ContentType.ProviderToolResult}.
 */
export function providerToolResultPart(c: ProviderToolContent): ContentPart {
  return { type: ContentType.ProviderToolResult, providerTool: c };
}

/**
 * Report whether a part records a provider tool's call or result.
 *
 * @param p - The part to test.
 * @returns `true` for {@link ContentType.ProviderToolCall} and {@link ContentType.ProviderToolResult} parts.
 */
export function isProviderToolPart(p: ContentPart): boolean {
  return p.type === ContentType.ProviderToolCall || p.type === ContentType.ProviderToolResult;
}

/**
 * Build a plain text {@link ContentPart}.
 *
 * @param text - The text to wrap.
 * @returns A content part of type {@link ContentType.Text}.
 */
export function textPart(text: string): ContentPart {
  return { type: ContentType.Text, text };
}

/**
 * Build a thinking {@link ContentPart} carrying intermediate model reasoning.
 *
 * @param text - The thinking text to wrap.
 * @returns A content part of type {@link ContentType.Thinking}.
 */
export function thinkingPart(text: string): ContentPart {
  return { type: ContentType.Thinking, text };
}

/**
 * Build an image {@link ContentPart} that references an image by URL.
 *
 * @param url - Remote location of the image.
 * @returns A content part of type {@link ContentType.Image}.
 */
export function imagePartURL(url: string): ContentPart {
  return { type: ContentType.Image, image: { url } };
}

/**
 * Build an image {@link ContentPart} from inline bytes.
 *
 * @param data - Raw image bytes.
 * @param media - IANA media type of the bytes, e.g. `"image/png"`.
 * @returns A content part of type {@link ContentType.Image}.
 */
export function imagePartData(data: Uint8Array, media: string): ContentPart {
  return { type: ContentType.Image, image: { data, media } };
}

// ── Tools ──────────────────────────────────────────────────────────────────────

/**
 * Declaration of a tool a model may invoke: its name, a human-readable
 * description, and the JSON Schema describing its input.
 */
export interface ToolDef {
  /** Unique tool name the model uses to select this tool. */
  name: string;
  /** Natural-language description guiding when and how to call the tool. */
  description: string;
  /** JSON Schema for the tool input, as an already-parsed JSON object. */
  schema: JSONValue;
}

/**
 * A model's request to run a specific tool with concrete arguments.
 *
 * The {@link ToolCall.id} is later echoed back by a tool-result message (see
 * {@link toolResultMessage}) to correlate the result with this call.
 */
export interface ToolCall {
  /** Identifier correlating this call with its eventual result. */
  id: string;
  /** Name of the {@link ToolDef} being invoked. */
  name: string;
  /** Invocation arguments as already-parsed JSON. */
  arguments: JSONValue;
  /**
   * Opaque token some providers attach to a call and require back, unchanged,
   * when the call is replayed with its result. Gemini 3 sends one as
   * `thoughtSignature` on the `functionCall` parts of a turn (with parallel
   * calls, only the first carries it) and rejects a follow-up request whose
   * signed `functionCall` comes back without it. Absent for calls and
   * providers that have none; callers that persist a conversation must persist
   * it with the call.
   */
  signature?: string;
}

// ── Cache control ────────────────────────────────────────────────────────────

/** Cache-control type value marking content for short-lived ("ephemeral") caching. */
export const CacheTypeEphemeral = "ephemeral" as const;

/**
 * Hint instructing a provider how to cache the content it is attached to.
 */
export interface CacheControl {
  /** Cache strategy identifier, e.g. {@link CacheTypeEphemeral}. */
  type: string;
}

/**
 * Build a {@link CacheControl} requesting ephemeral caching.
 *
 * @returns A cache-control hint of type {@link CacheTypeEphemeral}.
 */
export function ephemeralCache(): CacheControl {
  return { type: CacheTypeEphemeral };
}

// ── Messages ───────────────────────────────────────────────────────────────────

/**
 * A single turn in a conversation: a {@link Role} paired with one or more
 * {@link ContentPart}s, plus optional tool-call metadata and cache hints.
 */
export interface Message {
  /** Who is speaking this message. */
  role: Role;
  /** Ordered content parts that make up the message body. */
  content: ContentPart[];
  /** Optional speaker name, e.g. labeling a tool or function result. */
  name?: string;
  /** Tool invocations requested by an assistant message, if any. */
  toolCalls?: ToolCall[];
  /** On a tool-result message, the {@link ToolCall.id} this result answers. */
  toolCallId?: string;
  /** Optional caching hint for this message's content. */
  cacheControl?: CacheControl;
}

/**
 * Concatenate the text of every text part in a message, ignoring images and
 * thinking blocks.
 *
 * @param m - The message to read.
 * @returns The joined text of all {@link ContentType.Text} parts, or `""` if none.
 * @example
 * messageText(userMessage("hello")); // "hello"
 */
export function messageText(m: Message): string {
  let out = "";
  for (const part of m.content) {
    if (part.type === ContentType.Text && part.text) out += part.text;
  }
  return out;
}

/**
 * Build a system {@link Message} from a single text string.
 *
 * @param text - The system instruction text.
 * @returns A message with role {@link Role.System}.
 * @example
 * systemMessage("You are a helpful assistant.");
 */
export function systemMessage(text: string): Message {
  return { role: Role.System, content: [textPart(text)] };
}

/**
 * Build a user {@link Message} from a single text string.
 *
 * @param text - The user's text.
 * @returns A message with role {@link Role.User}.
 */
export function userMessage(text: string): Message {
  return { role: Role.User, content: [textPart(text)] };
}

/**
 * Build an assistant {@link Message} from a single text string.
 *
 * @param text - The assistant's text.
 * @returns A message with role {@link Role.Assistant}.
 */
export function assistantMessage(text: string): Message {
  return { role: Role.Assistant, content: [textPart(text)] };
}

/**
 * Build a tool-result {@link Message} that answers a prior {@link ToolCall}.
 *
 * @param callId - The {@link ToolCall.id} this result corresponds to.
 * @param result - The tool's textual output.
 * @returns A message with role {@link Role.Tool} and {@link Message.toolCallId} set to `callId`.
 */
export function toolResultMessage(callId: string, result: string): Message {
  return { role: Role.Tool, content: [textPart(result)], toolCallId: callId };
}

// ── Usage & stop reasons ──────────────────────────────────────────────────────

/**
 * Token accounting for a single model response, split across input, output,
 * and cache buckets.
 */
export interface Usage {
  /** Tokens consumed by the request prompt. */
  inputTokens: number;
  /** Tokens produced in the response. */
  outputTokens: number;
  /** Tokens written into the provider cache. */
  cacheCreationTokens: number;
  /** Tokens served from the provider cache. */
  cacheReadTokens: number;
  /**
   * Output tokens the model spent reasoning. Already a subset of
   * {@link Usage.outputTokens}. Reported by providers that break them out
   * (OpenAI, Google); absent otherwise.
   */
  reasoningTokens?: number;
  /**
   * Web searches a provider tool ran for this reply, as the provider reports
   * them; providers bill them apart from tokens. Absent when no search ran or
   * the provider does not count them.
   */
  webSearches?: number;
}

/**
 * Total tokens billed for a response: input plus output.
 *
 * Cache creation and cache read tokens are already a subset of the input
 * tokens, so they are deliberately not added again here.
 *
 * @param u - The usage record to total.
 * @returns The combined input and output token count.
 */
export function usageTotal(u: Usage): number {
  return u.inputTokens + u.outputTokens;
}

/**
 * Field-by-field sum of two usage records, for totaling the usage of several
 * calls. An optional count is present on the result when either side has it.
 *
 * @param a - The first usage record.
 * @param b - The usage record to add.
 * @returns A new record; neither argument is modified.
 */
export function usageAdd(a: Usage, b: Usage): Usage {
  const out: Usage = {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheCreationTokens: a.cacheCreationTokens + b.cacheCreationTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
  };
  if (a.reasoningTokens !== undefined || b.reasoningTokens !== undefined) {
    out.reasoningTokens = (a.reasoningTokens ?? 0) + (b.reasoningTokens ?? 0);
  }
  if (a.webSearches !== undefined || b.webSearches !== undefined) {
    out.webSearches = (a.webSearches ?? 0) + (b.webSearches ?? 0);
  }
  return out;
}

/**
 * Why a model stopped generating: normal completion, a limit, a tool request,
 * a stop sequence, a refusal, or an error.
 */
export const StopReason = {
  EndTurn: "end_turn",
  MaxTokens: "max_tokens",
  ToolUse: "tool_use",
  StopSequence: "stop_sequence",
  Refusal: "refusal",
  /**
   * The provider paused a long turn in which it was running provider tools. The
   * turn is not over: send the conversation back with this reply appended, and
   * the same provider tools, to let the model continue. The ReAct agent does so
   * itself.
   */
  PauseTurn: "pause_turn",
  Error: "error",
} as const;
/** Union of the valid stop-reason string values. */
export type StopReason = (typeof StopReason)[keyof typeof StopReason];

export { BadOutputError, type BadOutputErrorArgs } from "./errors.ts";
export { capRaw, extractStructured, looksLikeJSONStart, parseJSON, stripCodeFence } from "./parse_json.ts";

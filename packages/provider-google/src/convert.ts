/**
 * Conversion between galdor's shared schema and the Gemini generateContent wire
 * shape, in both directions.
 *
 * Wire objects use Google's JSON shapes (contents[].parts[], role "user"/"model",
 * functionCall/functionResponse, systemInstruction, generationConfig,
 * usageMetadata). They are deliberately kept separate from galdor's schema so
 * quirks of the wire format stay contained and never leak into application code.
 */

import { InvalidRequestError, type Request, type Response, type ToolChoice } from "@galdor/core/provider";
import {
  type ContentPart,
  ContentType,
  type ImageContent,
  type JSONValue,
  type Message,
  Role,
  type StopReason,
  type ToolCall,
  type Usage,
} from "@galdor/core/schema";
import { builtinTools, builtinWirePart, candidateMessage, hasGeminiBuiltinParts, interleaveCalls, synthToolID } from "./providertools.ts";

export { synthToolID };

/** Build a typed invalid-request error for a request that cannot be lowered to the wire. */
function invalidRequest(message: string): InvalidRequestError {
  return new InvalidRequestError({ kind: "invalid_request", provider: "google", statusCode: 0, message });
}

// ── Wire types (Gemini JSON, camelCase) ──────────────────────────────────────

/** Inline binary payload (e.g. an image) sent to Gemini as base64 with its MIME type. */
export interface WireBlob {
  mimeType: string;
  data: string; // base64
}

interface WireFileData {
  mimeType: string;
  fileUri: string;
}

interface WireFunctionCall {
  name: string;
  args?: JSONValue;
}

interface WireFunctionResponse {
  name: string;
  response: JSONValue;
}

/** One element of a Gemini content block: exactly one of its fields is set per part. */
export interface WirePart {
  text?: string;
  inlineData?: WireBlob;
  fileData?: WireFileData;
  functionCall?: WireFunctionCall;
  functionResponse?: WireFunctionResponse;
  /** Thought-summary marker (Gemini thinking models). */
  thought?: boolean;
  /**
   * Opaque token Gemini attaches to a part — `functionCall` parts above all —
   * and requires back on that part when the turn is replayed. Gemini 3 rejects
   * a request whose `functionCall` arrives without the signature it was sent
   * with.
   */
  thoughtSignature?: string;
  /**
   * Built-in tool parts: code the model ran and its result, and the calls and
   * responses of other built-in tools, which the response carries when
   * `toolConfig.includeServerSideToolInvocations` is set.
   */
  executableCode?: WireExecutableCode;
  codeExecutionResult?: WireCodeResult;
  toolCall?: WireServerCall;
  toolResponse?: WireServerResponse;
}

interface WireExecutableCode {
  language?: string;
  code?: string;
  id?: string;
}

interface WireCodeResult {
  outcome?: string;
  output?: string;
  id?: string;
}

interface WireServerCall {
  toolType?: string;
  args?: JSONValue;
  id?: string;
}

interface WireServerResponse {
  toolType?: string;
  response?: JSONValue;
  id?: string;
}

/** A Gemini content block: an optional role ("user" or "model") and its ordered parts. */
export interface WireContent {
  role?: string;
  parts: WirePart[];
}

/**
 * Declares a function tool. The parameters go in `parametersJsonSchema`, which
 * takes JSON Schema as is; the older `parameters` field takes only an OpenAPI
 * subset and rejects keywords such as `additionalProperties`.
 */
interface WireFuncDecl {
  name: string;
  description?: string;
  parametersJsonSchema?: unknown;
}

/**
 * One entry of the request's `tools`: function declarations, or a built-in
 * tool's declaration (`{"googleSearch":{}}` and the like) sent as is.
 */
export interface WireTool {
  functionDeclarations?: WireFuncDecl[];
  [key: string]: unknown;
}

interface WireFCCfg {
  mode?: string; // "AUTO" | "ANY" | "NONE"
  allowedFunctionNames?: string[];
}

interface WireToolConfig {
  functionCallingConfig?: WireFCCfg;
  /**
   * Returns built-in tool calls and responses as parts. Required to combine
   * built-in tools with function calling.
   */
  includeServerSideToolInvocations?: boolean;
}

/**
 * Controls thinking. `includeThoughts` asks the model to return its thought
 * summaries; `thinkingLevel` ("low", "medium", "high", ...) sets the depth on
 * Gemini 3 and later; `thinkingBudget` caps the reasoning tokens, the Gemini
 * 2.5 control (omitted = the model's dynamic default).
 */
interface WireThinkingCfg {
  includeThoughts?: boolean;
  thinkingLevel?: string;
  thinkingBudget?: number;
}

interface WireGenerationCfg {
  temperature?: number;
  topP?: number;
  topK?: number;
  maxOutputTokens?: number;
  stopSequences?: string[];
  responseMimeType?: string;
  /** JSON Schema as is; `responseSchema` takes only an OpenAPI subset. */
  responseJsonSchema?: unknown;
  thinkingConfig?: WireThinkingCfg;
}

interface WireSafety {
  category: string;
  threshold: string;
}

/** The full request body for a generateContent (or streamGenerateContent) call. */
export interface GenerateRequest {
  contents: WireContent[];
  systemInstruction?: WireContent;
  tools?: WireTool[];
  toolConfig?: WireToolConfig;
  generationConfig?: WireGenerationCfg;
  safetySettings?: WireSafety[];
  cachedContent?: string;
}

/** Token accounting block returned by Gemini, mapped to galdor {@link Usage} by {@link usageFromWire}. */
export interface WireUsage {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  totalTokenCount?: number;
  cachedContentTokenCount?: number;
  thoughtsTokenCount?: number;
}

interface WireCandidate {
  content?: WireContent;
  finishReason?: string;
  index?: number;
  /** What Google Search did for the reply. */
  groundingMetadata?: WireGrounding;
  /** What URL context did for the reply. */
  urlContextMetadata?: WireURLContext;
}

/**
 * Google Search grounding metadata. A support's segment offsets are UTF-8 byte
 * offsets into the part `partIndex` names.
 */
export interface WireGrounding {
  webSearchQueries?: string[];
  groundingChunks?: Array<{ web?: { uri?: string; title?: string } }>;
  groundingSupports?: Array<{
    segment?: { partIndex?: number; startIndex?: number; endIndex?: number; text?: string };
    groundingChunkIndices?: number[];
  }>;
}

/** URL context metadata: the URLs read and how each read went. */
export interface WireURLContext {
  urlMetadata?: Array<{ retrievedUrl?: string; urlRetrievalStatus?: string }>;
}

/** Prompt-level feedback; a non-empty {@code blockReason} means the safety filter rejected the prompt. */
export interface WirePromptFeedback {
  blockReason?: string;
}

/** google.rpc-style error block, shared by HTTP errors and in-stream error frames. */
export interface WireErrorBody {
  code?: number;
  message?: string;
  status?: string;
  details?: Array<{ "@type"?: string; reason?: string }>;
}

/**
 * Body of a successful non-streaming call, and also a single server-sent frame
 * on the streaming endpoint. `error` is populated only on a streamed error frame.
 */
export interface GenerateResponse {
  candidates?: WireCandidate[];
  usageMetadata?: WireUsage;
  modelVersion?: string;
  responseId?: string;
  promptFeedback?: WirePromptFeedback;
  error?: WireErrorBody;
}

// ── Request building ─────────────────────────────────────────────────────────

function toBase64(data: Uint8Array): string {
  return Buffer.from(data).toString("base64");
}

/**
 * A Gemini inlineData blob. Gemini does not accept http(s) URLs directly; for
 * URL-based images, callers must download them beforehand or use the File API.
 */
function imageToWire(img: ImageContent): WireBlob {
  if (img.data && img.data.length > 0) {
    if (!img.media) throw invalidRequest("google: inline image missing media (MIME type)");
    return { mimeType: img.media, data: toBase64(img.data) };
  }
  if (img.url && img.url !== "") {
    throw invalidRequest("google: Gemini does not accept image URLs in inline content; fetch the bytes or upload via the File API");
  }
  throw invalidRequest("google: image part with no data");
}

function partsToWire(parts: ContentPart[]): WirePart[] {
  const out: WirePart[] = [];
  for (const p of parts) {
    switch (p.type) {
      case ContentType.Text:
        if (!p.text) continue;
        out.push({ text: p.text });
        break;
      case ContentType.Image:
        if (!p.image) throw invalidRequest("google: image part with nil image");
        out.push({ inlineData: imageToWire(p.image) });
        break;
      case ContentType.ProviderToolCall:
      case ContentType.ProviderToolResult: {
        // Built-in tool parts go back as Gemini sent them, with their thought
        // signatures; another API's parts are left out.
        const wp = builtinWirePart(p);
        if (wp) out.push(wp);
        break;
      }
      case ContentType.Thinking:
        // Reasoning parts are model output, not input: never echo them back.
        continue;
      default:
        throw invalidRequest(`google: unsupported content type ${p.type}`);
    }
  }
  return out;
}

function toolConfigFromChoice(c: ToolChoice | undefined): WireToolConfig | undefined {
  switch (c) {
    case "auto":
      return { functionCallingConfig: { mode: "AUTO" } };
    case "none":
      return { functionCallingConfig: { mode: "NONE" } };
    case "required":
      return { functionCallingConfig: { mode: "ANY" } };
    default:
      return undefined;
  }
}

/**
 * Wrap a plain text tool result into the JSON object shape Gemini's
 * functionResponse.response expects. If text already looks like a JSON object,
 * it is passed through (parsed) verbatim.
 */
function toolResponseJSON(text: string): JSONValue {
  const trimmed = text.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      return JSON.parse(trimmed) as JSONValue;
    } catch {
      /* fall through to wrapping */
    }
  }
  return { result: text };
}

function buildGenerationConfig(req: Request): WireGenerationCfg | undefined {
  const cfg: WireGenerationCfg = {};
  if (req.temperature !== undefined) cfg.temperature = req.temperature;
  if (req.topP !== undefined) cfg.topP = req.topP;
  if (req.maxTokens !== undefined) cfg.maxOutputTokens = req.maxTokens;
  if (req.stopSequences && req.stopSequences.length > 0) cfg.stopSequences = req.stopSequences;

  const rf = req.responseFormat;
  if (rf) {
    if (rf.type === "json_object") {
      cfg.responseMimeType = "application/json";
    } else if (rf.type === "json_schema") {
      cfg.responseMimeType = "application/json";
      if (rf.schema !== undefined) cfg.responseJsonSchema = rf.schema;
    }
  }

  const rc = req.reasoning;
  if (rc?.enabled) {
    // Ask for thought summaries. Effort becomes thinkingLevel, the Gemini 3+
    // control; otherwise a budget caps the reasoning tokens (the Gemini 2.5
    // control). When both are set, effort wins.
    const tc: WireThinkingCfg = { includeThoughts: true };
    if (rc.effort) tc.thinkingLevel = rc.effort;
    else if (rc.budget !== undefined && rc.budget > 0) tc.thinkingBudget = rc.budget;
    cfg.thinkingConfig = tc;
  }

  // Return undefined when nothing was set, to keep the request body small.
  if (
    cfg.temperature === undefined &&
    cfg.topP === undefined &&
    cfg.maxOutputTokens === undefined &&
    !cfg.stopSequences &&
    !cfg.responseMimeType &&
    cfg.responseJsonSchema === undefined &&
    !cfg.thinkingConfig
  ) {
    return undefined;
  }
  return cfg;
}

/**
 * Translate a galdor {@link Request} into the Gemini {@link GenerateRequest}
 * shape. System messages are hoisted into systemInstruction (and concatenated
 * when there is more than one); assistant tool calls become functionCall parts,
 * placed among Gemini's built-in tool parts where the reply had them; provider
 * tools become built-in tool entries; and tool-role messages are folded back
 * onto a "user" content block as functionResponse parts, merged into the
 * trailing user block when possible.
 *
 * @param req - The provider-agnostic request to translate.
 * @returns The Gemini request body ready to serialize.
 * @throws {Error} When the model is empty, an image part is malformed, or a content type/role is unsupported.
 * @throws {UnsupportedError} When a provider tool's kind has no Gemini tool and no native declaration.
 */
export function buildRequest(req: Request): GenerateRequest {
  if (req.model === "") throw invalidRequest("google: model is required");

  const out: GenerateRequest = { contents: [] };

  // Look up tool calls by ID across the assistant messages so a later tool
  // result can recover the function name (Gemini matches by name, not ID).
  const toolIDToName = new Map<string, string>();
  for (const m of req.messages) {
    if (m.role !== Role.Assistant) continue;
    for (const tc of m.toolCalls ?? []) {
      if (tc.id !== "") toolIDToName.set(tc.id, tc.name);
    }
  }

  for (const m of req.messages) {
    switch (m.role) {
      case Role.System: {
        // Append, don't overwrite: multiple system messages must all reach Gemini.
        if (!out.systemInstruction) out.systemInstruction = { parts: [] };
        out.systemInstruction.parts.push({ text: messageTextOf(m) });
        break;
      }
      case Role.User:
        out.contents.push({ role: "user", parts: partsToWire(m.content) });
        break;
      case Role.Assistant: {
        // The signature goes back on the part it came with: Gemini 3 refuses
        // the request otherwise.
        const callPart = (tc: ToolCall): WirePart => ({
          functionCall: { name: tc.name, ...(tc.arguments !== undefined ? { args: tc.arguments } : {}) },
          ...(tc.signature ? { thoughtSignature: tc.signature } : {}),
        });
        let parts: WirePart[];
        if (hasGeminiBuiltinParts(m.content)) {
          // Built-in tool parts and function calls go back in the order the
          // reply had them.
          parts = interleaveCalls(
            m.content.map((p) => partsToWire([p])),
            m.toolCalls ?? [],
            callPart,
          );
        } else {
          parts = partsToWire(m.content);
          for (const tc of m.toolCalls ?? []) parts.push(callPart(tc));
        }
        out.contents.push({ role: "model", parts });
        break;
      }
      case Role.Tool: {
        // Fallback: some callers pass the function name directly in toolCallId.
        const name = toolIDToName.get(m.toolCallId ?? "") ?? m.toolCallId ?? "";
        const block: WirePart = {
          functionResponse: { name, response: toolResponseJSON(messageTextOf(m)) },
        };
        // Function responses live in a "user"-role content block. Merge into the
        // trailing user message when possible so parallel results stay grouped.
        const last = out.contents.at(-1);
        if (last && last.role === "user") last.parts.push(block);
        else out.contents.push({ role: "user", parts: [block] });
        break;
      }
      default:
        throw invalidRequest(`google: unknown role ${m.role}`);
    }
  }

  const gc = buildGenerationConfig(req);
  if (gc) out.generationConfig = gc;

  if (req.tools && req.tools.length > 0) {
    const decls: WireFuncDecl[] = req.tools.map((t) => ({
      name: t.name,
      ...(t.description ? { description: t.description } : {}),
      ...(t.schema !== undefined ? { parametersJsonSchema: t.schema } : {}),
    }));
    out.tools = [{ functionDeclarations: decls }];
  }

  const builtin = builtinTools(req.providerTools, invalidRequest);
  if (builtin.length > 0) out.tools = [...(out.tools ?? []), ...builtin];

  const tc = toolConfigFromChoice(req.toolChoice);
  if (tc) out.toolConfig = tc;
  // Built-in tools combine with function calling only when their calls and
  // responses come back as parts.
  if (builtin.length > 0 && req.tools && req.tools.length > 0) {
    out.toolConfig = { ...out.toolConfig, includeServerSideToolInvocations: true };
  }

  return out;
}

/** Concatenate the text parts of a message into a single string, ignoring non-text parts. */
function messageTextOf(m: Message): string {
  let out = "";
  for (const part of m.content) {
    if (part.type === ContentType.Text && part.text) out += part.text;
  }
  return out;
}

// ── Response parsing ─────────────────────────────────────────────────────────

/**
 * Map a Gemini {@link WireUsage} block onto galdor's {@link Usage}, treating
 * missing counts as zero. Thinking tokens are folded into outputTokens and also
 * reported as reasoningTokens, and cached-content tokens are reported as cache
 * reads.
 *
 * @param u - The usage block, possibly undefined.
 * @returns A fully populated {@link Usage} record.
 */
export function usageFromWire(u: WireUsage | undefined): Usage {
  const w = u ?? {};
  const thoughts = w.thoughtsTokenCount ?? 0;
  return {
    inputTokens: w.promptTokenCount ?? 0,
    outputTokens: (w.candidatesTokenCount ?? 0) + thoughts,
    cacheCreationTokens: 0,
    cacheReadTokens: w.cachedContentTokenCount ?? 0,
    ...(thoughts > 0 ? { reasoningTokens: thoughts } : {}),
  };
}

/**
 * Report a turn that ends in function calls as "tool_use": Gemini finishes
 * such a turn with STOP, the same reason as a final answer.
 *
 * @param r - The stop reason normalized from the wire finishReason.
 * @param calledTools - Whether the turn produced at least one function call.
 * @returns "tool_use" for a tool-calling turn that ended normally, else `r`.
 */
export function toolAwareStop(r: StopReason, calledTools: boolean): StopReason {
  return calledTools && r === "end_turn" ? "tool_use" : r;
}

/**
 * Map a Gemini finishReason onto galdor's {@link StopReason}. STOP becomes
 * "end_turn", MAX_TOKENS becomes "max_tokens", and the safety-related reasons
 * (SAFETY, RECITATION, BLOCKLIST, PROHIBITED_CONTENT, SPII) all become "refusal".
 * An empty or absent reason yields the empty stop reason; anything else is
 * lower-cased and passed through.
 *
 * @param s - The wire finishReason, possibly undefined.
 * @returns The corresponding {@link StopReason}.
 */
export function normalizeFinishReason(s: string | undefined): StopReason {
  switch (s) {
    case "STOP":
      return "end_turn";
    case "MAX_TOKENS":
      return "max_tokens";
    case "SAFETY":
    case "RECITATION":
    case "BLOCKLIST":
    case "PROHIBITED_CONTENT":
    case "SPII":
      return "refusal";
    case undefined:
    case "":
      return "" as StopReason;
    default:
      return s.toLowerCase() as StopReason;
  }
}

/**
 * Collapse a non-streaming Gemini {@link GenerateResponse} into a galdor
 * {@link Response}. The first candidate is used, in part order: its text parts
 * become message content (with the citations its grounding metadata gives),
 * thought parts become thinking parts, built-in tool parts become provider tool
 * parts, and functionCall parts become {@link ToolCall}s with synthesized IDs.
 *
 * @param r - The decoded response body.
 * @param raw - Optional raw response bytes, attached as {@code providerRaw} when present.
 * @returns The assembled galdor response.
 */
export function responseFromWire(r: GenerateResponse, raw?: Uint8Array): Response {
  let message: Message = { role: Role.Assistant, content: [] };
  let stopReason: StopReason = "" as StopReason;

  const c = (r.candidates ?? [])[0];
  if (c) {
    stopReason = normalizeFinishReason(c.finishReason);
    message = candidateMessage(c.content?.parts ?? [], c.groundingMetadata, c.urlContextMetadata);
  }

  return {
    message,
    stopReason: toolAwareStop(stopReason, (message.toolCalls ?? []).length > 0),
    usage: usageFromWire(r.usageMetadata),
    model: r.modelVersion ?? "",
    ...(r.responseId ? { id: r.responseId } : {}),
    ...(raw !== undefined ? { providerRaw: raw } : {}),
  };
}

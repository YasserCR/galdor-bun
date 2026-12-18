/**
 * Gemini's built-in tools (Google Search, URL context and code execution) as
 * galdor provider tools: their declarations on the request, and the parts and
 * grounding metadata they leave on the reply.
 */

import { type InvalidRequestError, UnsupportedError } from "@galdor/core/provider";
import {
  type ContentPart,
  ContentType,
  type JSONValue,
  type Message,
  type ProviderTool,
  type ProviderToolContent,
  ProviderToolKind,
  providerToolCallPart,
  providerToolResultPart,
  Role,
  type Source,
  type ToolCall,
  textPart,
  thinkingPart,
} from "@galdor/core/schema";
import type { WireGrounding, WirePart, WireTool, WireURLContext } from "./convert.ts";

const PROVIDER_NAME = "google";

/** The declarations sent for a provider tool given by kind alone. */
const defaultBuiltinTools: Partial<Record<string, { [key: string]: JSONValue }>> = {
  [ProviderToolKind.WebSearch]: { googleSearch: {} },
  [ProviderToolKind.WebFetch]: { urlContext: {} },
  [ProviderToolKind.CodeExecution]: { codeExecution: {} },
};

/** Maps the toolType of a built-in tool's call and response parts to the tool's kind. */
const toolTypeKinds: Partial<Record<string, ProviderToolKind>> = {
  GOOGLE_SEARCH_WEB: ProviderToolKind.WebSearch,
  URL_CONTEXT: ProviderToolKind.WebFetch,
};

/**
 * Build a stable, parseable ID for a function call coming back from Gemini,
 * which gives its calls no ID. It embeds the call's position among the reply's
 * content parts and calls, which keeps IDs unique within a reply and lets the
 * turn go back in its order ({@link interleaveCalls}), and the function name,
 * so a later tool result can recover it (Gemini matches results by name).
 * `generate` and `stream` give the same IDs for the same reply.
 *
 * @param name - The function (tool) name from the model's call.
 * @param position - The call's position among the reply's content parts and calls.
 * @returns An ID of the form `gfc_<position>_<name>`.
 */
export function synthToolID(name: string, position: number): string {
  return `gfc_${position}_${name}`;
}

/**
 * Read the position {@link synthToolID} put in a call's ID.
 *
 * @param id - A tool call ID.
 * @returns The position, or `undefined` when the ID holds none.
 */
export function toolIDPosition(id: string): number | undefined {
  const m = /^gfc_(\d+)_/.exec(id);
  return m ? Number(m[1]) : undefined;
}

/**
 * Translate the request's provider tools into Gemini tool entries, one per
 * tool: `native` as is, or the default declaration for the kind.
 *
 * @param tools - The request's provider tools.
 * @param invalid - Builds the error for a malformed declaration.
 * @returns The tool entries to append to the request's `tools`.
 * @throws {InvalidRequestError} For a tool without a kind, or a `native` that is not a JSON object naming the tool.
 * @throws {UnsupportedError} For a kind Gemini has no tool for and no `native` declaration.
 */
export function builtinTools(tools: ProviderTool[] | undefined, invalid: (message: string) => InvalidRequestError): WireTool[] {
  const out: WireTool[] = [];
  for (const t of tools ?? []) {
    if (!t.kind) throw invalid("google: provider tool without a kind");
    let decl = t.native;
    if (decl === undefined) {
      decl = defaultBuiltinTools[t.kind];
      if (decl === undefined) {
        throw new UnsupportedError({
          kind: "unsupported",
          provider: PROVIDER_NAME,
          statusCode: 0,
          message: `google: Gemini has no "${t.kind}" tool; declare one with ProviderTool.native`,
        });
      }
      decl = structuredClone(decl);
    }
    if (typeof decl !== "object" || decl === null || Array.isArray(decl) || Object.keys(decl).length === 0) {
      throw invalid(`google: provider tool "${t.kind}": native must be a JSON object naming the tool`);
    }
    out.push(decl as WireTool);
  }
  return out;
}

/** Report whether a wire part is one of a built-in tool's parts. */
export function isBuiltinWirePart(p: WirePart): boolean {
  return p.executableCode !== undefined || p.codeExecutionResult !== undefined || p.toolCall !== undefined || p.toolResponse !== undefined;
}

/**
 * Turn a built-in tool's part into a provider tool part, keeping the part as
 * the API sent it in `raw`.
 *
 * @param p - A part of Gemini's reply.
 * @returns The provider tool part, or `undefined` when `p` is not a built-in tool's part.
 */
export function builtinPart(p: WirePart): ContentPart | undefined {
  if (!isBuiltinWirePart(p)) return undefined;
  const c: ProviderToolContent = { provider: PROVIDER_NAME, raw: structuredClone(p) as JSONValue };
  if (p.executableCode) {
    const e = p.executableCode;
    if (e.id) c.id = e.id;
    c.kind = ProviderToolKind.CodeExecution;
    c.name = "code_execution";
    c.input = { language: e.language ?? "", code: e.code ?? "" };
    return providerToolCallPart(c);
  }
  if (p.codeExecutionResult) {
    const r = p.codeExecutionResult;
    if (r.id) c.id = r.id;
    c.kind = ProviderToolKind.CodeExecution;
    c.name = "code_execution";
    if (r.output !== undefined) c.output = r.output;
    if (r.outcome && r.outcome !== "OUTCOME_OK") c.error = r.outcome;
    return providerToolResultPart(c);
  }
  if (p.toolCall) {
    const t = p.toolCall;
    if (t.id) c.id = t.id;
    const kind = toolTypeKinds[t.toolType ?? ""];
    if (kind) c.kind = kind;
    c.name = toolTypeName(t.toolType ?? "");
    if (t.args !== undefined) c.input = structuredClone(t.args);
    return providerToolCallPart(c);
  }
  const t = p.toolResponse!;
  if (t.id) c.id = t.id;
  const kind = toolTypeKinds[t.toolType ?? ""];
  if (kind) c.kind = kind;
  c.name = toolTypeName(t.toolType ?? "");
  const resp = t.response as { url_metadata?: unknown } | undefined;
  if (resp && typeof resp === "object" && Array.isArray(resp.url_metadata)) {
    const sources: Source[] = [];
    for (const u of resp.url_metadata as Array<{ retrieved_url?: string; url_retrieval_status?: string }>) {
      if (u?.url_retrieval_status === "URL_RETRIEVAL_STATUS_SUCCESS") sources.push({ url: u.retrieved_url ?? "" });
      else if (c.error === undefined && u?.url_retrieval_status) c.error = u.url_retrieval_status;
    }
    if (sources.length > 0) c.sources = sources;
  }
  return providerToolResultPart(c);
}

function toolTypeName(t: string): string {
  switch (t) {
    case "GOOGLE_SEARCH_WEB":
      return "google_search";
    case "URL_CONTEXT":
      return "url_context";
  }
  return t.toLowerCase();
}

/**
 * Report whether content holds a built-in tool part Gemini produced, which goes
 * back in place.
 */
export function hasGeminiBuiltinParts(content: ContentPart[]): boolean {
  return content.some((p) => p.providerTool?.provider === PROVIDER_NAME && p.providerTool.raw !== undefined);
}

/**
 * The part a provider tool part goes back as: its raw form, when Gemini
 * produced it. Parts recorded from metadata, and parts another API produced,
 * are left out.
 *
 * @param p - A provider tool part of an earlier assistant turn.
 * @returns The wire part, or `undefined` when the part does not go back.
 */
export function builtinWirePart(p: ContentPart): WirePart | undefined {
  const c = p.providerTool;
  if (!c || c.provider !== PROVIDER_NAME || c.raw === undefined || c.raw === null) return undefined;
  return c.raw as WirePart;
}

/**
 * Build the assistant message from a candidate's parts and grounding metadata,
 * in part order. Function calls become tool calls; built-in tool parts become
 * provider tool parts; text cited by the grounding metadata gets its
 * citations. A function call's ID records its position among the content parts
 * and calls, which {@link interleaveCalls} restores on the way back.
 *
 * @param parts - The candidate's parts.
 * @param g - The candidate's grounding metadata.
 * @param u - The candidate's URL context metadata.
 * @returns The assistant message.
 */
export function candidateMessage(parts: WirePart[], g?: WireGrounding, u?: WireURLContext): Message {
  const content: ContentPart[] = [];
  const toolCalls: ToolCall[] = [];
  const textAt = new Map<number, number>(); // wire part index -> content index of its text
  // invoked records the tools the reply shows as toolCall and toolResponse
  // parts (server-side tool invocations); code execution parts come back
  // either way and say nothing about the others.
  const invoked = new Set<string>();
  parts.forEach((p, i) => {
    const bp = builtinPart(p);
    if (bp) {
      content.push(bp);
      const kind = bp.providerTool?.kind;
      if ((p.toolCall || p.toolResponse) && kind) invoked.add(kind);
      return;
    }
    if (p.functionCall) {
      toolCalls.push({
        id: synthToolID(p.functionCall.name, content.length + toolCalls.length),
        name: p.functionCall.name,
        arguments: p.functionCall.args ?? {},
        ...(p.thoughtSignature ? { signature: p.thoughtSignature } : {}),
      });
    } else if (p.thought && p.text) {
      // Thought summaries (returned only when the request asked for reasoning)
      // surface as a separate thinking part; messageText skips it.
      content.push(thinkingPart(p.text));
    } else if (p.text) {
      textAt.set(i, content.length);
      content.push(textPart(p.text));
    }
  });
  applyGrounding(content, textAt, g);
  const msg: Message = {
    role: Role.Assistant,
    // Without server-side tool invocations the response names what the search
    // and URL tools did only in its metadata; record it as parts, which are
    // not sent back.
    content: withMetadataParts(
      content,
      invoked.has(ProviderToolKind.WebSearch) ? undefined : g,
      invoked.has(ProviderToolKind.WebFetch) ? undefined : u,
    ),
  };
  if (toolCalls.length > 0) msg.toolCalls = toolCalls;
  return msg;
}

/**
 * Attach the grounding supports to the text parts they cite. A segment's
 * offsets are UTF-8 byte offsets into the part `partIndex` names, converted
 * here to string indices; a segment whose offsets do not match its text there
 * (text the stream split and this adapter joined) is located by its text.
 */
function applyGrounding(content: ContentPart[], textAt: Map<number, number>, g: WireGrounding | undefined): void {
  if (!g) return;
  const chunks = g.groundingChunks ?? [];
  for (const s of g.groundingSupports ?? []) {
    const seg = s.segment ?? {};
    const at = locateSegment(content, textAt, seg.partIndex ?? 0, seg.startIndex ?? 0, seg.endIndex ?? 0, seg.text ?? "");
    if (!at) continue;
    const [ci, start, end] = at;
    const part = content[ci]!;
    part.grounding ??= { provider: PROVIDER_NAME, citations: [] };
    for (const k of s.groundingChunkIndices ?? []) {
      const w = chunks[k]?.web;
      if (!w) continue;
      part.grounding.citations.push({ url: w.uri ?? "", ...(w.title ? { title: w.title } : {}), start, end });
    }
  }
}

function locateSegment(
  content: ContentPart[],
  textAt: Map<number, number>,
  partIndex: number,
  start: number,
  end: number,
  text: string,
): [number, number, number] | undefined {
  const ci = textAt.get(partIndex);
  if (ci !== undefined) {
    const t = content[ci]!.text ?? "";
    const span = byteSpanToIndices(t, start, end);
    if (span && (text === "" || t.slice(span[0], span[1]) === text)) return [ci, span[0], span[1]];
  }
  if (text === "") return undefined;
  for (let i = 0; i < content.length; i++) {
    const p = content[i]!;
    if (p.type !== ContentType.Text) continue;
    const at = (p.text ?? "").indexOf(text);
    if (at >= 0) return [i, at, at + text.length];
  }
  return undefined;
}

/**
 * Convert a span of UTF-8 byte offsets into `text` to string indices (UTF-16
 * code units).
 *
 * @param text - The text the offsets point into.
 * @param start - Start of the span, a UTF-8 byte offset.
 * @param end - End of the span, exclusive, a UTF-8 byte offset.
 * @returns The span as `[start, end]` string indices, or `undefined` when an
 * offset is out of range or falls inside a character.
 */
export function byteSpanToIndices(text: string, start: number, end: number): [number, number] | undefined {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end) return undefined;
  let s: number | undefined;
  let e: number | undefined;
  let bytes = 0;
  let index = 0;
  for (const ch of text) {
    if (bytes === start) s = index;
    if (bytes === end) {
      e = index;
      break;
    }
    const cp = ch.codePointAt(0)!;
    bytes += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    index += ch.length;
  }
  if (bytes === start && s === undefined) s = index;
  if (bytes === end && e === undefined) e = index;
  return s !== undefined && e !== undefined ? [s, e] : undefined;
}

/**
 * Record the searches and URL reads the metadata reports as provider tool
 * parts, ahead of the reply's first text.
 */
function withMetadataParts(content: ContentPart[], g?: WireGrounding, u?: WireURLContext): ContentPart[] {
  const parts: ContentPart[] = [];
  const queries = g?.webSearchQueries ?? [];
  if (queries.length > 0) {
    parts.push(
      providerToolCallPart({
        kind: ProviderToolKind.WebSearch,
        name: "google_search",
        input: { queries: [...queries] },
        provider: PROVIDER_NAME,
      }),
    );
    const res: ProviderToolContent = { kind: ProviderToolKind.WebSearch, name: "google_search", provider: PROVIDER_NAME };
    const sources: Source[] = [];
    for (const c of g?.groundingChunks ?? []) {
      if (c.web) sources.push({ url: c.web.uri ?? "", ...(c.web.title ? { title: c.web.title } : {}) });
    }
    if (sources.length > 0) res.sources = sources;
    parts.push(providerToolResultPart(res));
  }
  const urls = u?.urlMetadata ?? [];
  if (urls.length > 0) {
    const res: ProviderToolContent = { kind: ProviderToolKind.WebFetch, name: "url_context", provider: PROVIDER_NAME };
    const sources: Source[] = [];
    for (const m of urls) {
      if (m.urlRetrievalStatus === "URL_RETRIEVAL_STATUS_SUCCESS") sources.push({ url: m.retrievedUrl ?? "" });
      else if (res.error === undefined && m.urlRetrievalStatus) res.error = m.urlRetrievalStatus;
    }
    if (sources.length > 0) res.sources = sources;
    parts.push(providerToolResultPart(res));
  }
  if (parts.length === 0) return content;
  let at = content.findIndex((p) => p.type === ContentType.Text);
  if (at < 0) at = content.length;
  return [...content.slice(0, at), ...parts, ...content.slice(at)];
}

/**
 * Put function call parts back among the content parts where the reply had
 * them. Gemini rejects a turn whose function calls and built-in tool parts come
 * back in another order. `content` holds the wire form of each content part,
 * empty for one that is not sent back; the calls' IDs give their positions
 * ({@link synthToolID}). A call whose ID holds no position goes last.
 *
 * @param content - The wire parts of each content part, in order.
 * @param calls - The turn's tool calls.
 * @param callPart - Builds a call's wire part.
 * @returns The turn's wire parts in the reply's order.
 */
export function interleaveCalls(content: WirePart[][], calls: ToolCall[], callPart: (tc: ToolCall) => WirePart): WirePart[] {
  const at: Array<{ pos: number; part: WirePart }> = [];
  const tail: WirePart[] = [];
  for (const tc of calls) {
    const pos = toolIDPosition(tc.id);
    if (pos !== undefined) at.push({ pos, part: callPart(tc) });
    else tail.push(callPart(tc));
  }
  at.sort((a, b) => a.pos - b.pos); // stable
  const out: WirePart[] = [];
  let next = 0; // the next content part to place
  for (let slot = 0; next < content.length || at.length > 0; slot++) {
    if (at.length > 0 && (at[0]!.pos <= slot || next === content.length)) {
      out.push(at.shift()!.part);
      continue;
    }
    out.push(...content[next]!);
    next++;
  }
  return [...out, ...tail];
}

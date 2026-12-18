/**
 * DeepSeek's web tools as galdor provider tools: their declarations, the
 * provider tool parts built from a reply's `server_tool_calls`, the steps
 * rebuilt from those parts for the next request, and the reply's citations.
 */

import { InvalidRequestError, UnsupportedError } from "@galdor/core/provider";
import {
  type Citation,
  type ContentPart,
  ContentType,
  type Grounding,
  isProviderToolPart,
  type JSONValue,
  type ProviderTool,
  type ProviderToolContent,
  ProviderToolKind,
  providerToolCallPart,
  type Source,
} from "@galdor/core/schema";
import { PROVIDER_NAME, type WireTool } from "./wire.ts";

/** Build a typed invalid-request error for a request that cannot be lowered to the wire. */
export function invalidRequest(message: string): InvalidRequestError {
  return new InvalidRequestError({ kind: "invalid_request", provider: PROVIDER_NAME, statusCode: 0, message: `deepseek: ${message}` });
}

/** The declarations sent for a provider tool given by kind alone. DeepSeek takes no options on them. */
const defaultWebTools: Partial<Record<ProviderToolKind, string>> = {
  [ProviderToolKind.WebSearch]: "deepseek_web_search",
  [ProviderToolKind.WebFetch]: "deepseek_read_url",
};

/** Maps the type of a server tool call to its kind. */
const webToolKinds: Record<string, ProviderToolKind> = {
  deepseek_web_search: ProviderToolKind.WebSearch,
  deepseek_read_url: ProviderToolKind.WebFetch,
};

type JSONObject = { [key: string]: JSONValue };

function isObject(v: unknown): v is JSONObject {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * Lower provider tools to DeepSeek's declarations.
 *
 * @param tools - The request's provider tools.
 * @returns One wire tool per provider tool, in order.
 * @throws {InvalidRequestError} For a tool without a kind, or a `native`
 * declaration without a `type`.
 * @throws {UnsupportedError} For a kind DeepSeek has no tool for.
 */
export function webTools(tools: ProviderTool[] | undefined): WireTool[] {
  const out: WireTool[] = [];
  for (const t of tools ?? []) {
    if (!t.kind) throw invalidRequest("provider tool without a kind");
    let decl = t.native;
    if (decl === undefined) {
      const type = defaultWebTools[t.kind];
      if (type === undefined) {
        throw new UnsupportedError({
          kind: "unsupported",
          provider: PROVIDER_NAME,
          statusCode: 0,
          message: `deepseek: deepseek has no ${JSON.stringify(t.kind)} tool`,
        });
      }
      decl = { type };
    }
    if (!isObject(decl) || typeof decl.type !== "string" || decl.type === "") {
      throw invalidRequest(`provider tool ${JSON.stringify(t.kind)}: native must be a JSON object with a type`);
    }
    out.push(decl);
  }
  return out;
}

/**
 * Report whether `t` declares DeepSeek's web search, by kind or by a native
 * declaration of its type.
 */
export function isWebSearch(t: ProviderTool): boolean {
  if (t.native === undefined) return t.kind === ProviderToolKind.WebSearch;
  return isObject(t.native) && t.native.type === "deepseek_web_search";
}

/** Report whether the request declares DeepSeek's web search. */
export function hasWebSearch(tools: ProviderTool[] | undefined): boolean {
  return (tools ?? []).some(isWebSearch);
}

/**
 * Turn the reply's server tool steps into provider tool parts, one per call. A
 * call records its outcome too, so each becomes one call part holding its
 * sources or error. Each part's `raw` is its step with that call alone, in
 * DeepSeek's wire format; {@link stepsFromParts} joins them back into the steps
 * the reply had.
 *
 * @param steps - The reply's `server_tool_calls`.
 * @returns The provider tool call parts, in order.
 */
export function stepParts(steps: JSONValue[] | undefined): ContentPart[] {
  const out: ContentPart[] = [];
  for (const step of steps ?? []) {
    if (!isObject(step) || !Array.isArray(step.calls)) continue;
    step.calls.forEach((call, i) => {
      const one: JSONObject = { ...step, calls: [call] };
      if (i > 0) delete one.reasoning_content; // the step's thinking rides its first call
      out.push(providerToolCallPart(callContent(call, one)));
    });
  }
  return out;
}

function callContent(call: JSONValue, stepRaw: JSONObject): ProviderToolContent {
  const c = isObject(call) ? call : {};
  const type = typeof c.type === "string" ? c.type : "";
  const out: ProviderToolContent = { provider: PROVIDER_NAME, raw: stepRaw };
  if (typeof c.id === "string" && c.id !== "") out.id = c.id;
  const kind = webToolKinds[type];
  if (kind !== undefined) out.kind = kind;
  if (type !== "") out.name = type;
  if (c.action !== undefined) out.input = c.action;
  const sources: Source[] = [];
  if (Array.isArray(c.sources)) {
    for (const s of c.sources) if (isObject(s)) addSource(sources, s);
  }
  if (isObject(c.page)) addSource(sources, c.page);
  if (sources.length > 0) out.sources = sources;
  if (c.error !== undefined && c.error !== null) out.error = errorCode(c.error);
  else if (c.status === "failed") out.error = "failed";
  return out;
}

function addSource(out: Source[], s: JSONObject): void {
  const url = typeof s.url === "string" ? s.url : "";
  if (url === "") return;
  const title = typeof s.title === "string" ? s.title : "";
  out.push(title !== "" ? { url, title } : { url });
}

/** Read a call's error: a code string, or an object holding one. */
function errorCode(raw: JSONValue): string {
  if (typeof raw === "string") return raw;
  if (isObject(raw)) {
    for (const k of ["code", "type", "message"]) {
      const v = raw[k];
      if (typeof v === "string" && v !== "") return v;
    }
  }
  return JSON.stringify(raw);
}

/**
 * Rebuild `server_tool_calls` from the provider tool parts this adapter
 * produced: consecutive calls of one step join into it. Parts another API
 * produced, or without `raw`, are left out.
 *
 * @param parts - An assistant message's content.
 * @returns The steps, in DeepSeek's wire format.
 */
export function stepsFromParts(parts: ContentPart[]): JSONValue[] {
  const steps: JSONObject[] = [];
  for (const p of parts) {
    const c = p.providerTool;
    if (!isProviderToolPart(p) || c === undefined || c.provider !== PROVIDER_NAME || !isObject(c.raw)) continue;
    const step = c.raw;
    if (!Array.isArray(step.calls)) continue;
    const last = steps[steps.length - 1];
    if (last !== undefined && (last.index ?? 0) === (step.index ?? 0)) {
      last.calls = [...(last.calls as JSONValue[]), ...step.calls];
      continue;
    }
    steps.push({ ...step, calls: [...step.calls] });
  }
  return steps;
}

/**
 * Read the reply's `url_citation` annotations. Their indices count Unicode
 * code points of the content; a {@link Citation} counts UTF-16 code units, so
 * `text.slice(start, end)` is the cited span.
 *
 * @param text - The reply's text.
 * @param raw - The reply's `annotations`.
 * @returns The grounding, or `undefined` when no annotation is a usable citation.
 */
export function annotationsGrounding(text: string, raw: JSONValue | undefined): Grounding | undefined {
  if (!Array.isArray(raw)) return undefined;
  const citations: Citation[] = [];
  for (const a of raw) {
    if (!isObject(a) || a.type !== "url_citation" || !isObject(a.url_citation)) continue;
    const u = a.url_citation;
    const url = typeof u.url === "string" ? u.url : "";
    if (url === "") continue;
    let title = typeof u.title === "string" ? u.title : "";
    if (title === url) title = ""; // DeepSeek repeats the URL when it has no title
    const start = typeof u.start_index === "number" ? u.start_index : 0;
    const end = typeof u.end_index === "number" ? u.end_index : 0;
    citations.push({
      url,
      ...(title !== "" ? { title } : {}),
      start: codePointOffset(text, start),
      end: codePointOffset(text, end),
    });
  }
  if (citations.length === 0) return undefined;
  return { citations, provider: PROVIDER_NAME, raw };
}

/**
 * The UTF-16 index in `s` of the code point at index `n`, clamped to
 * `s.length`.
 */
export function codePointOffset(s: string, n: number): number {
  if (n <= 0) return 0;
  let i = 0;
  let off = 0;
  for (const ch of s) {
    if (i === n) return off;
    off += ch.length;
    i++;
  }
  return s.length;
}

/** Join the text of a message's thinking parts. */
export function joinThinking(parts: ContentPart[]): string {
  let out = "";
  for (const p of parts) if (p.type === ContentType.Thinking && p.text) out += p.text;
  return out;
}

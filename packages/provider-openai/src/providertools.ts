/**
 * Provider tools over the Responses API: OpenAI's built-in web search and code
 * interpreter.
 *
 * A Responses output item records a built-in tool's call and its outcome at
 * once, so each becomes one provider tool call part that also holds the sources
 * or the output, with the item kept verbatim as its `raw` to go back unchanged
 * on the next request. Citations on `output_text` become the text part's
 * {@link Grounding}.
 */

import { UnsupportedError } from "@galdor/core/provider";
import {
  type Citation,
  type ContentPart,
  type Grounding,
  type JSONValue,
  type ProviderTool,
  type ProviderToolContent,
  ProviderToolKind,
  providerToolCallPart,
  type Source,
  textPart,
} from "@galdor/core/schema";
import { invalidRequest } from "./convert.ts";
import type { RespItem } from "./responses.ts";
import { reasoningPart } from "./responses.ts";

/**
 * The API whose output items the provider tool parts of this adapter carry:
 * only the Responses API runs them.
 */
export const RESPONSES_TOOLS_PROVIDER = "openai.responses";

/** A built-in tool declaration, sent as is in the request's `tools` list. */
export type NativeTool = { [key: string]: JSONValue };

/**
 * The declarations sent for a provider tool given by kind alone. Code
 * interpreter runs in an automatic container, which the API reuses while a
 * `code_interpreter_call` that used it stays in the conversation and the
 * container is still active.
 */
const DEFAULT_BUILTIN_TOOLS: Partial<Record<ProviderToolKind, () => NativeTool>> = {
  [ProviderToolKind.WebSearch]: () => ({ type: "web_search" }),
  [ProviderToolKind.CodeExecution]: () => ({ type: "code_interpreter", container: { type: "auto" } }),
};

/** The output item types of built-in tools, mapped to their kinds. */
const BUILTIN_ITEM_KINDS: Record<string, ProviderToolKind> = {
  web_search_call: ProviderToolKind.WebSearch,
  code_interpreter_call: ProviderToolKind.CodeExecution,
};

/**
 * Translate the request's provider tools into Responses tool declarations, and
 * return the `include` values their output needs.
 *
 * @param tools - The request's provider tools.
 * @returns The declarations, in order, and the include values.
 * @throws {InvalidRequestError} When a tool has no kind, or its `native`
 * declaration is not an object with a `type`.
 * @throws {UnsupportedError} When a kind has no Responses tool and no `native`
 * declaration is given.
 */
export function builtinTools(tools: ProviderTool[] | undefined): { tools: NativeTool[]; include: string[] } {
  const out: NativeTool[] = [];
  const include: string[] = [];
  for (const t of tools ?? []) {
    if (!t.kind) throw invalidRequest("openai: provider tool without a kind");
    let decl = t.native;
    if (decl === undefined) {
      const d = DEFAULT_BUILTIN_TOOLS[t.kind];
      if (!d) {
        throw new UnsupportedError({
          kind: "unsupported",
          provider: "openai",
          statusCode: 0,
          message: `openai: the Responses API has no ${JSON.stringify(t.kind)} tool; declare one with ProviderTool.native`,
        });
      }
      decl = d();
    }
    if (decl === null || typeof decl !== "object" || Array.isArray(decl) || typeof decl.type !== "string" || decl.type === "") {
      throw invalidRequest(`openai: provider tool ${JSON.stringify(t.kind)}: native must be a JSON object with a type`);
    }
    out.push(decl);
    if (t.kind === ProviderToolKind.WebSearch) include.push("web_search_call.action.sources");
    else if (t.kind === ProviderToolKind.CodeExecution) include.push("code_interpreter_call.outputs");
  }
  return { tools: out, include };
}

/** The fields of a built-in tool's output item this adapter reads. */
interface BuiltinBody {
  status?: string;
  action?: {
    type?: string;
    query?: string;
    queries?: string[];
    url?: string;
    pattern?: string;
    sources?: { url?: string; title?: string }[];
  } | null;
  code?: string | null;
  container_id?: string;
  outputs?: { type?: string; logs?: string }[] | null;
}

/**
 * Turn a built-in tool's output item into a provider tool part. A Responses item
 * records the call and its outcome at once, so it becomes one call part that also
 * holds the sources or the output.
 *
 * @param it - An output item.
 * @returns The part, or `undefined` for an item that is not a built-in tool's.
 */
export function builtinPart(it: RespItem): ContentPart | undefined {
  const kind = it.type !== undefined ? BUILTIN_ITEM_KINDS[it.type] : undefined;
  if (kind === undefined) return undefined;
  const body = it as BuiltinBody;
  const c: ProviderToolContent = {
    ...(it.id ? { id: it.id } : {}),
    kind,
    name: it.type as string,
    provider: RESPONSES_TOOLS_PROVIDER,
    raw: it as unknown as JSONValue,
  };
  if (typeof body.container_id === "string" && body.container_id !== "") c.container = body.container_id;
  const a = body.action;
  if (a !== null && typeof a === "object") {
    const input: { [key: string]: JSONValue } = { type: a.type ?? "" };
    if (a.query) input.query = a.query;
    else if (Array.isArray(a.queries) && a.queries.length > 0) input.queries = a.queries;
    if (a.url) input.url = a.url;
    if (a.pattern) input.pattern = a.pattern;
    c.input = input;
    const sources: Source[] = [];
    for (const s of Array.isArray(a.sources) ? a.sources : []) {
      if (s?.url) sources.push(s.title ? { url: s.url, title: s.title } : { url: s.url });
    }
    if (sources.length > 0) c.sources = sources;
  }
  if (typeof body.code === "string" && body.code !== "") c.input = { code: body.code };
  let output = "";
  for (const o of Array.isArray(body.outputs) ? body.outputs : []) output += o?.logs ?? "";
  if (output !== "") c.output = output;
  if (body.status === "failed") c.error = "failed";
  return providerToolCallPart(c);
}

/** One annotation of an `output_text`, as the API sends it. */
interface RespAnnotation {
  type?: string;
  start_index?: number;
  end_index?: number;
  url?: string;
  title?: string;
}

/**
 * Read the `url_citation` annotations of an `output_text`. The API counts their
 * indices in characters (Unicode code points); a {@link Citation} counts string
 * indices (UTF-16 code units), so they are converted.
 *
 * @param text - The output_text's text.
 * @param annotations - Its annotations, as the API sent them.
 * @returns The grounding, or `undefined` when no annotation is a URL citation.
 */
export function annotationsGrounding(text: string, annotations: unknown): Grounding | undefined {
  if (!Array.isArray(annotations)) return undefined;
  const citations: Citation[] = [];
  for (const a of annotations as (RespAnnotation | null)[]) {
    if (a?.type !== "url_citation") continue;
    const cit: Citation = {
      url: a.url ?? "",
      start: codePointToIndex(text, a.start_index ?? 0),
      end: codePointToIndex(text, a.end_index ?? 0),
    };
    if (a.title) cit.title = a.title;
    citations.push(cit);
  }
  if (citations.length === 0) return undefined;
  return { citations, provider: RESPONSES_TOOLS_PROVIDER, raw: annotations as JSONValue };
}

/**
 * The string index (UTF-16 code units) in `s` of the code point at index `n`,
 * clamped to `s.length`. A character outside the Basic Multilingual Plane is one
 * code point and two code units.
 */
export function codePointToIndex(s: string, n: number): number {
  if (!(n > 0)) return 0;
  let i = 0;
  let off = 0;
  for (const ch of s) {
    if (i === n) return off;
    i++;
    off += ch.length;
  }
  return s.length;
}

/** Whether a message item's content holds an `output_text` with annotations. */
function hasAnnotations(content: RespItem["content"]): boolean {
  if (!Array.isArray(content)) return false;
  return content.some((p) => Array.isArray(p.annotations) && p.annotations.length > 0);
}

/**
 * Report whether a response's output holds a built-in tool item or cited text,
 * which the reply then keeps part by part.
 *
 * @param output - The response's output items.
 */
export function hasBuiltinContent(output: RespItem[] | undefined): boolean {
  for (const it of output ?? []) {
    if (it.type !== undefined && BUILTIN_ITEM_KINDS[it.type] !== undefined) return true;
    if (it.type === "message" && hasAnnotations(it.content)) return true;
  }
  return false;
}

/**
 * Build a reply's content in output order: reasoning, built-in tool items and
 * text, each `output_text` its own part with its citations. Function calls are
 * left to the caller.
 *
 * @param output - The response's output items.
 * @returns The content, and whether it holds a refusal.
 */
export function orderedContent(output: RespItem[] | undefined): { content: ContentPart[]; refused: boolean } {
  const content: ContentPart[] = [];
  let refused = false;
  for (const it of output ?? []) {
    const bp = builtinPart(it);
    if (bp) {
      content.push(bp);
      continue;
    }
    if (it.type === "reasoning") {
      const p = reasoningPart(it);
      if (p) content.push(p);
    } else if (it.type === "message" && Array.isArray(it.content)) {
      for (const rp of it.content) {
        if (rp.type === "output_text") {
          if (!rp.text) continue;
          const p = textPart(rp.text);
          if (Array.isArray(rp.annotations) && rp.annotations.length > 0) {
            const g = annotationsGrounding(rp.text, rp.annotations);
            if (g) p.grounding = g;
          }
          content.push(p);
        } else if (rp.type === "refusal") {
          content.push(textPart(rp.refusal ?? ""));
          refused = true;
        }
      }
    }
  }
  return { content, refused };
}

/**
 * The input item a provider tool part goes back as: the output item as the API
 * sent it, when the Responses API produced it.
 *
 * @param p - A provider tool call or result part.
 * @returns The item, or `undefined` for a part another API produced.
 */
export function builtinItem(p: ContentPart): RespItem | undefined {
  const c = p.providerTool;
  if (!c || c.provider !== RESPONSES_TOOLS_PROVIDER || !c.name?.endsWith("_call")) return undefined;
  const raw = c.raw;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  return raw as unknown as RespItem;
}

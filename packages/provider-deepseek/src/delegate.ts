/**
 * Web search together with function tools.
 *
 * DeepSeek takes function tools together with `deepseek_web_search` only in
 * thinking mode, and a turn that needed both a function and a search often
 * skipped the search. So when a request has both, the model gets web search as
 * a function, and each call to it runs as a separate request holding only the
 * web search tool. The caller sees each search as provider tool parts, as with
 * native search.
 */

import type { Request, Response, RunContext } from "@galdor/core/provider";
import {
  type ContentPart,
  isProviderToolPart,
  type JSONValue,
  messageText,
  type ProviderTool,
  ProviderToolKind,
  providerToolCallPart,
  providerToolResultPart,
  type Source,
  type Usage,
  usageAdd,
  userMessage,
} from "@galdor/core/schema";
import { messageFromWire } from "./convert.ts";
import { serverError } from "./errors.ts";
import { hasWebSearch, isWebSearch } from "./providertools.ts";
import { type ChatRequest, PROVIDER_NAME, type WireMessage, type WireTool, type WireToolCall } from "./wire.ts";

/** The name of the function through which the model searches. */
export const SEARCH_FUNC_NAME = "web_search";

/**
 * Caps the model turns of one reply that search, so a model that keeps
 * searching still has to answer.
 */
export const MAX_SEARCH_ROUNDS = 4;

/** The search function's declaration. */
export const SEARCH_FUNC_DECL: WireTool = {
  type: "function",
  function: {
    name: SEARCH_FUNC_NAME,
    description: "Search the web for current information and return a short answer with its sources.",
    parameters: {
      type: "object",
      properties: { query: { type: "string", description: "What to look up on the web" } },
      required: ["query"],
    },
  },
};

/** Report whether `req` runs web search through the search function. */
export function delegatesSearch(req: Request): boolean {
  return (req.tools?.length ?? 0) > 0 && hasWebSearch(req.providerTools);
}

/**
 * One model turn that called the search function: the turn as DeepSeek
 * returned it, and the tool messages that answered its searches. It rides the
 * `raw` of the round's last part, so the round goes back to DeepSeek as it ran.
 */
export interface SearchRound {
  assistant: WireMessage;
  results: WireMessage[];
}

/** The round a part records, or `undefined`. */
export function roundFromPart(p: ContentPart): SearchRound | undefined {
  const c = p.providerTool;
  if (!isProviderToolPart(p) || c === undefined || c.provider !== PROVIDER_NAME) return undefined;
  const raw = c.raw;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw.search_round;
  if (r === null || typeof r !== "object" || Array.isArray(r)) return undefined;
  const assistant = r.assistant;
  if (assistant === null || typeof assistant !== "object" || Array.isArray(assistant)) return undefined;
  const results = Array.isArray(r.results) ? r.results : [];
  return { assistant: assistant as unknown as WireMessage, results: results as unknown as WireMessage[] };
}

/** Split a turn's function calls into calls to the search function and the caller's. */
export function splitSearchCalls(calls: WireToolCall[] | undefined): { search: WireToolCall[]; others: WireToolCall[] } {
  const search: WireToolCall[] = [];
  const others: WireToolCall[] = [];
  for (const c of calls ?? []) (c.function?.name === SEARCH_FUNC_NAME ? search : others).push(c);
  return { search, others };
}

/** What one search call returned. */
interface SearchResult {
  call: WireToolCall;
  query: string;
  answer: string;
  sources: Source[];
  err: string;
}

/** What a model turn's searches produced. */
export interface RoundOutcome {
  /** The round, to add to the history of the next turn. */
  rec: SearchRound;
  /** The turn's own thinking and text, then each search as a call and its result. */
  parts: ContentPart[];
  /** The searches' usage. */
  usage: Usage;
}

/** Runs a request: the provider's own `generate`, used for each search. */
export type Generate = (req: Request, ctx?: RunContext) => Promise<Response>;

/**
 * Run the searches a model turn asked for and record the round.
 *
 * @param generate - Runs each search request.
 * @param req - The caller's request.
 * @param msg - The turn as DeepSeek returned it.
 * @param search - The turn's calls to the search function.
 * @param round - The turn's number, counting from 1.
 * @param ctx - The caller's run context.
 * @returns The round, its parts and the searches' usage.
 * @throws {APIError} A server error when the model keeps searching past the
 * round limit, or the first error a search request failed with.
 */
export async function runRound(
  generate: Generate,
  req: Request,
  msg: WireMessage,
  search: WireToolCall[],
  round: number,
  ctx?: RunContext,
): Promise<RoundOutcome> {
  if (round > MAX_SEARCH_ROUNDS + 1) {
    throw serverError(`model kept calling ${SEARCH_FUNC_NAME} after ${MAX_SEARCH_ROUNDS} rounds`);
  }
  const settled = await Promise.allSettled(search.map((c) => runSearch(generate, req, c, round > MAX_SEARCH_ROUNDS, ctx)));
  const results: SearchResult[] = [];
  let usage: Usage = { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 };
  for (const s of settled) {
    if (s.status === "rejected") throw s.reason;
    results.push(s.value.result);
    usage = usageAdd(usage, s.value.usage);
  }

  const rec: SearchRound = { assistant: asSent(msg), results: results.map(toolMessage) };
  const raw = { search_round: rec } as unknown as JSONValue;

  // The turn's own thinking and text, then each search as a call and its
  // result; the round's record goes on the last part.
  const { tool_calls: _, ...visible } = msg;
  const parts = messageFromWire(visible).content;
  results.forEach((r, i) => {
    const id = r.call.id ?? "";
    parts.push(
      providerToolCallPart({
        ...(id ? { id } : {}),
        kind: ProviderToolKind.WebSearch,
        name: SEARCH_FUNC_NAME,
        input: { query: r.query },
        provider: PROVIDER_NAME,
      }),
    );
    parts.push(
      providerToolResultPart({
        ...(id ? { id } : {}),
        kind: ProviderToolKind.WebSearch,
        name: SEARCH_FUNC_NAME,
        ...(r.sources.length > 0 ? { sources: r.sources } : {}),
        ...(r.err ? { error: r.err } : {}),
        provider: PROVIDER_NAME,
        ...(i === results.length - 1 ? { raw } : {}),
      }),
    );
  });
  return { rec, parts, usage };
}

/**
 * Run one search call as its own request. Past the round limit it answers
 * without searching, so the model answers with what it has.
 */
async function runSearch(
  generate: Generate,
  req: Request,
  call: WireToolCall,
  overLimit: boolean,
  ctx?: RunContext,
): Promise<{ result: SearchResult; usage: Usage }> {
  const none: Usage = { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 };
  let query = "";
  try {
    const args = JSON.parse(call.function?.arguments ?? "") as { query?: unknown };
    if (typeof args?.query === "string") query = args.query.trim();
  } catch {
    /* an unreadable call is answered as a missing query */
  }
  const r: SearchResult = { call, query, answer: "", sources: [], err: "" };
  if (overLimit) {
    r.err = "search_limit_reached";
    return { result: r, usage: none };
  }
  if (query === "") {
    r.err = "missing_query";
    return { result: r, usage: none };
  }
  // The search request does not think even when the reply does: with
  // thinking, DeepSeek runs a deep search of many tool calls per request, and
  // a thinking reply may search in several rounds. The reply's own turns still
  // think.
  const resp = await generate(
    {
      model: req.model,
      ...(req.maxTokens !== undefined ? { maxTokens: req.maxTokens } : {}),
      ...(req.metadata !== undefined ? { metadata: req.metadata } : {}),
      providerTools: searchTools(req.providerTools),
      // Given the bare query, the model sometimes answers from memory; told to
      // search, it searches.
      messages: [userMessage(`Search the web for: ${query}\nAnswer briefly from what you find.`)],
    },
    ctx,
  );
  r.answer = messageText(resp.message);
  r.sources = replySources(resp.message.content);
  return { result: r, usage: resp.usage };
}

/** The function result the model reads. */
function toolMessage(r: SearchResult): WireMessage {
  const body: { [key: string]: JSONValue } = {};
  if (r.query) body.query = r.query;
  if (r.answer) body.answer = r.answer;
  if (r.sources.length > 0) body.sources = r.sources.map((s) => (s.title ? { url: s.url, title: s.title } : { url: s.url }));
  if (r.err) body.error = r.err;
  return { role: "tool", tool_call_id: r.call.id ?? "", content: JSON.stringify(body) };
}

/**
 * The pages a search reply cites, or, when it cites none, the pages its
 * searches returned.
 */
function replySources(content: ContentPart[]): Source[] {
  const out: Source[] = [];
  const seen = new Set<string>();
  const add = (url: string, title: string | undefined) => {
    if (url === "" || seen.has(url)) return;
    seen.add(url);
    out.push(title ? { url, title } : { url });
  };
  for (const p of content) for (const c of p.grounding?.citations ?? []) add(c.url, c.title);
  if (out.length > 0) return out;
  for (const p of content) {
    if (isProviderToolPart(p)) for (const s of p.providerTool?.sources ?? []) add(s.url, s.title);
  }
  return out;
}

/** Keep the web search declarations of a request's provider tools. */
function searchTools(tools: ProviderTool[] | undefined): ProviderTool[] {
  return (tools ?? []).filter(isWebSearch);
}

/**
 * A returned turn as it goes back in the history: the fields DeepSeek takes
 * back, without the annotations.
 */
export function asSent(m: WireMessage): WireMessage {
  const out: WireMessage = { role: "assistant" };
  if (typeof m.content === "string" && m.content !== "") out.content = m.content;
  if (m.reasoning_content) out.reasoning_content = m.reasoning_content;
  if (m.server_tool_calls && m.server_tool_calls.length > 0) out.server_tool_calls = m.server_tool_calls;
  if (m.tool_calls && m.tool_calls.length > 0) out.tool_calls = m.tool_calls.map(callAsSent);
  return out;
}

/** A function call as it goes back: its id, type and function, without a stream index. */
function callAsSent(c: WireToolCall): WireToolCall {
  const fn: { name?: string; arguments?: string } = {};
  if (c.function?.name) fn.name = c.function.name;
  if (c.function?.arguments) fn.arguments = c.function.arguments;
  return { ...(c.id ? { id: c.id } : {}), ...(c.type ? { type: c.type } : {}), function: fn };
}

/**
 * Add a search round to the history for the next turn. A forced tool choice was
 * met by the search call; forcing it again would make the model search instead
 * of answering.
 */
export function continueAfterRound(wire: ChatRequest, rec: SearchRound): void {
  wire.messages.push(rec.assistant, ...rec.results);
  if (wire.tool_choice === "required") wire.tool_choice = "auto";
}

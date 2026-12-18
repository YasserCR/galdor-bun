/**
 * @galdor/provider-deepseek — DeepSeek adapter over its native Chat Completions
 * API (https://api.deepseek.com).
 *
 * It speaks the raw HTTP wire format without a third-party SDK. Beyond what an
 * OpenAI-compatible client covers, it handles what DeepSeek adds to that API:
 *
 * - Thinking is off unless `request.reasoning` enables it, as in every galdor
 *   adapter; DeepSeek itself thinks by default. Effort is sent as
 *   `reasoning_effort`.
 * - The model's thinking (`reasoning_content`) goes back on every earlier
 *   assistant turn, which DeepSeek requires when the request has tools.
 * - Web search (`ProviderToolKind.WebSearch`, `deepseek_web_search`) and URL
 *   reading (`ProviderToolKind.WebFetch`, `deepseek_read_url`) run as provider
 *   tools on models that offer them, such as `deepseek-flash`. Their steps come
 *   back as provider tool parts and go back unchanged; the reply's citations
 *   come back as the text part's `grounding`.
 * - With function tools, web search runs through a function: the model is
 *   given a `web_search` function next to the caller's, and the adapter answers
 *   each call with a separate request holding only web search. The caller sees
 *   those searches as provider tool parts, with the pages they cited as
 *   `sources`.
 * - Prompt cache hits are reported in `usage.cacheReadTokens`.
 * - A JSON schema response format is sent as JSON object output with the
 *   schema in a system message, the way DeepSeek's JSON mode asks for it: the
 *   reply is a JSON object, not checked against the schema.
 *
 * @example
 * ```ts
 * const provider = newDeepSeek({ apiKey: process.env.DEEPSEEK_API_KEY! });
 * const res = await provider.generate({
 *   model: "deepseek-flash",
 *   messages: [userMessage("What changed in Go this month?")],
 *   providerTools: [{ kind: ProviderToolKind.WebSearch }],
 * });
 * ```
 */

import {
  type Capabilities,
  type Event,
  fetchWithHeaderTimeout,
  type Provider,
  type Request,
  type Response,
  type RunContext,
  validateRequest,
} from "@galdor/core/provider";
import { type ContentPart, usageAdd } from "@galdor/core/schema";
import { buildRequest, responseFromWire, toolCallsFromWire, usageFromWire } from "./convert.ts";
import { continueAfterRound, delegatesSearch, runRound, splitSearchCalls } from "./delegate.ts";
import { normalizeHTTPError, serverError } from "./errors.ts";
import { type StreamTarget, searchStream, TurnStream } from "./stream.ts";
import { type ChatRequest, type ChatResponse, PROVIDER_NAME } from "./wire.ts";

/** DeepSeek's API endpoint. */
const DEFAULT_BASE_URL = "https://api.deepseek.com";

/** Configuration for a {@link DeepSeekProvider}. */
export interface Config {
  /** Authenticates against the DeepSeek API. Required. */
  apiKey: string;
  /**
   * Overrides the API endpoint. Default https://api.deepseek.com; the adapter
   * appends `/chat/completions`, so a base URL ending in `/v1` works too.
   */
  baseURL?: string;
  /** Appended to the default user-agent when non-empty. */
  userAgent?: string;
  /**
   * Response-header timeout in milliseconds: abort if the server doesn't return
   * headers in time. Streaming bodies are not cut off once headers arrive.
   * Defaults to 60000 (60 s); `0` disables it. Also settable via
   * `LLM_HTTP_TIMEOUT` through providerset.
   */
  timeoutMs?: number;
}

/**
 * galdor {@link Provider} backed by DeepSeek's native Chat Completions API.
 *
 * Use {@link newDeepSeek} to construct one, or instantiate directly.
 *
 * @example
 * ```ts
 * const provider = new DeepSeekProvider({ apiKey: process.env.DEEPSEEK_API_KEY! });
 * const res = await provider.generate({ model: "deepseek-flash", messages });
 * ```
 */
export class DeepSeekProvider implements Provider {
  readonly #apiKey: string;
  readonly #baseURL: string;
  readonly #userAgent: string;
  readonly #timeoutMs: number;

  /**
   * @param cfg - Provider configuration; `apiKey` is required.
   * @throws {Error} When `apiKey` is missing or blank.
   */
  constructor(cfg: Config) {
    if (!cfg.apiKey || cfg.apiKey.trim() === "") throw new Error("deepseek: apiKey is required");
    this.#apiKey = cfg.apiKey;
    this.#baseURL = (cfg.baseURL || DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.#userAgent = cfg.userAgent ?? "";
    this.#timeoutMs = cfg.timeoutMs ?? 60_000;
  }

  /** @returns `"deepseek"`. */
  name(): string {
    return PROVIDER_NAME;
  }

  /**
   * The feature set this adapter supports.
   *
   * `promptCaching` is false: DeepSeek caches prompt prefixes on its own,
   * so a request carrying a cache-control hint is rejected as unsupported;
   * cache hits are reported in `usage.cacheReadTokens`. `structuredOutput` covers JSON object output; a
   * JSON schema is sent as an instruction. `visionInput` and `providerTools`
   * depend on the model: `deepseek-flash` takes images and runs web tools.
   */
  capabilities(): Capabilities {
    return {
      streaming: true,
      toolCalling: true,
      structuredOutput: true,
      promptCaching: false,
      visionInput: true,
      reasoning: true,
      providerTools: true,
      maxContextTokens: 1_000_000,
    };
  }

  #headers(): Record<string, string> {
    let ua = "galdor-deepseek/0.1";
    if (this.#userAgent) ua += ` ${this.#userAgent}`;
    return { authorization: `Bearer ${this.#apiKey}`, "content-type": "application/json", "user-agent": ua };
  }

  #url(): string {
    return `${this.#baseURL}/chat/completions`;
  }

  /**
   * Run a single non-streaming completion. With function tools and web search,
   * the model's searches run as separate requests until it answers or calls one
   * of the caller's functions; the reply holds them as provider tool parts and
   * its usage adds up every request.
   *
   * @param req - The galdor request to send.
   * @param ctx - Optional run context; its `signal` cancels the request.
   * @returns The decoded galdor {@link Response}.
   * @throws {UnsupportedError} When the request needs a feature this adapter
   * lacks, or declares a provider tool kind DeepSeek has no tool for.
   * @throws {InvalidRequestError} When the request cannot be lowered to the wire.
   * @throws {APIError} When the API returns a non-2xx status, or a reply that
   * cannot be decoded or has no choices.
   */
  async generate(req: Request, ctx?: RunContext): Promise<Response> {
    const capErr = validateRequest(this.capabilities(), req);
    if (capErr) throw capErr;
    const wire = buildRequest(req, false);
    let { body, raw } = await this.#complete(wire, ctx);
    if (!delegatesSearch(req)) return responseFromWire(body, raw);

    // Each turn that calls the search function runs its searches and goes back
    // to the model, until it answers or calls the caller's functions.
    const parts: ContentPart[] = [];
    let usage = usageFromWire(undefined);
    for (let round = 1; ; round++) {
      const msg = body.choices?.[0]?.message;
      if (msg === undefined) return responseFromWire(body, raw);
      usage = usageAdd(usage, usageFromWire(body.usage));
      const { search, others } = splitSearchCalls(msg.tool_calls);
      if (search.length === 0) {
        const resp = responseFromWire(body, raw);
        resp.message.content = [...parts, ...resp.message.content];
        resp.usage = usage;
        return resp;
      }
      const outcome = await runRound(this.generate.bind(this), req, msg, search, round, ctx);
      usage = usageAdd(usage, outcome.usage);
      parts.push(...outcome.parts);
      if (others.length > 0) {
        return {
          message: { role: "assistant", content: parts, toolCalls: toolCallsFromWire(others) },
          stopReason: "tool_use",
          usage,
          model: body.model ?? "",
          ...(body.id ? { id: body.id } : {}),
          providerRaw: raw,
        };
      }
      continueAfterRound(wire, outcome.rec);
      ({ body, raw } = await this.#complete(wire, ctx));
    }
  }

  /** Send a non-streaming request and decode the reply. */
  async #complete(wire: ChatRequest, ctx?: RunContext): Promise<{ body: ChatResponse; raw: Uint8Array }> {
    const res = await fetchWithHeaderTimeout(
      this.#url(),
      { method: "POST", headers: this.#headers(), body: JSON.stringify(wire) },
      this.#timeoutMs,
      ctx?.signal,
    );
    if (Math.floor(res.status / 100) !== 2) throw await normalizeHTTPError(res);
    const raw = new Uint8Array(await res.arrayBuffer());
    try {
      return { body: JSON.parse(new TextDecoder().decode(raw)) as ChatResponse, raw };
    } catch (e) {
      throw serverError(`decode response: ${(e as Error).message}`);
    }
  }

  /**
   * Run a streaming completion, yielding provider {@link Event}s as they
   * arrive. Text and function call arguments stream as deltas; the model's
   * thinking, and with web tools or citations the reply's whole content in
   * order, arrive on the terminal MessageStop. With function tools and web
   * search, the search function's calls are not forwarded: the searches run
   * between turns, and the reply has one MessageStart and one MessageStop.
   *
   * @param req - The galdor request to send.
   * @param ctx - Optional run context; its `signal` cancels the stream.
   * @returns An async iterable of provider events ending in MessageStop.
   * @throws {UnsupportedError} When the request needs a feature this adapter
   * lacks, or declares a provider tool kind DeepSeek has no tool for.
   * @throws {InvalidRequestError} When the request cannot be lowered to the wire.
   * @throws {APIError} While iterating: when the response is non-2xx, or the
   * stream ends with an error chunk (a server error carrying DeepSeek's message).
   * @throws {Error} While iterating, when a 2xx response carries no event
   * stream; the message holds the start of the body.
   */
  stream(req: Request, ctx?: RunContext): AsyncIterable<Event> {
    const capErr = validateRequest(this.capabilities(), req);
    if (capErr) throw capErr;
    const wire = buildRequest(req, true);
    const target: StreamTarget = { url: this.#url(), headers: this.#headers(), timeoutMs: this.#timeoutMs, signal: ctx?.signal };
    if (!delegatesSearch(req)) return new TurnStream(target, wire).events();
    return searchStream(target, wire, this.generate.bind(this), req, ctx);
  }

  /** A developer-friendly description, without the key. */
  toString(): string {
    return `DeepSeekProvider{baseURL=${JSON.stringify(this.#baseURL)}}`;
  }
}

/**
 * Construct a {@link DeepSeekProvider}.
 *
 * @param cfg - Provider configuration; `apiKey` is required.
 * @returns A ready-to-use provider instance.
 * @throws {Error} When `apiKey` is missing or blank.
 * @example
 * ```ts
 * const provider = newDeepSeek({ apiKey: process.env.DEEPSEEK_API_KEY! });
 * const res = await provider.generate({ model: "deepseek-flash", messages });
 * ```
 */
export function newDeepSeek(cfg: Config): DeepSeekProvider {
  return new DeepSeekProvider(cfg);
}

export { normalizeHTTPError } from "./errors.ts";

/**
 * @galdor/provider-openai — OpenAI adapter, over the Chat Completions API and,
 * with `api: API.Responses`, the Responses API.
 *
 * Implements the galdor {@link Provider} interface over /chat/completions (the
 * default) or /responses, with tool calling, vision input, structured output,
 * reasoning and SSE streaming.
 *
 * Because the OpenAI Chat Completions surface is the de facto wire standard, the
 * same adapter targets any OpenAI-compatible provider (Groq, Together, MiniMax,
 * Mistral, DeepSeek, vLLM, Ollama, ...) by pointing the `baseURL` config field at
 * their endpoint. The primary entry point is {@link newOpenAI}.
 */

import {
  APIError,
  type Capabilities,
  classify,
  type Event,
  fetchWithHeaderTimeout,
  type Provider,
  type Request,
  type Response,
  type RunContext,
  validateRequest,
} from "@galdor/core/provider";
import { buildRequest, type ChatResponse, responseFromWire } from "./convert.ts";
import { normalizeHTTPError } from "./errors.ts";
import { API, buildResponsesRequest, type RespResponse, respFailure, responseFromResponses } from "./responses.ts";
import { streamResponses } from "./responses-stream.ts";
import { streamChat } from "./stream.ts";

const PROVIDER_NAME = "openai";

/**
 * Default production API endpoint. It already includes the `/v1` path segment,
 * so the adapter only appends `/chat/completions` — the convention used by the
 * official OpenAI client libraries and by every OpenAI-compatible provider's
 * documentation.
 */
const DEFAULT_BASE_URL = "https://api.openai.com/v1";

/** Configuration for an {@link OpenAIProvider}. */
export interface Config {
  /** Authenticates against the OpenAI API. Required. */
  apiKey: string;
  /**
   * Overrides the API endpoint. Default https://api.openai.com/v1. Set this to
   * point at an OpenAI-compatible provider (Groq, Together, MiniMax, Mistral,
   * DeepSeek, vLLM, Ollama, ...). The /v1 segment is part of the baseURL.
   */
  baseURL?: string;
  /**
   * Identifier this provider reports from `name()` and carries as `provider` on
   * every {@link APIError} it throws, and so on trace attributes. Defaults to
   * `"openai"`. Set it alongside `baseURL` when pointing at an OpenAI-compatible
   * gateway (`"openrouter"`, `"groq"`, ...) so errors and traces name the party
   * that actually answered.
   */
  name?: string;
  /** Sent as openai-organization when non-empty. */
  organization?: string;
  /** Sent as openai-project when non-empty. */
  project?: string;
  /** Appended to the default user-agent when non-empty. */
  userAgent?: string;
  /**
   * Response-header timeout in milliseconds: abort if the server doesn't return
   * headers in time. Streaming bodies are NOT cut off once headers arrive.
   * Defaults to 60000 (60 s); `0` disables it. Also settable via
   * `LLM_HTTP_TIMEOUT` through providerset.
   */
  timeoutMs?: number;
  /**
   * Selects the endpoint: {@link API.ChatCompletions} (the default) or
   * {@link API.Responses}. Use `API.Responses` for OpenAI models that need it to
   * combine function tools with reasoning; keep the default for
   * OpenAI-compatible servers, which mostly speak Chat Completions only.
   */
  api?: API;
}

/**
 * galdor {@link Provider} backed by the OpenAI Chat Completions API (or any
 * OpenAI-compatible endpoint selected via {@link Config.baseURL}), or by the
 * Responses API when {@link Config.api} is {@link API.Responses}.
 *
 * Use {@link newOpenAI} to construct one, or instantiate directly.
 *
 * @example
 * ```ts
 * const provider = new OpenAIProvider({ apiKey: process.env.OPENAI_API_KEY! });
 * const res = await provider.generate({ model: "gpt-4.1-mini", messages });
 * ```
 */
export class OpenAIProvider implements Provider {
  readonly #api: API;
  readonly #apiKey: string;
  readonly #name: string;
  readonly #baseURL: string;
  readonly #organization: string;
  readonly #project: string;
  readonly #userAgent: string;
  readonly #timeoutMs: number;

  /**
   * @param cfg - Provider configuration; `apiKey` is required.
   * @throws {Error} When `apiKey` is missing or blank, or `api` is unknown.
   */
  constructor(cfg: Config) {
    if (!cfg.apiKey || cfg.apiKey.trim() === "") throw new Error("openai: apiKey is required");
    const api: string = cfg.api || API.ChatCompletions;
    if (api !== API.ChatCompletions && api !== API.Responses) {
      throw new Error(`openai: unknown API ${JSON.stringify(cfg.api)}`);
    }
    this.#api = api;
    this.#apiKey = cfg.apiKey;
    this.#name = cfg.name?.trim() || PROVIDER_NAME;
    this.#baseURL = (cfg.baseURL || DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.#organization = cfg.organization ?? "";
    this.#project = cfg.project ?? "";
    this.#userAgent = cfg.userAgent ?? "";
    this.#timeoutMs = cfg.timeoutMs ?? 60_000;
  }

  /** @returns {@link Config.name} when one was set, and `"openai"` otherwise. */
  name(): string {
    return this.#name;
  }

  /**
   * Whether the endpoint takes the token cap as `max_completion_tokens`. OpenAI's
   * own API does, and its newer models reject `max_tokens`; every other endpoint
   * that speaks this API is sent `max_tokens`.
   */
  #completionTokens(): boolean {
    return this.#baseURL.toLowerCase().startsWith("https://api.openai.com/");
  }

  /** @returns The feature set this adapter supports. */
  capabilities(): Capabilities {
    // promptCaching is false: OpenAI's caching is automatic and ignores
    // CacheControl hints. maxContextTokens varies by model; the reported value
    // is a conservative floor across current models.
    return {
      streaming: true,
      toolCalling: true,
      structuredOutput: true,
      promptCaching: false,
      visionInput: true,
      reasoning: true,
      providerTools: this.#api === API.Responses,
      maxContextTokens: 128_000,
    };
  }

  #headers(): Record<string, string> {
    let ua = "galdor-openai/0.1";
    if (this.#userAgent) ua += ` ${this.#userAgent}`;
    return {
      authorization: `Bearer ${this.#apiKey}`,
      "content-type": "application/json",
      "user-agent": ua,
      ...(this.#organization ? { "openai-organization": this.#organization } : {}),
      ...(this.#project ? { "openai-project": this.#project } : {}),
    };
  }

  /**
   * Run a single non-streaming completion.
   *
   * @param req - The galdor request to send.
   * @param ctx - Optional run context; its `signal` cancels the request.
   * @returns The decoded galdor {@link Response}.
   * @throws {APIError} When the API returns a non-2xx status, when the body
   * cannot be decoded as JSON, or, over the Responses API, when the response
   * failed or the request sets stop sequences (the Responses API has none).
   */
  async generate(req: Request, ctx?: RunContext): Promise<Response> {
    const capErr = validateRequest(this.capabilities(), req);
    if (capErr) throw capErr;
    if (this.#api === API.Responses) return this.#generateResponses(req, ctx);
    const wire = buildRequest(req, false, this.#completionTokens());
    const res = await fetchWithHeaderTimeout(
      `${this.#baseURL}/chat/completions`,
      { method: "POST", headers: this.#headers(), body: JSON.stringify(wire) },
      this.#timeoutMs,
      ctx?.signal,
    );
    if (Math.floor(res.status / 100) !== 2) throw await normalizeHTTPError(res, this.#name);

    const raw = new Uint8Array(await res.arrayBuffer());
    let body: ChatResponse;
    try {
      body = JSON.parse(new TextDecoder().decode(raw)) as ChatResponse;
    } catch (e) {
      throw classify(
        new APIError({
          kind: "server",
          provider: this.#name,
          statusCode: res.status,
          message: `decode response: ${(e as Error).message}`,
        }),
      );
    }
    return responseFromWire(body, raw);
  }

  /** {@link generate} over the Responses API. */
  async #generateResponses(req: Request, ctx?: RunContext): Promise<Response> {
    const wire = buildResponsesRequest(req, false);
    const res = await fetchWithHeaderTimeout(
      `${this.#baseURL}/responses`,
      { method: "POST", headers: this.#headers(), body: JSON.stringify(wire) },
      this.#timeoutMs,
      ctx?.signal,
    );
    if (Math.floor(res.status / 100) !== 2) throw await normalizeHTTPError(res, this.#name);

    const raw = new Uint8Array(await res.arrayBuffer());
    let body: RespResponse;
    try {
      body = JSON.parse(new TextDecoder().decode(raw)) as RespResponse;
    } catch (e) {
      throw classify(
        new APIError({
          kind: "server",
          provider: this.#name,
          statusCode: res.status,
          message: `decode response: ${(e as Error).message}`,
        }),
      );
    }
    const failed = respFailure(this.#name, body);
    if (failed) throw failed;
    return { ...responseFromResponses(body), providerRaw: raw };
  }

  /**
   * Run a streaming completion, yielding provider {@link Event}s as they arrive.
   *
   * @param req - The galdor request to send.
   * @param ctx - Optional run context; its `signal` cancels the stream.
   * @returns An async iterable of provider events ending in MessageStop.
   * @throws {APIError} When the initial response is non-2xx or an in-stream
   * error frame is received (surfaced while iterating).
   * @throws {Error} When a 2xx response carries no event stream (surfaced while
   * iterating); the message holds the start of the body. Over the Responses API,
   * also when the stream ends before the response completed.
   * @throws {InvalidRequestError} Over the Responses API, when the request sets
   * stop sequences.
   */
  stream(req: Request, ctx?: RunContext): AsyncIterable<Event> {
    const capErr = validateRequest(this.capabilities(), req);
    if (capErr) throw capErr;
    if (this.#api === API.Responses) {
      const wire = buildResponsesRequest(req, true);
      return streamResponses(`${this.#baseURL}/responses`, this.#headers(), wire, ctx?.signal, this.#timeoutMs, this.#name);
    }
    const wire = buildRequest(req, true, this.#completionTokens());
    return streamChat(`${this.#baseURL}/chat/completions`, this.#headers(), wire, ctx?.signal, this.#timeoutMs, this.#name);
  }
}

/**
 * Construct an {@link OpenAIProvider}.
 *
 * @param cfg - Provider configuration; `apiKey` is required.
 * @returns A ready-to-use provider instance.
 * @throws {Error} When `apiKey` is missing or blank.
 * @example
 * ```ts
 * const provider = newOpenAI({ apiKey: process.env.OPENAI_API_KEY! });
 * const res = await provider.generate({ model: "gpt-4.1-mini", messages });
 * ```
 */
export function newOpenAI(cfg: Config): OpenAIProvider {
  return new OpenAIProvider(cfg);
}

export { type EmbedderConfig, newEmbedder, OpenAIEmbedder } from "./embed.ts";
export { normalizeHTTPError } from "./errors.ts";
export { API } from "./responses.ts";

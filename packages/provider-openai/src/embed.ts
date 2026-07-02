/**
 * OpenAI embeddings — a galdor {@link Embedder} over the `/embeddings` endpoint.
 *
 * Works against the OpenAI API and any OpenAI-compatible endpoint (Mistral,
 * Together, MiniMax, vLLM, Ollama, …) by pointing {@link EmbedderConfig.baseURL}
 * at it. Construct one with {@link newEmbedder}.
 */

import type { Embedder } from "@galdor/core/memory";
import { normalizeHTTPError } from "./errors.ts";

/** OpenAI's default embedding model and its native dimensionality. */
const DEFAULT_MODEL = "text-embedding-3-small";
const DEFAULT_BASE_URL = "https://api.openai.com/v1";

/** Native vector size for a model when no explicit `dimensions` is configured. */
function nativeDim(model: string): number {
  return model === "text-embedding-3-large" ? 3072 : 1536;
}

/** Configuration for an {@link OpenAIEmbedder}. */
export interface EmbedderConfig {
  /** Authenticates against the API. Required. */
  apiKey: string;
  /** Embedding model id. Defaults to `"text-embedding-3-small"`. */
  model?: string;
  /**
   * Vector size. Defaults to the model's native size (1536 for
   * `text-embedding-3-small`). When set and the model supports it (the
   * `text-embedding-3-*` family), it is sent as `dimensions` to truncate output.
   */
  dimensions?: number;
  /** Overrides the API endpoint. Default `https://api.openai.com/v1`; the `/v1` segment is part of it. */
  baseURL?: string;
  /** Sent as `openai-organization` when non-empty. */
  organization?: string;
  /** Sent as `openai-project` when non-empty. */
  project?: string;
  /** Sent as the `User-Agent` header when non-empty. */
  userAgent?: string;
  /** Per-request timeout in milliseconds. Defaults to 60000; `0` disables it. */
  timeoutMs?: number;
}

/** Wire shape of an `/embeddings` response. */
interface EmbeddingResponse {
  data?: { index: number; embedding: number[] }[];
  model?: string;
}

/**
 * A galdor {@link Embedder} backed by the OpenAI embeddings API.
 *
 * @example
 * ```ts
 * const embedder = newEmbedder({ apiKey: process.env.OPENAI_API_KEY! });
 * const [vec] = await embedder.embed(["quito ecuador capital"]);
 * ```
 */
export class OpenAIEmbedder implements Embedder {
  readonly #apiKey: string;
  readonly #model: string;
  /** Configured size, or learned from the first response when not configured. 0 = unknown. */
  #dim: number;
  readonly #explicitDim: boolean;
  readonly #baseURL: string;
  readonly #organization: string;
  readonly #project: string;
  readonly #userAgent: string;
  readonly #timeoutMs: number;

  /**
   * @param cfg - Embedder configuration; `apiKey` is required.
   * @throws {Error} When `apiKey` is missing or blank.
   */
  constructor(cfg: EmbedderConfig) {
    if (!cfg.apiKey || cfg.apiKey.trim() === "") throw new Error("openai: apiKey is required");
    this.#apiKey = cfg.apiKey;
    this.#model = cfg.model && cfg.model.trim() !== "" ? cfg.model : DEFAULT_MODEL;
    this.#explicitDim = typeof cfg.dimensions === "number" && cfg.dimensions > 0;
    // Leave 0 (unknown) when not configured; the first response fills it in.
    this.#dim = this.#explicitDim ? cfg.dimensions! : 0;
    this.#baseURL = (cfg.baseURL || DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.#organization = cfg.organization ?? "";
    this.#project = cfg.project ?? "";
    this.#userAgent = cfg.userAgent ?? "";
    this.#timeoutMs = cfg.timeoutMs ?? 60_000;
  }

  /** @returns The embedding model id. */
  model(): string {
    return this.#model;
  }

  /**
   * @returns The embedding vector size: the configured/learned size when known,
   *   otherwise the model's native default until the first response sets it.
   */
  dimensions(): number {
    return this.#dim > 0 ? this.#dim : nativeDim(this.#model);
  }

  /**
   * Embed each input text, preserving order: `out[i]` is the vector for `texts[i]`.
   *
   * @param texts - Inputs to embed; an empty array returns `[]`.
   * @returns One vector per input, ordered to match `texts`.
   * @throws {Error} On a non-2xx response, or when the API returns the wrong number of vectors.
   */
  async embed(texts: string[], signal?: AbortSignal): Promise<number[][]> {
    if (texts.length === 0) return [];
    const body: Record<string, unknown> = { model: this.#model, input: texts, encoding_format: "float" };
    // Only the text-embedding-3-* family accepts an explicit `dimensions`.
    if (this.#explicitDim) body.dimensions = this.#dim;

    // Bound the whole request; a caller signal aborts alongside the timeout.
    const timeout = this.#timeoutMs > 0 ? AbortSignal.timeout(this.#timeoutMs) : undefined;
    const sig = signal && timeout ? AbortSignal.any([signal, timeout]) : (signal ?? timeout);
    const res = await fetch(`${this.#baseURL}/embeddings`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.#apiKey}`,
        "content-type": "application/json",
        ...(this.#organization ? { "openai-organization": this.#organization } : {}),
        ...(this.#project ? { "openai-project": this.#project } : {}),
        ...(this.#userAgent ? { "user-agent": this.#userAgent } : {}),
      },
      body: JSON.stringify(body),
      ...(sig ? { signal: sig } : {}),
    });
    if (Math.floor(res.status / 100) !== 2) throw await normalizeHTTPError(res);

    const parsed = (await res.json()) as EmbeddingResponse;
    const data = parsed.data ?? [];
    if (data.length !== texts.length) {
      throw new Error(`openai: embeddings returned ${data.length} vectors for ${texts.length} inputs`);
    }
    // The API may return out-of-order; place each vector at its reported index.
    const out = new Array<number[]>(texts.length);
    for (const item of data) {
      if (item.index < 0 || item.index >= texts.length) {
        throw new Error(`openai: embedding index ${item.index} out of range`);
      }
      out[item.index] = item.embedding;
    }
    // Cache the native dimensionality from the first successful response so
    // dimensions() doesn't lie; a configured Dim stays authoritative.
    if (this.#dim === 0 && out[0]) this.#dim = out[0].length;
    return out;
  }
}

/**
 * Construct an {@link OpenAIEmbedder}.
 *
 * @param cfg - Embedder configuration; `apiKey` is required.
 * @returns A ready embedder.
 * @throws {Error} When `apiKey` is missing or blank.
 */
export function newEmbedder(cfg: EmbedderConfig): OpenAIEmbedder {
  return new OpenAIEmbedder(cfg);
}

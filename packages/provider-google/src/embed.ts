/**
 * Google (Gemini) embeddings — a galdor {@link Embedder} over the
 * `:batchEmbedContents` endpoint of the Generative Language API.
 *
 * Construct one with {@link newEmbedder}.
 */

import type { Embedder } from "@galdor/core/memory";
import { normalizeHTTPError } from "./errors.ts";

/** Gemini's default embedding model and its native dimensionality. */
const DEFAULT_MODEL = "text-embedding-004";
const DEFAULT_DIM = 768;
const DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";

/** Configuration for a {@link GoogleEmbedder}. */
export interface EmbedderConfig {
  /**
   * API key, sent as `x-goog-api-key`. Required unless {@link EmbedderConfig.accessToken}
   * is supplied for an OAuth/Vertex bearer-token flow.
   */
  apiKey?: string;
  /**
   * OAuth 2.0 access token, sent as `Authorization: Bearer <token>`. Use this for
   * the Vertex AI / service-account auth path; when set, {@link EmbedderConfig.apiKey}
   * is optional. The caller is responsible for refreshing the token.
   */
  accessToken?: string;
  /** Embedding model id (the `models/` prefix is added automatically). Defaults to `"text-embedding-004"`. */
  model?: string;
  /** When > 0, requests this output dimensionality (`outputDimensionality`). Defaults to the model's native size (768). */
  dimensions?: number;
  /** Overrides the API endpoint. Default `https://generativelanguage.googleapis.com/v1beta`. */
  baseURL?: string;
  /** Sent as the `User-Agent` header when non-empty. */
  userAgent?: string;
  /** Per-request timeout in milliseconds. Defaults to 60000; `0` disables it. */
  timeoutMs?: number;
}

/** Wire shape of a `:batchEmbedContents` response. */
interface BatchEmbedResponse {
  embeddings?: { values: number[] }[];
}

/** Strip a leading `models/` so we can re-add exactly one, encoded. */
function bareModel(model: string): string {
  return model.startsWith("models/") ? model.slice("models/".length) : model;
}

/**
 * A galdor {@link Embedder} backed by the Gemini embeddings API.
 *
 * @example
 * ```ts
 * const embedder = newEmbedder({ apiKey: process.env.GEMINI_API_KEY! });
 * const [vec] = await embedder.embed(["quito ecuador capital"]);
 * ```
 */
export class GoogleEmbedder implements Embedder {
  readonly #apiKey: string;
  readonly #accessToken: string;
  readonly #model: string;
  /** Configured size, or learned from the first response when not configured. 0 = unknown. */
  #dim: number;
  readonly #explicitDim: boolean;
  readonly #baseURL: string;
  readonly #userAgent: string;
  readonly #timeoutMs: number;

  /**
   * @param cfg - Embedder configuration; `apiKey` is required unless `accessToken` is set.
   * @throws {Error} When neither `apiKey` nor `accessToken` is provided.
   */
  constructor(cfg: EmbedderConfig) {
    const apiKey = cfg.apiKey?.trim() ?? "";
    const accessToken = cfg.accessToken?.trim() ?? "";
    if (apiKey === "" && accessToken === "") {
      throw new Error("google: apiKey or accessToken is required");
    }
    this.#apiKey = apiKey;
    this.#accessToken = accessToken;
    this.#model = cfg.model && cfg.model.trim() !== "" ? bareModel(cfg.model) : DEFAULT_MODEL;
    this.#explicitDim = typeof cfg.dimensions === "number" && cfg.dimensions > 0;
    // Leave 0 (unknown) when not configured; the first response fills it in.
    this.#dim = this.#explicitDim ? cfg.dimensions! : 0;
    this.#baseURL = (cfg.baseURL || DEFAULT_BASE_URL).replace(/\/+$/, "");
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
    return this.#dim > 0 ? this.#dim : DEFAULT_DIM;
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
    const modelPath = `models/${this.#model}`;
    const requests = texts.map((t) => ({
      model: modelPath,
      content: { parts: [{ text: t }] },
      ...(this.#explicitDim ? { outputDimensionality: this.#dim } : {}),
    }));

    // Path-escape the model segment so an unusual id can't inject path/query.
    const url = `${this.#baseURL}/models/${encodeURIComponent(this.#model)}:batchEmbedContents`;
    // Bound the whole request; a caller signal aborts alongside the timeout.
    const timeout = this.#timeoutMs > 0 ? AbortSignal.timeout(this.#timeoutMs) : undefined;
    const sig = signal && timeout ? AbortSignal.any([signal, timeout]) : (signal ?? timeout);
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        // Prefer a bearer token (OAuth/Vertex) when supplied; otherwise send the
        // key in the header (not as ?key=) so it doesn't leak into logs.
        ...(this.#accessToken
          ? { authorization: `Bearer ${this.#accessToken}` }
          : { "x-goog-api-key": this.#apiKey }),
        ...(this.#userAgent ? { "user-agent": this.#userAgent } : {}),
      },
      body: JSON.stringify({ requests }),
      ...(sig ? { signal: sig } : {}),
    });
    if (Math.floor(res.status / 100) !== 2) throw await normalizeHTTPError(res);

    const parsed = (await res.json()) as BatchEmbedResponse;
    const embeddings = parsed.embeddings ?? [];
    if (embeddings.length !== texts.length) {
      throw new Error(`google: embed returned ${embeddings.length} vectors for ${texts.length} inputs`);
    }
    const out = embeddings.map((e) => e.values);
    // Cache the native dimensionality from the first response; a configured
    // Dim stays authoritative.
    if (this.#dim === 0 && out[0]) this.#dim = out[0].length;
    return out;
  }
}

/**
 * Construct a {@link GoogleEmbedder}.
 *
 * @param cfg - Embedder configuration; `apiKey` is required unless `accessToken` is set.
 * @returns A ready embedder.
 * @throws {Error} When neither `apiKey` nor `accessToken` is provided.
 */
export function newEmbedder(cfg: EmbedderConfig): GoogleEmbedder {
  return new GoogleEmbedder(cfg);
}

/**
 * Amazon Bedrock embeddings — a galdor {@link Embedder} over the Bedrock Runtime
 * `InvokeModel` endpoint, supporting the Amazon Titan and Cohere embedding model
 * families. Credentials resolve from the same chain as {@link BedrockProvider}
 * (see {@link CredentialConfig}); requests are SigV4-signed per call.
 *
 * Construct one with {@link newEmbedder}.
 */

import type { AwsCredentialIdentityProvider } from "@aws-sdk/types";
import type { Embedder } from "@galdor/core/memory";
import { type CredentialConfig, resolveCredentialProvider } from "./credentials.ts";
import { normalizeHTTPError } from "./errors.ts";
import { encodeRfc3986, signRequest } from "./sigv4.ts";

const SERVICE_NAME = "bedrock";
const CONTENT_TYPE = "application/json";

const DEFAULT_MODEL = "amazon.titan-embed-text-v2:0";
const DEFAULT_DIM = 1024;
const DEFAULT_COHERE_INPUT_TYPE = "search_document";
/** Cohere's embed endpoint accepts at most 96 texts per call. */
const MAX_COHERE_BATCH = 96;

/** Which embedding model family a model id belongs to. */
type Family = "titan" | "cohere";

/** Configuration for a {@link BedrockEmbedder}. Credential fields are shared with the provider. */
export interface EmbedderConfig extends CredentialConfig {
  /** AWS region hosting the Bedrock Runtime, e.g. `"us-east-1"`. Required. */
  region: string;
  /** Embedding model id. Defaults to `"amazon.titan-embed-text-v2:0"`. */
  model?: string;
  /** Output dimensionality. Defaults to 1024. Titan v2 honors it; Titan v1 ignores it. */
  dim?: number;
  /** Cohere `input_type` (`search_document`, `search_query`, …). Defaults to `"search_document"`. */
  cohereInputType?: string;
  /** Overrides the endpoint. Defaults to `https://bedrock-runtime.<region>.amazonaws.com`. */
  baseURL?: string;
  /** Per-request timeout in milliseconds. Defaults to 60000; `0` disables it. */
  timeoutMs?: number;
}

function defaultBaseURL(region: string): string {
  return `https://bedrock-runtime.${region}.amazonaws.com`;
}

/**
 * Classify a model id into its embedding family, or throw for an id that is
 * neither a Titan nor a Cohere embedding model. Rejecting unknown ids at
 * construction (rather than silently treating them as Titan) matches the oracle.
 */
function embeddingFamily(model: string): Family {
  if (model.startsWith("cohere.embed")) return "cohere";
  if (model.startsWith("amazon.titan-embed")) return "titan";
  throw new Error(`bedrock: unsupported embedding model ${JSON.stringify(model)} (want amazon.titan-embed* or cohere.embed*)`);
}

/**
 * Titan v1 models reject the v2-only `dimensions`/`normalize` fields. Covers both
 * the text (`embed-text-v1`) and image (`embed-image-v1`) v1 generations.
 */
function isTitanV1(model: string): boolean {
  return model.includes("embed-text-v1") || model.includes("embed-image-v1");
}

/** Retry budget for a single InvokeModel call on transient (429/5xx/network) failures. */
const MAX_EMBED_RETRIES = 3;

/** Exponential backoff between embed retries; rejects if the caller signal aborts while waiting. */
function backoff(attempt: number, signal?: AbortSignal): Promise<void> {
  let base = 100;
  for (let i = 1; i < attempt; i++) base *= 2;
  const ms = base + attempt * 37;
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("bedrock: context canceled"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

/**
 * A galdor {@link Embedder} backed by Amazon Bedrock (Titan or Cohere).
 *
 * @example
 * ```ts
 * const embedder = newEmbedder({ region: "us-east-1" }); // default AWS chain
 * const [vec] = await embedder.embed(["quito ecuador capital"]);
 * ```
 */
export class BedrockEmbedder implements Embedder {
  readonly #region: string;
  readonly #credentials: AwsCredentialIdentityProvider;
  readonly #baseURL: string;
  readonly #model: string;
  readonly #dim: number;
  readonly #family: Family;
  readonly #cohereInputType: string;
  readonly #timeoutMs: number;

  /**
   * @param cfg - Embedder configuration; `region` is required.
   * @throws {Error} When `region` is missing, or only one static key is given.
   */
  constructor(cfg: EmbedderConfig) {
    if (!cfg.region || cfg.region.trim() === "") throw new Error("bedrock: region is required");
    this.#region = cfg.region;
    this.#credentials = resolveCredentialProvider(cfg);
    this.#baseURL = (cfg.baseURL || defaultBaseURL(cfg.region)).replace(/\/+$/, "");
    this.#model = cfg.model && cfg.model.trim() !== "" ? cfg.model : DEFAULT_MODEL;
    this.#dim = typeof cfg.dim === "number" && cfg.dim > 0 ? cfg.dim : DEFAULT_DIM;
    this.#family = embeddingFamily(this.#model);
    this.#cohereInputType = cfg.cohereInputType && cfg.cohereInputType.trim() !== "" ? cfg.cohereInputType : DEFAULT_COHERE_INPUT_TYPE;
    this.#timeoutMs = cfg.timeoutMs ?? 60_000;
  }

  /** @returns The embedding model id. */
  model(): string {
    return this.#model;
  }

  /** @returns The embedding vector size. */
  dimensions(): number {
    return this.#dim;
  }

  /**
   * Embed each input text, preserving order. Titan invokes once per text; Cohere
   * batches up to 96 texts per call.
   *
   * @param texts - Inputs to embed; an empty array returns `[]`.
   * @returns One vector per input, ordered to match `texts`.
   * @throws {Error} On a non-2xx response or a dimension/count mismatch.
   */
  async embed(texts: string[], signal?: AbortSignal): Promise<number[][]> {
    if (texts.length === 0) return [];
    return this.#family === "cohere" ? this.#embedCohere(texts, signal) : this.#embedTitan(texts, signal);
  }

  async #embedTitan(texts: string[], signal?: AbortSignal): Promise<number[][]> {
    const v1 = isTitanV1(this.#model);
    const out: number[][] = [];
    for (const text of texts) {
      const body = v1 ? { inputText: text } : { inputText: text, dimensions: this.#dim, normalize: true };
      const raw = (await this.#invoke(JSON.stringify(body), signal)) as { embedding?: number[] };
      const vec = raw.embedding ?? [];
      if (!v1 && vec.length !== this.#dim) {
        throw new Error(`bedrock: titan returned ${vec.length} dims, want ${this.#dim} (adjust EmbedderConfig.dim)`);
      }
      out.push(vec);
    }
    return out;
  }

  async #embedCohere(texts: string[], signal?: AbortSignal): Promise<number[][]> {
    const out: number[][] = [];
    for (let start = 0; start < texts.length; start += MAX_COHERE_BATCH) {
      const batch = texts.slice(start, start + MAX_COHERE_BATCH);
      const body = { texts: batch, input_type: this.#cohereInputType };
      const raw = (await this.#invoke(JSON.stringify(body), signal)) as { embeddings?: number[][] };
      const vecs = raw.embeddings ?? [];
      if (vecs.length !== batch.length) {
        throw new Error(`bedrock: cohere returned ${vecs.length} vectors for ${batch.length} texts`);
      }
      out.push(...vecs);
    }
    return out;
  }

  /**
   * POST a signed InvokeModel request and return the decoded JSON body, retrying
   * transient failures (429, 5xx, network/timeout) with exponential backoff.
   * The oracle inherits the AWS SDK's retryer; this reproduces that resilience
   * for the raw-fetch path. Each attempt is freshly signed so rotating
   * credentials keep working.
   */
  async #invoke(body: string, signal?: AbortSignal): Promise<unknown> {
    const url = `${this.#baseURL}/model/${encodeRfc3986(this.#model)}/invoke`;
    let lastErr: Error | undefined;
    for (let attempt = 0; attempt < MAX_EMBED_RETRIES; attempt++) {
      if (attempt > 0) await backoff(attempt, signal); // throws on cancellation
      if (signal?.aborted) throw new Error("bedrock: context canceled");

      const creds = await this.#credentials();
      const headers = signRequest({
        method: "POST",
        url,
        service: SERVICE_NAME,
        region: this.#region,
        credentials: {
          accessKeyId: creds.accessKeyId,
          secretAccessKey: creds.secretAccessKey,
          ...(creds.sessionToken ? { sessionToken: creds.sessionToken } : {}),
        },
        contentType: CONTENT_TYPE,
        body,
      });
      // Bound each attempt; a caller signal aborts alongside the timeout.
      const timeout = this.#timeoutMs > 0 ? AbortSignal.timeout(this.#timeoutMs) : undefined;
      const sig = signal && timeout ? AbortSignal.any([signal, timeout]) : (signal ?? timeout);

      let res: Response;
      try {
        res = await fetch(url, { method: "POST", headers: { ...headers, accept: CONTENT_TYPE }, body, ...(sig ? { signal: sig } : {}) });
      } catch (e) {
        if (signal?.aborted) throw new Error("bedrock: context canceled");
        // Timeout / network error: transient, retry.
        lastErr = e instanceof Error ? e : new Error(String(e));
        continue;
      }

      if (Math.floor(res.status / 100) === 2) return res.json();
      // Transient: throttling (429) and 5xx. Other 4xx is terminal.
      if (res.status === 429 || res.status >= 500) {
        lastErr = await normalizeHTTPError(res);
        continue;
      }
      throw await normalizeHTTPError(res);
    }
    throw lastErr ?? new Error("bedrock: exhausted embedding retries");
  }
}

/**
 * Construct a {@link BedrockEmbedder}.
 *
 * @param cfg - Embedder configuration; `region` is required.
 * @returns A ready embedder.
 * @throws {Error} When `region` is missing, or only one static key is given.
 */
export function newEmbedder(cfg: EmbedderConfig): BedrockEmbedder {
  return new BedrockEmbedder(cfg);
}

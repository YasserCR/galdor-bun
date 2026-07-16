/**
 * `@galdor/provider-bedrock` — Amazon Bedrock (Anthropic Claude on the Bedrock
 * Runtime) adapter.
 *
 * Implements the galdor {@link Provider} interface over the Bedrock Runtime
 * Converse and ConverseStream endpoints, supporting tool use, vision input and
 * extended thinking. Requests are authenticated with AWS Signature Version 4
 * (see {@link signRequest}) rather than a bearer token. Both a buffered
 * {@link BedrockProvider.generate} and an incremental
 * {@link BedrockProvider.stream} path are provided; construct an instance with
 * {@link newBedrock}.
 */

import type { AwsCredentialIdentityProvider } from "@aws-sdk/types";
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
import { buildConverseRequest, type ConverseResponse, responseFromWire } from "./convert.ts";
import { type CredentialConfig, resolveCredentialProvider } from "./credentials.ts";
import { normalizeHTTPError } from "./errors.ts";
import { encodeRfc3986, signRequest } from "./sigv4.ts";
import { streamConverse } from "./stream.ts";

const PROVIDER_NAME = "bedrock";
const SERVICE_NAME = "bedrock";
const CONTENT_TYPE = "application/json";

/**
 * Construction options for a {@link BedrockProvider}.
 *
 * Credentials are optional. When neither explicit static keys nor a
 * {@link Config.credentials | credentials} provider are supplied, the adapter
 * resolves them from the **default AWS provider chain**
 * ({@link https://docs.aws.amazon.com/sdk-for-javascript/v3/developer-guide/setting-credentials-node.html | fromNodeProviderChain}):
 * environment variables → shared `~/.aws` config/credentials → ECS container
 * credentials (`AWS_CONTAINER_CREDENTIALS_*`) → EC2 IMDS / task role. The chain
 * memoizes and auto-refreshes, so rotating task-role credentials keep working in
 * long-running processes. Credentials are resolved per request, not once at
 * construction.
 */
export interface Config extends CredentialConfig {
  /** AWS region hosting the Bedrock Runtime, e.g. `"us-east-1"`. Required. */
  region: string;
  /** Overrides the endpoint. Defaults to `https://bedrock-runtime.<region>.amazonaws.com`; trailing slashes are trimmed. */
  baseURL?: string;
  /**
   * Response-header timeout in milliseconds: abort if the service doesn't return
   * headers in time. A streaming body is not cut off once headers arrive. `0`
   * (default) disables it.
   */
  timeoutMs?: number;
}

/**
 * Build the default Bedrock Runtime endpoint for a region; Bedrock has no global
 * endpoint, so the region is always part of the host.
 */
function defaultBaseURL(region: string): string {
  return `https://bedrock-runtime.${region}.amazonaws.com`;
}

/**
 * galdor {@link Provider} backed by the Bedrock Runtime Converse API.
 *
 * Holds the region, credentials and endpoint, and signs each request with
 * SigV4; the wire translation lives in the conversion helper and the streaming
 * decode in the streaming helper. Prefer {@link newBedrock} to construct one.
 */
export class BedrockProvider implements Provider {
  readonly #region: string;
  readonly #credentials: AwsCredentialIdentityProvider;
  readonly #baseURL: string;
  readonly #timeoutMs: number;

  /**
   * Create a provider from the given {@link Config}.
   *
   * Credentials are optional: with no static keys and no `credentials` provider,
   * the default AWS provider chain is used (see {@link Config}). They are
   * resolved per request, so rotating credentials keep working.
   *
   * @throws {Error} When `region` is missing or blank, or when only one of
   *   `accessKeyId` / `secretAccessKey` is provided.
   */
  constructor(cfg: Config) {
    if (!cfg.region || cfg.region.trim() === "") throw new Error("bedrock: region is required");
    this.#region = cfg.region;
    this.#credentials = resolveCredentialProvider(cfg);
    this.#baseURL = (cfg.baseURL || defaultBaseURL(cfg.region)).replace(/\/+$/, "");
    this.#timeoutMs = cfg.timeoutMs ?? 0;
  }

  /** @returns The provider's stable identifier, `"bedrock"`. */
  name(): string {
    return PROVIDER_NAME;
  }

  /**
   * @returns The feature set this adapter supports.
   *
   * Structured output and prompt caching are reported `false`: the Converse API
   * can express both, but this adapter does not yet wire them, so reporting them
   * honestly lets callers fall back rather than silently lose the feature.
   */
  capabilities(): Capabilities {
    return {
      streaming: true,
      toolCalling: true,
      structuredOutput: false,
      promptCaching: false,
      visionInput: true,
      reasoning: true,
      maxContextTokens: 200_000,
    };
  }

  /**
   * Resolve current credentials, sign the request, and return the headers to
   * attach to `fetch`. Credentials are fetched per call from the configured
   * provider, which memoizes and refreshes them — so rotation is transparent.
   */
  async #sign(method: string, url: string, body: string): Promise<Record<string, string>> {
    const creds = await this.#credentials();
    return signRequest({
      method,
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
  }

  /** Build the `/model/{id}/{action}` endpoint, percent-encoding the model id. */
  #endpoint(model: string, action: string): string {
    return `${this.#baseURL}/model/${encodeRfc3986(model)}/${action}`;
  }

  /**
   * Run a single buffered completion against the Converse endpoint.
   *
   * Lowers the request to the Converse wire shape, signs and POSTs it, then
   * decodes the full response. When `toolChoice` is `"none"` — which Converse
   * cannot express natively — any tool calls in the result are stripped to honor
   * the cross-provider contract.
   *
   * @param req - The galdor request to run.
   * @param ctx - Optional run context; its abort signal cancels the request.
   * @returns The completed galdor {@link Response}.
   * @throws {APIError} On a non-2xx status or when the response body cannot be decoded.
   */
  async generate(req: Request, ctx?: RunContext): Promise<Response> {
    const capErr = validateRequest(this.capabilities(), req);
    if (capErr) throw capErr;
    const wire = buildConverseRequest(req);
    const body = JSON.stringify(wire);
    const url = this.#endpoint(req.model, "converse");
    const res = await fetchWithHeaderTimeout(
      url,
      { method: "POST", headers: await this.#sign("POST", url, body), body },
      this.#timeoutMs,
      ctx?.signal,
    );
    if (Math.floor(res.status / 100) !== 2) throw await normalizeHTTPError(res);

    const rawBytes = new Uint8Array(await res.arrayBuffer());
    let parsed: ConverseResponse;
    try {
      parsed = JSON.parse(new TextDecoder().decode(rawBytes)) as ConverseResponse;
    } catch (e) {
      throw classify(
        new APIError({
          kind: "server",
          provider: PROVIDER_NAME,
          statusCode: res.status,
          message: `decode response: ${(e as Error).message}`,
        }),
      );
    }
    const out = responseFromWire(parsed, rawBytes);
    out.model = req.model;
    if (req.toolChoice === "none") delete out.message.toolCalls;
    return out;
  }

  /**
   * Run a streaming completion, yielding incremental provider events.
   *
   * @param req - The galdor request to run.
   * @param ctx - Optional run context; its abort signal cancels the stream.
   * @returns An async iterable of {@link Event}s ending with a message-stop event.
   */
  async *stream(req: Request, ctx?: RunContext): AsyncIterable<Event> {
    const capErr = validateRequest(this.capabilities(), req);
    if (capErr) throw capErr;
    const wire = buildConverseRequest(req);
    const body = JSON.stringify(wire);
    const url = this.#endpoint(req.model, "converse-stream");
    const headers = await this.#sign("POST", url, body);
    yield* streamConverse(url, headers, body, req.model, ctx?.signal, this.#timeoutMs);
  }
}

/**
 * Construct a {@link BedrockProvider} from a {@link Config}.
 *
 * Only `region` is required. With no credentials supplied, the default AWS
 * provider chain is used (env → shared config → ECS → EC2 IMDS), resolved per
 * request so rotating task-role credentials keep working.
 *
 * @param cfg - Connection options; only `region` is required.
 * @returns A ready-to-use provider instance.
 * @throws {Error} When `region` is missing, or only one static key is given.
 * @example
 * // Default chain — env vars, a ~/.aws profile, or an ECS/EC2 role:
 * const provider = newBedrock({ region: "us-east-1" });
 * @example
 * // Explicit static keys still work and take precedence:
 * const provider = newBedrock({
 *   region: "us-east-1",
 *   accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
 *   secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
 * });
 */
export function newBedrock(cfg: Config): BedrockProvider {
  return new BedrockProvider(cfg);
}

export type { AwsCredentialIdentity, AwsCredentialIdentityProvider } from "@aws-sdk/types";
export { type CredentialConfig, resolveCredentialProvider } from "./credentials.ts";
export { BedrockEmbedder, type EmbedderConfig, newEmbedder } from "./embed.ts";
export { normalizeHTTPError } from "./errors.ts";
export { signRequest } from "./sigv4.ts";

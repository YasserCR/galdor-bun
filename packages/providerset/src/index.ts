/**
 * `@galdor/providerset` — a centralized factory for galdor {@link Provider}s.
 *
 * Construct any backend by name with {@link newProvider}, or from environment
 * variables with {@link fromEnv}, so provider selection is configuration rather
 * than code. Native adapters: `anthropic`, `openai`, `google`, `bedrock`,
 * `deepseek`. `openai-responses` is the OpenAI adapter over the Responses API,
 * for OpenAI models that need it to combine function tools with reasoning. The
 * OpenAI-compatible aliases (`groq`, `together`, `mistral`, `minimax`, `vllm`,
 * `ollama`) resolve to the OpenAI adapter with a preset `baseURL`.
 *
 * @example
 * ```ts
 * const provider = newProvider({ provider: "groq", apiKey: process.env.GROQ_API_KEY! });
 * // or
 * const provider = fromEnv(); // reads LLM_PROVIDER / LLM_API_KEY / LLM_BASE_URL
 * ```
 */

import type { Provider } from "@galdor/core/provider";
import { newAnthropic } from "@galdor/provider-anthropic";
import { newBedrock } from "@galdor/provider-bedrock";
import { newDeepSeek } from "@galdor/provider-deepseek";
import { newGoogle } from "@galdor/provider-google";
import { API, newOpenAI } from "@galdor/provider-openai";

/**
 * Base URLs for the OpenAI-compatible aliases. An explicit
 * {@link Config.baseURL} overrides the table default.
 */
export const openAICompatBaseURLs: Readonly<Record<string, string>> = {
  groq: "https://api.groq.com/openai/v1",
  together: "https://api.together.xyz/v1",
  mistral: "https://api.mistral.ai/v1",
  minimax: "https://api.minimaxi.chat/v1",
  vllm: "http://localhost:8000/v1",
  ollama: "http://localhost:11434/v1",
};

/** Aliases that don't require an API key (self-hosted); a placeholder is substituted. */
const noAuth = new Set(["vllm", "ollama"]);

/** Configuration for {@link newProvider}. */
export interface Config {
  /**
   * The backend to construct (case-insensitive, trimmed). One of the native
   * adapters or an OpenAI-compatible alias. See the module overview.
   */
  provider: string;
  /**
   * API key for the chosen backend. Required for `anthropic`, `openai`,
   * `openai-responses`, `google`, `deepseek` and the hosted aliases. Ignored by `bedrock` (AWS credential chain) and by
   * `vllm`/`ollama` when blank (a placeholder is substituted).
   */
  apiKey?: string;
  /** Overrides the endpoint. Honored by every provider except `bedrock`. */
  baseURL?: string;
  /** AWS region for `bedrock`. Defaults to `$AWS_REGION` / `$AWS_DEFAULT_REGION`. */
  region?: string;
  /**
   * Response-header timeout in milliseconds applied to the constructed provider
   * (stream-safe: a streaming body is not cut off once headers arrive). `0` /
   * unset disables it. {@link fromEnv} reads `LLM_HTTP_TIMEOUT`.
   */
  timeoutMs?: number;
}

/**
 * Construct a {@link Provider} from a {@link Config}.
 *
 * @param cfg - Provider selection and credentials.
 * @returns The constructed provider.
 * @throws {Error} When `provider` is empty or unknown, or when `bedrock` has no region.
 */
export function newProvider(cfg: Config): Provider {
  const name = cfg.provider.trim().toLowerCase();
  if (name === "") throw new Error("providerset: provider is required");

  const timeout = cfg.timeoutMs && cfg.timeoutMs > 0 ? { timeoutMs: cfg.timeoutMs } : {};
  switch (name) {
    case "anthropic":
      return newAnthropic({ apiKey: cfg.apiKey ?? "", ...(cfg.baseURL ? { baseURL: cfg.baseURL } : {}), ...timeout });
    case "openai":
      return newOpenAI({ apiKey: cfg.apiKey ?? "", ...(cfg.baseURL ? { baseURL: cfg.baseURL } : {}), ...timeout });
    case "openai-responses":
      return newOpenAI({
        apiKey: cfg.apiKey ?? "",
        ...(cfg.baseURL ? { baseURL: cfg.baseURL } : {}),
        ...timeout,
        api: API.Responses,
      });
    case "google":
      return newGoogle({ apiKey: cfg.apiKey ?? "", ...(cfg.baseURL ? { baseURL: cfg.baseURL } : {}), ...timeout });
    case "deepseek":
      return newDeepSeek({ apiKey: cfg.apiKey ?? "", ...(cfg.baseURL ? { baseURL: cfg.baseURL } : {}), ...timeout });
    case "bedrock": {
      // Bedrock resolves credentials from the AWS chain; region is required and
      // has no static API key concept, so apiKey / baseURL are ignored.
      //
      // Only Config.region and the AWS_REGION / AWS_DEFAULT_REGION env vars
      // are read: a region set solely in a profile in ~/.aws/config is not
      // picked up. Export AWS_REGION in that case.
      const region = cfg.region || process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || "";
      if (region === "") {
        throw new Error("providerset: bedrock needs a region (set Config.region or $AWS_REGION)");
      }
      return newBedrock({ region, ...timeout });
    }
  }

  const aliasBase = openAICompatBaseURLs[name];
  if (aliasBase !== undefined) {
    const baseURL = cfg.baseURL && cfg.baseURL.trim() !== "" ? cfg.baseURL : aliasBase;
    // The OpenAI adapter rejects an empty key; self-hosted aliases don't need one.
    const apiKey = cfg.apiKey && cfg.apiKey.trim() !== "" ? cfg.apiKey : noAuth.has(name) ? "no-key" : "";
    // The alias names the party that answers, so errors and traces read
    // "groq: ..." rather than "openai: ...".
    return newOpenAI({ name, apiKey, baseURL, ...timeout });
  }

  throw new Error(`providerset: unknown provider ${JSON.stringify(cfg.provider)}`);
}

/**
 * Construct a {@link Provider} from environment variables: `LLM_PROVIDER`
 * (required), `LLM_API_KEY`, and `LLM_BASE_URL`.
 *
 * @returns The constructed provider.
 * @throws {Error} When `LLM_PROVIDER` is unset, or the resulting config is invalid.
 */
export function fromEnv(): Provider {
  const provider = (process.env.LLM_PROVIDER ?? "").trim();
  if (provider === "") throw new Error("providerset: LLM_PROVIDER is not set");

  // A malformed LLM_HTTP_TIMEOUT is a hard error, not a silent default. The
  // wrapped message never carries the API key.
  let timeoutMs = 0;
  const rawTimeout = (process.env.LLM_HTTP_TIMEOUT ?? "").trim();
  if (rawTimeout !== "") {
    try {
      timeoutMs = parseTimeoutMs(rawTimeout);
    } catch (err) {
      throw new Error(`providerset: invalid LLM_HTTP_TIMEOUT: ${(err as Error).message}`, { cause: err });
    }
  }

  return newProvider({
    provider,
    apiKey: process.env.LLM_API_KEY ?? "",
    baseURL: (process.env.LLM_BASE_URL ?? "").trim(),
    ...(timeoutMs > 0 ? { timeoutMs } : {}),
  });
}

/**
 * Milliseconds per unit accepted in a duration string (both micro-second
 * spellings).
 */
const durationUnitMs: Readonly<Record<string, number>> = {
  ns: 1e-6,
  us: 1e-3,
  µs: 1e-3, // U+00B5 micro sign
  μs: 1e-3, // U+03BC Greek small letter mu
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
};

/**
 * Parse a duration string into
 * milliseconds, e.g. `"500ms"`, `"2m"`, `"1h"`, `"1.5s"`, compounds like
 * `"1h30m"`. Returns `undefined` when `raw` is not a valid duration so callers
 * can fall back to another interpretation.
 */
function parseGoDuration(raw: string): number | undefined {
  let s = raw;
  let neg = false;
  if (s.startsWith("+") || s.startsWith("-")) {
    neg = s.startsWith("-");
    s = s.slice(1);
  }
  // Go accepts a bare "0" (and only "0") without a unit.
  if (s === "0") return 0;
  if (s === "") return undefined;

  const token = /^(\d*)(?:\.(\d*))?(ns|us|µs|μs|ms|s|m|h)/;
  let ms = 0;
  while (s !== "") {
    const m = token.exec(s);
    if (!m) return undefined;
    const intPart = m[1] ?? "";
    const fracPart = m[2];
    // Reject a unit with no digits at all (e.g. "s", ".s").
    if (intPart === "" && (fracPart === undefined || fracPart === "")) return undefined;
    const value = Number(`${intPart}.${fracPart ?? ""}`);
    if (!Number.isFinite(value)) return undefined;
    ms += value * (durationUnitMs[m[3] as string] as number);
    s = s.slice(m[0].length);
  }
  return neg ? -ms : ms;
}

/**
 * Parse `LLM_HTTP_TIMEOUT` into milliseconds. Accepts a duration string
 * (`"500ms"`, `"30s"`, `"2m"`, `"1h"`, `"1.5s"`, compounds like `"1h30m"`), or a
 * bare integer interpreted as seconds for shell scripts that export raw numbers.
 *
 * Returns `0` only when `raw` is empty (unset). A genuinely malformed value
 * throws rather than silently defaulting, and a non-positive duration is
 * rejected.
 *
 * @param raw - The raw environment value (leading/trailing space is trimmed).
 * @returns The timeout in milliseconds, or `0` when unset.
 * @throws {Error} When `raw` is neither a valid duration nor a positive integer.
 */
export function parseTimeoutMs(raw: string): number {
  const s = raw.trim();
  if (s === "") return 0;

  // Prefer a duration string; fall back to a bare integer (seconds).
  let ms = parseGoDuration(s);
  if (ms === undefined) {
    if (!/^[+-]?\d+$/.test(s)) {
      throw new Error(`expected a duration (e.g. "60s", "2m", "1h30m") or integer seconds, got ${JSON.stringify(raw)}`);
    }
    ms = Number(s) * 1000;
  }
  if (ms <= 0) throw new Error(`must be positive, got ${JSON.stringify(raw)}`);
  return Math.round(ms);
}

/**
 * Normalizes failed OpenAI HTTP responses into galdor's typed {@link APIError}
 * hierarchy. Maps the raw status code to an {@link ErrorKind}, then refines that
 * kind from OpenAI's structured `error.type` / `error.code` body when present,
 * never letting a generic body type downgrade a 401/403/429, appends the
 * upstream cause a gateway reports in `error.metadata`, keeps the raw
 * body when it is not an error envelope at all, and surfaces any `Retry-After`
 * hint.
 */

import { APIError, classify, type ErrorKind, parseRetryAfter } from "@galdor/core/provider";

const PROVIDER_NAME = "openai";

/** The error envelope, read defensively: gateways vary every field's type. */
interface OpenAIErrorBody {
  error?: { type?: unknown; code?: unknown; param?: unknown; message?: unknown; metadata?: unknown };
}

/** Return `v` when it is a string, and `""` otherwise. */
function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/**
 * Read `error.code` as text. The API documents it as a string, but some
 * OpenAI-compatible gateways send a number (`{"code":429}`); anything that is
 * not a string is kept as its JSON text so a numeric code never costs the
 * caller the message next to it.
 *
 * @param code - The raw `error.code` value, if any.
 * @returns The code as a string, or `undefined` when absent or null.
 */
export function errorCodeText(code: unknown): string | undefined {
  if (code === undefined || code === null) return undefined;
  if (typeof code === "string") return code;
  return JSON.stringify(code);
}

/** Maximum length of a verbatim body fragment carried inside an error message. */
export const MAX_ERROR_BODY_LEN = 512;

/**
 * Cap a verbatim body fragment so a gateway's HTML error page does not flood
 * logs.
 *
 * @param s - The fragment to cap.
 * @returns `s` unchanged when short enough, otherwise its first
 * {@link MAX_ERROR_BODY_LEN} characters followed by `... (truncated)`.
 */
export function truncateBody(s: string): string {
  if (s.length <= MAX_ERROR_BODY_LEN) return s;
  let cut = s.slice(0, MAX_ERROR_BODY_LEN);
  // Do not leave half of a surrogate pair at the cut.
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return `${cut}... (truncated)`;
}

/**
 * Render a gateway's `error.metadata` for an error message. OpenRouter puts the
 * upstream's name (`provider_name`) and raw response (`raw`) there; other
 * gateways may put anything, so an unrecognized shape is kept as JSON text.
 *
 * @param meta - The raw `error.metadata` value.
 * @returns A fragment such as `upstream Zhipu: model overloaded`, or `""` when
 * there is nothing worth carrying.
 */
export function formatErrorMetadata(meta: unknown): string {
  if (meta === undefined || meta === null) return "";
  if (typeof meta === "object" && !Array.isArray(meta)) {
    const m = meta as Record<string, unknown>;
    if (Object.keys(m).length === 0) return "";
    // A provider_name that is not a string means an unknown shape: keep it all.
    const known = m.provider_name === undefined || m.provider_name === null || typeof m.provider_name === "string";
    const name = str(m.provider_name);
    const raw = rawToText(m.raw).trim();
    if (known && (name !== "" || raw !== "")) {
      if (name !== "" && raw !== "") return `upstream ${name}: ${truncateBody(raw)}`;
      if (name !== "") return `upstream ${name}`;
      return `upstream: ${truncateBody(raw)}`;
    }
  }
  return `metadata: ${truncateBody(JSON.stringify(meta))}`;
}

/** A string `raw` is the upstream body itself; anything else is kept as JSON text. */
function rawToText(raw: unknown): string {
  if (raw === undefined || raw === null) return "";
  if (typeof raw === "string") return raw;
  return JSON.stringify(raw);
}

/** Map a bare HTTP status code to a coarse {@link ErrorKind}. */
function kindForStatus(code: number): ErrorKind {
  if (code === 401 || code === 403) return "auth";
  if (code === 429) return "rate_limited";
  if (code >= 500) return "server";
  if (code >= 400) return "invalid_request";
  return "server";
}

/**
 * Whether replacing the status-derived kind with the body-derived one would lose
 * information: a 401/403 or 429 stays an auth or rate-limit error even when the
 * body carries the generic `invalid_request_error` type, which OpenAI sends for a
 * bad API key.
 */
function downgrades(fromStatus: ErrorKind, fromBody: ErrorKind): boolean {
  return fromBody === "invalid_request" && (fromStatus === "auth" || fromStatus === "rate_limited");
}

/**
 * Refine an error classification from OpenAI's structured `error.type` and
 * `error.code` fields, used when the bare status code is too ambiguous to
 * classify on its own — for example, some OpenAI-compatible backends report a
 * blown context window as a generic 400. The specific code is checked before the
 * type: OpenAI reports a bad API key as type `invalid_request_error` with code
 * `invalid_api_key`.
 *
 * @param t - The OpenAI `error.type` discriminator, if any.
 * @param code - The OpenAI `error.code` discriminator, if any.
 * @returns The refined {@link ErrorKind}, or `undefined` when neither field is
 * recognized and the caller should fall back to the status-based kind.
 */
export function kindForType(t: string | undefined, code: string | undefined): ErrorKind | undefined {
  switch (code) {
    case "context_length_exceeded":
      return "context_window";
    case "rate_limit_exceeded":
      return "rate_limited";
    case "invalid_api_key":
      return "auth";
  }
  switch (t) {
    case "invalid_request_error":
      return "invalid_request";
    case "authentication_error":
    case "permission_error":
      return "auth";
    case "rate_limit_error":
    case "tokens_exceeded":
      return "rate_limited";
    case "server_error":
    case "internal_server_error":
      return "server";
  }
  return undefined;
}

/**
 * Minimal structural view of an HTTP response that {@link normalizeHTTPError}
 * needs: the status code, a header accessor, and a text body reader. Any Fetch
 * `Response` satisfies this shape.
 */
export interface ResponseLike {
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}

/**
 * Convert a non-2xx OpenAI response into a typed, classified galdor
 * {@link APIError}.
 *
 * The message is the envelope's `error.message`, followed by the upstream cause
 * from `error.metadata` when a gateway attached one
 * (`Provider returned error (upstream Zhipu: model overloaded)`). A body that is
 * not an error envelope is kept verbatim, truncated, instead of being reduced to
 * the status code.
 *
 * @param res - The failed HTTP response (status, headers, body).
 * @param providerName - Identity carried on the error; defaults to `"openai"`.
 * @returns A classified {@link APIError} carrying the provider name, status
 * code, best-effort message, and any parsed `Retry-After` delay.
 * @example
 * ```ts
 * const res = await fetch(url, opts);
 * if (Math.floor(res.status / 100) !== 2) throw await normalizeHTTPError(res);
 * ```
 */
export async function normalizeHTTPError(res: ResponseLike, providerName: string = PROVIDER_NAME): Promise<APIError> {
  const text = await res.text().catch(() => "");
  let kind = kindForStatus(res.status);
  let message = "";

  let env: OpenAIErrorBody["error"];
  try {
    const body = JSON.parse(text) as unknown;
    if (body !== null && typeof body === "object" && !Array.isArray(body)) {
      const e = (body as OpenAIErrorBody).error;
      if (e !== null && typeof e === "object" && !Array.isArray(e)) env = e;
    }
  } catch {
    /* not JSON: the raw body is kept below */
  }

  const envMessage = str(env?.message);
  if (envMessage !== "") {
    message = envMessage;
    const k = kindForType(str(env?.type) || undefined, errorCodeText(env?.code));
    if (k && !downgrades(kind, k)) kind = k;
  }
  const meta = formatErrorMetadata(env?.metadata);
  if (meta !== "") message = message !== "" ? `${message} (${meta})` : meta;
  if (message === "") {
    const trimmed = text.trim();
    message = trimmed !== "" ? truncateBody(trimmed) : `${providerName}: HTTP ${res.status}`;
  }

  const retryAfter = parseRetryAfter(res.headers.get("retry-after") ?? "", new Date());
  return classify(
    new APIError({
      kind,
      provider: providerName,
      statusCode: res.status,
      message,
      ...(retryAfter !== null ? { retryAfter } : {}),
    }),
  );
}

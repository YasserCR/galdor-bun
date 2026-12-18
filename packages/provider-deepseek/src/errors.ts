/**
 * Normalizes failed DeepSeek HTTP responses into galdor's typed
 * {@link APIError} hierarchy.
 */

import { APIError, classify, type ErrorKind, parseRetryAfter } from "@galdor/core/provider";
import { PROVIDER_NAME } from "./wire.ts";

/**
 * Map DeepSeek's documented status codes: 401 (and 403) a bad key, 429 rate or
 * concurrency limits, 5xx server trouble worth a retry. Other 4xx, 402
 * (insufficient balance) among them, are requests that cannot succeed as sent.
 */
function kindForStatus(code: number): ErrorKind {
  if (code === 401 || code === 403) return "auth";
  if (code === 429) return "rate_limited";
  if (code >= 500) return "server";
  if (code >= 400) return "invalid_request";
  return "server";
}

/** Maximum length of a verbatim body fragment carried inside an error message. */
const MAX_ERROR_BODY_LEN = 512;

/** Cap a verbatim body fragment, without leaving half of a surrogate pair at the cut. */
function truncateBody(s: string): string {
  if (s.length <= MAX_ERROR_BODY_LEN) return s;
  let cut = s.slice(0, MAX_ERROR_BODY_LEN);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return `${cut}... (truncated)`;
}

/**
 * Minimal structural view of an HTTP response: the status code, a header
 * accessor, and a text body reader. Any Fetch `Response` satisfies it.
 */
export interface ResponseLike {
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}

/**
 * Convert a non-2xx DeepSeek response into a classified {@link APIError}.
 *
 * The message is the envelope's `error.message`, or the start of the body when
 * it is not an error envelope. A message about the model's maximum context
 * length is a `context_window` error whatever the status. A `Retry-After`
 * header is carried as `retryAfter`.
 *
 * @param res - The failed HTTP response.
 * @returns The classified error, with provider `"deepseek"` and the status code.
 */
export async function normalizeHTTPError(res: ResponseLike): Promise<APIError> {
  const text = await res.text().catch(() => "");
  let kind = kindForStatus(res.status);
  let message = "";
  try {
    const body = JSON.parse(text) as { error?: { message?: unknown } } | null;
    const m = body?.error?.message;
    if (typeof m === "string") message = m;
  } catch {
    /* not JSON: the raw body is kept below */
  }
  if (message === "") {
    const trimmed = text.trim();
    message = trimmed !== "" ? truncateBody(trimmed) : `${PROVIDER_NAME}: HTTP ${res.status}`;
  }
  if (message.toLowerCase().includes("maximum context length")) kind = "context_window";
  const retryAfter = parseRetryAfter(res.headers.get("retry-after") ?? "", new Date());
  return classify(
    new APIError({
      kind,
      provider: PROVIDER_NAME,
      statusCode: res.status,
      message,
      ...(retryAfter !== null ? { retryAfter } : {}),
    }),
  );
}

/**
 * Build a classified server error with no HTTP status, for a reply that cannot
 * be used.
 *
 * @param message - What went wrong.
 * @returns The classified error.
 */
export function serverError(message: string): APIError {
  return classify(new APIError({ kind: "server", provider: PROVIDER_NAME, statusCode: 0, message }));
}

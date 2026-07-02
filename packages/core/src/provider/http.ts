/**
 * Stream-safe HTTP timeout for provider fetches.
 *
 * @module
 */

/**
 * `fetch` with a *response-header* timeout: the request is aborted if the server
 * doesn't return response headers within `timeoutMs`, but once headers arrive
 * the timer is cleared so a long streaming body (SSE, extended thinking) is
 * never cut off mid-stream. It bounds time-to-first-byte rather than imposing a
 * whole-request deadline.
 *
 * A caller `signal` (e.g. from a {@link RunContext}) is honored alongside the
 * timeout: whichever fires first aborts the request.
 *
 * @param url - The request URL.
 * @param init - Standard fetch init (method, headers, body, …); any `signal` on
 *   it is ignored in favor of `signal`.
 * @param timeoutMs - Header timeout in milliseconds; `0` or negative disables it.
 * @param signal - Optional caller abort signal, combined with the timeout.
 * @returns The response once headers are received.
 */
export async function fetchWithHeaderTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Response> {
  // No timeout configured: a plain fetch honoring just the caller's signal.
  if (!timeoutMs || timeoutMs <= 0) {
    return fetch(url, signal ? { ...init, signal } : init);
  }
  const controller = new AbortController();
  const onAbort = () => controller.abort((signal as AbortSignal & { reason?: unknown })?.reason);
  if (signal) {
    if (signal.aborted) controller.abort((signal as AbortSignal & { reason?: unknown }).reason);
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(new Error(`response header timeout after ${timeoutMs}ms`)), timeoutMs);
  try {
    // fetch() resolves when response headers arrive, before the body is read —
    // so clearing the timer here lets the body stream without a deadline.
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
  }
}

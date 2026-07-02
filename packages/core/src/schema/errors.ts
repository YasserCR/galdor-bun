/**
 * Content-failure errors for the schema layer.
 *
 * @module
 */

/** Arguments for constructing a {@link BadOutputError}. */
export interface BadOutputErrorArgs {
  /**
   * The adapter name that produced the bad output, or `"schema"` when the
   * failure originated in a parser called directly by the user.
   */
  provider?: string;
  /**
   * The original text that failed to parse. Capped to a sane size by the
   * producer (see `capRaw`) to avoid huge error strings.
   */
  raw?: string;
  /**
   * A short human-readable description of what went wrong ("invalid JSON",
   * "missing required field 'name'", …).
   */
  reason?: string;
  /** The wrapped underlying error when one exists. May be absent. */
  cause?: unknown;
}

/**
 * Signals that an LLM response could not be parsed into the expected shape.
 *
 * It is distinct from `APIError` because it has no HTTP/transport context — it
 * describes a *content* failure, not a provider-side failure: the API call
 * succeeded, the body just wasn't what the caller asked for.
 *
 * Returned by {@link parseJSON}, and by structured-output paths when a provider
 * claims schema support but emits non-conforming output.
 */
export class BadOutputError extends Error {
  /** The adapter name that produced the bad output (defaults to `"schema"`). */
  readonly provider: string;
  /** The original (size-capped) text that failed to parse. */
  readonly raw: string;
  /** A short human-readable description of what went wrong. */
  readonly reason: string;

  constructor(args: BadOutputErrorArgs = {}) {
    const provider = args.provider && args.provider !== "" ? args.provider : "schema";
    const message = args.reason ? `${provider}: bad output: ${args.reason}` : `${provider}: bad output`;
    super(message, args.cause !== undefined ? { cause: args.cause } : undefined);
    this.name = "BadOutputError";
    this.provider = provider;
    this.raw = args.raw ?? "";
    this.reason = args.reason ?? "";
  }
}

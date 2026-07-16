/**
 * Typed structured output over the {@link Provider} interface.
 *
 * {@link generateStructured} returns a validated, typed value from a single
 * logical generation, picking the best strategy for the provider:
 *
 *  - **Native** (`capabilities().structuredOutput === true`, e.g. OpenAI,
 *    Anthropic, Google): the request's {@link Request.responseFormat} is set to a
 *    `json_schema` format and the reply is parsed and validated.
 *  - **Prompt-guided fallback** (`structuredOutput === false`, e.g. Bedrock):
 *    `responseFormat` is left unset (the capability guard would otherwise reject
 *    it), the JSON Schema is appended to the system message with an instruction
 *    to emit only JSON, and the reply is leniently parsed; on a parse/validation
 *    failure the model is re-asked, up to {@link GenerateStructuredOptions.attempts}.
 *
 * Either way, transient provider errors (throttling / 5xx) are retried with
 * backoff by wrapping the provider in {@link withRetry} (disable with
 * `retry: false`).
 *
 * @example
 * ```ts
 * const Recipe = z.object({ title: z.string(), minutes: z.number() });
 * const recipe = await generateStructured(provider, { model, messages }, Recipe);
 * // recipe is typed { title: string; minutes: number }
 * ```
 */

import { type ZodType, z } from "zod";
import { type Message, messageText, parseJSON, systemMessage, userMessage } from "../schema/index.ts";
import { type Provider, type Request, ResponseFormatType } from "./index.ts";
import { type RetryConfig, withRetry } from "./retry.ts";

/** Options for {@link generateStructured}. */
export interface GenerateStructuredOptions {
  /** Schema name surfaced to providers that support it. Defaults to `"response"`. */
  name?: string;
  /** Max attempts for the prompt-guided path's parse/validate loop. Defaults to 3. */
  attempts?: number;
  /**
   * Wrap the provider in {@link withRetry} so transient errors (throttling / 5xx)
   * are retried with backoff. Defaults to on (default config). Pass `false` to
   * disable, or a {@link RetryConfig} to tune it.
   */
  retry?: RetryConfig | false;
}

/** The instruction prepended (with the schema) on the prompt-guided path. */
const STRUCTURED_INSTRUCTION =
  "You must respond with ONLY one complete, valid JSON object that conforms to the JSON Schema below. " +
  "Output the JSON object and nothing else — no prose, no explanation, no markdown code fences, and no trailing commas. " +
  "Every required field must be present.";

/**
 * Run a generation constrained to `schema` and return the decoded, validated value.
 *
 * @param provider - The provider to generate with.
 * @param req - The base request (model, messages, maxTokens, …). Its
 *   `responseFormat` is managed by this function.
 * @param schema - A Zod schema (preferred — used for validation) or an
 *   already-built JSON Schema object.
 * @param opts - {@link GenerateStructuredOptions}.
 * @returns The validated value, typed as `T` when a Zod schema is supplied.
 * @throws When the model output can't be parsed/validated (after retries on the
 *   prompt-guided path), or when the provider errors.
 */
export async function generateStructured<T>(
  provider: Provider,
  req: Request,
  schema: ZodType<T> | object,
  opts: GenerateStructuredOptions = {},
): Promise<T> {
  const jsonSchema = toJSONSchema(schema);
  const name = opts.name && opts.name.trim() !== "" ? opts.name : "response";
  const attempts = opts.attempts && opts.attempts > 0 ? opts.attempts : 3;
  // Retry transient provider errors (not parse failures) with backoff.
  const p = opts.retry === false ? provider : withRetry(provider, typeof opts.retry === "object" ? opts.retry : {});

  if (provider.capabilities().structuredOutput) {
    const resp = await p.generate({
      ...req,
      responseFormat: { type: ResponseFormatType.JSONSchema, schema: jsonSchema, name },
    });
    return validate<T>(schema, parseJSON(messageText(resp.message)));
  }

  // Prompt-guided fallback: steer with the schema in the system message and
  // leave responseFormat unset (the capability guard would otherwise throw).
  // Omit responseFormat entirely rather than set it to undefined.
  const { responseFormat: _ignored, ...baseReq } = req;
  const guided = withSchemaInstruction(req.messages, jsonSchema);
  let lastErr: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const messages = attempt === 1 ? guided : [...guided, retryNudge(lastErr)];
    const resp = await p.generate({ ...baseReq, messages });
    try {
      return validate<T>(schema, parseJSON(messageText(resp.message)));
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`generateStructured: no valid JSON after ${attempts} attempt(s): ${errText(lastErr)}`);
}

// ── schema + validation ──────────────────────────────────────────────────────

/** True when `schema` looks like a Zod schema (has `parse`/`safeParse`). */
function isZodSchema(schema: ZodType | object): schema is ZodType {
  return typeof (schema as { parse?: unknown }).parse === "function" && typeof (schema as { safeParse?: unknown }).safeParse === "function";
}

/** Derive a JSON Schema from a Zod schema, or pass an existing one through. */
function toJSONSchema(schema: ZodType | object): unknown {
  return isZodSchema(schema) ? z.toJSONSchema(schema) : schema;
}

/**
 * Validate a parsed value against the schema. A Zod schema is enforced (throwing
 * on mismatch); a raw JSON Schema is accepted as-is (parse success only).
 */
function validate<T>(schema: ZodType | object, value: unknown): T {
  if (isZodSchema(schema)) return schema.parse(value) as T;
  return value as T;
}

// ── prompt-guided message shaping ────────────────────────────────────────────

/** Append the instruction + schema to the system message (or add one). */
function withSchemaInstruction(messages: Message[], jsonSchema: unknown): Message[] {
  const instruction = `${STRUCTURED_INSTRUCTION}\n\nJSON Schema:\n${JSON.stringify(jsonSchema)}`;
  const out = [...messages];
  const sysIdx = out.findIndex((m) => m.role === "system");
  if (sysIdx >= 0) {
    out[sysIdx] = systemMessage(`${messageText(out[sysIdx]!)}\n\n${instruction}`);
  } else {
    out.unshift(systemMessage(instruction));
  }
  return out;
}

/** A follow-up user turn re-asking for valid JSON after a failed parse/validate. */
function retryNudge(err: unknown): Message {
  return userMessage(
    `Your previous reply was not valid JSON conforming to the schema (${errText(err)}). ` +
      "Respond again with ONLY one complete, valid JSON object — no prose, no code fences, no trailing commas.",
  );
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

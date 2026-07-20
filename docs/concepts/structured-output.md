# Structured output

When you need a typed object rather than prose — a classification, an extraction, a decision your code branches on — `generateStructured` takes a schema and gives you back a value.

```ts
import { z } from "zod";
import { generateStructured } from "@galdor/core/provider";
import { userMessage } from "@galdor/core/schema";

const Ticket = z.object({
  intent: z.enum(["refund", "technical", "billing", "other"]),
  urgency: z.number().min(1).max(5),
  summary: z.string(),
});

const ticket = await generateStructured(
  provider,
  { model: "claude-sonnet-4-5", messages: [userMessage(email)] },
  Ticket,
  { name: "Ticket" },
);

ticket.intent;   // "refund" | "technical" | "billing" | "other"
ticket.urgency;  // number
```

The return type is inferred from the schema, so `ticket` is fully typed with no cast and no `as`.

## It adapts to the backend

Two strategies, chosen automatically from `provider.capabilities().structuredOutput`:

**Native.** The backend supports schema-constrained decoding, so the schema goes in `responseFormat` and the model is prevented from producing anything else. One call, no retries — a reply that still fails validation throws immediately, because a constrained model that got it wrong won't get it right by being asked twice.

**Prompt-guided.** The backend has no JSON mode, so the schema is appended to the system message with a firm instruction to emit only JSON. Output is parsed and validated, and on failure the model is re-asked with the error attached. This is where `attempts` applies.

You don't choose; you just get the better one when it's available. To exercise the fallback path in tests, hand it a provider whose capabilities report `structuredOutput: false`.

## Zod or raw JSON Schema — and why it matters

Both are accepted:

```ts
await generateStructured(provider, req, Ticket);                    // Zod
await generateStructured(provider, req, { type: "object", ... });   // raw JSON Schema
```

**Only the Zod form is validated.** With a raw JSON Schema, the output is parsed and then *cast* to your type parameter — nothing checks that the shape matches. A model that returns `{ intent: 12345 }` gives you an object typed as `Ticket` whose `intent` is a number, and the failure surfaces somewhere else entirely.

On the prompt-guided path this also means the retry loop can only trigger on a JSON parse failure, never on a schema violation. Use Zod unless you have a schema you genuinely can't express in it.

Zod 4 is required — `z.toJSONSchema` doesn't exist in Zod 3.

## Options

```ts
interface GenerateStructuredOptions {
  name?: string;                 // schema name sent to the provider. Default "response"
  attempts?: number;             // prompt-guided retries. Default 3
  retry?: RetryConfig | false;   // transport retry. On by default
}
```

`attempts` and `retry` are different layers and both are on by default:

- **`retry`** handles *transport* failures — rate limits, 5xx — with backoff. Disable with `retry: false`.
- **`attempts`** handles *the model getting the shape wrong*, by re-asking with the error text. Ignored on the native path.

Worst case they multiply: three transport retries inside three attempts. Bound them explicitly for latency-sensitive paths:

```ts
await generateStructured(provider, req, Ticket, {
  attempts: 1,
  retry: { maxAttempts: 2, initialDelay: 250 },
});
```

Zero and negatives fall back to defaults for both `name` and `attempts` — `attempts: 0` gives you 3, not zero.

## Errors

| Failure | What you get |
|---|---|
| Transport, after retries | The typed `APIError` subclass (`RateLimitError`, etc.) |
| Native path, unparseable | `BadOutputError` with `.raw` |
| Native path, schema violation | `ZodError` from `.parse()` |
| Prompt-guided, all attempts used | A plain `Error`: `generateStructured: no valid JSON after N attempt(s): ...` |

That last one is a plain `Error`, not a `GaldorError`, and the underlying cause is flattened into the message rather than attached as `cause`. Match on the message if you need to distinguish it.

```ts
import { ZodError } from "zod";

try {
  const ticket = await generateStructured(provider, req, Ticket);
} catch (err) {
  if (err instanceof ZodError) {
    // the model answered, but not in the shape you asked for
    log.warn({ issues: err.issues });
  }
}
```

## Designing the schema

The schema is a prompt. The model sees it, so field names and descriptions do real work:

```ts
const Extraction = z.object({
  amount: z.number().describe("total in cents, no currency symbol"),
  date: z.string().describe("ISO 8601, date only"),
  vendor: z.string().describe("company name as printed, not normalised"),
  confidence: z.enum(["high", "low"]).describe("low if any field was inferred"),
});
```

`.describe()` lands in the JSON Schema and is often the difference between getting cents and getting dollars. Keep schemas flat where you can — deeply nested objects fail more often on the prompt-guided path — and prefer `z.enum` to `z.string()` whenever the set is closed, since it moves the constraint into decoding instead of hoping.

## Doing it by hand

`generateStructured` is a convenience. When you want the raw response too — usage, stop reason, the model's prose alongside the JSON — do it yourself:

```ts
import { parseJSON } from "@galdor/core/schema";

const res = await provider.generate({
  ...req,
  responseFormat: { type: "json_schema", schema: z.toJSONSchema(Ticket), name: "Ticket" },
});

const ticket = Ticket.parse(parseJSON(messageText(res.message)));
console.log(res.usage.outputTokens);
```

## Gotchas

- **Raw JSON Schema means no validation.** Zod validates; a plain object is an unchecked cast.
- **`attempts` does nothing on the native path.** Backends with JSON mode get exactly one call.
- **Retry is on unless you pass `false` explicitly.** `undefined` enables the default policy.
- **The retry conversation doesn't accumulate.** Each attempt appends one nudge to the *original* messages; failed replies aren't carried forward, so the model can't see its own earlier mistakes.
- **`z.toJSONSchema` is Zod 4.** On Zod 3 this throws at the first call.

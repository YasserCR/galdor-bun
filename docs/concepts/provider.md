# Provider

Every model call goes through a `Provider`. Your code depends on the interface, never on a vendor SDK, so changing backend is a configuration line rather than a rewrite.

```ts
import type { Provider } from "@galdor/core/provider";

interface Provider {
  name(): string;
  capabilities(): Capabilities;
  generate(req: Request, ctx?: RunContext): Promise<Response>;
  stream(req: Request, ctx?: RunContext): AsyncIterable<Event>;
}
```

Adapters live in their own packages — `@galdor/provider-anthropic`, `@galdor/provider-openai`, `@galdor/provider-google`, `@galdor/provider-bedrock` — so you install only the backends you actually call.

## Making a request

```ts
import { newAnthropic } from "@galdor/provider-anthropic";
import { userMessage, messageText } from "@galdor/core/schema";

const provider = newAnthropic({ apiKey: process.env.ANTHROPIC_API_KEY! });

const res = await provider.generate({
  model: "claude-sonnet-4-5",
  messages: [userMessage("Summarise this in one sentence: ...")],
  maxTokens: 200,
});

console.log(messageText(res.message));
console.log(res.usage.inputTokens, res.usage.outputTokens);
```

`Request` carries `model` and `messages` plus the optional knobs you'd expect: `tools`, `toolChoice`, `temperature`, `topP`, `maxTokens`, `stopSequences`, `responseFormat`, `reasoning`, `metadata` and `providerTools`, tools such as web search that the provider runs itself (see [Provider tools](provider-tools.md)). `Response` comes back with the assistant `message`, a `stopReason`, `usage`, and the `model` that actually served the request — which can differ from what you asked for when a backend aliases versions.

## Streaming is an async iterable

`stream()` returns an `AsyncIterable<Event>`, so it's a `for await` loop and nothing else. No emitter, no callbacks, no subscription to unsubscribe from:

```ts
for await (const ev of provider.stream(req)) {
  if (ev.type === "content_delta") process.stdout.write(ev.contentDelta!);
}
```

Events arrive in lifecycle order:

| Event | Carries |
|---|---|
| `message_start` | The model, and an initial usage estimate |
| `content_delta` | One text fragment in `contentDelta` |
| `tool_call_delta` | A fragment of a tool call; deltas share a stable `id` |
| `message_stop` | Final `stopReason`, `usage`, and the assembled `message` |

Tool calls stream in pieces. Each delta carries the same `id`, `name` on the first one, and a chunk of raw JSON in `argumentsDelta` that you append. A provider that signs its calls sets `signature` on one of the deltas; keep the last non-empty value. If you'd rather not assemble that yourself, `collectStream` drains the whole stream and hands back an ordinary `Response`:

```ts
import { collectStream } from "@galdor/core/provider";

const res = await collectStream(provider.stream(req));
```

It concatenates text, joins tool-call deltas by id in first-seen order, and parses the accumulated arguments — throwing `SyntaxError` if a backend produced JSON that never became valid. When the terminal message holds provider tool parts or cited text, its content is taken as is instead, so the parts keep the provider's order and their citations. Useful when you want streaming's time-to-first-token upstream but a single value in the code you're writing.

## Cancellation

Pass a `RunContext` with an `AbortSignal`. It reaches the underlying HTTP request, so aborting actually stops the work rather than just abandoning the promise:

```ts
const controller = new AbortController();
const timer = setTimeout(() => controller.abort(), 30_000);

try {
  const res = await provider.generate(req, { signal: controller.signal });
} finally {
  clearTimeout(timer);
}
```

## Capabilities

Backends don't support the same feature set, and `capabilities()` tells you which before you send something that will fail:

```ts
const caps = provider.capabilities();
caps.streaming;          // boolean
caps.toolCalling;        // boolean
caps.structuredOutput;   // boolean
caps.promptCaching;      // boolean
caps.visionInput;        // boolean
caps.reasoning;          // boolean
caps.providerTools;      // boolean | undefined: absent means false
caps.maxContextTokens;   // number
```

`validateRequest` checks a request against them and fails locally instead of spending a round trip on a rejection.

## Errors

Failures arrive as typed errors, so you branch on the class rather than pattern-matching a message:

```
Error
└── GaldorError
    └── APIError                 kind, provider, statusCode, retryAfter?
        ├── RateLimitError       kind: "rate_limited"
        ├── AuthError            kind: "auth"
        ├── InvalidRequestError  kind: "invalid_request"
        ├── TransientError       kind: "server"
        ├── ContextLengthError   kind: "context_window"
        └── UnsupportedError     kind: "unsupported"
```

```ts
import { RateLimitError, ContextLengthError } from "@galdor/core/provider";

try {
  await provider.generate(req);
} catch (err) {
  if (err instanceof RateLimitError) {
    await sleep(err.retryAfter ?? 1000);
  } else if (err instanceof ContextLengthError) {
    // trim history and try again — retrying as-is will fail identically
  }
}
```

`retryAfter` is populated from the server's `Retry-After` header when it sends one, and clamped so a hostile or buggy value can't stall you indefinitely.

## Retry is opt-in

**Adapters do not retry on their own.** A provider you construct makes exactly one HTTP call per `generate`. Wrapping is an explicit decision, because the right policy depends on whether you're serving a request or draining a queue:

```ts
import { withDefaultRetry, withRetry } from "@galdor/core/provider";

const resilient = withDefaultRetry(provider);

const custom = withRetry(provider, {
  maxAttempts: 5,
  initialDelay: 500,
  onRetry: (attempt, delayMs, err) => log.warn({ attempt, delayMs, err }),
});
```

The wrapper returns a `Provider`, so it composes and the rest of your code can't tell the difference. Defaults:

| Option | Default | Notes |
|---|---|---|
| `maxAttempts` | `3` | Total tries, **not** extra retries — `1` disables retry entirely |
| `initialDelay` | `1000` ms | Wait before the second attempt |
| `maxDelay` | `30000` ms | Ceiling on any single wait |
| `multiplier` | `2` | Growth factor; `1` gives a fixed interval |
| `jitter` | `0.25` | Randomises each delay into `[0.75×, 1.25×]` |

Only retryable failures are retried — rate limits and transient server errors, not auth or malformed requests. `isRetryable(err)` is exported if you're making that call yourself.

## Gotchas

- **`maxAttempts` counts the first call.** `maxAttempts: 3` means the original plus two retries, and `1` means no retry at all.
- **Turn jitter off with a negative number, not zero.** `0` is indistinguishable from "unset" and falls back to the `0.25` default; pass `-1` for deterministic backoff in tests.
- **`res.model` may not be `req.model`.** Backends resolve aliases to concrete versions. Log the response value, not the request one.
- **`collectStream` throws on malformed tool arguments.** A backend that truncates mid-JSON surfaces as a `SyntaxError` at the end of the stream, not as a partial result.
- **The helpers are opt-in by design.** `withRetry`, `validateRequest`, `stripThinkingBlocks` and friends are exported for you to install; nothing wires them up behind your back.

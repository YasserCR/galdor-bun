# Embedder

`HTTPEmbedder` talks to a self-hosted embedding server so you can run retrieval without sending your corpus to a vendor. It speaks two wire shapes: the OpenAI `/v1/embeddings` envelope, and the flat-array shape used by HuggingFace Text Embeddings Inference.

```ts
import { HTTPEmbedder } from "@galdor/core/embedder";

const embedder = new HTTPEmbedder({
  url: "http://localhost:8080",
  shape: "tei",
});

const vectors = await embedder.embed(["first passage", "second passage"]);
embedder.dimensions();   // learned from the first response
```

`url` is the only required option. It satisfies the `Embedder` interface, so it drops straight into a `Retriever` or a `HybridRetriever`.

## Which shape

| Server | `shape` | Endpoint appended |
|---|---|---|
| TEI, Infinity | `"tei"` | `/embed` |
| vLLM, LocalAI, anything OpenAI-compatible | `"openai"` (default) | `/embeddings` |

The suffix is added for you — pass the base URL. Trailing slashes are stripped, and a URL that already ends in the right path is left alone.

```ts
new HTTPEmbedder({ url: "http://localhost:8080" });          // → /embeddings
new HTTPEmbedder({ url: "http://localhost:8080", shape: "tei" });  // → /embed
```

## Options

```ts
interface HTTPConfig {
  url: string;           // required
  shape?: Shape;         // "openai" | "tei". Default "openai"
  model?: string;        // openai shape only; omitted from the body when empty
  apiKey?: string;       // sent as Authorization: Bearer
  batchSize?: number;    // default 32
  timeoutMs?: number;    // per request. Default 60000
  dim?: number;          // default 0 = detect from the first response
}
```

`batchSize` splits your input across requests and reassembles results **in input order**, so `embed(texts)[i]` always corresponds to `texts[i]` regardless of batching. Tune it to what your server accepts — too large and you'll get a 413, too small and you pay per-request overhead.

Set `dim` explicitly when your server supports variable dimensions; it's sent as `dimensions` on the OpenAI shape. Leave it at 0 and the first response teaches it.

## Errors and retry

```ts
import { EmbedError } from "@galdor/core/embedder";

try {
  await embedder.embed(texts);
} catch (err) {
  if (err instanceof EmbedError) {
    console.error(err.status, err.url, err.body);   // body truncated to 512 chars
  }
}
```

Three attempts total, retrying network failures, timeouts, 5xx and 429. Every other 4xx is terminal — a 401 or a malformed request fails immediately rather than being tried twice.

Backoff is **deterministic**: `100 × 2^(attempt-1) + attempt × 37` milliseconds, with no randomness. Predictable in tests; worth knowing if many clients hit the same server at once, since they won't spread out on their own.

Neither the attempt count nor the backoff is configurable.

## Checking the server is up

```ts
await embedder.ping();   // embeds a single token, throws if unreachable
```

Useful at startup — better to fail fast than to discover the embedding server is down halfway through ingesting a corpus.

## Anything else

`HTTPEmbedder` is a convenience for two common wire formats. For a hosted API or an unusual server, `embedderFunc` from `@galdor/core/memory` is the whole extension point:

```ts
import { embedderFunc } from "@galdor/core/memory";

const embedder = embedderFunc(1536, async (texts, signal) => {
  const res = await fetch("https://api.openai.com/v1/embeddings", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "text-embedding-3-small", input: texts }),
    signal,
  });
  const json = await res.json();
  return json.data.map((d: { embedding: number[] }) => d.embedding);
});
```

Two things — a dimension and a function from strings to vectors — and it composes with everything in [memory](memory.md).

## Gotchas

- **Cancellation isn't an `AbortError`.** An aborted embed rejects with `Error("embedder: context canceled")`, so `err.name === "AbortError"` won't match.
- **Retry and backoff are fixed.** Wrap the call yourself if you need a different policy.
- **`timeoutMs` is per request, not per `embed` call.** A batched call of five requests can take five times as long.
- **`dimensions()` returns 0 until the first response** when `dim` is left unset. Call `ping()` at startup if something downstream needs it early.
- **Changing embedding model invalidates your corpus.** Vectors from different models aren't comparable; re-embed everything.

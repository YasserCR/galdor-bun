# Memory

Two unrelated problems share this name. **Short-term memory** is the conversation you keep sending back to the model, and the question is what to drop when it grows too long. **Long-term memory** is a corpus you search to find the few passages worth putting in a prompt. `@galdor/core/memory` covers both; they don't interact.

## Short-term: the window

A `Window` holds messages and trims them when they exceed a bound:

```ts
import { Window } from "@galdor/core/memory";

const window = new Window({ maxMessages: 20 });

window.append(userMessage("what's the status of order 41?"));
window.append(assistantMessage("Shipped on Tuesday."));

const messages = await window.snapshot();
await provider.generate({ model, messages });
```

Bound it by count, by tokens, or both:

```ts
new Window({ maxMessages: 40, maxTokens: 8_000 });
```

`0` — or omitting the option — means unbounded on that axis. `maxTokens` uses `estimateTokens`, a four-characters-per-token heuristic, not a real tokenizer: it's for staying clear of a context limit, not for billing.

### Summarising instead of dropping

Give the window a `Summarizer` and evicted turns get condensed rather than discarded:

```ts
const window = new Window({
  maxMessages: 20,
  summarizer: {
    summarize: async (messages) => {
      const res = await provider.generate({
        model: "claude-haiku-4-5",
        messages: [...messages, userMessage("Summarise the above in three sentences.")],
      });
      return messageText(res.message);
    },
  },
});
```

The summary is injected as a system message named `summary`. If summarising throws, the failure is **swallowed and the turns are dropped anyway** — the window degrades to plain trimming rather than breaking your run. Log inside your summarizer if you need to know it's happening.

## Long-term: stores and retrieval

The pipeline is chunk → embed → store → retrieve.

```ts
import { newInMemoryStore, Retriever, Recursive, newHashingEmbedder } from "@galdor/core/memory";

const store = newInMemoryStore();
const embedder = newHashingEmbedder(256);

const chunker = new Recursive(800, 100);
const chunks = chunker.chunk({
  id: "handbook",
  source: "handbook.md",
  text: await Bun.file("handbook.md").text(),
  metadata: { team: "support" },
});

// Embeddings are optional — a store can rank lexically instead.
const vectors = await embedder.embed(chunks.map((c) => c.text));
chunks.forEach((c, i) => { c.embedding = vectors[i]; });

await store.add(chunks);

const retriever = new Retriever({ store, embedder, defaultK: 5 });
const hits = await retriever.retrieve({ text: "how do refunds work?" });

for (const { chunk, score } of hits) {
  console.log(score.toFixed(3), chunk.text.slice(0, 80));
}
```

`Retriever` embeds the query text for you when an embedder is configured and the query has no embedding of its own. Without an embedder it passes the query straight through, which is what you want against a lexical store.

### The data types

```ts
interface Document { id: string; source: string; text: string; metadata?: Record<string, string>; createdAt?: Date }
interface Chunk    { id: string; documentId: string; index: number; text: string; embedding?: number[]; metadata?: Record<string, string> }
interface Query    { text?: string; embedding?: number[]; k?: number; filter?: Record<string, string> }
interface Result   { chunk: Chunk; score: number }
```

Chunkers emit chunks with an empty `id` — the store assigns one when you `add` them. `filter` matches against chunk metadata, which is how you get tenant isolation without a store per tenant.

### Chunkers

| Chunker | Splits by |
|---|---|
| `new FixedSize(size, overlap?)` | Raw length. Predictable, indifferent to meaning. |
| `new Recursive(size, overlap?, separators?)` | Paragraph, then line, then sentence, then word. The sane default. |
| `new Sentence(size)` | Sentence boundaries only. |

`Recursive` falls back to `DefaultSeparators` (`["\n\n", "\n", ". ", "? ", "! ", " ", ""]`) when you pass nothing or an empty array. Sizes are measured in **Unicode code points**, so emoji and accented text count as you'd expect rather than by UTF-8 bytes.

Validation happens in `chunk()`, not the constructor: `size` must be positive and `overlap` must be in `[0, size)`. A bad chunker fails when you use it, not when you build it.

### Embedders

`HashingEmbedder` is deterministic, needs no network, and is meaningless semantically — it exists so tests and examples run offline. Use a real one in production:

```ts
import { embedderFunc } from "@galdor/core/memory";

const openaiEmbedder = embedderFunc(1536, async (texts, signal) => {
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

`embedderFunc` is the whole extension point — anything that turns strings into vectors qualifies. For self-hosted servers (TEI, Infinity, vLLM), [`@galdor/core/embedder`](embedder.md) has an HTTP client already written.

### Backends

`InMemoryStore` is for tests and small corpora — it holds everything in a `Map` and dies with the process. The real ones are separate packages implementing the same `Store` interface: `@galdor/memory-sqlite`, `@galdor/memory-pgvector`, `@galdor/memory-qdrant`, `@galdor/memory-s3vectors`, and [`@galdor/memory-okf`](okf.md) for a git-versioned markdown corpus with a link graph and agent tools on top. Swapping one for another is a constructor change.

## Hybrid retrieval

Vector search finds meaning and misses exact strings. Lexical search does the reverse. When identifiers, SQL or product names matter as much as semantics, fuse both instead of choosing:

```ts
import { HybridRetriever } from "@galdor/core/memory";

const hybrid = new HybridRetriever({
  sources: [denseRetriever, bm25Store],
  k: 8,
});

const hits = await hybrid.retrieve({ text: "error GO-2026-5856 in tls handshake" });
```

Fusion is Reciprocal Rank Fusion: each source contributes `1 / (rrfK + rank + 1)` per result and the scores add up. It uses *rank*, not score, so sources with wildly different scoring scales combine without normalisation.

| Option | Default | Notes |
|---|---|---|
| `sources` | — | Required, non-empty. Anything with a `retrieve` method. |
| `k` | `5` | `query.k` wins when set |
| `rrfK` | `60` | Higher flattens the contribution of top ranks |
| `pool` | `max(4 × k, 20)` | How many each source is asked for before fusing |

`HybridRetriever` is a composer, not a `Store` — it has no `add`, `delete` or `close`. Sources are queried **sequentially**, so latency is the sum, not the max.

## Gotchas

- **`ErrUnsupported` is an exported error *value*, not a class.** Compare it by identity — `err === ErrUnsupported`. `instanceof` won't work, and neither will matching on the message.
- **`defaultK: 0` means "let the store decide".** It's the default, and `InMemoryStore` then uses 5. Set it explicitly if you need a specific number.
- **Chunkers don't embed.** `chunk()` gives you text; attaching `embedding` is your step. A store that needs vectors and receives none will rank lexically or return nothing.
- **Summarizer failures are silent.** By design, but it means a broken summarizer looks exactly like a working one from the outside.
- **`estimateTokens` is a heuristic.** Four characters per token is close enough for trimming and wrong enough that you shouldn't bill from it.

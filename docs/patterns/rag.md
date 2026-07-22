# RAG

Retrieval-augmented generation: find the few passages relevant to a question, put them in the prompt, and let the model answer from them instead of from memory. It's the standard fix for "the model doesn't know about our product" and for grounding answers in something you can cite.

The pipeline is **chunk → embed → store → retrieve → answer**. Four of those five steps happen once, offline; only retrieval and answering run per question.

## Ingest

Do this in a script, not in your request path:

```ts
// ingest.ts
import { newInMemoryStore, Recursive, newHashingEmbedder } from "@galdor/core/memory";

const store = newInMemoryStore();
const embedder = newHashingEmbedder(256);
const chunker = new Recursive(800, 100);

for (const path of await Array.fromAsync(new Bun.Glob("docs/**/*.md").scan())) {
  const chunks = chunker.chunk({
    id: path,
    source: path,
    text: await Bun.file(path).text(),
    metadata: { area: path.split("/")[1] ?? "general" },
  });

  const vectors = await embedder.embed(chunks.map((c) => c.text));
  chunks.forEach((c, i) => { c.embedding = vectors[i]; });

  await store.add(chunks);
}
```

Chunk size is the parameter that matters. Too small and a passage loses the context that made it meaningful; too large and you spend tokens on padding around the one sentence that answered the question. 800 characters with 100 of overlap is a reasonable starting point for prose — the overlap keeps a sentence spanning a boundary from being lost by both chunks.

Swap `newInMemoryStore()` for `@galdor/memory-sqlite`, `@galdor/memory-pgvector` or `@galdor/memory-qdrant` when the corpus outgrows a process. The interface is the same, so only this file changes.

## Retrieve and answer

```ts
// ask.ts
import { Retriever } from "@galdor/core/memory";
import { userMessage, systemMessage, messageText } from "@galdor/core/schema";

const retriever = new Retriever({ store, embedder, defaultK: 5 });

async function ask(question: string): Promise<string> {
  const hits = await retriever.retrieve({ text: question });

  const context = hits
    .map((h, i) => `[${i + 1}] (${h.chunk.metadata?.source ?? h.chunk.documentId})\n${h.chunk.text}`)
    .join("\n\n");

  const res = await provider.generate({
    model: "claude-sonnet-4-5",
    messages: [
      systemMessage(
        "Answer using only the passages provided. Cite them as [1], [2]. " +
        "If they don't contain the answer, say so — do not fill the gap from memory.",
      ),
      userMessage(`Passages:\n\n${context}\n\nQuestion: ${question}`),
    ],
  });

  return messageText(res.message);
}
```

That system prompt is doing real work. Without the instruction to refuse, a model handed irrelevant passages will answer anyway from what it already knows — which is the failure mode RAG exists to prevent, now harder to spot because it looks sourced.

## Retrieval as a tool

Fixed retrieval runs one search with the user's exact words. Giving the agent a search tool lets it rephrase, search several times, and decide when it has enough:

```ts
const search = defineTool({
  name: "search_docs",
  description: "search the internal documentation for a phrase",
  input: z.object({
    query: z.string().describe("what to look for; rephrase freely"),
    area: z.string().optional().describe("restrict to one area, e.g. billing"),
  }),
  handler: async ({ query, area }) => {
    const hits = await retriever.retrieve({
      text: query,
      k: 5,
      ...(area ? { filter: { area } } : {}),
    });
    return hits.map((h) => ({ source: h.chunk.metadata?.source, text: h.chunk.text }));
  },
});

const react = newReAct({ provider, model: "claude-sonnet-4-5", tools: new Registry(search) });
const final = await react.invoke(seedState("how do refunds work for annual plans?"));
```

Costs more — several searches instead of one — and answers better on questions whose wording doesn't match the corpus.

## When vectors aren't enough

Vector search finds meaning and misses exact strings. Ask about error code `GO-2026-5856` and a semantic index returns passages *about errors*. Fuse a lexical ranking with the dense one:

```ts
import { HybridRetriever } from "@galdor/core/memory";

const hybrid = new HybridRetriever({ sources: [denseRetriever, bm25Store], k: 8 });
const hits = await hybrid.retrieve({ text: "error GO-2026-5856 during tls handshake" });
```

Reciprocal Rank Fusion combines by *rank*, not score, so two sources with completely different scoring scales merge without normalising anything. Reach for it when identifiers, SQL, filenames or product names appear in questions.

## Knowledge in git

When the corpus is authored rather than scraped — internal docs, a data dictionary, runbooks — [`@galdor/memory-okf`](../concepts/okf.md) retrieves over an Open Knowledge Format bundle: markdown with YAML frontmatter, versioned in git, no vector database required. It's a BM25 `Store` you compose into a hybrid exactly like the one above, and it adds a knowledge layer on top — a link graph with graph-expanded retrieval, progressive-disclosure browsing, and `okf_search` / `okf_browse` tools an agent can call to explore before it answers.

## Multi-tenancy

Don't build a store per customer. Put the tenant in chunk metadata and filter:

```ts
chunks.forEach((c) => { c.metadata = { ...c.metadata, tenant: tenantId }; });
await store.add(chunks);

const hits = await retriever.retrieve({ text: question, filter: { tenant: tenantId } });
```

The filter is applied by the store, so a missing filter is a data leak rather than an empty result. Wrap retrieval in a function that takes the tenant as a required argument and never call the store directly from request handlers.

## Making it testable

Ingestion and retrieval are ordinary code — test them without a model:

```ts
test("finds the refund policy", async () => {
  const hits = await retriever.retrieve({ text: "how long do refunds take?" });
  expect(hits[0]?.chunk.text).toContain("five business days");
});
```

Retrieval quality is the part that actually breaks, and it's testable independently of generation. Do that before reaching for an LLM judge.

## Gotchas

- **Chunkers don't embed.** `chunk()` returns text; attaching `embedding` is your step. Skipping it leaves a store that can only rank lexically.
- **Re-ingesting duplicates.** `add` assigns ids to chunks with an empty `id`; running ingestion twice inserts everything twice. Delete by `documentId` first, or assign stable ids.
- **Changing embedder invalidates the corpus.** Vectors from different models aren't comparable. Swapping embedders means re-embedding everything.
- **`defaultK: 0` defers to the store** (5 for `InMemoryStore`). Set it explicitly when the number matters.
- **More passages isn't better.** Past a handful, extra context dilutes attention and costs tokens. Tune `k` down before tuning it up.

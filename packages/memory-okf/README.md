# @galdor/memory-okf

An [Open Knowledge Format](https://openknowledgeformat.org) (OKF) knowledge
backend for [galdor](https://github.com/YasserCR/galdor-bun): a `memory.Store`
over OKF bundles — knowledge as **Markdown + YAML frontmatter** in a
git-versioned directory tree. One `.md` file is one concept; markdown links
between concepts form a directed graph; the only required frontmatter field is
`type`.

It is a **lexical (BM25)** store: it wraps galdor's SQLite/FTS5 backend rather
than reimplementing a ranker, and layers OKF-aware concerns on top — concept-first
chunking, tag-membership filtering, and a ReAct-callable search tool.

**[Documentation: rag](https://github.com/YasserCR/galdor-bun/blob/main/docs/patterns/rag.md)** · [Quickstart](https://github.com/YasserCR/galdor-bun/blob/main/docs/quickstart.md)

## Install

```bash
bun add @galdor/memory-okf   # or: npm install @galdor/memory-okf
```

## Usage

```ts
import { open, newSearchTool } from "@galdor/memory-okf";

// Load + chunk + index in one call.
const store = await open("./bundle");

const hits = await store.retrieve({ text: "monthly recurring revenue", k: 3 });
for (const h of hits) console.log(h.score, h.chunk.metadata?.concept_id);

await store.close();
```

Give an agent the bundle as a tool:

```ts
import { Registry } from "@galdor/core/tool";
import { run } from "@galdor/core/agent";

const answer = await run(
  { provider, model: "claude-haiku-4-5", tools: new Registry(newSearchTool(store)) },
  "What is MRR and which table models it?",
);
```

## Filtering

Every `query.filter` entry is an exact metadata match pushed down to the store —
except the reserved `FilterTag` key, which is a **tag-membership** post-filter
(OKF tags are a list, but the core `Query.filter` contract does exact matching):

```ts
import { FilterTag, MetaType } from "@galdor/memory-okf";

await store.retrieve({ text: "revenue", filter: { [MetaType]: "Metric" } }); // by concept type
await store.retrieve({ text: "mrr", filter: { [FilterTag]: "billing" } });    // by tag membership
```

## Hybrid retrieval

This backend is the **lexical** half. Fuse it with a dense (vector) source using
`HybridRetriever` from `@galdor/core/memory` — Reciprocal Rank Fusion (k=60)
works on ranks, so no score normalization is needed:

```ts
import { HybridRetriever, Retriever, HashingEmbedder } from "@galdor/core/memory";
import { load, chunkConcepts, newStore } from "@galdor/memory-okf";
import { openSqlite } from "@galdor/memory-sqlite";

const chunks = chunkConcepts(load("./bundle").documents);
const bm25 = await newStore(chunks);

const embedder = new HashingEmbedder(256); // swap for a provider embedder in prod
const vectors = await embedder.embed(chunks.map((c) => c.text));
const vec = openSqlite(":memory:");
await vec.add(chunks.map((c, i) => ({ ...c, embedding: vectors[i] })));

const hybrid = new HybridRetriever({ sources: [bm25, new Retriever({ store: vec, embedder })] });
const hits = await hybrid.retrieve({ text: "how is recurring revenue measured", k: 3 });
```

See `packages/examples/okf-rag.ts` for the runnable version (`--mode bm25|hybrid`).

## Pieces

`open()` is the one-liner. Use the parts when you also need the documents (e.g.
to build a second, vector-backed source):

| Export | What it does |
|---|---|
| `load(root)` | Read a bundle → `{ documents, warnings }` (one Document per non-reserved `.md`) |
| `loadFiles(files)` | Same, over an in-memory `path → contents` map (embedded bundles) |
| `chunkConcepts(docs)` | Concept-first chunks; splits large bodies by top-level `#` headings |
| `newStore(chunks)` | BM25 store from pre-chunked concepts |
| `open(root)` | `load` + `chunkConcepts` + `newStore` |
| `newSearchTool(store)` | ReAct-callable `okf_search` tool (query, type, tag, k) |
| `FilterTag`, `Meta*` | The reserved filter key and metadata key constants |

## Behavior

- **Reserved files** — `index.md` and `log.md` are skipped.
- **Chunking** — one chunk per concept; bodies over 1200 chars split by top-level
  `#` headings. Each chunk's indexed text is prefixed with `title. description
  tags: …` so BM25 matches those fields.
- **Links** — markdown links resolve to concept ids (bundle-absolute `/x.md` and
  relative `../x.md`); resolved ids land in the `outlinks` metadata, broken ones
  become warnings.
- **Permissive** — only `type` is required; unknown fields, unknown types and
  broken links are tolerated, not rejected. Warnings are returned, never thrown.
- **Tokenization** — inherits FTS5's `unicode61`: `customer_id` matches via its
  parts (`customer`, `id`) rather than as one compound token.

## License

Apache-2.0

# @galdor/memory-okf

An [Open Knowledge Format](https://openknowledgeformat.org) (OKF) knowledge
backend for [galdor](https://github.com/YasserCR/galdor-bun): a `memory.Store`
over OKF bundles — knowledge as **Markdown + YAML frontmatter** in a
git-versioned directory tree. A `.md` file whose frontmatter has a `type` is a
concept; links and path fields between concepts form a directed graph.

It implements **OKF v0.3**: a lexical (BM25) store over galdor's native
code-aware index — `customer_id` is findable whole *and* by its parts — plus
the knowledge layer on top: typed concepts with provenance (`generated`,
`verified`, `sources`), trust tiers, lifecycle (`status`, `superseded_by`,
`stale_after`), attested computations, the link graph (with graph-expanded
retrieval), per-directory `index.md` progressive disclosure, `log.md` change
history, footnote citations, conformance validation with the reference
validator's codes, and bundle *writing* that keeps untouched frontmatter byte
for byte — with `okf_search`, `okf_browse` and `okf_read` tools for agents.

**[Documentation: OKF](https://github.com/YasserCR/galdor-bun/blob/main/docs/concepts/okf.md)** · [RAG](https://github.com/YasserCR/galdor-bun/blob/main/docs/patterns/rag.md) · [Quickstart](https://github.com/YasserCR/galdor-bun/blob/main/docs/quickstart.md)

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

Give an agent the bundle as tools — search to find a concept, read to open it:

```ts
import { Registry } from "@galdor/core/tool";
import { run } from "@galdor/core/agent";
import { loadBundle, newReadTool } from "@galdor/memory-okf";

const bundle = loadBundle("./bundle");
const answer = await run(
  { provider, model: "claude-haiku-4-5", tools: new Registry(newSearchTool(store), newReadTool(bundle)) },
  "What is MRR and which table models it?",
);
```

## Filtering

Every `query.filter` entry is an exact metadata match pushed down to the store —
except the reserved keys, which are post-filters the core key/value contract
can't express: `FilterTag` (tag membership — OKF tags are a list),
`FilterSince` / `FilterUntil` (bounds on the generation time, compared as
instants), `FilterCurrent` (draft and stable only), `FilterMinTrust` (a minimum
trust tier) and `FilterFresh` (drop concepts past `stale_after`):

```ts
import { FilterCurrent, FilterMinTrust, FilterSince, FilterTag, MetaSection, MetaType } from "@galdor/memory-okf";

await store.retrieve({ text: "revenue", filter: { [MetaType]: "Metric" } });      // by concept type
await store.retrieve({ text: "mrr", filter: { [FilterTag]: "billing" } });        // by tag membership
await store.retrieve({ text: "mrr", filter: { [FilterSince]: "2026-06-01" } });   // by generation time
await store.retrieve({ text: "mrr", filter: { [FilterCurrent]: "true", [FilterMinTrust]: "human-reviewed" } });
await store.retrieve({ text: "columns", filter: { [MetaSection]: "schema" } });   // by body section
```

## The whole bundle

`load` reads only the concepts; `loadBundle` returns everything the spec
layers on top — and it writes and validates too:

```ts
import { GraphExpander, hasErrors, loadBundle, newBrowseTool, writeBundle } from "@galdor/memory-okf";

const bundle = loadBundle("./bundle");
bundle.version;                          // okf_version from the root index.md
const c = bundle.lookup("metrics/mrr");  // a typed Concept
c?.trust();                              // "unverified" | "machine-confirmed" | "human-reviewed"
c?.stale();                              // { stale, malformed } against stale_after
bundle.outlinks("metrics/mrr");          // the link graph, navigable
bundle.indexFor("tables");               // real index.md, or synthesized on the fly
bundle.logs.get("");                     // date-grouped change history
bundle.citations("metrics/mrr");         // footnotes joined to sources
bundle.computation("computations/mrr");  // an attested computation's code
if (hasErrors(bundle.validate())) throw new Error("bundle not conformant"); // CI gate
writeBundle("./out", bundle);            // producer side: render it back to disk

const expander = new GraphExpander({ inner: store, bundle }); // hits + their linked concepts
const browse = newBrowseTool(bundle);    // okf_browse: explore before searching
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
| `load(root)` / `loadFiles(files)` | Read a bundle's concepts → `{ documents, warnings }` |
| `loadBundle(root)` / `loadBundleFiles(files)` | The whole bundle: graph, indexes, logs, version, citations, validate |
| `chunkConcepts(docs)` | Concept-first chunks; splits large bodies by top-level `#` headings |
| `newStore(chunks)` / `open(root)` | Native BM25 store from chunks / from a directory |
| `newSearchTool(store)` | `okf_search` tool (query, type, tag, since, until, section, current_only, min_trust, fresh_only, k) |
| `newBrowseTool(bundle)` | `okf_browse` tool (directory → index, subdirs, concepts) |
| `newReadTool(bundle)` | `okf_read` tool (concept id → body, lifecycle, trust, links; 64 KiB cap) |
| `GraphExpander` | Store decorator that appends a hit's graph neighbors, score-decayed |
| `marshalConcept(c)` / `writeBundle(root, bundle)` | Producer side: render concepts / whole bundles back to disk |
| `hasErrors(bundle.validate())` | Conformance gate (errors block, warnings and info inform) |
| `Filter*`, `Meta*` | The reserved filter keys and metadata key constants |

## Behavior

- **Reserved files** — `index.md` and `log.md` are never concepts; `loadBundle`
  parses them into the navigation layer (`indexes`, `logs`, `version`). A
  Markdown file without frontmatter or `type` is skipped; other files are assets.
- **Chunking** — one chunk per concept; bodies over 1200 bytes split by top-level
  `#` headings. Each chunk's indexed text is prefixed with `title. description
  tags: … resource: …` so BM25 matches those fields; chunks from conventional
  `# Schema` / `# Examples` / `# Computation` sections carry `section` metadata.
- **Links** — markdown links and path fields resolve to concept ids
  (bundle-absolute `/x.md` and relative `../x.md`); resolved ids land in the
  `outlinks` metadata (the graph's edges), broken ones become warnings.
- **Permissive** — only `type` is required; unknown fields, unknown types,
  odd value shapes and broken links are tolerated, not rejected. Extension keys
  are kept at every level, and `marshalConcept` rewrites only the frontmatter
  keys whose values changed. `bundle.validate()` is the strict counterpart when
  you need conformance.
- **Tokenization** — galdor's code-aware tokenizer keeps compound identifiers
  whole *and* by parts: `customer_id` matches `customer_id`, `customer` or `id`,
  and the literal carrier outranks coincidental mentions.

## License

Apache-2.0

# OKF

`@galdor/memory-okf` is a `Store` over **Open Knowledge Format** bundles: knowledge kept as Markdown files with YAML frontmatter, organized in a git-versioned directory tree. One `.md` file is one concept, links between concepts form a directed graph, and the only frontmatter field the format requires is `type`. It's a lexical (BM25) retrieval backend with a knowledge layer on top — a link graph, progressive-disclosure indexes, change logs, citations, and read/write/validate tooling — so an agent can both search a bundle and navigate it.

```bash
bun add @galdor/memory-okf
```

## The one-liner

`open` reads a bundle from a directory and resolves to a ready store:

```ts
import { open, MetaConceptID } from "@galdor/memory-okf";

const store = await open("./knowledge");
try {
  const hits = await store.retrieve({ text: "how is MRR defined?", k: 5 });
  for (const h of hits) {
    console.log(h.chunk.metadata?.[MetaConceptID], h.score);
  }
} finally {
  await store.close();
}
```

`open` is `load` + `chunkConcepts` + `newStore`. Reach for the pieces when you want the documents too — for instance to build a second, vector-backed source and fuse the two:

```ts
import { load, newStore, chunkConcepts } from "@galdor/memory-okf";

const { documents, warnings } = load("./knowledge");
// ... embed documents into a vector store ...
const store = await newStore(chunkConcepts(documents));
```

`load` throws only when the bundle root can't be read. Content problems — a missing `type`, a broken link, a malformed reserved file — come back in `warnings`, never as a throw. The format is permissive by design, so the loader is too; see [Validating](#validating) for the strict counterpart.

## Retrieval

`OkfStore` implements `Store`, so it drops into anything that takes one — a `Retriever`, a `HybridRetriever`, an agent tool.

```ts
class OkfStore implements Store {
  add(chunks: Chunk[], signal?: AbortSignal): Promise<void>;
  retrieve(query: Query, signal?: AbortSignal): Promise<Result[]>;
  delete(documentId: string, signal?: AbortSignal): Promise<void>;
  close(): Promise<void>;
  len(): number;
}
```

Chunking is concept-first: `chunkConcepts` emits one chunk per concept, splitting on top-level headings only when the body is large, and prefixes each chunk's indexed text with the concept's title, description, tags and resource — so a query matches on what a concept *is*, not only on where a phrase happens to fall.

The BM25 index uses galdor's code-aware tokenizer, which keeps a compound identifier **and** emits its parts: `customer_id` is indexed as `customer_id`, `customer` and `id`. A query for the whole identifier, or for either part, matches — and the concept carrying the literal identifier outranks one that merely mentions the parts.

### Query filters

Beyond `text` and `k`, the store reads three reserved `filter` keys that the plain key/value contract can't express, and applies them as post-filters:

| Key | Constant | Effect |
|---|---|---|
| `tag` | `FilterTag` | Keep concepts carrying this tag (OKF tags are a list, not a scalar) |
| `since` | `FilterSince` | Keep concepts whose `timestamp` is `>=` this ISO-8601 value |
| `until` | `FilterUntil` | Keep concepts whose `timestamp` is `<=` this ISO-8601 value |

```ts
import { FilterTag, FilterSince } from "@galdor/memory-okf";

const hits = await store.retrieve({
  text: "revenue",
  filter: { [FilterTag]: "finance", [FilterSince]: "2026-01-01" },
});
```

Every other `filter` entry — including `MetaSection`, to keep only chunks from a `schema`, `examples` or `citations` body section — is a real metadata key pushed down to the index as an exact match. A concept with no `timestamp` is dropped whenever `since` or `until` is set.

### Hybrid retrieval

OKF is lexical only. When exact terms and meaning both matter, fuse it with a dense source under `HybridRetriever` from [`@galdor/core/memory`](memory.md) — Reciprocal Rank Fusion needs no score calibration between the two:

```ts
import { HybridRetriever } from "@galdor/core/memory";

const hybrid = new HybridRetriever({
  sources: [okfStore, new Retriever({ store: vecStore, embedder })],
  k: 8,
});
```

## Tools for agents

Two ReAct-callable tools sit on the bundle — search versus browse.

```ts
import { newSearchTool, newBrowseTool } from "@galdor/memory-okf";
import { Registry } from "@galdor/core/tool";

const registry = new Registry(newSearchTool(store), newBrowseTool(bundle));
```

`okf_search` finds concepts by text, narrowing by `type`, `tag`, `since`/`until` or `section`. Its input is a Zod schema, so an agent sees a typed contract:

```ts
z.object({
  query:   z.string(),
  type:    z.string().optional(),
  tag:     z.string().optional(),
  since:   z.string().optional(),
  until:   z.string().optional(),
  section: z.string().optional(), // "schema" | "examples" | "citations"
  k:       z.number().int().positive().optional(),
})
```

Pass an `OkfStore` so the tag/timestamp filters are honored; any `Store` also works, minus the OKF-specific filters. Each hit carries `{ concept_id, title, type, score, snippet }`.

`okf_browse` is the complement: given a directory (empty for the root) it returns the directory's index, its subdirectories, and the concepts directly inside it — so an agent can explore what a bundle holds before searching it.

## The link graph

OKF cross-links are directed edges. `loadBundle` returns a `Bundle` that turns them into a navigable graph, derived lazily on first use:

```ts
import { loadBundle } from "@galdor/memory-okf";

const bundle = loadBundle("./knowledge");

bundle.outlinks("metrics/mrr");        // concepts mrr links to
bundle.inlinks("metrics/mrr");         // concepts that link to mrr
bundle.neighborhood("metrics/mrr", 2); // everything reachable within 2 forward hops
```

`GraphExpander` turns that graph into retrieval-time expansion: it wraps a `Store` and, after each `retrieve`, appends the graph neighbors of the top hits — so "give me this concept and the ones it links to" needs no manual walking.

```ts
import { GraphExpander } from "@galdor/memory-okf";

const expander = new GraphExpander({
  inner:  store,
  bundle,
  depth:  1,   // hops to expand; defaults to 1
  decay:  0.5, // score multiplier per hop; defaults to 0.5
});
const hits = await expander.retrieve({ text: "MRR" });
```

`GraphExpander` is itself a `Store` (`add`/`delete`/`close` delegate to `inner`), so it composes. It leaves the wrapped ranking untouched: base hits come first in their original order, then the neighbors, each scored `seedScore × decay ** hops` and never allowed to outrank or duplicate a real hit. Set `includeInlinks: true` to expand along reverse edges too.

## Navigating the bundle

A concept id like `references/metrics/mrr` encodes a place in a tree. `Bundle` exposes it:

```ts
bundle.children("references/metrics"); // concept ids directly in that dir, sorted
bundle.dirs("references");             // immediate subdirectories, sorted
bundle.parent("references/metrics/mrr");
bundle.concept("metrics/mrr");         // Document | undefined
```

`concept` returns `undefined` for an id that isn't in the bundle — narrow it before use rather than assuming a hit.

### Progressive disclosure

The OKF spec lets each directory carry an `index.md` — a short "what's here" an agent reads before opening any concept. `indexFor` returns a directory's real index, or synthesizes one on the fly when none exists:

```ts
const idx = bundle.indexFor("references/metrics");
if (idx.synthesized) {
  // no index.md on disk; this was generated from the directory's children
}
console.log(idx.title, idx.body);
```

An `Index` carries `dir`, `title`, `description`, `version` (only the root index declares `okf_version`), `body`, and `synthesized`. `bundle.indexes` is a `ReadonlyMap` of every parsed on-disk index; `bundle.logs` maps each directory to its parsed `log.md` change history as date-grouped `LogEntry` rows.

## Citations

A concept sourcing external claims lists them under a `# Citations` heading, numbered `[1] [text](url)`. The parser gives you the structured view:

```ts
for (const c of bundle.citations("metrics/mrr")) {
  console.log(`[${c.number}] ${c.title} -> ${c.target}`);
}
```

`parseCitations(body: string): Citation[]` does the same against a raw concept body.

## Writing

The package writes OKF as well as reads it, so a producer can generate a bundle programmatically. `marshal` renders one concept back to Markdown + frontmatter; `writeBundle` writes a whole `Bundle` — concepts plus each directory's `index.md` and `log.md` — to disk:

```ts
import { marshal, writeBundle } from "@galdor/memory-okf";

const text = marshal(doc);         // string: frontmatter + body
writeBundle("./out", bundle);
```

Round-tripping is faithful for the standard fields (`type`, `title`, `description`, `tags`, `resource`, `timestamp`) and for producer-defined extension keys, which are carried under the `fm.` metadata prefix and written back — so loading and re-marshaling a bundle preserves unknown fields rather than dropping them.

## Validating

The loader never rejects a bundle; `validate` is the strict check a producer or CI runs before publishing one:

```ts
import { hasErrors } from "@galdor/memory-okf";

const problems = bundle.validate();
for (const p of problems) {
  console.log(`${p.severity} ${p.where}: ${p.message}`);
}
if (hasErrors(problems)) {
  process.exit(1); // gate the publish
}
```

Each `Problem` has a `where` (concept id or reserved path), a `severity` — `"error" | "warning"` — and a `message`. An error marks a hard requirement: a concept with no frontmatter block or no `type`, frontmatter in a non-root `index.md`, a non-ISO date heading in a `log.md`. A warning marks a recommendation: a missing `description` or `timestamp`, a malformed timestamp, a broken cross-link, or a missing/unsupported `okf_version`. `hasErrors` is the gate — warnings inform, errors block.

## Metadata keys

Frontmatter and derived fields are surfaced on each document's `metadata` under exported constants, so you match on a symbol rather than a string literal:

```ts
MetaType       // "type"        (the only required field)
MetaTitle      // "title"
MetaDesc       // "description"
MetaTags       // "tags"        (comma-joined)
MetaResource   // "resource"
MetaTimestamp  // "timestamp"   (ISO-8601)
MetaConceptID  // "concept_id"  (the file's path within the bundle)
MetaOutlinks   // "outlinks"    (comma-joined concept ids)
MetaSection    // "section"     (filter: which body section a chunk came from)
MetaExtraPrefix // "fm."        (prefix for producer-defined frontmatter keys)
```

## Gotchas

- **`load` reads concepts; `loadBundle` reads everything else.** The graph, indexes, logs, citations and validation all hang off `Bundle`, so a graph-aware or navigable setup needs `loadBundle`, not `open`/`load`.
- **`open` and `newStore` are async; `load` and `loadBundle` are not.** `open` builds the BM25 index, which is async work; reading and parsing the files is synchronous. Don't `await` `load`.
- **`GraphExpander` takes an options object.** `new GraphExpander({ inner, bundle })`. A `depth` or `decay` of 0 means the default (1 hop, 0.5), not "off".
- **`concept(id)` can be `undefined`.** It's `Document | undefined`, and `noUncheckedIndexedAccess` won't let you skip the check.
- **The tag filter needs an `OkfStore`.** Handed a bare `Store`, `newSearchTool` still works but `tag`/`since`/`until` are silently inert, since only the OKF store applies them.
- **Warnings are not errors.** A bundle with broken links or a missing `okf_version` loads and retrieves fine. Run `validate` when you need conformance, and read `bundle.warnings` after loading to surface load-time issues.
- **Reserved files never retrieve.** `index.md` and `log.md` are navigation, not concepts; they're excluded from the search index.

## See also

- [Memory](memory.md) — the `Store`, `Retriever` and `HybridRetriever` this satisfies and composes with.
- [Tool](tool.md) — the `Registry` the `okf_search` and `okf_browse` tools plug into.
- [RAG](../patterns/rag.md) — where OKF fits among the retrieval options.

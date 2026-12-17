# OKF

`@galdor/memory-okf` reads, searches, writes and validates **Open Knowledge Format** v0.3 bundles: knowledge kept as Markdown files with YAML frontmatter, organized in a git-versioned directory tree. A concept is a `.md` file whose frontmatter has a `type`; links and path fields between concepts form a directed graph. On top of BM25 retrieval the package gives you the rest of the format: provenance, trust tiers, lifecycle and staleness, attested computations, progressive-disclosure indexes, change logs, and a writer that keeps your diffs small.

```bash
bun add @galdor/memory-okf
```

## The one-liner

`open` reads a bundle from a directory and resolves to a ready store:

```ts
import { MetaConceptID, MetaTrust, open } from "@galdor/memory-okf";

const store = await open("./knowledge");
try {
  const hits = await store.retrieve({ text: "how is MRR defined?", k: 5 });
  for (const h of hits) {
    console.log(h.chunk.metadata?.[MetaConceptID], h.chunk.metadata?.[MetaTrust], h.score);
  }
} finally {
  await store.close();
}
```

`open` is `load` + `chunkConcepts` + `newStore`. Reach for the pieces when you want the documents too — for instance to build a second, vector-backed source and fuse the two:

```ts
import { chunkConcepts, load, newStore } from "@galdor/memory-okf";

const { documents, warnings } = load("./knowledge"); // Document[], string[]
// ... embed documents into a vector store ...
const store = await newStore(chunkConcepts(documents));
```

`load` never throws on content. A Markdown file that is not a concept, a malformed field or a broken link comes back in `warnings`; only an unreadable bundle root throws. See [Validating](#validating) for the strict counterpart.

## What counts as a concept

The loader follows the format's discovery rules:

- A `.md` file whose frontmatter has a non-empty `type` is a concept. Its id is its path without `.md`, for example `tables/orders`.
- A `.md` file with no frontmatter or no `type` (a `README.md`, an `AGENTS.md`) is skipped and listed in `bundle.skipped`, with a warning.
- `index.md` and `log.md` are never concepts, whatever they contain.
- Any other file is an asset (`bundle.assets`): a link or path field may point to it.
- Files and directories whose names start with `.` are not part of the bundle.
- `load` and `loadBundle` do not follow symbolic links out of the bundle root.

Frontmatter is parsed as YAML. A block that does not parse, or that repeats a key, makes the file a non-concept.

`loadFiles` and `loadBundleFiles` take a `Record<string, string>` of bundle-relative paths to file contents instead of a directory, for bundles that do not live on disk.

## The Concept type

`loadBundle` returns typed concepts. Every frontmatter key the format defines has a field; keys it does not define are kept in `extensions`, at every level:

```ts
import { loadBundle } from "@galdor/memory-okf";

const bundle = loadBundle("./knowledge");
const c = bundle.lookup("metrics/revenue"); // Concept | undefined
if (c) {
  c.type; c.title; c.description; c.resource; c.tags;
  c.sources;     // Source[]: id, resource, title, author, usageCount, lastModified, usageWindow
  c.usageWindow; // Window | undefined: from, to
  c.generated;   // Generated | undefined: by, at
  c.verified;    // Verification[]: by, at
  c.status; c.supersededBy; c.staleAfter;
  c.runtime; c.parameters; c.computation; c.executor; c.attester; // Attested Computation
  c.extensions;  // Record<string, unknown>, e.g. "x-acme-owner"
  c.body;        // the Markdown after the frontmatter, verbatim
}
```

String fields hold the value as written; an empty string means the key is absent, and optional object fields are `undefined` when absent. Timestamps keep their source form — parse them with `parseTimestamp`, which accepts an RFC 3339 date-time with an offset or a `YYYY-MM-DD` date (meaning 00:00 UTC), quoted or native YAML, and returns a `Date` or `undefined`.

Values with an unexpected shape never fail a load:

- `null`, `""` and `[]` are absent.
- One item where a list is expected is a list of one, so `verified: { by: …, at: … }` works.
- A scalar `tags: finance, revenue` is the single tag `finance, revenue`; it is never split at commas.
- A `sources`, `verified` or `parameters` entry missing its required key is dropped, with a warning.

### Trust, lifecycle and freshness

```ts
c.trust();           // TrustUnverified | TrustMachineConfirmed | TrustHumanReviewed
c.effectiveStatus(); // "stable" when status is absent, otherwise the value as written
c.current();         // true for draft and stable; false for deprecated and unknown values
const { stale, malformed } = c.stale(new Date());
c.generatedAt();     // generated.at, or a legacy timestamp key
```

`trust` counts only **current** verification events: those whose `at` is at or after `generated.at`. A human review that predates the last rewrite does not make a concept human-reviewed. Only a `human:` actor earns `TrustHumanReviewed`; `team:`, `process:` and agent actors give `TrustMachineConfirmed`. `trustAtLeast(tier, min)` compares tiers.

`stale` reports `true` once `now` reaches `stale_after`. A `stale_after` that does not parse reads as stale, with `malformed` set — it is never treated as fresh.

For a deprecated concept, `c.supersededBy` holds the replacement's path as written; the document metadata (`MetaSupersededBy`) already holds it resolved to a concept id.

### Citations

A concept attributes claims with footnotes whose label is a `sources[].id`:

```markdown
The table is sharded daily.[^ga4-schema]

[^ga4-schema]: GA4 BigQuery Export schema
```

`citations` joins each footnote to its source:

```ts
for (const cite of bundle.citations("tables/events")) {
  if (!cite.source) {
    console.log(cite.label, "names no source");
    continue;
  }
  console.log(cite.label, "->", cite.source.resource);
}
```

A concept with no sources and no footnotes falls back to a legacy `# Citations` body list (`[1] [title](url)`), returned with `number`, `title` and `target` set. `parseLegacyCitations` parses such a list from a raw body.

### Attested computations

A concept with `type: Attested Computation` carries a sanctioned way to compute a value: a `runtime`, typed `parameters`, an `executor` and an `attester`. `computation` locates the computation itself — the file named by the `computation` field, or else the first fenced code block of the body's `Computation` section:

```ts
const src = bundle.computation("computations/revenue");
// src.path: the file ("" when inline); src.info: the fence's language; src.code: the text

if (bundle.attestable("computations/revenue")) {
  // runtime, attester and computation are all present
}
```

`attestable` is a precondition, not a verdict: show a value as attested only after you run the attester on the executor's receipt and it passes. Without a `runtime` or an `attester`, or when the computation is missing, a concept is never attestable.

## Retrieval

`OkfStore` implements `Store`, so it drops into anything that takes one — a `Retriever`, a `HybridRetriever`, an agent tool.

```ts
class OkfStore implements Store {
  now?: () => Date; // the clock FilterFresh uses; defaults to the current time
  add(chunks: Chunk[], signal?: AbortSignal): Promise<void>;
  retrieve(query: Query, signal?: AbortSignal): Promise<Result[]>;
  delete(documentId: string, signal?: AbortSignal): Promise<void>;
  close(): Promise<void>;
  len(): number;
}

function newStore(chunks: Chunk[]): Promise<OkfStore>;
function open(root: string): Promise<OkfStore>;
```

Chunking is concept-first: `chunkConcepts` emits one chunk per concept, splitting on top-level headings only when the body is large, and prefixes each chunk's indexed text with the concept's title, description, tags and resource — so a query matches on what a concept *is*, not only on where a phrase happens to fall. Headings inside code fences do not split a concept.

The BM25 index uses galdor's code-aware tokenizer, which keeps a compound identifier **and** emits its parts: `customer_id` is indexed as `customer_id`, `customer` and `id`. A query for the whole identifier, or for either part, matches — and the concept carrying the literal identifier outranks one that merely mentions the parts.

### Query filters

Beyond `text` and `k`, the OKF store reads reserved `filter` keys that the plain key/value contract can't express, and applies them as post-filters:

| Key | Constant | Effect |
|---|---|---|
| `tag` | `FilterTag` | Keep concepts carrying this tag (case-insensitive) |
| `since` | `FilterSince` | Keep concepts generated at or after this timestamp |
| `until` | `FilterUntil` | Keep concepts generated at or before this timestamp |
| `current` | `FilterCurrent` | `"true"`: keep draft and stable concepts |
| `min_trust` | `FilterMinTrust` | Keep concepts at or above a tier: `"machine-confirmed"` or `"human-reviewed"` |
| `fresh` | `FilterFresh` | `"true"`: drop concepts past their `stale_after` |

```ts
import { FilterCurrent, FilterMinTrust, FilterSince, FilterTag, TrustHumanReviewed } from "@galdor/memory-okf";

const hits = await store.retrieve({
  text: "revenue",
  filter: {
    [FilterTag]: "finance",
    [FilterSince]: "2026-01-01",
    [FilterCurrent]: "true",
    [FilterMinTrust]: TrustHumanReviewed,
  },
});
```

`since` and `until` compare instants, using `generated.at` (or a legacy `timestamp`); a concept with no generation time is dropped whenever either bound is set. A bound that is not a timestamp, or a `min_trust` that is not a tier, makes `retrieve` reject with an error.

Every other `filter` entry is a metadata key pushed down to the index as an exact match — for example `[MetaStatus]: "deprecated"`, `[MetaTrust]: "unverified"`, or `[MetaSection]: "computation"` to keep only chunks from a `schema`, `examples` or `computation` body section.

### Hybrid retrieval

OKF is lexical only. When exact terms and meaning both matter, fuse it with a dense source under `HybridRetriever` from [`@galdor/core/memory`](memory.md) — Reciprocal Rank Fusion needs no score calibration between the two:

```ts
import { HybridRetriever, Retriever } from "@galdor/core/memory";

const hybrid = new HybridRetriever({
  sources: [okfStore, new Retriever({ store: vecStore, embedder })],
  k: 8,
});
```

The runnable end-to-end version is `packages/examples/okf-rag.ts`.

## Tools for agents

Three ReAct-callable tools sit on the bundle: search, browse and read.

```ts
import { Registry } from "@galdor/core/tool";
import { newBrowseTool, newReadTool, newSearchTool } from "@galdor/memory-okf";

const registry = new Registry(
  newSearchTool(store),  // "okf_search"
  newBrowseTool(bundle), // "okf_browse"
  newReadTool(bundle),   // "okf_read"
);
```

`okf_search` finds concepts by text. Its input is a Zod schema, so an agent sees a typed contract:

```ts
z.object({
  query: z.string(),                // required
  type: z.string().optional(),
  tag: z.string().optional(),
  since: z.string().optional(),     // generation time, inclusive
  until: z.string().optional(),
  section: z.string().optional(),   // "schema" | "examples" | "computation"
  current_only: z.boolean().optional(),
  min_trust: z.string().optional(),
  fresh_only: z.boolean().optional(),
  k: z.number().optional(),         // an integer
})
```

Each `SearchHit` carries `concept_id`, `title`, `type`, `score` and a `snippet`, plus `status`, `trust`, `stale_after` and `superseded_by`, so the agent can weigh what it reads and follow a deprecated concept to its replacement. Pass an `OkfStore` so the OKF-specific filters are honored; any `Store` also works, minus those filters.

`okf_browse` is the complement: given a directory (empty for the root) it returns the directory's index, its subdirectories, and the concepts directly inside it with their type, description and status — so an agent can explore what a bundle holds before searching it.

`okf_read` reads one concept in full, given its id (`{ "id": "tables/orders" }`). It returns the body, the type, title and description, the status, trust tier, `stale_after` and replacement, and the concepts it links to (`links`) and is linked from (`linked_from`). A search hit carries only a one-line snippet, so an agent searches or browses to find a concept, then reads it. A trailing `.md` or a leading `/` in the id is accepted. A body over 64 KiB is cut, and `truncated` is set.

## The bundle graph

A `Bundle` holds a directed graph with two kinds of edges: a Markdown link from a concept to a concept, and a path field (`resource`, `sources[].resource`, `computation`, `executor.resource`, `attester.resource`, `superseded_by`) that resolves to a concept. Both relative paths and paths starting with `/` (from the bundle root) resolve; URLs and paths that leave the bundle are external. Reference-style links count; image embeds and `[[wikilinks]]` do not.

```ts
bundle.outlinks("metrics/mrr");        // concepts mrr points to
bundle.inlinks("metrics/mrr");         // concepts that point to mrr
bundle.neighborhood("metrics/mrr", 2); // everything reachable within 2 forward hops
c.links();                             // the same edges, from the concept
```

`GraphExpander` turns that graph into retrieval-time expansion: it wraps a `Store` and, after each `retrieve`, appends the graph neighbors of the top hits — so "give me this concept and the ones it links to" needs no manual walking.

```ts
import { GraphExpander } from "@galdor/memory-okf";

const expander = new GraphExpander({
  inner: store,
  bundle,
  depth: 1,   // hops to expand; defaults to 1
  decay: 0.5, // score multiplier per hop; defaults to 0.5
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
bundle.all;                            // every concept, in path order
bundle.lookup("metrics/mrr");          // Concept | undefined
bundle.documents();                    // every concept as a Document
```

### Indexes and bundle metadata

Each directory may carry an `index.md` — a short "what's here" an agent reads before opening any concept. `indexFor` returns a directory's real index, or synthesizes one when none exists:

```ts
const idx = bundle.indexFor("references/metrics");
if (idx.synthesized) {
  // no index.md on disk; this was generated from the directory's children
}
console.log(idx.title, idx.body);
```

The bundle-root `index.md` may carry the bundle's metadata in frontmatter: `okf_version`, `title`, `description`, `license` and extension keys. `bundle.indexes.get("")` exposes them as `version`, `title`, `description`, `license` and `extensions`, and `bundle.version` repeats the declared version. `bundle.logs` holds each directory's `log.md` change history as date-grouped `LogEntry` rows.

### Versions

A bundle that declares a newer or unknown `okf_version` still loads, with a warning. A bundle that declares `0.2` or earlier, or no version, gets the compatibility rules for older bundles: a path field like `tables/orders.md` that does not resolve from its own directory is tried from the bundle root. A `timestamp` key stands in for `generated.at`, and a `# Citations` list for footnoted sources, whenever the newer field is absent.

## Writing

The package writes OKF as well as reads it. `marshalConcept` renders one concept as Markdown with frontmatter; `writeBundle` writes a whole `Bundle` — concepts plus each directory's `index.md` and `log.md`:

```ts
import { marshalConcept, StatusDeprecated, writeBundle } from "@galdor/memory-okf";

const c = bundle.lookup("metrics/mrr")!;
c.status = StatusDeprecated;
c.supersededBy = "/metrics/mrr_v2.md";
c.verified = [...c.verified, { by: "human:ana", at: "2026-12-13T10:00:00Z" }];

const text = marshalConcept(c); // string: frontmatter + body
writeBundle("./knowledge", bundle);
```

For a concept read from a file, `marshalConcept` keeps the frontmatter text as written and rewrites only the keys whose values changed: comments, spacing, quoting and key order of everything else stay, and an untouched concept comes back byte for byte. Keys you add are appended at the end; extension keys are kept at every level, and deleting one from `extensions` removes it. A copy made with `new Concept({ ...c })` keeps the file's frontmatter too. A concept built in code gets a fresh block in a fixed key order:

```ts
import { Concept, marshalConcept } from "@galdor/memory-okf";

const c = new Concept({
  id: "metrics/aov",
  type: "Metric",
  title: "Average order value",
  tags: ["sales"],
  generated: { by: "metrics_agent/2.0", at: "2026-12-13T10:00:00Z" },
  body: "# Definition\n\nRevenue divided by orders.\n",
});
const text = marshalConcept(c);
```

`marshalConcept` throws a `NoTypeError` for a concept without a type. The root `index.md` keeps its frontmatter the same way when you change `version`, `license` or another metadata field. `writeBundle` writes only what a `Bundle` holds: assets and non-concept Markdown files in the target directory are left as they are.

## Validating

The loader never rejects a bundle; `validate` is the strict check a producer or CI runs before publishing one:

```ts
import { formatProblem, hasErrors } from "@galdor/memory-okf";

const problems = bundle.validate(); // or validateAt(now) for a fixed clock
for (const p of problems) {
  console.log(formatProblem(p)); // 'warning W116 metrics/mrr.md: resource "/nowhere.md" does not resolve ...'
}
if (hasErrors(problems)) {
  process.exit(1); // gate the publish
}
```

Each `Problem` has a `where` (the bundle-relative file, or `"."` for the bundle), a `line` when the finding has one (0 otherwise), a `severity`, a `code` and a `message`. The codes match the reference validator that ships with the specification.

- `"error"` is a conformance failure: frontmatter that does not parse as a YAML mapping (`E002`), a repeated key (`E007`), frontmatter in a non-root `index.md` (`E004`) or in a `log.md` (`E006`), and a log date heading that is not `YYYY-MM-DD` (`E005`).
- `"warning"` is a value that does not follow the format: a Markdown file that is not a concept (`W120`), a malformed timestamp or actor, a family entry missing its required key, a path field or link that does not resolve, a footnote with no source, an Attested Computation without `runtime` or without a computation, a missing `okf_version`, and so on.
- `"info"` needs no fix: a stale concept (`I201`), extension keys without the `x-` prefix (`I203`), verifications that all predate the last change (`I204`), a computation without an attester (`I205`).

`hasErrors` is the gate: warnings and info inform, errors block.

## Metadata keys

Each `Document` and chunk carries the concept's frontmatter, summarized as strings under exported constants:

```ts
MetaType         // "type"
MetaTitle        // "title"         (title, or the file name)
MetaDesc         // "description"
MetaTags         // "tags"          (joined with ListSep; split with splitList)
MetaResource     // "resource"
MetaConceptID    // "concept_id"    (the file's path within the bundle, without .md)
MetaOutlinks     // "outlinks"      (concept ids, joined with ListSep)
MetaGeneratedAt  // "generated_at"
MetaGeneratedBy  // "generated_by"
MetaStatus       // "status"        (effective: "stable" when absent)
MetaTrust        // "trust"         (the trust tier)
MetaStaleAfter   // "stale_after"
MetaSupersededBy // "superseded_by" (a concept id when it names one)
MetaSection      // "section"       (which body section a chunk came from)
MetaExtraPrefix  // "fm."           (prefix for scalar extension keys: "fm.x-acme-owner")
```

## Earlier names

Code written against earlier releases still compiles; these names are marked `@deprecated`:

| Earlier name | Use instead |
|---|---|
| `bundle.concepts` (`Document[]`) | `bundle.all` for the typed concepts, `bundle.documents()` for this form |
| `bundle.concept(id)` (`Document \| undefined`) | `bundle.lookup(id)` |
| `marshal(doc)` | `marshalConcept(c)` |
| `MetaTimestamp` | `MetaGeneratedAt` |
| `parseCitations` | `parseLegacyCitations`, or `bundle.citations` for footnotes |
| `SUPPORTED_MAJOR` | `SpecVersion` |
| `splitFrontmatter`, `parseFrontmatter`, `asString`, `asList` | `loadBundle` and the typed `Concept` fields |

`loadBundle` fills `bundle.concepts`. `writeBundle` writes back a document changed or added there, and leaves every other key of the concept as written.

## Gotchas

- **`load` reads concepts; `loadBundle` reads everything else.** Typed concepts, the graph, indexes, logs, citations, computations and validation all hang off `Bundle`.
- **`open` and `newStore` are async; `load` and `loadBundle` are not.** `open` builds the BM25 index, which is async work; reading and parsing the files is synchronous.
- **`open` resolves to a store, not a `Bundle`.** For `GraphExpander`, the browse tool or the read tool, load the bundle and build the store from `bundle.documents()` — they must describe the same bundle.
- **List metadata uses `ListSep`, a newline.** A tag may contain a comma, so split `MetaTags` and `MetaOutlinks` with `splitList`, not on commas.
- **`GraphExpander`'s `depth`/`decay` of 0 mean the default** (1 hop, 0.5 decay), not "no expansion".
- **Warnings are not errors.** A bundle with broken links, skipped files or a missing `okf_version` loads and retrieves fine. Check `bundle.warnings` after loading if you want to surface them, and run `validate` when you need conformance.
- **The OKF filters need an `OkfStore`.** Handed a bare `Store`, `newSearchTool` still works but `tag`, `since`/`until`, `current`, `min_trust` and `fresh` are inert, since only the OKF store applies them.
- **Attestable is not attested.** `bundle.attestable` checks that a computation can be attested; only a passing attester run makes a value attested.

## See also

- [Memory](memory.md) — the `Store`, `Retriever` and `HybridRetriever` interfaces OKF satisfies.
- [Tool](tool.md) — the `Registry` the `okf_search`, `okf_browse` and `okf_read` tools plug into.
- [RAG](../patterns/rag.md) — where OKF fits among the retrieval options.

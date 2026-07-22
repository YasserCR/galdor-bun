# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Pre-1.0 conventions: minor versions (v0.x.0) may introduce breaking changes;
patch versions (v0.x.y) are reserved for backward-compatible fixes and release
hygiene (docs, build metadata).

## [Unreleased]

## [0.5.0] - 2026-07-21

### Added

- **`@galdor/memory-okf`: complete OKF v0.1 implementation**, audited section
  by section against the official `SPEC.md` — no longer just ingest + search:
  - `loadBundle`/`loadBundleFiles` return a `Bundle` carrying everything beyond
    the concepts: per-directory `index.md` progressive disclosure (with
    `indexFor`/`synthesizeIndex`), `log.md` change history parsed into
    date-grouped entries with their conventional kind markers, numbered
    citations (`bundle.citations`/`parseCitations`) and the declared
    `okf_version`.
  - The link graph: `outlinks`/`inlinks`/`neighborhood`, plus `GraphExpander` —
    a `Store` decorator that appends a hit's graph neighbors to retrieval
    results with decayed scores.
  - Hierarchy navigation: `children`/`dirs`/`parent`/`concept`, and a second
    ReAct tool, `okf_browse` (`newBrowseTool`), so an agent can explore a
    bundle before searching it.
  - Producer side: `marshal` and `writeBundle` render concepts and whole
    bundles back to disk. Producer-defined frontmatter keys are preserved
    under the `fm.` metadata prefix and written back, so round-tripping keeps
    unknown fields.
  - `bundle.validate()`/`hasErrors`: the strict conformance counterpart to the
    permissive loader — frontmatter presence, required `type`, reserved-file
    structure, timestamps, broken links and spec-version checks, each reported
    as an error or warning.
  - New retrieval filters: `FilterSince`/`FilterUntil` (ISO-8601 timestamp
    post-filters), `MetaSection` (restrict to `# Schema`/`# Examples`/
    `# Citations` chunks), and the `resource` URI folded into the indexed text.
- **`@galdor/core/memory`: native BM25 lexical store.** `Bm25Store`, an
  in-memory inverted index (Okapi BM25, Lucene-style IDF) behind a code-aware
  tokenizer that indexes a compound identifier whole AND by its parts —
  `customer_id` matches queries for `customer_id`, `customer` or `id`, and the
  concept carrying the literal identifier outranks one that merely mentions
  the parts. Exact metadata filters, `delete`, idempotent re-ingestion by
  stable chunk id.

### Changed

- `@galdor/memory-okf` now wraps `Bm25Store` instead of the SQLite/FTS5 store:
  the lexical path is dependency-lighter (the package no longer depends on
  `@galdor/memory-sqlite`), scores are standard BM25 values, and compound
  identifiers rank exactly. The SQLite store is unchanged and remains the
  vector/hybrid backend.

## [0.4.1] - 2026-07-20

### Added

- **User documentation** under [`docs/`](docs/): a quickstart whose every snippet
  is a complete runnable file, concept guides covering all of `@galdor/core`
  (provider, tool, graph, agent, schema, structured output, memory, embedder,
  spellbook, council, observability, testing, replay, eval), and four end-to-end
  patterns (RAG, multi-agent, human-in-the-loop, streaming). Every package README
  now links to it.

### Fixed

- **README**: the getting-started section told readers to clone and build from
  source, with an unfilled `<repo-url>` placeholder, even though the packages
  have been on npm since v0.4.0. It now leads with `bun add`.
- **README**: the runtime-support section claimed the SQLite span store and the
  dashboard require Bun. Neither has since the driver split — the store selects
  `bun:sqlite` or `node:sqlite` at load time and the dashboard serves over
  `Bun.serve` or `node:http`. Only `bun build --compile` is Bun-only.
- **CHANGELOG**: the v0.4.0 release never closed its `[Unreleased]` section, so
  the OKF and hybrid-retrieval entries below were left unversioned. They are now
  filed under `[0.4.0]`.

## [0.4.0] - 2026-07-15

### Added

- **Hybrid retrieval via Reciprocal Rank Fusion** (`HybridRetriever` in
  `@galdor/core/memory`): fuses any number of retrieval sources (e.g. a lexical
  BM25 store and a dense vector retriever) with RRF (k=60), reusing the existing
  `Store`, `Retriever` and `Embedder` unchanged. A new `Searcher` interface (the
  read half of `Store`) is what sources satisfy. RRF ranks rather than scores, so
  no cross-source score normalization is needed. Additive, no new dependencies.
- **OKF knowledge backend** (`@galdor/memory-okf`): a `Store` over Open Knowledge
  Format bundles (markdown + YAML frontmatter in a git tree). Loads a bundle,
  chunks concept-first (folding title/description/tags into the indexed text),
  and retrieves via BM25 by wrapping the SQLite/FTS5 store. Ships `newSearchTool`
  for ReAct agents. Tag-membership filtering (reserved `FilterTag` key) and
  link-graph outlinks are handled inside the package without changing the core
  `Query` contract. The frontmatter parser is dependency-free.
- **`packages/examples/okf-rag.ts`**: end-to-end RAG over an OKF bundle with
  `--mode bm25` and `--mode hybrid`, composing the OKF store's BM25 with a dense
  retriever under `HybridRetriever`.

## [0.3.1] - 2026-07-02

### Added

- A README for every publishable `@galdor/*` package, so each carries usage docs
  on its npm page.
- `scripts/publish.ts` (`bun run publish:all`): publishes the packed tarballs to
  npm in dependency order with public access; dry run by default, and idempotent
  (skips versions already on the registry).

## [0.3.0] - 2026-07-02

### Added

- Capabilities pre-flight (`validateRequest`) wired into every provider adapter's
  `generate`/`stream`, so unsupported features surface as an error instead of
  being silently dropped (e.g. bedrock `responseFormat`, google `cacheControl`).
- CLI: full `doctor` checklist, `weave --format svg|json`/`-o`/`--check`, `mcp`
  with `--http` + builtin guarded tools + `ls`/`call`, `spellbook diff`/`render
  --data`, and YAML (`version: 1`) configs for `cast`/`council`/`trial`.
- Eval reporting module (`printSummary`/`writeJSON`) exported from `@galdor/core`
  for CI pipelines.
- Dashboard: Host-header allowlist (DNS-rebinding guard), body/node caps on
  `POST /api/graph/svg`, `?limit`, incremental-cursor SSE with heartbeat and
  `?interval`, 404s for unknown runs/spans, and a `?run=` graph selector.
- Optional logger for background WAL-checkpoint failures.

### Changed

- Local request-build errors (empty model, bad image MIME, unknown role) are now
  typed as invalid-request errors across all four adapters.
- `parseTimeoutMs` accepts Go-style durations (`2m`, `1h`, `1h30m`) and errors on
  invalid values instead of silently defaulting.
- CLI exit-code parity (DB-open failures exit 70); `tail --interval` takes a
  duration.
- Provider resolution in `cast`/`council`/`trial` goes through
  `@galdor/providerset`, so every native adapter and OpenAI-compatible alias is
  reachable.

### Fixed

- Anthropic streaming: `input_tokens` from `message_delta` are accumulated, and
  empty/unknown stop reasons pass through instead of being coerced to `end_turn`.
- Bedrock embedder: retries throttling/5xx with backoff and rejects unknown model
  families at construction.
- MCP: bounded incoming frame queues, stdio flushes a final unterminated line,
  and an empty tool name responds `-32601`.
- `AbortSignal` is wired through the s3vectors backend; s3vectors index-name
  validation matches the reference rules.

## [0.2.0] - 2026-06-30

### Added

- Core framework: schema, provider, tool, graph, agent, store, observability,
  eval, replay, memory, embedder, council, and spellbook.
- Provider adapters for Anthropic, OpenAI, Google, and Amazon Bedrock.
- Memory backends: SQLite, Qdrant, pgvector, and S3 Vectors.
- Model Context Protocol (MCP) client and server, and Agent-to-Agent (A2A)
  transport.
- Embedded OpenTelemetry observability dashboard with a timeline, span tree,
  span detail, step-by-step view, and graph topology, plus a light/dark theme.
- Command-line tool (`galdor`) for inspecting traces and serving the dashboard.
- Runs on both Bun and Node with full parity.

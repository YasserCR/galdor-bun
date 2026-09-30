# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Pre-1.0 conventions: minor versions (v0.x.0) may introduce breaking changes;
patch versions (v0.x.y) are reserved for backward-compatible fixes and release
hygiene (docs, build metadata).

## [Unreleased]

## [0.6.0] - 2026-09-29

### Added

- **`@galdor/core/guardrail`: input/output guardrails.** Named policy checks
  that vet messages around the model call. A guard vetoes a message by
  throwing; the run fails with a `BlockError` carrying the guard's name, its
  `kind` and the original error on `cause`.
  - `defineInputGuard` / `defineOutputGuard` build deterministic guards
    (regex, denylist, schema checks) from a plain function.
  - `llmJudge` is an LLM-as-judge guard that makes its own model call to vote
    `ALLOW` / `BLOCK`. It sees the message's content plus a rendering of its
    tool calls — never the model's reasoning — skips the model call when
    there is nothing to judge, reads replies negation-aware ("Not allowed",
    "isn't allowed" or "nothing allowed" never count as an allow) and fails
    closed on anything ambiguous (`JudgeBlockedError`).
  - A guard that cannot evaluate a message (the judge's provider failed)
    still fails the run, but with `GuardEvalError`, so outages are not
    counted as policy blocks. `isBlocked`, `isEvalFailed` and
    `findBlockError` look through the `cause` chain, so they work on the
    error a graph run throws.
- **Agents take guards through config.** ReAct and Plan-and-Execute accept
  `inputGuards` / `outputGuards`. ReAct checks each user message once before
  it first reaches the model — including messages appended to a carried-over
  `State` between invocations, tracked by `State.inputGuarded` and
  `State.inputGuardedDigest`; a history trimmed, reordered or rewritten
  between invocations is detected and its user messages are vetted again —
  and every assistant message. Plan-and-Execute checks the request before the planner,
  every executor assistant turn and the final answer.
- **`ToolCall.signature` / `ToolCallDelta.signature`.** An opaque token some
  providers attach to a tool call and require back with its result.
  `@galdor/provider-google` fills it from Gemini's `thoughtSignature` and
  sends it back on the same `functionCall` part when the history is replayed;
  without it Gemini 3 rejects the next request
  (`400 Function call is missing a thought_signature`), so a thread that used
  a tool once could not continue. `collectStream` and replay keep it.
  Persist it with the call if you store conversations.
- **`@galdor/provider-openai`: `Config.name`.** Names the party behind an
  OpenAI-compatible `baseURL` (for example `"openrouter"`). It is returned by
  `name()` and carried as `provider` on every `APIError`, and so on trace
  attributes. Defaults to `"openai"`.
- **`@galdor/mcp`: `SSEClientTransport` accepts `{ fetch }`.** The same
  function opens the event stream and POSTs every frame, so an
  `Authorization` header it adds reaches both.
- **`@galdor/core/graph`: `RunOptions.values`.** Seeds `ctx.values` for every
  node of a run, so a node that drives a nested runnable can pass its own
  values down. `@galdor/core/agent` `run` takes an optional `ctx` for the
  same purpose.

### Fixed

- **`@galdor/mcp`: Streamable HTTP replies framed as SSE.** The reply is
  recognised as an event stream even when it does not open with `data:` —
  most servers put an `event: message` line first — and successive `data:`
  lines of one event are joined with a newline. Every event of the reply now
  reaches the client: a server that sends a notification ahead of the reply
  no longer leaves the call waiting out its full deadline for a reply that
  had already arrived.
- **`@galdor/mcp`: `SSEClientTransport`.**
  - When the server ends the stream (a restart, a proxy dropping an idle
    connection), the transport closes: `receive` returns `null` and pending
    calls fail at once instead of waiting out their deadline. A last event
    not followed by a blank line is still delivered.
  - A server that answers a POST with the JSON-RPC reply in the body is
    accepted; the call used to wait for a reply that had already arrived.
  - A server that refuses the stream (`401`) fails `send` with the status and
    body instead of a generic error, on every runtime: the stream is always
    read with `fetch`, never with a native `EventSource`, which hid the
    status and could reconnect silently into a new session.
  - The stream opens on first use, not in the constructor. A relative
    endpoint announced by the server resolves against the stream URL, and an
    empty `endpoint` event is ignored instead of sending POSTs to the stream
    URL. A failed stream with no pending `send` no longer raises an
    unhandled rejection, and `send` honours its `AbortSignal` while waiting
    for the endpoint.
- **`@galdor/provider-anthropic`: whitespace-only text is treated as blank.**
  Text parts, system messages and tool results made only of whitespace are
  left out like empty ones, and a user message with nothing else is reported
  locally as `InvalidRequestError`. Text with content is still sent verbatim.
- **`@galdor/provider-anthropic`: CRLF streams and an unterminated last
  frame.** Frames were split on `\n\n` only, and whatever followed the last
  blank line was discarded, so a stream re-emitted with `\r\n` line endings
  (by a proxy or gateway) read as an empty answer with no error, and a
  closing `message_delta` without a trailing blank line lost the stop reason
  and usage.
- **Plan-and-Execute: guards and provider calls of each step see the run's
  context.** The executor received only the cancellation signal, so an
  executor turn ran with an empty `runId` and none of the run's `values`,
  unlike the planner input and the final answer.
- **`@galdor/provider-anthropic`: no empty text blocks.** Blank text parts,
  blank system messages and the empty result of a tool that returns nothing
  are left out; the API used to reject the whole turn with
  `messages.N.content.0.text.text: Field required`, which an assistant turn
  with tool calls and no prose produced. A message with nothing to send is
  reported locally as `InvalidRequestError`.
- **`@galdor/provider-openai`: the token cap goes as `max_completion_tokens`
  to OpenAI itself.** OpenAI's newer models reject `max_tokens`. Requests to
  `https://api.openai.com/` send `max_completion_tokens`; every other
  `baseURL` keeps `max_tokens`.
- **`@galdor/provider-openai`: gateway error causes are kept.** An error's
  `error.metadata` (where OpenRouter puts the upstream provider and its raw
  response) is appended to the message, a body that is not an error envelope
  is kept (truncated) instead of a bare `HTTP 502`, and a numeric
  `error.code` no longer loses the message or the classification.
- **Anthropic, Google and OpenAI providers: a 2xx that is not a stream is an
  error.** A plain JSON reply, an error envelope or an HTML page answered to a
  streaming request used to read as an empty answer. The stream now fails
  with the start of the body in the message.

### Changed

- **Breaking — `@galdor/mcp`: `SSEClientTransport` takes the stream URL as
  given.** It used to append `/sse` to a base URL, which made a server whose
  stream lives at another path unreachable and broke URLs carrying a query
  string (`?key=abc` became `?key=abc/sse`). Pass the full stream URL now:
  `new SSEClientTransport("https://host/sse")` where you used to write
  `new SSEClientTransport("https://host")`. A URL that is not absolute
  `http`/`https` with a host throws at construction.
- **`@galdor/providerset`: an OpenAI-compatible alias reports its own name.**
  `groq`, `together`, `mistral`, `minimax`, `deepseek`, `vllm` and `ollama`
  set the OpenAI adapter's `name` to the alias, so `name()`, error messages
  and trace attributes read `groq` instead of `openai`. Code that compared
  `name()` against `"openai"` for these aliases must compare against the
  alias.
- `@galdor/core/replay`: the prompt fingerprint includes a tool call's
  `signature`. Recordings made before this release carry no signatures, so
  their fingerprints are unchanged.
- `@galdor/core/eval` `llmJudge` shares its judge call with the guardrail
  judge. API and scoring are unchanged; the misconfiguration messages now
  read `llm_judge: judge provider is nil` / `llm_judge: judge model is empty`.
- A Plan-and-Execute step failure keeps what the executor threw on `cause`.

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

# galdor

> Build, orchestrate and observe AI agents in TypeScript — native OpenTelemetry, an embedded dashboard, and a single binary, all on Bun.

galdor is a Bun workspace monorepo for building production agents: a typed
provider layer over Anthropic, OpenAI (and OpenAI-compatible backends),
Google Gemini, Amazon Bedrock and DeepSeek, with provider-run web search,
URL fetch and code execution; a graph runtime with ReAct and plan-and-execute agents; tools
defined once with [Zod](https://zod.dev) and validated at runtime; and
first-class observability that persists `gen_ai.*` / `galdor.*` spans you can
explore from the CLI or the bundled dashboard.

**[Documentation](docs/)** · [Quickstart](docs/quickstart.md) · [Concepts](docs/README.md#concepts) · [Patterns](docs/README.md#patterns)

## Install

```bash
bun add @galdor/core @galdor/provider-anthropic
```

Runs on **Bun ≥ 1.3**, which loads the TypeScript source directly, and on
**Node ≥ 22.5**, which uses the compiled build — same package, same API, chosen
by conditional exports. The Bun floor is recorded in
[`.bun-version`](.bun-version) and `engines.bun`.

The [quickstart](docs/quickstart.md) goes from an empty directory to a
streaming, traced agent in about ten minutes.

## Quickstart

A ReAct agent that reasons, calls a tool, and feeds the result back to the model:

```ts
import { z } from "zod";
import { tool, agent } from "@galdor/core";
import { newAnthropic } from "@galdor/provider-anthropic";

const add = tool.defineTool({
  name: "add",
  description: "add two numbers",
  input: z.object({ a: z.number(), b: z.number() }),
  handler: ({ a, b }) => ({ sum: a + b }),
});

const provider = newAnthropic({ apiKey: process.env.ANTHROPIC_API_KEY! });
const react = agent.newReAct({
  provider,
  model: "claude-sonnet-4-5",
  tools: new tool.Registry(add),
});

const final = await react.invoke(agent.seedState("what is 2 + 3?"));
console.log(final.finalText);
```

Swap the provider line for `newOpenAI({ apiKey, baseURL })` or
`newGoogle({ apiKey })` to target a different backend — the agent code is
unchanged.

## Packages

| Package | What it provides |
| --- | --- |
| `@galdor/core` | The framework: `schema`, `provider`, `tool`, `graph`, `agent`, `guardrail`, `store`, `observability`, `eval`, `replay`, `memory`, `embedder`, `council`, `spellbook`, and the scripted `testprovider`. |
| `@galdor/provider-anthropic` | Anthropic (Claude Messages API) — tool use, vision, extended thinking, structured output. |
| `@galdor/provider-openai` | OpenAI Chat Completions and the Responses API, plus any OpenAI-compatible backend (Groq, Together, vLLM, Ollama, …) via `baseURL`. |
| `@galdor/provider-google` | Google Gemini. |
| `@galdor/provider-deepseek` | DeepSeek's native API: thinking off unless requested, web search and URL reading as provider tools, cache hits reported. |
| `@galdor/provider-bedrock` | Amazon Bedrock (Converse API) with the AWS credential chain and SigV4 built in. |
| `@galdor/providerset` | Pick any provider by name or from the environment, incl. OpenAI-compatible aliases. |
| `@galdor/memory-sqlite` | Embedded memory store: FTS5 lexical (BM25) + cosine vector search. |
| `@galdor/memory-okf` | Open Knowledge Format bundles (markdown + frontmatter) as a BM25 store, with a ReAct search tool. |
| `@galdor/memory-qdrant` · `-pgvector` · `-s3vectors` | Vector memory backends. |
| `@galdor/mcp` | Model Context Protocol client + server (JSON-RPC 2.0 over stdio, SSE and Streamable HTTP). |
| `@galdor/a2a` | Agent-to-Agent protocol client + server (JSON-RPC 2.0 over HTTP). |
| `@galdor/agui` | Serve an agent to AG-UI front ends over server-sent events: streamed text and tool calls, frontend tools, approvals as interrupts. |
| `@galdor/temporalagent` | Run an agent as a durable Temporal workflow: model and tool calls as activities, approvals as updates (Node; experimental on Bun ≥ 1.4). |
| `@galdor/dashboard` | Embedded observability UI served over `Bun.serve`. |
| `@galdor/cli` | The `galdor` command-line tool (`scry`, `ui`, `cast`, `doctor`), compiled to a single binary. |

`@galdor/core` carries no provider SDK dependencies; providers and backends live
in their own packages so you only pull in what you use. Each package has its own
README, and the [concept guides](docs/README.md#concepts) cover the framework
one idea at a time.

## Observability + dashboard

Every provider call, tool execution and graph step can emit OpenTelemetry spans
that land in a SQLite store the CLI and dashboard read. Wiring it up is three
steps: **open a tracer**, **instrument your primitives**, and **pass the trace
hooks to the run**.

```ts
import * as core from "@galdor/core";
import { userMessage } from "@galdor/core/schema";

// 1. Open a tracer + span store (a bun:sqlite / node:sqlite database file).
const t = core.observability.setupTracing("./traces.db");

// 2. Instrument the provider (and any tool registry). `captureContent: true`
//    also records prompts/completions so they show up in the dashboard —
//    omit it to record only timings/metadata (no prompt text).
const provider = core.observability.instrumentProvider(rawProvider, t.tracer, { captureContent: true });
const tools = core.observability.instrumentRegistry(rawRegistry, t.tracer); // optional

// 3. Build your agent/graph against the instrumented primitives, then run it
//    with a runId + the trace hooks (these record per-node spans + the graph
//    topology). recordGraphSpec is what makes the graph view light up.
const agent = core.agent.newReAct({ provider, model: "claude-haiku-4-5", tools });
const hooks = core.graph.mergeHooks(
  core.observability.traceHooks(t.tracer),
  core.observability.recordGraphSpec(t.store, agent),
);
const final = await agent.invoke(core.agent.seedState("what is 2 + 3?"), { runId: "run-1", hooks });

// 4. Flush before exiting so the spans are written.
await t.shutdown();
```

`setupTracing(dbPath, opts?)` returns `{ tracer, store, exporter, shutdown }`.
The same pattern works for a plain `core.graph.Graph` — instrument the providers
your nodes call, then pass the hooks to `graph.invoke(state, { runId, hooks })`.

Then explore the run from the terminal or the dashboard:

```bash
galdor scry list --db ./traces.db     # list runs
galdor scry show run-1 --db ./traces.db   # one run's span tree
galdor ui --db ./traces.db            # dashboard at http://127.0.0.1:7777
```

No CLI binary? Serve the dashboard programmatically with `@galdor/dashboard`:

```ts
import { startDashboard } from "@galdor/dashboard";
const server = startDashboard({ dbPath: "./traces.db", port: 7777 });
await server.ready; // http://127.0.0.1:7777
```

The dashboard is a self-contained UI on `Bun.serve` / `node:http` — no external
collector or backing service required.

### What gets recorded

| Hook / wrapper | Adds |
| --- | --- |
| `instrumentProvider(p, tracer, { captureContent })` | a `galdor.provider.generate` span per call (model, tokens, finish reason; prompts/completions when `captureContent`) |
| `instrumentRegistry(reg, tracer)` | a `galdor.tool.execute` span per tool call (name, input/output sizes) |
| `traceHooks(tracer)` | a `galdor.graph.run` root span + a `galdor.graph.node` span per step |
| `recordGraphSpec(store, runnable)` | the graph topology, so the dashboard can draw the node graph |

Notes:
- **`runId`** ties a run together and is what you pass to `scry show`. Generate a
  fresh one per run (e.g. `` `run-${Date.now()}` ``).
- **`captureContent`** stores prompt/completion text in the DB — enable it only
  where storing that content is acceptable.
- Always **`await t.shutdown()`** (or `exporter`/server close) before the process
  exits, or the last spans may not be flushed.

## Building the single binary

The CLI compiles to one self-contained executable:

```bash
cd packages/cli
bun run build        # → ./galdor  (bun build --compile)
./galdor doctor
```

Ship the resulting `galdor` binary on its own; it embeds the Bun runtime.

## Runtime support

Everything except the compiled binary runs on both Bun and Node ≥ 22.5. The
runtime-specific pieces pick a backend at load time rather than requiring one:

| | Under Bun | Under Node |
| --- | --- | --- |
| Module resolution | TypeScript source, loaded directly | the compiled `dist` build |
| Span store | `bun:sqlite` | `node:sqlite`, falling back to `better-sqlite3` |
| Dashboard server | `Bun.serve` | `node:http` |
| Single-binary CLI | `bun build --compile` | not available |

Only `bun build --compile` is genuinely Bun-only. Everything else — the
framework, providers, memory backends, MCP and A2A — works the same either way,
and under pnpm or npm.

## Develop

Working on galdor itself rather than building with it:

```bash
git clone https://github.com/YasserCR/galdor-bun.git
cd galdor-bun
bun install
bun test
bun run typecheck
bun run lint
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the commit conventions and DCO
sign-off.

## Sponsor

galdor for TypeScript is maintained on my own time and stays Apache 2.0, with
no paid tiers, no license keys, and no telemetry you have to opt out of.
Sponsorship pays for the unglamorous parts: protocol conformance for the MCP
and A2A servers, provider parity between the Go and TypeScript
implementations, documentation, and the road to a stable 1.0 API.

[![Sponsor](https://img.shields.io/badge/Sponsor-GitHub-ea4aaa?logo=githubsponsors)](https://github.com/sponsors/YasserCR)

If you would rather not give money, starring the repo, filing well-reproduced
issues, and improving the docs are just as useful.

## License

Apache-2.0.

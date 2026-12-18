# galdor docs

Build, orchestrate and observe AI agents in TypeScript. These pages take you from a first model call to a traced, tested agent in production.

New here? The [quickstart](quickstart.md) gets you from an empty directory to a streaming, traced agent in about ten minutes, and every snippet in it is a complete file you can run.

## Concepts

One page per idea. Each covers what it's for, the API you'll actually type, and the things that will bite you.

**The core four** — almost everything else builds on these.

- [Provider](concepts/provider.md) — the model interface, streaming, cancellation, the error taxonomy, opt-in retry.
- [Tool](concepts/tool.md) — Zod-defined tools, type inference, the registry, concurrent dispatch.
- [Graph](concepts/graph.md) — nodes, routing, checkpoints, interrupt and resume, hooks, the error hierarchy.
- [Agent](concepts/agent.md) — ReAct and plan-and-execute, iteration caps, running and streaming; compaction, token budgets, tool approvals, client tools.

**Data and output**

- [Schema](concepts/schema.md) — messages, content parts, tool calls, usage; the vocabulary everything speaks.
- [Structured output](concepts/structured-output.md) — a schema in, a typed value out, on backends with or without JSON mode.
- [Provider tools](concepts/provider-tools.md) — web search, URL fetch and code execution run by the provider, with cited answers.

**Knowledge**

- [Memory](concepts/memory.md) — conversation windows, chunking, stores, retrieval, hybrid fusion.
- [OKF](concepts/okf.md) — a git-versioned markdown knowledge backend: BM25 store, link graph, progressive-disclosure browsing, and agent tools.
- [Embedder](concepts/embedder.md) — HTTP client for self-hosted embedding servers.
- [Spellbook](concepts/spellbook.md) — versioned prompt templates.
- [Compact](concepts/compact.md) — keep long conversations inside the context window with a window or a model-written summary.
- [Skill](concepts/skill.md) — load Agent Skills (`SKILL.md`) and offer them to a model on demand.

**Orchestration**

- [Council](concepts/council.md) — supervisor and swarm multi-agent patterns.
- [Guardrail](concepts/guardrail.md) — input and output guards, deterministic and LLM-as-judge.
- [Temporal agent](concepts/temporal.md) — run an agent as a durable Temporal workflow: activities, approvals as updates, continue-as-new.

**Protocols**

- [MCP](concepts/mcp.md) — consume a remote MCP server's tools, or serve a registry to MCP clients; stdio and Streamable HTTP.
- [A2A](concepts/a2a.md) — call other agents and serve yours over the Agent2Agent protocol 1.0, with trace propagation.
- [AG-UI](concepts/agui.md) — serve an agent to AG-UI front ends over server-sent events, with frontend tools and approvals.

**Knowing it works**

- [Observability](concepts/observability.md) — OTel spans, the embedded SQLite trace store, run ids.
- [Testing](concepts/testing.md) — scripted providers, what they assert, and what they can't do.
- [Replay](concepts/replay.md) — record a real run once, re-run it offline forever.
- [Eval](concepts/eval.md) — datasets, scorers, LLM-as-judge, gating CI on a pass rate.

## Patterns

End-to-end workflows assembled from those pieces.

- [RAG](patterns/rag.md) — chunk, embed, store, retrieve, answer; and when to make retrieval a tool.
- [Multi-agent](patterns/multi-agent.md) — supervisor vs swarm, and how to choose.
- [Human in the loop](patterns/human-in-the-loop.md) — pause for approval, resume in another process.
- [Streaming](patterns/streaming.md) — tokens, steps, and server-sent events to a browser.

## Install

```bash
bun add @galdor/core @galdor/provider-anthropic
```

Runs on **Bun**, which loads the TypeScript source directly, and on **Node ≥ 22.5**, which uses the compiled build. Same package, same API — the runtime is chosen by conditional exports.

## Imports

Reach each concern through its own entry point:

```ts
import { defineTool, Registry } from "@galdor/core/tool";
import { newReAct } from "@galdor/core/agent";
```

Or take the namespaces from the root, whichever reads better in your codebase:

```ts
import { tool, agent } from "@galdor/core";
```

Subpaths: `schema`, `provider`, `tool`, `graph`, `agent`, `compact`, `skill`, `guardrail`, `council`, `memory`, `embedder`, `store`, `observability`, `eval`, `replay`, `spellbook`, `testprovider`. Note the root namespace for `eval` is `evaluation`, since `eval` is a reserved word.

Providers, memory backends and protocol adapters live in their own packages — see the [package reference](../packages/) — so you install only what you call.

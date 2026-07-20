# Observability

Agents fail in ways that logs don't explain. A run took nine seconds — was that one slow model call or six fast ones? It answered wrong — which tool returned the bad value? `@galdor/core/observability` records every model call, tool execution and graph hop as OpenTelemetry spans, and can persist them to a local SQLite file with no collector to run.

Spans follow the OTel `gen_ai.*` semantic conventions, so they mean something to any OTel-aware tool, not just to this one.

## Turning it on

```ts
import { setupTracing, instrumentProvider, instrumentRegistry } from "@galdor/core/observability";

const { tracer, shutdown } = setupTracing("./traces.db");

const provider = instrumentProvider(rawProvider, tracer);
const registry = instrumentRegistry(rawRegistry, tracer);

try {
  const final = await react.invoke(seedState(question), { runId: crypto.randomUUID() });
} finally {
  await shutdown();
}
```

`setupTracing` returns `{ tracer, exporter, store, shutdown }`. **Always await `shutdown()`** — it flushes buffered spans and checkpoints the database. Skip it and the last spans of a short-lived process are simply gone.

The instrumentation wrappers return the same interfaces they wrap, so nothing downstream knows the difference. Wrap what you want traced and leave the rest alone.

## Content is not captured by default

Prompts and completions stay out of the trace unless you ask for them, because they usually contain user data:

```ts
instrumentProvider(provider, tracer, {
  captureContent: true,     // gen_ai.prompt, gen_ai.completion
  captureReasoning: true,   // gen_ai.reasoning
});
```

Turn them on in development freely. In production, treat the trace database as carrying whatever your users typed: encrypt it at rest, restrict who can read it, and redact upstream if your prompts carry PII.

## Run ids tie a trace together

A `runId` is what lets you pull one agent run out of a database full of them:

```ts
const runId = crypto.randomUUID();
await react.invoke(seedState(q), { runId });
```

Pass it through `RunOptions` and every span from that run carries it as `galdor.run.id`. When you don't supply one, spans fall back to their own trace id — which works, but means you can't correlate with your own request logs.

For calls outside a graph, attach it to the context directly:

```ts
import { withRunId } from "@galdor/core/observability";

const ctx = withRunId({}, runId);
await provider.generate(req, ctx);
```

`withSpanLabel(ctx, label)` does the same for a human-readable name when one trace covers several logical stages.

## Tracing a graph

Provider and tool instrumentation covers the leaves. To see the shape of the run itself, add the hooks:

```ts
import { traceHooks, recordGraphSpec } from "@galdor/core/observability";
import { mergeHooks } from "@galdor/core/graph";

await app.invoke(initial, {
  runId,
  hooks: mergeHooks(
    traceHooks(tracer),           // one root span + a child per node
    recordGraphSpec(store, app),  // stores the DAG so the trace can be rendered against it
  ),
});
```

`recordGraphSpec` writes the graph structure once at the start of the run. Without it you get timings; with it you get timings laid over the diagram of what was supposed to happen.

## The SQLite store

`setupTracing` opens the database for you, but you can reach it directly:

```ts
const { store } = setupTracing("./traces.db");
```

On-disk databases get WAL mode and a five-second busy timeout, so a reader — the dashboard, say — doesn't block the writer. Missing parent directories are created with `0700`. Pass `":memory:"` for a database that never touches disk, which is what you want in tests.

Spans are checkpointed to disk every three seconds by default:

```ts
setupTracing("./traces.db", { checkpointIntervalMs: 10_000 });  // or 0 to disable
```

The timer is `unref`'d, so it never keeps your process alive on its own.

## Attribute names

Every attribute key and span name is exported as a constant, so queries don't hardcode strings:

```ts
import { AttrGaldorRunID, SpanProviderGenerate } from "@galdor/core/observability";
```

| Constant | Value |
|---|---|
| `AttrGenAISystem` | `gen_ai.system` |
| `AttrGenAIRequestModel` | `gen_ai.request.model` |
| `AttrGenAIResponseModel` | `gen_ai.response.model` |
| `AttrGenAIUsageInputTokens` | `gen_ai.usage.input_tokens` |
| `AttrGenAIToolName` | `gen_ai.tool.name` |
| `AttrGaldorRunID` | `galdor.run.id` |
| `AttrGaldorNode` | `galdor.node.name` |
| `SpanProviderGenerate` | `galdor.provider.generate` |
| `SpanGraphNode` | `galdor.graph.node` |

## Exporting elsewhere

Nothing here locks you into SQLite. `setupTracing` is a convenience that wires an exporter to a tracer; if you already run an OTel pipeline, build your own `TracerProvider` with your own exporter and hand the resulting tracer to `instrumentProvider`. The instrumentation only needs a `Tracer`.

## Gotchas

- **`shutdown()` is not optional.** Spans are buffered. A process that exits without it loses whatever hadn't been flushed.
- **No environment variables are read.** The library takes a path argument; nothing is configured behind your back. (The CLI reads `GALDOR_DB`, but that's the CLI.)
- **Instrumenting is per-object.** `instrumentProvider` traces that provider. A second, unwrapped provider elsewhere in your code is invisible.
- **`checkpointIntervalMs: 0` disables the timer** rather than checkpointing constantly — the one place where zero means off rather than default.
- **Content capture is all-or-nothing per provider.** There's no per-request override; wrap two providers differently if you need both behaviours.

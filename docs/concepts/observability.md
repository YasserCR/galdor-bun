# Observability

Agents fail in ways that logs don't explain. A run took nine seconds — was that one slow model call or six fast ones? It answered wrong — which tool returned the bad value? `@galdor/core/observability` records every model call, tool execution and graph hop as OpenTelemetry spans, optionally records the matching metrics, and can persist the spans to a local SQLite file with no collector to run.

Spans and metrics follow the OpenTelemetry [GenAI semantic conventions](https://github.com/open-telemetry/semantic-conventions-genai) (v1.45.0): span names, span kinds, `gen_ai.*` attributes and the content format are the ones the conventions define, so they mean something to any OTel-aware tool, not just to this one. A small `galdor.*` namespace carries what the conventions don't cover (run id, node name, step counter).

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

The entry points:

```ts
instrumentProvider(provider, tracer, opts?: InstrumentOptions): Provider
instrumentTool(tool, tracer, opts?: InstrumentOptions): AnyTool
instrumentRegistry(registry, tracer, opts?: InstrumentOptions): Registry
traceHooks<S>(tracer, opts?: TraceOptions): Hooks<S>
asAgent(name, description?): TraceOptions

interface InstrumentOptions {
  captureContent?: boolean;
  captureReasoning?: boolean;
  meter?: Meter;
}

withRunId(ctx, runId) / runIdFromContext(ctx)
withSpanLabel(ctx, label) / spanLabelFromContext(ctx)
withAgentName(ctx, name) / agentNameFromContext(ctx)

decodeInputMessages(raw): Message[]
decodeOutputMessages(raw): Message[]
decodeToolDefinitions(raw): ToolDef[]
operationOf(name, attrs): string
```

## Content is not captured by default

Prompts and completions stay out of the trace unless you ask for them, because they usually contain user data:

```ts
instrumentProvider(provider, tracer, {
  captureContent: true,     // gen_ai.input.messages, gen_ai.output.messages, gen_ai.tool.definitions
  captureReasoning: true,   // reasoning parts in gen_ai.output.messages
});
```

`captureContent` records the request messages as `gen_ai.input.messages`, the response as `gen_ai.output.messages`, the tools offered as `gen_ai.tool.definitions` and the [provider tools](provider-tools.md) declared as `galdor.request.provider_tools`, in the semantic conventions' JSON format, which trace backends render and [replay](replay.md) reads. Passed to `instrumentTool` or `instrumentRegistry`, it records each call's `gen_ai.tool.call.arguments` and `gen_ai.tool.call.result`.

`captureReasoning` adds the model's reasoning as `reasoning` parts: to `gen_ai.output.messages` for the response and, together with `captureContent`, to `gen_ai.input.messages` for the earlier assistant turns a request sends back. On its own, without `captureContent`, the output message carries only the reasoning. Without it, no reasoning is recorded anywhere. The reasoning is read from the thinking parts of the response, so it only appears when the provider surfaces them.

Turn them on in development freely. In production, treat the trace database as carrying whatever your users typed: encrypt it at rest, restrict who can read it, and redact upstream if your prompts carry PII.

### The content format

Messages follow the conventions' schema: `{ "role", "parts", "name" }`, with `text`, `reasoning`, `tool_call`, `tool_call_response`, `uri` and `blob` parts. System messages stay in `gen_ai.input.messages`, in place, with role `system`. The format allows extra properties, and galdor adds the ones it needs to rebuild a request exactly:

| Property | Where | Holds |
|---|---|---|
| `signature` | `reasoning` and `tool_call` parts | the provider's signature, which goes back to the model on the next turn |
| `cache_control` | message | the message's prompt-caching marker |
| `galdor.redacted_reasoning` | part type | redacted reasoning, its data in `signature` |
| `galdor.provider_tool_call`, `galdor.provider_tool_result` with `provider_tool` | part type | a [provider tool](provider-tools.md) call or result, its content in `provider_tool` |
| `grounding` | `text` part | the sources the provider cited for the text |
| `_OTHER` with `type_original` | part type | a content part of a type the conventions don't define |

A tool result is one `tool_call_response` part: `response` is the text, or the list of parts when the result has more than one. `decodeInputMessages`, `decodeOutputMessages` and `decodeToolDefinitions` turn the recorded JSON back into `Message` and `ToolDef` values. They also read `arguments_raw` and `parameters_raw` properties, which a recording may carry for arguments or schemas that are not valid JSON, returning those values as strings.

## Run ids tie a trace together

A `runId` is what lets you pull one agent run out of a database full of them:

```ts
const runId = crypto.randomUUID();
await react.invoke(seedState(q), { runId });
```

Pass it through `RunOptions` and every span from that run carries it as `galdor.run.id`. When you don't supply one, provider and tool spans fall back to their own trace id — which works, but means you can't correlate with your own request logs.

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

The run span is `invoke_workflow`; each node hop is a `galdor.graph.node` child, and provider and tool spans nest under the node that made the call. `recordGraphSpec` writes the graph structure once at the start of the run. Without it you get timings; with it you get timings laid over the diagram of what was supposed to happen.

### Agents

Pass `asAgent` to `traceHooks` when the graph is an LLM-driven agent, such as the one `newReAct` builds. The run span becomes `invoke_agent {name}`, with `gen_ai.agent.name` and `gen_ai.agent.description`, and every provider and tool span inside the run, along with its metrics, carries `gen_ai.agent.name`:

```ts
import { asAgent, traceHooks } from "@galdor/core/observability";

await react.invoke(seedState(question), {
  runId,
  hooks: traceHooks(tracer, asAgent("support", "answers billing questions")),
});
```

Without it, the run span is `invoke_workflow`. `withAgentName(ctx, name)` stamps the agent name on spans started under `ctx` without a graph.

## Metrics

Pass a `meter` to record the semantic conventions' client metrics. Without it, no metrics are recorded.

```ts
import { metrics } from "@opentelemetry/api";

const meter = metrics.getMeter("my-agent"); // from the MeterProvider you registered

const provider = instrumentProvider(rawProvider, tracer, { meter });
const registry = instrumentRegistry(rawRegistry, tracer, { meter });
```

| Metric | Instrument | Unit |
|---|---|---|
| `gen_ai.client.inference.duration` | histogram | `s` |
| `gen_ai.client.inference.time_to_first_chunk` | histogram (streamed calls) | `s` |
| `gen_ai.client.inference.operation.input_tokens` | histogram | `{token}` |
| `gen_ai.client.inference.operation.output_tokens` | histogram | `{token}` |
| `gen_ai.client.inference.usage.input_tokens` | counter | `{token}` |
| `gen_ai.client.inference.usage.output_tokens` | counter | `{token}` |
| `gen_ai.client.inference.usage.cache_read.input_tokens` | counter | `{token}` |
| `gen_ai.client.inference.usage.cache_write.input_tokens` | counter | `{token}` |
| `gen_ai.client.inference.usage.reasoning.output_tokens` | counter | `{token}` |
| `gen_ai.execute_tool.duration` | histogram | `s` |

Inference metrics carry `gen_ai.operation.name`, `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.agent.name` inside an agent run and, on failure, `error.type`; the usage counters add `gen_ai.token.modality` (`text`, or `unknown` when the request carries images). Histograms declare the bucket boundaries the conventions recommend through the metrics API's advisory `explicitBucketBoundaries`, which the OpenTelemetry metrics SDK applies unless a view overrides them.

`@galdor/core` depends only on `@opentelemetry/api` for metrics. Install and register the metrics SDK (`@opentelemetry/sdk-metrics`) and the exporter of your choice in your application.

## Spans and attributes

| Span | Name | Kind |
|---|---|---|
| Model call (`generate`, `stream`) | `chat {gen_ai.request.model}` | CLIENT |
| Tool call | `execute_tool {gen_ai.tool.name}` | INTERNAL |
| Graph run | `invoke_workflow`, or `invoke_agent {gen_ai.agent.name}` with `asAgent` | INTERNAL |
| Graph node hop | `galdor.graph.node` | INTERNAL |

Node hops are not a GenAI operation, so their span keeps a galdor name and carries no `gen_ai.operation.name`. Every key is exported as a constant (`AttrGenAIOperationName`, `AttrGenAIProviderName`, `AttrGaldorRunID`, …), so queries don't hardcode strings:

```
Model call spans
gen_ai.operation.name                  "chat"
gen_ai.provider.name                   "anthropic", "openai", "gcp.gemini", "aws.bedrock", "groq", ...
gen_ai.request.model                   model ID the request asked for
gen_ai.request.max_tokens              int, when set
gen_ai.request.temperature             float, when set
gen_ai.request.top_p                   float, when set
gen_ai.request.stop_sequences          string[], when set
gen_ai.output.type                     "json" with a response format, "text" otherwise
gen_ai.response.id                     the provider's response ID, when it sends one
gen_ai.response.model                  model that actually served
gen_ai.response.finish_reasons         string[]: "stop", "length", "tool_call", "content_filter"
gen_ai.response.time_to_first_chunk    seconds to the first chunk (stream only)
gen_ai.usage.input_tokens              int
gen_ai.usage.output_tokens             int
gen_ai.usage.cache_read.input_tokens   int, when reported
gen_ai.usage.cache_write.input_tokens  int, when reported
gen_ai.usage.reasoning.output_tokens   int, when reported
gen_ai.agent.name                      inside an agent run
error.type                             on failure: "auth", "rate_limited", "invalid_request",
                                       "context_window_exceeded", "server_error", "unsupported",
                                       "timeout", "canceled", "_OTHER"
gen_ai.input.messages                  JSON (captureContent only)
gen_ai.output.messages                 JSON (captureContent or captureReasoning)
gen_ai.tool.definitions                JSON (captureContent only)

Tool spans
gen_ai.operation.name                  "execute_tool"
gen_ai.tool.name                       tool invoked
gen_ai.tool.type                       "function"
gen_ai.tool.description                the tool's description
gen_ai.tool.call.id                    the model's call ID, when run through executeCalls
gen_ai.tool.call.arguments             JSON input (captureContent only)
gen_ai.tool.call.result                JSON output (captureContent only)
gen_ai.agent.name                      inside an agent run
error.type                             on failure

Graph run spans
gen_ai.operation.name                  "invoke_workflow" or "invoke_agent"
gen_ai.agent.name                      with asAgent
gen_ai.agent.description               with asAgent, when given
error.type                             on failure

galdor.*
galdor.run.id                          run ID
galdor.node.name                       graph node name
galdor.step                            step counter inside the run
galdor.state.type                      runtime type name of the graph state
galdor.span.label                      label set with withSpanLabel
galdor.provider.streaming              bool, true for stream() calls
galdor.response.stop_reason            galdor's stop reason ("end_turn", "tool_use", ...)
galdor.request.tool_choice             the request's tool choice (captureContent only)
galdor.request.provider_tools          JSON: the request's provider tools (captureContent only)
galdor.usage.web_searches              int, web searches a provider tool ran, when reported
galdor.tool.input_size_bytes           int
galdor.tool.output_size_bytes          int
```

`gen_ai.provider.name` maps the adapter's `name()` to the conventions' value: `google` and `gemini` become `gcp.gemini`, `vertex` becomes `gcp.vertex_ai`, `bedrock` becomes `aws.bedrock`, `xai` and `grok` become `x_ai`, and `moonshot` becomes `moonshot_ai`; any other name is recorded as is.

To pick out spans by kind of work, filter on `gen_ai.operation.name`, not the span name: the name carries the model or tool. `operationOf(name, attrs)` does that for stored spans, and also recognizes the spans earlier galdor versions recorded (`galdor.provider.generate`, `galdor.provider.stream`, `galdor.tool.execute`, `galdor.graph.run`), so the dashboard, `galdor scry` and replay keep reading older runs:

```ts
import { OperationChat, operationOf } from "@galdor/core/observability";

const modelCalls = store.spansForRun(runId).filter((s) => operationOf(s.name, s.attributes) === OperationChat);
```

The constants for the names and attributes earlier versions recorded (`SpanProviderGenerate`, `AttrGenAIPrompt`, `AttrGenAICompletion`, `AttrGenAIReasoning`, `AttrGenAISystem`, `AttrGaldorProvider`, …) are still exported, marked deprecated, for code that reads older runs.

A tool that runs through `executeCalls` (as the ReAct agent's tools do) can read the model's call ID with `callIdFromContext(ctx)` from `@galdor/core/tool`.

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

`galdor scry show <run-id>` prints a run's span tree with node names, provider, tokens and tool names; `galdor scry stats --by provider|model` rolls up latency and tokens over model-call spans. The dashboard (`@galdor/dashboard`, or `galdor ui`) renders runs, spans and a step-by-step view that shows each step's model calls, streamed or not, with their captured content. All of them read runs recorded in the current form and in the one earlier versions used.

## Exporting elsewhere

Nothing here locks you into SQLite. `setupTracing` is a convenience that wires an exporter to a tracer; if you already run an OTel pipeline, build your own `TracerProvider` with your own exporter and hand the resulting tracer to `instrumentProvider`. The instrumentation only needs a `Tracer` (and, for metrics, a `Meter`).

## Gotchas

- **`shutdown()` is not optional.** Spans are buffered. A process that exits without it loses whatever hadn't been flushed.
- **Filter on `gen_ai.operation.name`, not span names.** `chat claude-haiku-5-5` and `chat gpt-6-luna` are both model calls.
- **Stream spans end when the consumer finishes iterating** — drains the stream, breaks out of the loop, or the context's signal aborts — not when `stream()` is called. Token usage comes from the terminal `MessageStop` event.
- **Span start times have millisecond resolution** (the OpenTelemetry JS SDK takes them from the wall clock). Calls that start within the same millisecond can't be ordered by start time alone.
- **No environment variables are read.** The library takes a path argument; nothing is configured behind your back. (The CLI reads `GALDOR_DB`, but that's the CLI.)
- **Instrumenting is per-object.** `instrumentProvider` traces that provider. A second, unwrapped provider elsewhere in your code is invisible.
- **`checkpointIntervalMs: 0` disables the timer** rather than checkpointing constantly — the one place where zero means off rather than default.
- **Content capture is all-or-nothing per provider.** There's no per-request override; wrap two providers differently if you need both behaviours.

# Graph

A graph is a state machine over a state type you choose. You add nodes that transform the state, edges that decide where to go next, and compile it into a `Runnable`. Agents are built on this — `newReAct` returns exactly what `Graph.compile()` returns — so anything here applies to them too.

The whole point is that control flow is *data*: you can inspect it, render it, pause it, checkpoint it and resume it somewhere else. A `while` loop can't do any of that.

## A first graph

```ts
import { Graph, START, END } from "@galdor/core/graph";
import { userMessage, messageText } from "@galdor/core/schema";
import { newAnthropic } from "@galdor/provider-anthropic";

const provider = newAnthropic({ apiKey: process.env.ANTHROPIC_API_KEY! });

interface S {
  question: string;
  draft: string;
  answer: string;
}

const app = new Graph<S>()
  .addNode("draft", async (s) => {
    const res = await provider.generate({
      model: "claude-haiku-4-5",
      messages: [userMessage(`Answer briefly: ${s.question}`)],
    });
    return { ...s, draft: messageText(res.message) };
  })
  .addNode("polish", async (s) => {
    const res = await provider.generate({
      model: "claude-sonnet-4-5",
      messages: [userMessage(`Tighten this answer:\n\n${s.draft}`)],
    });
    return { ...s, answer: messageText(res.message) };
  })
  .addEdge(START, "draft")
  .addEdge("draft", "polish")
  .addEdge("polish", END)
  .compile();

const out = await app.invoke({ question: "Why is the sky blue?", draft: "", answer: "" });
console.log(out.answer);
```

`S` is yours — a plain interface, no base class to extend. `START` and `END` are sentinel node names; every graph needs an edge from `START` and at least one path to `END`.

## Nodes return new state

```ts
type NodeFunc<S> = (state: S, ctx: RunContext) => S | Promise<S>;
```

A node takes the state and returns the next one. Return a new object rather than mutating the argument — checkpointing snapshots state between steps, and a mutated object makes those snapshots lie about history. `{ ...s, field: value }` is the whole idiom.

Nodes may be sync or async; the runtime awaits either.

## Routing

A plain edge always goes to the same place. When the next node depends on the state, use a router plus a branch map:

```ts
type Router<S> = (state: S) => string;

const app = new Graph<S>()
  .addNode("classify", classify)
  .addNode("refund", handleRefund)
  .addNode("support", handleSupport)
  .addNode("escalate", escalate)
  .addEdge(START, "classify")
  .addConditionalEdges("classify", (s) => s.intent, {
    refund: "refund",
    support: "support",
    unknown: "escalate",
  })
  .addEdge("refund", END)
  .addEdge("support", END)
  .addEdge("escalate", END)
  .compile();
```

The router returns a *label*, not a node name, and the branch map turns labels into nodes. That indirection is what keeps the graph inspectable: the possible destinations are declared up front, so `inspect()` can render them and `compile()` can verify they exist. A router that returns a label outside the map fails with `UnknownBranchLabelError` rather than wandering off.

## Compile validates everything

`compile()` checks the whole graph and throws `CompileError` with **every** problem it found in `.problems`, not just the first:

```ts
try {
  const app = graph.compile();
} catch (err) {
  if (err instanceof CompileError) console.error(err.problems);
  // ["graph: unknown node polish", "graph: node draft has no outgoing edge"]
}
```

Since this happens before any model call, a structurally broken graph costs you nothing.

## Streaming a run

`stream()` yields an event per step:

```ts
for await (const ev of app.stream(initial)) {
  switch (ev.type) {
    case "run_start":      break;
    case "node_start":     console.log(`→ ${ev.node}`); break;
    case "node_end":       console.log(`✓ ${ev.node} (step ${ev.step})`); break;
    case "edge_traversed": console.log(`  next: ${ev.node}`); break;
    case "run_end":        console.log("done", ev.state); break;
    case "error":          console.error(ev.error); break;
  }
}
```

Every event carries `node`, `state` and `step`, so you can drive a progress UI without threading callbacks through your nodes.

**`stream()` never rejects.** A failing run emits a terminal `error` event and the loop ends normally. `invoke()` is the opposite — it throws. Pick based on which you'd rather write.

## Interrupt and resume

Mark nodes as gated and the run stops just before them, saving a checkpoint:

```ts
import { MemoryCheckpointer, InterruptedError } from "@galdor/core/graph";

const app = new Graph<S>()
  .addNode("draft", draft)
  .addNode("send", send)
  .interruptBefore("send")
  .addEdge(START, "draft")
  .addEdge("draft", "send")
  .addEdge("send", END)
  .compile();

const checkpointer = new MemoryCheckpointer<S>();
const runId = crypto.randomUUID();

try {
  await app.invoke(initial, { checkpointer, runId });
} catch (err) {
  if (err instanceof InterruptedError) {
    // `err.node` is "send" — the run is paused, state is saved
  }
}
```

Later — a different process, after a human approved it — resume, optionally editing the state on the way through:

```ts
const saved = await checkpointer.load(runId);
const final = await app.resume({
  checkpointer,
  runId,
  overrideState: { ...saved!.state, draft: approvedText },
});
```

That's the human-in-the-loop primitive: the approval doesn't have to happen in the same process, or the same hour, as the run.

`MemoryCheckpointer` keeps checkpoints in a `Map`, which is right for tests and single-process runs. Implement `Checkpointer<S>` yourself — `save(ck)` and `load(runId)` — to put them in Postgres or Redis and survive a restart.

## Run options

```ts
await app.invoke(initial, {
  signal: AbortSignal.timeout(60_000),
  timeoutMs: 60_000,      // ceiling for the whole run
  nodeTimeoutMs: 10_000,  // ceiling per node
  maxSteps: 50,           // backstop against a graph that won't terminate
  runId: crypto.randomUUID(),
  checkpointer,
  hooks,
  logger,
});
```

`maxSteps` defaults to 100 when left at `0`. It counts node executions, not distinct nodes — a loop that runs forever hits it and throws `MaxStepsError`.

## Hooks

Hooks observe a run without touching node code, and can enrich the context passed downstream:

```ts
import { mergeHooks } from "@galdor/core/graph";

const hooks = mergeHooks(
  traceHooks(tracer),
  {
    beforeNode: (ctx, runId, node, step) => {
      metrics.increment("node.start", { node });
    },
    afterRun: (ctx, runId, final, error) => {
      if (error) alerting.notify(error);
    },
  },
);
```

`beforeRun` and `beforeNode` may return a `RunContext`, which replaces the one the run continues with — that's how tracing threads span context down into nodes without a global.

## Errors

All of them extend `GraphRunError`, which carries the `state` at the moment of failure — so a failed run is debuggable without re-running it:

| Error | Meaning |
|---|---|
| `NodeError` | A node threw. `.node` names it; `.cause` is the original. |
| `RouterError` | A router threw. `.node` names it. |
| `UnknownBranchLabelError` | A router returned a label not in the branch map. |
| `EmptyRouterResultError` | A router returned `""`. |
| `NoOutgoingEdgeError` | Execution reached a node with nowhere to go. |
| `UnknownNodeError` | An edge points at a node that doesn't exist. |
| `MaxStepsError` | The step ceiling was hit. |
| `RunTimeoutError` | `timeoutMs` elapsed. `.elapsedMs` says by how much. |
| `RunAbortedError` | The `AbortSignal` fired. `.reason` carries the abort reason. |
| `InterruptedError` | A gated node was reached. Not a failure — the resume signal. |

```ts
catch (err) {
  if (err instanceof NodeError) {
    log.error({ node: err.node, cause: err.cause, state: err.state });
  }
}
```

## Inspecting

`inspect()` returns a serialisable description of nodes, edges and conditional branches:

```ts
const spec = app.inspect();
```

That's what the dashboard renders as a DAG, and what `recordGraphSpec` writes to the span store so a trace can be viewed against the graph that produced it.

## Gotchas

- **Don't mutate the state argument.** Return a new object. Checkpoints and event `state` snapshots both assume you did.
- **`InterruptedError` is control flow, not failure.** If you catch broadly and log every error as a problem, gated runs will look broken.
- **`maxSteps: 0` means 100.** Like the other numeric options, non-positive means "use the default".
- **`stream()` swallows what `invoke()` throws.** Handle the `error` event, or you'll silently treat a failed run as complete.
- **Branch-map labels are not node names.** They can be, but the map is what makes it legal. Adding a case to the router without adding it to the map is a runtime error, not a compile one.

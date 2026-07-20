# Human in the loop

Some actions shouldn't happen without a person agreeing first — issuing a refund, sending an email to a customer, merging a change. The naive version is to block on a prompt, which means the run holds a process open for however long the reviewer takes.

The alternative: pause the graph, persist its state, and resume from a different process once approval arrives. The approval doesn't have to happen in the same request, the same process, or the same day.

## Gate the node

Mark the node that needs approval with `interruptBefore`. The run stops just before entering it and saves a checkpoint:

```ts
import { Graph, START, END, InterruptedError, MemoryCheckpointer } from "@galdor/core/graph";

interface S {
  request: string;
  draft: string;
  sent: boolean;
}

const app = new Graph<S>()
  .addNode("draft", async (s) => ({ ...s, draft: await composeReply(s.request) }))
  .addNode("send", async (s) => { await email.send(s.draft); return { ...s, sent: true }; })
  .interruptBefore("send")
  .addEdge(START, "draft")
  .addEdge("draft", "send")
  .addEdge("send", END)
  .compile();
```

## Run until it pauses

```ts
const checkpointer = new MemoryCheckpointer<S>();
const runId = crypto.randomUUID();

try {
  await app.invoke({ request: incoming, draft: "", sent: false }, { checkpointer, runId });
} catch (err) {
  if (!(err instanceof InterruptedError)) throw err;
  // Paused before `err.node`. State is saved under `runId`.
  await queueForReview(runId);
}
```

`InterruptedError` is control flow, not failure. Re-throw anything else — a broad `catch` that treats every error as "awaiting approval" will swallow real bugs.

## Resume with the decision

Approval, unchanged:

```ts
const final = await app.resume({ checkpointer, runId });
```

Approval with an edit — the reviewer rewrote the draft:

```ts
const final = await app.resume({
  checkpointer,
  runId,
  overrideState: (s: S) => ({ ...s, draft: reviewerText }),
});
```

`overrideState` receives the checkpointed state and returns the state the run continues with. It's the only place a human's decision enters, which makes it the only place to audit.

Rejection needs no framework support: don't resume. The checkpoint expires with whatever retention your checkpointer implements.

## Persisting across processes

`MemoryCheckpointer` holds checkpoints in a `Map`, so it dies with the process — fine for tests, useless when approval arrives tomorrow. Implement the interface against real storage:

```ts
import type { Checkpointer, Checkpoint } from "@galdor/core/graph";

class SQLCheckpointer<S> implements Checkpointer<S> {
  async save(ck: Checkpoint<S>): Promise<void> {
    await db.query(
      `insert into checkpoints (run_id, payload, created_at) values ($1, $2, now())
       on conflict (run_id) do update set payload = $2, created_at = now()`,
      [ck.runId, JSON.stringify(ck)],
    );
  }

  async load(runId: string): Promise<Checkpoint<S> | undefined> {
    const row = await db.query(`select payload from checkpoints where run_id = $1`, [runId]);
    return row ? (JSON.parse(row.payload) as Checkpoint<S>) : undefined;
  }
}
```

Two methods, and the state has to survive `JSON.stringify` — which it will if your nodes return plain objects, and won't if you stashed a `Map` or a class instance in there.

## Gating on a condition

Approval is often only needed above a threshold. Route instead of gating unconditionally:

```ts
const app = new Graph<S>()
  .addNode("assess", assess)
  .addNode("approve", (s) => s)      // gated, does nothing itself
  .addNode("refund", issueRefund)
  .interruptBefore("approve")
  .addEdge(START, "assess")
  .addConditionalEdges("assess", (s) => (s.amount > 100 ? "review" : "auto"), {
    review: "approve",
    auto: "refund",
  })
  .addEdge("approve", "refund")
  .addEdge("refund", END)
  .compile();
```

Small refunds run straight through. Large ones pause at `approve`, which exists purely to be a place to stop.

## Approving an agent's tool call

Agents are graphs, so the same mechanism applies — but their nodes are internal. Rather than gating inside the agent, put the risky action behind a graph you control: let the agent decide *what* to do and return it as structured state, then gate the node that carries it out.

```ts
const app = new Graph<S>()
  .addNode("decide", async (s) => ({ ...s, action: await agentDecides(s) }))
  .addNode("execute", async (s) => ({ ...s, result: await perform(s.action) }))
  .interruptBefore("execute")
  .addEdge(START, "decide")
  .addEdge("decide", "execute")
  .addEdge("execute", END)
  .compile();
```

The reviewer sees a concrete action, not a transcript to interpret.

## Gotchas

- **Don't resume without a checkpointer.** `resume` loads from one; calling it with a different instance than the run used finds nothing.
- **`runId` is the key.** Generate it before the run and store it wherever the review lives. Without it the checkpoint is unreachable.
- **State must be serialisable** if the checkpointer persists it. Plain objects, arrays and primitives; not `Map`, `Set`, `Date` round-trips or class instances.
- **`interruptBefore` won't accept `START` or `END`,** and a node name that doesn't exist is a `CompileError` — caught at compile time, not at the pause.
- **Resuming twice runs the action twice.** Nothing marks a checkpoint as consumed. If a double-approval is possible in your UI, make the gated node idempotent.

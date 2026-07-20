# Multi-agent

One agent with twenty tools does worse than three agents with six each. The prompt gets long, tool descriptions blur together, and the model picks the wrong one. Splitting the work keeps each context focused.

It also costs more — every hop is a model call — so split when a single agent is measurably failing, not on principle.

## Supervisor: one router, several specialists

A router model reads the request, picks a worker, gets its answer, and decides what's next. Control always returns to the middle, which makes it easy to reason about and easy to log.

```ts
import { runSupervisor } from "@galdor/core/council";
import { run } from "@galdor/core/agent";

const answer = await runSupervisor({
  provider,
  model: "claude-sonnet-4-5",
  maxHops: 8,
  workers: [
    {
      name: "sql",
      description: "answers questions about orders, refunds and payments from the database",
      run: async (task) => queryDatabase(task),
    },
    {
      name: "docs",
      description: "searches internal documentation and policy",
      run: (task, signal) => run(docsAgentCfg, task, { ...(signal ? { signal } : {}) }),
    },
    {
      name: "writer",
      description: "turns findings into a short note for a customer",
      run: (task, signal) => run(writerCfg, task, { ...(signal ? { signal } : {}) }),
    },
  ],
}, "Why did refunds spike last week? Write a note for the team.");
```

Workers are just async functions. `sql` above isn't an agent at all — it's a database query wearing the same interface, which is often the right answer for anything deterministic.

The `description` is what the router reads to choose. It's a prompt, and vague descriptions are the first cause of bad routing.

### Seeing the path

Use `newSupervisor` when you want the state rather than just the answer:

```ts
const supervisor = newSupervisor(cfg);
const state = await supervisor.invoke({
  input: question,
  history: [], final: "", hops: 0, next: "", nextTask: "",
});

for (const step of state.history) {
  console.log(`${step.worker}(${step.task}) → ${step.output.slice(0, 80)}`);
}
```

`history` is the audit trail — which specialist ran, what it was asked, what it returned. It's the first thing to look at when the answer is wrong.

## Swarm: agents hand off to each other

No central router. Whoever holds the conversation decides who gets it next, and handoffs appear to the model as ordinary tools named `handoff_to_<name>`.

```ts
import { runSwarm } from "@galdor/core/council";

const answer = await runSwarm({
  start: "triage",
  maxHops: 10,
  agents: [
    {
      name: "triage",
      description: "works out what the customer needs",
      provider, model: "claude-haiku-4-5",
      handoffs: ["billing", "technical"],
    },
    {
      name: "billing",
      description: "refunds, invoices, payment problems",
      provider, model: "claude-sonnet-4-5",
      tools: billingTools,
      handoffs: ["technical"],
    },
    {
      name: "technical",
      description: "product bugs and integrations",
      provider, model: "claude-sonnet-4-5",
      tools: engineeringTools,
      handoffs: ["billing"],
    },
  ],
}, "I was charged twice and my webhook stopped firing");
```

The conversation is **shared**. When `triage` hands to `billing`, billing sees everything the customer already said — so the customer isn't asked to repeat themselves, which is the failure that makes routed support systems infuriating.

Triage runs on a cheap model because all it does is route. Specialists run on a stronger one because they do the work.

## Choosing

| | Supervisor | Swarm |
|---|---|---|
| Routing | One model call per hop | None — the active agent decides |
| Workers | Any async function | Full agent configs |
| Conversation | Router holds it; workers get a task string | Shared across all agents |
| Debugging | `history` shows every decision | Read the message trail |
| Best for | A fixed set of capabilities | Conversational flows |

Start with supervisor. It's easier to debug, workers can be plain functions, and the routing decisions are explicit. Move to swarm when the extra call per hop is measurable and the flow is genuinely conversational.

## Both cap their hops

Neither will loop forever, but they fail differently:

```ts
import { NodeError } from "@galdor/core/graph";
import { MaxHopsExceededError } from "@galdor/core/council";

try {
  const answer = await runSupervisor(cfg, question);
} catch (err) {
  if (err instanceof NodeError && err.cause instanceof MaxHopsExceededError) {
    log.warn(`gave up after ${err.cause.hops} hops`);
    return fallbackResponse;
  }
  throw err;
}
```

Council errors arrive **wrapped in a graph `NodeError`**, so always check `.cause`. Two agents that hand back and forth will burn hops until the cap, and the cap is the only thing that stops them — `maxHops: 8` by default.

## Tracing it

Multi-agent runs are where tracing stops being optional. Three agents and eight hops is not something you reconstruct from logs:

```ts
const { tracer, shutdown } = setupTracing("./traces.db");

const answer = await runSupervisor({
  provider: instrumentProvider(rawProvider, tracer),
  model,
  workers,
}, question);

await shutdown();
```

Every hop becomes a span with its own timing, so "why did that take nine seconds" has an answer.

## Gotchas

- **Descriptions are prompts.** A supervisor that keeps choosing wrong usually has vague worker descriptions, not a bad model.
- **A worker that isn't an agent is fine, and often better.** Deterministic work belongs in a function.
- **Swarm handoffs must be declared.** An invented `handoff_to_legal` comes back as a tool-result error the model has to recover from.
- **`maxHops` counts the first activation in a swarm.** `maxHops: 3` allows the starting agent plus two handoffs.
- **A swarm agent that exhausts its inner `maxIterations` throws** — unlike a ReAct agent, which sets a flag and returns partial text.
- **Every hop costs a call.** Two agents will not outperform one until the single agent is actually failing; measure before splitting.

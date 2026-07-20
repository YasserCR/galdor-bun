# Council

Sometimes one agent with twelve tools is worse than three agents with four each. Splitting the work keeps each prompt focused and each toolset small. `@galdor/core/council` ships two ways to split it.

**Supervisor** — a router picks a worker, the worker returns, the router picks again. Control always comes back to the middle. Use it when you can describe the specialists and want one place deciding.

**Swarm** — agents hand off to each other directly. Whoever holds the conversation decides who gets it next. Use it when the path is genuinely conversational and a central router would just be in the way.

## Supervisor

Workers are plain async functions. They don't have to be agents — anything that takes a task and returns a string qualifies:

```ts
import { newSupervisor, runSupervisor } from "@galdor/core/council";
import { run } from "@galdor/core/agent";

const final = await runSupervisor({
  provider,
  model: "claude-sonnet-4-5",
  workers: [
    {
      name: "researcher",
      description: "searches internal docs and returns findings",
      run: (task, signal) => run(researchCfg, task, { ...(signal ? { signal } : {}) }),
    },
    {
      name: "writer",
      description: "turns findings into prose for customers",
      run: (task, signal) => run(writerCfg, task, { ...(signal ? { signal } : {}) }),
    },
    {
      name: "sql",
      description: "answers questions about the orders database",
      run: async (task) => queryDatabase(task),   // not an agent at all
    },
  ],
  maxHops: 8,
}, "Why did refunds spike last week? Draft a note for the team.");
```

The `description` is what the router reads to choose. It's a prompt, not a comment — write it for the model.

For a `Runnable` instead of a one-shot call, use `newSupervisor(cfg)` and `invoke` it with a full state:

```ts
const supervisor = newSupervisor(cfg);
const state = await supervisor.invoke({
  input: question,
  history: [], final: "", hops: 0, next: "", nextTask: "",
});

for (const step of state.history) {
  console.log(`${step.worker}: ${step.task} → ${step.output.slice(0, 60)}`);
}
```

`history` is the audit trail — every worker invoked, the task it was given, and what it returned.

### Configuration

```ts
interface SupervisorConfig {
  provider: Provider;      // required
  model: string;           // required
  workers: Worker[];       // non-empty, unique names
  maxHops?: number;        // default 8
  systemPrompt?: string;   // must still produce the routing JSON
}
```

Worker names must match `[A-Za-z0-9_-]+` and can't be `START`, `END` or `supervisor`. The router replies in JSON — `{"worker": "...", "task": "..."}` to delegate, `{"final": "..."}` to finish — so a replacement `systemPrompt` has to keep asking for that shape.

Running out of hops throws `MaxHopsExceededError`, wrapped in a `NodeError`. Check `.cause`:

```ts
catch (err) {
  if (err instanceof NodeError && err.cause instanceof MaxHopsExceededError) {
    log.warn(`gave up after ${err.cause.hops} hops`);
  }
}
```

## Swarm

Each agent is a full model configuration with its own tools and its own list of who it may hand off to:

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
      description: "product bugs and integration questions",
      provider, model: "claude-sonnet-4-5",
      tools: engineeringTools,
      handoffs: ["billing"],
    },
  ],
}, "I was charged twice and the webhook stopped firing");
```

Handoffs are exposed to the model as synthetic tools named `handoff_to_<name>`, alongside the agent's real tools. So handing off is just another tool call — the model needs no special protocol, and an agent with `handoffs: []` simply never sees the option.

The conversation is shared. `SwarmState.messages` carries across handoffs, so the next agent sees what the customer already said and doesn't ask twice.

### Configuration

```ts
interface SwarmAgent {
  name: string;              // [A-Za-z0-9_-]+
  description: string;
  provider: Provider;        // required
  model: string;             // required
  tools?: Registry;          // omit for a pure router
  handoffs: string[];        // required property; [] is valid
  systemPrompt?: string;     // the handoff list is appended regardless
  maxIterations?: number;    // inner tool loop per activation, default 6
}

interface SwarmConfig {
  agents: SwarmAgent[];      // non-empty, unique names
  start: string;             // must name a registered agent
  maxHops?: number;          // default 8, counts the first activation
}
```

Construction is strict, and everything below throws before a single token is spent: an unknown or self-referential handoff target, a `start` that names no agent, a duplicate name, a reserved name, or one of your own tools called `handoff_to_something`.

## Choosing

| | Supervisor | Swarm |
|---|---|---|
| Who routes | One model, every hop | Whichever agent is active |
| Workers | Any async function | Full agent configs |
| Conversation | Router holds it; workers get a task string | Shared across every agent |
| Costs | One routing call per hop | No routing overhead |
| Best when | You can enumerate the specialists | The path is conversational |

Supervisor spends an extra model call per hop to decide. Swarm doesn't, but gives up central control — an agent that hands off in a circle burns hops until the cap.

## Gotchas

- **Council errors arrive wrapped.** `MaxHopsExceededError` and `UnknownHandoffTargetError` are thrown from trap nodes, so you get a graph `NodeError` and have to look at `.cause`.
- **`maxHops` counts the first activation in a swarm.** `maxHops: 3` allows the starting agent plus two handoffs.
- **Descriptions are prompts.** A vague `description` produces vague routing, and it's the first thing to fix when a supervisor keeps choosing wrong.
- **An undeclared handoff isn't honoured.** If a model invents `handoff_to_legal`, it comes back as a tool-result error the model has to recover from — not a crash.
- **Per-agent `maxIterations` exhaustion throws.** Unlike a ReAct agent, which sets a flag and returns partial text, a swarm agent that spins through its inner loop fails the run.

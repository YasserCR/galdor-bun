# Agent

An agent is a loop: send the conversation to the model, run whatever tools it asks for, feed the results back, repeat until it answers. `@galdor/core/agent` ships two of them, and both are ordinary `Runnable`s — the same thing `Graph.compile()` returns — so anything you can do with a graph you can do with an agent.

## ReAct

Reason, act, observe. The loop runs until the model replies without requesting a tool.

```ts
import { z } from "zod";
import { newReAct, seedState } from "@galdor/core/agent";
import { defineTool, Registry } from "@galdor/core/tool";
import { newAnthropic } from "@galdor/provider-anthropic";

const search = defineTool({
  name: "search",
  description: "search the product catalogue",
  input: z.object({ query: z.string() }),
  handler: async ({ query }) => db.search(query),
});

const react = newReAct({
  provider: newAnthropic({ apiKey: process.env.ANTHROPIC_API_KEY! }),
  model: "claude-sonnet-4-5",
  tools: new Registry(search),
});

const final = await react.invoke(seedState("do we stock the blue one?"));
console.log(final.finalText);
```

### Configuration

```ts
interface Config {
  provider: Provider;        // required
  model: string;             // required
  tools?: Registry;          // when set, its definitions ride along on every turn
  maxIterations?: number;    // model↔tool cycles. Default 10
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  stopSequences?: string[];
  forceToolUse?: boolean;    // the first turn must call a tool
  inputGuards?: InputGuard[];    // vet user messages before the model
  outputGuards?: OutputGuard[];  // vet model messages before they're returned
}
```

Invalid combinations throw at construction rather than failing mid-run: no provider, no model, `forceToolUse` without `tools`, or `tools` on a provider whose `capabilities().toolCalling` is false.

### State

`State` has four required fields, which is why `seedState` exists:

```ts
interface State {
  messages: Message[];
  finalText: string;
  iterations: number;
  stoppedAtIterationCap: boolean;
}

seedState("what is the status of order 41?");
seedState("summarise this", ["You are terse.", "Never speculate."]);
```

System prompts are prepended in order; empty strings are skipped.

`State` also has two optional fields, `inputGuarded` and `inputGuardedDigest`, used by input guards to remember how much of the conversation has been vetted; leave them out when you build a state yourself, and carry them over with the rest of a state you reuse. Trimming or reordering `messages` between invocations is detected, and every user message still present is vetted again.

### Hitting the cap

`stoppedAtIterationCap` is the field to check. When the loop runs out of iterations with tool calls still pending, `finalText` holds a best-effort partial answer and the flag is set:

```ts
const final = await react.invoke(seedState(question));
if (final.stoppedAtIterationCap) {
  log.warn("agent ran out of iterations", { iterations: final.iterations });
}
```

The `run` shorthand turns that case into an exception instead, since it only returns a string and has nowhere to put the flag:

```ts
import { run, MaxIterationsError } from "@galdor/core/agent";

try {
  const answer = await run(cfg, "what is the status of order 41?");
} catch (err) {
  if (err instanceof MaxIterationsError) {
    console.log("partial:", err.finalText);   // the work isn't lost
  }
}
```

## Plan and execute

Plan the steps up front, execute them one at a time, then re-plan with what was learned. Better than ReAct when a task has real structure and worse when it doesn't — the planning round trip is pure overhead on "what's the weather".

```ts
import { newPlanAndExecute } from "@galdor/core/agent";

const agent = newPlanAndExecute({
  provider,
  model: "claude-sonnet-4-5",
  tools: registry,
  maxIterations: 8,       // plan/execute/replan cycles
  maxStepIterations: 6,   // the inner loop, per step
});

const final = await agent.invoke({
  input: "migrate the staging database and report what changed",
  plan: [], past: [], final: "", iter: 0,
});
```

There's no seeder here — spell out the initial state.

Each phase can use its own model, which is where the cost savings are: plan with a strong model, execute with a cheap one.

```ts
newPlanAndExecute({
  plannerProvider: anthropic,   plannerModel: "claude-opus-4-8",
  executorProvider: anthropic,  executorModel: "claude-haiku-4-5",
  replannerProvider: anthropic, replannerModel: "claude-sonnet-4-5",
});
```

`provider` and `model` are required *unless* you supply all three roles. Mix and match — a top-level `provider` with only `plannerModel` overridden works fine. The `plannerPrompt` and `replannerPrompt` defaults are overridable, but a replacement has to keep producing the same shape the parser expects.

## Guardrails

Both configs take `inputGuards` and `outputGuards` — named checks that veto a message by throwing. ReAct vets each user message before it first reaches the model, and every assistant message the model produces. Plan-and-execute vets the request before the planner, every executor turn, and the final answer.

```ts
import { llmJudge } from "@galdor/core/guardrail";

const react = newReAct({
  provider,
  model: "claude-sonnet-4-5",
  inputGuards: [noPII],   // any InputGuard, e.g. one built with defineInputGuard
  outputGuards: [llmJudge({ provider, model: "claude-haiku-4-5", rule: "block any reply that reveals a secret" })],
});
```

A veto fails the run; check it with `isBlocked(err)`. See [Guardrail](guardrail.md) for building guards and telling blocks apart from judge outages.

## Running them

Both constructors return `Runnable<S>`:

```ts
await react.invoke(state, opts);      // Promise<S>
for await (const ev of react.stream(state, opts)) { /* ... */ }
await react.resume(opts);             // continue from a checkpoint
react.inspect();                      // the graph spec, for rendering
```

`RunOptions` covers `signal`, `timeoutMs`, `nodeTimeoutMs`, `runId`, `checkpointer`, `hooks`, `logger`, `maxSteps` and `overrideState`.

```ts
const final = await react.invoke(seedState(q), {
  signal: AbortSignal.timeout(30_000),
  runId: crypto.randomUUID(),
});
```

**`stream()` doesn't reject.** A run that fails emits a terminal error event rather than throwing, so the loop always finishes and you handle failure in the same place you handle everything else:

```ts
for await (const ev of react.stream(seedState(q))) {
  if (ev.type === "error") return handle(ev.error);
}
```

## Gotchas

- **Omit optional fields, don't pass `undefined`.** The package is built with `exactOptionalPropertyTypes`, so `{ signal: undefined }` is a type error where leaving `signal` out is fine. Spread conditionally: `...(signal ? { signal } : {})`.
- **`maxIterations: 0` means "use the default", not "don't iterate".** Any non-positive value falls back — 10 for ReAct, 8 for plan-and-execute. ReAct rejects negatives outright; the others quietly coerce.
- **`maxSteps` is a separate ceiling.** Each constructor derives it from `maxIterations` (`maxIterations * 3 + 4` for ReAct) as a backstop against a graph that won't terminate. Override it per call through `RunOptions` if a run legitimately needs more hops.
- **`finalText` can be set even when the cap was hit.** Check `stoppedAtIterationCap` before treating it as a complete answer.
- **A tool that throws doesn't stop the agent.** The failure becomes a tool result the model reads and reacts to. If a failure should abort the run, throw from a hook or check the results yourself.

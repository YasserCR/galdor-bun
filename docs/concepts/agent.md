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
  providerTools?: ProviderTool[]; // web search, fetch, code the provider runs
  maxIterations?: number;    // model↔tool cycles. Default 10
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  stopSequences?: string[];
  forceToolUse?: boolean;    // "required" until a tool has run
  inputGuards?: InputGuard[];    // vet user messages before the model
  outputGuards?: OutputGuard[];  // vet model messages before they're returned

  compact?: Compactor;       // shorten the conversation before each model call
  tokenBudget?: number;      // stop once the run has used this many tokens

  needsApproval?: (call: ToolCall) => boolean;                                  // calls a person must approve
  approve?: (call: ToolCall, ctx: RunContext) => Approval | Promise<Approval>;  // ask while the run waits

  clientTools?: ToolDef[];          // tools the caller runs itself
  onStream?: (event: Event) => void; // stream each model call
}
```

Invalid combinations throw at construction rather than failing mid-run: no provider, no model, `forceToolUse` without `tools`, `tools` on a provider whose `capabilities().toolCalling` is false, `needsApproval` or `approve` without `tools`, a negative `tokenBudget`, or a client tool that has no name, repeats a name, or shares a name with a tool in `tools`.

`forceToolUse` forces the first model turn after each user message: once a tool result follows that message, the choice is `auto` and the model can answer. Some models reject a forced tool choice and get `auto` instead (see the provider's docs), so on them `forceToolUse` does not guarantee the first tool call; name the tool in the system prompt as well.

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

The loop fills in more optional fields as it runs:

```ts
interface State {
  // ...the four above, plus:
  usage?: Usage;                        // tokens the run's model calls reported
  stoppedAtBudget?: boolean;            // the loop stopped at tokenBudget
  compactions?: number;                 // how often `compact` shortened the conversation
  approvals?: Record<string, Approval>; // decisions on tool calls, by call ID
}

interface Approval {
  approved: boolean;
  reason?: string;   // passed on to the model with a denial
}

pendingToolCalls(state); // the latest turn's tool calls that no result answers yet
```

`State` also has two optional fields, `inputGuarded` and `inputGuardedDigest`, used by input guards to remember how much of the conversation has been vetted; leave them out when you build a state yourself, and carry them over with the rest of a state you reuse. Trimming or reordering `messages` between invocations is detected, and every user message still present is vetted again.

### Hitting the cap

`stoppedAtIterationCap` is the field to check. When the loop runs out of iterations with tool calls still pending, or on a paused turn the provider had yet to finish, `finalText` holds a best-effort partial answer and the flag is set:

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

### Keep long conversations inside the context window

Set `compact` to shorten the conversation before each model call. [`@galdor/core/compact`](compact.md) provides two compactors: `window(n)` keeps the system messages and the last `n` messages, and `summarize` replaces older turns with a model-written summary once the conversation passes a token threshold. The shortened conversation replaces `state.messages`, and `state.compactions` counts how often it happened.

```ts
import { summarize } from "@galdor/core/compact";

const react = newReAct({
  provider,
  model: "claude-sonnet-5-5",
  tools,
  compact: summarize({ provider, model: "claude-haiku-5-5", threshold: 150_000 }),
});
```

A compactor that throws fails the run with an error that starts with `agent: compact:`.

### Cap what a run spends

`state.usage` totals the tokens the run's model calls reported, across invocations when you carry the state over. Set `tokenBudget` to stop the loop before a model call once the total (input plus output) reaches the budget. The returned state has `stoppedAtBudget` set; `run` throws `TokenBudgetError` instead, with the last text the model produced on its `finalText`. A single call can go past the budget, so leave room for one.

```ts
import { run, TokenBudgetError } from "@galdor/core/agent";

try {
  await run({ provider, model, tools, tokenBudget: 200_000 }, task);
} catch (err) {
  if (err instanceof TokenBudgetError) console.log("partial:", err.finalText);
}
```

### Approve tool calls before they run

`needsApproval` picks the tool calls a person must approve. There are two ways to collect the decision.

When a person can answer right away, as in a terminal, set `approve`. The loop asks it for each selected call and waits. With `approve` and no `needsApproval`, every call is asked about. Throwing from `approve` fails the run.

```ts
const react = newReAct({
  provider,
  model,
  tools,
  needsApproval: (call) => call.name === "send_email",
  approve: async (call) => ({
    approved: await askOnTerminal(`Run ${call.name} with ${JSON.stringify(call.arguments)}?`),
    reason: "declined at the terminal",
  }),
});
```

When the answer comes later, from a UI or a chat message, leave `approve` unset. The run pauses before running tools and throws the graph's `InterruptedError`, whose `state` is the paused `State`. Read the waiting calls with `pendingToolCalls`, record a decision for each in `approvals`, keyed by call ID, and continue. With a checkpointer, continue through `resume` with `overrideState`. Without one, invoke again with the paused state: the pending calls run without another model call.

```ts
import { InterruptedError } from "@galdor/core/graph";
import { pendingToolCalls, type State } from "@galdor/core/agent";

let state = seedState(task);
try {
  state = await react.invoke(state);
} catch (err) {
  if (!(err instanceof InterruptedError)) throw err;
  const paused = err.state as State;
  const approvals: State["approvals"] = {};
  for (const call of pendingToolCalls(paused)) {
    approvals[call.id] = { approved: await reviewer.approves(call) };
  }
  state = await react.invoke({ ...paused, approvals });
}
```

A denied call does not run. The model receives a tool result that says it was denied, with the reason when there is one. Resuming through a checkpointer without a decision for every waiting call fails with `ApprovalPendingError` (on the `cause` of the `NodeError` the run throws); invoking again without one just pauses again. See [Human in the loop](../patterns/human-in-the-loop.md) for the checkpointed flow.

### Tools the caller runs

`clientTools` declares tools, as plain `ToolDef`s, that the model can call but that run outside the agent, for example in a browser. They are offered to the model next to `tools`. When the model calls one, the loop first runs its other calls from `tools`, then stops. The calls left are `pendingToolCalls(state)`. Append a tool-result message for each and invoke again with the state. `run` throws `ClientToolCallsError` in that case, with the calls on its `calls` field.

```ts
import { toolResultMessage } from "@galdor/core/schema";

const react = newReAct({
  provider,
  model,
  tools,
  clientTools: [{ name: "confirm", description: "ask the user to confirm", schema: { type: "object" } }],
});
let state = await react.invoke(seedState(task));
const results = await Promise.all(pendingToolCalls(state).map(async (c) => toolResultMessage(c.id, await ui.run(c))));
state = await react.invoke({ ...state, messages: [...state.messages, ...results] });
```

### Stream the model's reply

Set `onStream` to stream each model call, when the provider's `capabilities().streaming` is true, and receive every provider `Event` as it arrives: text deltas, tool-call deltas, start and stop. The reply is assembled from the events afterwards, so `outputGuards` vet it only after its text has been passed on. With a provider that does not stream, `onStream` is not called and the loop uses `generate`.

```ts
await run({ provider, model, onStream: (ev) => ev.contentDelta && process.stdout.write(ev.contentDelta) }, task);
```

This is different from `react.stream()`, which yields graph events (node starts and ends) rather than model tokens.

### Let the provider search the web or run code

`providerTools` declares tools the provider runs on its own servers, such as web search. Every model call in the run carries them, next to `tools`. When the provider pauses a long turn (`StopReason.PauseTurn`), the loop resumes it on its own; each resumption counts toward `maxIterations` and `tokenBudget`, and `finalText` holds the text of the whole turn. See [Provider tools](provider-tools.md).

```ts
import { ProviderToolKind } from "@galdor/core/schema";

const react = newReAct({
  provider,
  model: "claude-haiku-4-5",
  tools: registry,
  providerTools: [{ kind: ProviderToolKind.WebSearch }],
});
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

`providerTools` gives the executor of each step tools the provider runs itself, such as web search; the planner and replanner run without them, and a step's result is the executor's text. See [Provider tools](provider-tools.md).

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
- **Tokens spent compacting are not in `state.usage`.** Count them with the `onUsage` option of `summarize`.
- **A paused run must be continued with its state.** After an approval pause, invoking with a fresh conversation starts over. Keep the paused state, or use a checkpointer.
- **`run` throws for every early stop.** `MaxIterationsError`, `TokenBudgetError` and `ClientToolCallsError` each carry the last `finalText`; drive the runnable directly when you need the whole state.
- **A tool that throws doesn't stop the agent.** The failure becomes a tool result the model reads and reacts to. If a failure should abort the run, throw from a hook or check the results yourself.

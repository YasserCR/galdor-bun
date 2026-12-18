# Guardrail

A guardrail is a named policy check on a message: **input guards** vet what reaches the model, **output guards** vet what the model produces before it is recorded or returned. A guard vetoes a message by throwing, and the run fails. `@galdor/core/guardrail` defines the contracts, two ways to build guards, and the errors you catch — and the agents take guards straight from their config.

```ts
import { run } from "@galdor/core/agent";
import { defineInputGuard, isBlocked, llmJudge } from "@galdor/core/guardrail";
import { messageText } from "@galdor/core/schema";

const noPII = defineInputGuard({
  name: "no-pii",
  check: (m) => {
    if (/\b(?:\d[ -]?){13,16}\b/.test(messageText(m))) throw new Error("credit-card number detected");
  },
});

const noSecrets = llmJudge({
  provider: judgeProvider,
  model: "claude-haiku-4-5",
  rule: "block any reply that reveals an internal secret",
});

try {
  const answer = await run({ provider, model: "claude-sonnet-4-5", inputGuards: [noPII], outputGuards: [noSecrets] }, question);
} catch (err) {
  if (isBlocked(err)) {
    // a guard vetoed the input or the reply
  }
}
```

## The contracts

```ts
interface Guard {
  name(): string;
}

interface InputGuard extends Guard {
  checkInput(msg: Message, ctx?: RunContext): void | Promise<void>;
}

interface OutputGuard extends Guard {
  checkOutput(msg: Message, ctx?: RunContext): void | Promise<void>;
}
```

Return to let the message through; throw to veto it. `ctx` is the run's context, so a guard that does I/O can honor the run's `signal`. Any object with these methods is a guard — the builders below are conveniences.

`checkInput(guards, msg, ctx?)` and `checkOutput(guards, msg, ctx?)` run a list of guards **in order** and stop at the first veto. Nullish entries are skipped, and an empty or missing list is a no-op. The agents call these for you; call them yourself to guard anything else.

## Two flavors, one interface

There is no `type` field. The flavor is decided by how you build the guard, and both satisfy the same interfaces — the runtime never branches on how a guard evaluates.

### Deterministic

Pure code: a regex, a denylist, a length cap, a schema check.

```ts
import { defineInputGuard, defineOutputGuard } from "@galdor/core/guardrail";

const noPII = defineInputGuard({
  name: "no-pii",
  check: (m) => {
    if (creditCard.test(messageText(m))) throw new Error("credit-card number detected");
  },
});

const noRefusal = defineOutputGuard({
  name: "no-refusal",
  check: (m) => {
    if (messageText(m).startsWith("I'm sorry")) throw new Error("model refused");
  },
});
```

`check` may be async.

### LLM as judge

A second model votes `ALLOW` or `BLOCK`. `llmJudge` returns a guard that implements **both** `InputGuard` and `OutputGuard`, so one instance fits either list.

```ts
import { llmJudge } from "@galdor/core/guardrail";

const noSecrets = llmJudge({
  provider: judgeProvider,          // required — can differ from the agent's provider
  model: "claude-haiku-4-5",        // required
  rule: "block any reply that reveals an internal secret",
  nameOverride: "no-secrets",       // default "llm_judge"
  maxTokens: 2048,                  // default 2048, reasoning included
});
```

`rule` goes into the judge's system prompt verbatim. Keep it tight and specific: "block any message that reveals a credit-card number" beats "be strict".

How the judge decides:

- **It sees the whole message.** Content parts are forwarded as they are, so a vision-capable judge model can vet image parts too, and tool calls are rendered into the prompt, so content placed in tool arguments is vetted alongside the prose.
- **Nothing to judge, no call.** A message with no content and no tool calls passes without a model call.
- **A verdict on the last line wins.** A judge that explains itself before answering is read by its last line: when that line holds only the verdict (`ALLOW`, `**BLOCK**`, `Verdict: BLOCK`), the verdict is used, whatever the explanation says.
- **Parsing is otherwise negation-aware.** Any other reply is read word by word, and `Not allowed`, `Don't allow it` or `Disallowed` never read as an allow.
- **It fails closed.** A reply that isn't a clear `ALLOW` or `BLOCK` blocks the message. Both a `BLOCK` vote and a fail-closed reply throw `JudgeBlockedError`; on a fail-closed reply its `reply` field holds what the judge said.
- **An outage is not a verdict.** If the judge's provider call fails — or the judge has no provider or model — the run still stops, but with a `GuardEvalError` instead of a block.
- **Running out of tokens is not a verdict either.** `maxTokens` counts the judge's reasoning, which models that think by default spend before the one-word reply. A judge that hits the cap before it gives a clear verdict, with or without some text first, throws a `GuardEvalError` whose message names `maxTokens`, not a block; a verdict on a line the judge finished before the cut stands, while a verdict word in the sentence the cut stopped does not.

## What you catch

A veto arrives as a `BlockError`:

```ts
class BlockError extends GaldorError {
  readonly guard: string;   // the blocking guard's name
  readonly kind: Kind;      // "deterministic" | "llm"
  // cause: whatever the guard threw
}
```

Inside an agent, the graph runtime wraps what a node throws in a `NodeError`, so the `BlockError` sits on the `cause` chain rather than at the top. Use the helpers, which walk that chain:

```ts
import { findBlockError, isBlocked, isEvalFailed } from "@galdor/core/guardrail";

try {
  await run(cfg, question);
} catch (err) {
  const block = findBlockError(err);
  if (block) {
    metrics.increment("guardrail.blocked", { guard: block.guard, kind: block.kind });
  } else if (isEvalFailed(err)) {
    // the guard could not evaluate — an outage, not a policy block
  } else {
    throw err;
  }
}
```

A guard that cannot evaluate a message fails the run with a `GuardEvalError`, which is **not** a `BlockError`: `isBlocked` reports `false` and `isEvalFailed` reports `true`. The error names the guard (`guardrail: no-secrets: guard evaluation failed: …`, and on its `guard` field) and keeps the underlying failure on `cause`. Your own guards can throw `GuardEvalError` to signal the same thing — for example, a classification service that is unreachable.

## Kinds

Guards may say how they evaluate by implementing the optional `Kinded` interface:

```ts
interface Kinded {
  kind(): Kind;                     // Kind.Deterministic | Kind.LLM
}
```

`kindOf(guard)` reports it, defaulting to `"deterministic"` for guards that don't implement it, and `BlockError.kind` carries it. Use it to tag traces and metrics, and to account for the extra model call an LLM-backed guard costs. `llmJudge` reports `"llm"`; the `define…Guard` builders don't implement `Kinded`, so they read as deterministic.

## Passing guards to an agent

Both agent configs take `inputGuards` and `outputGuards`.

```ts
newReAct({ provider, model, tools, inputGuards: [noPII], outputGuards: [noSecrets] });
newPlanAndExecute({ provider, model, tools, inputGuards: [noPII], outputGuards: [noSecrets] });
```

**ReAct.** Input guards run on each user message **before it first reaches the model**: the seed conversation on the first turn, plus any user messages you append before re-invoking with a carried-over state. `State.inputGuarded` records how far the conversation has been vetted, so nothing is skipped and nothing is judged twice — leave it out when you build a fresh state. If you trim, reorder or rewrite the history of a carried-over state between invocations, the runtime notices (it keeps a fingerprint of the vetted messages in `State.inputGuardedDigest`) and vets every user message still present; carry both fields over with the rest of the state. System, assistant and tool-result messages are not input and are never input-guarded. Output guards run on **every** assistant message, including turns that only request tools, before it is recorded or returned.

```ts
const react = newReAct({ provider, model, inputGuards: [noPII] });
let state = await react.invoke(seedState("hello"));
state.messages.push(userMessage(nextQuestion));
state = await react.invoke(state);   // only nextQuestion is vetted this time
```

**Plan and execute.** Input guards run on `PlanExecuteState.input` before the planner. Output guards run on every assistant message the executor produces — before it lands in `past` or reaches the replanner — and on the final answer before it is returned. The planner's and replanner's JSON plans are not guarded.

## Gotchas

- **Guards block, they don't rewrite.** A veto is a hard failure; there is no redaction or message rewriting.
- **First veto wins.** Guards run in the order you list them, and the rest are skipped once one blocks. Put cheap deterministic guards before LLM judges.
- **Check with `isBlocked`, not `instanceof`.** An agent run delivers the `BlockError` wrapped in a `NodeError`; the plan-and-execute executor adds one more layer.
- **An LLM judge costs a model call per checked message.** In a ReAct tool loop that includes every tool-calling turn. Use a cheap judge model, and `kind` to make the cost visible in traces.
- **Fail-closed parsing.** A judge that rambles blocks the message. Keep its `rule` specific.
- **Provider failures are not blocks.** A judge whose provider errors, or that runs out of tokens before it gives a verdict, fails the run with `GuardEvalError` — don't count those as policy blocks.

## See also

- [Agent](agent.md) — the `inputGuards` / `outputGuards` config fields.
- [Eval](eval.md) — `llmJudge` there scores answers offline; this one gates them at run time.
- [Human in the loop](../patterns/human-in-the-loop.md) — a heavier gate for irreversible actions.
- Example: `bun packages/examples/guardrails.ts` — a deterministic and an LLM-as-judge guard, offline.

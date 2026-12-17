# Compact

`@galdor/core/compact` shortens a conversation that is outgrowing the model's context window. A `Compactor` takes the running message list and returns a shorter one that keeps what the model needs to carry on. Plug one into the agent's `compact` option, or call it yourself before each model call.

## The shape

```ts
interface Compactor {
  compact(msgs: Message[], ctx?: RunContext): Promise<Message[]>;
}

function compactorFunc(fn: (msgs: Message[], ctx?: RunContext) => Message[] | Promise<Message[]>): Compactor;
function window(n: number): Compactor;
function summarize(cfg: SummarizeConfig): Compactor;
function estimate(msgs: Message[]): number;

interface SummarizeConfig {
  provider: Provider;          // required
  model: string;               // required
  threshold: number;           // required: estimated tokens that trigger compaction
  keepRecent?: number;         // latest messages kept word for word; default 8
  instructions?: string;       // replaces the default summarization prompt
  maxTokens?: number;          // summary length cap; default 2048
  keepTools?: string[];        // tools whose results are kept word for word
  onUsage?: (usage: Usage) => void;
}

const SUMMARY_PREFIX = "[Summary of the earlier conversation]";
```

## Things you do with it

### 1. Keep the latest turns

`window(n)` keeps every system message and the last `n` other messages. It does not need a model and costs nothing.

```ts
import { window } from "@galdor/core/compact";

newReAct({ provider, model, tools, compact: window(40) });
```

### 2. Summarize older turns

`summarize` waits until the conversation's estimated size passes `threshold`. It then asks a model to summarize everything except the system messages and the latest `keepRecent` messages, and puts the summary in their place. The default instructions keep the user's goal and requirements, decisions, facts still needed from tool results, and the work left to do.

```ts
import { summarize } from "@galdor/core/compact";
import { usageAdd } from "@galdor/core/schema";

let spent = { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 };
const compactor = summarize({
  provider,
  model: "claude-haiku-5-5",
  threshold: 150_000,
  onUsage: (u) => {
    spent = usageAdd(spent, u);
  },
});
```

The summary goes into a user message that starts with `SUMMARY_PREFIX`. When the kept messages already start with a user message, the summary is added to the front of that message instead, so roles keep alternating for providers that require it.

### 3. Keep some tool results word for word

`keepTools` names tools whose results must survive compaction exactly, such as skill instructions (`ACTIVATE_TOOL_NAME` from [`@galdor/core/skill`](skill.md)). The latest result for each distinct input is copied into the summary message.

### 4. Write your own

Any function can be a compactor:

```ts
import { compactorFunc } from "@galdor/core/compact";

const dropImages = compactorFunc((msgs) =>
  msgs.map((m) => ({ ...m, content: m.content.filter((p) => p.type !== "image") })),
);
```

Return `msgs` itself when there is nothing to do, and do not modify it in place.

## Gotchas

- **The cut never splits a tool call from its results.** Both compactors move the cut earlier when it would start the kept messages with a tool result, so they may keep a few more messages than asked.
- **`estimate` is rough.** It counts about four characters per token and a flat 1,000 per image. Set `threshold` with a margin below the model's real window.
- **A failed summary fails the run.** When the summarization call throws or returns empty text, `compact` throws (the provider's error is on `cause`) and the agent stops with `agent: compact: ...`.
- **Summarizing costs tokens.** They are not part of the agent's `state.usage`; collect them with `onUsage`.
- **`summarize` checks its config up front.** A missing provider or model, or a `threshold` that is not positive, throws when you call `summarize`, not on the first compaction.

## See also

- [Agent](agent.md) — the `compact` option and `state.compactions`.
- [Skill](skill.md) — skills whose instructions should survive compaction.

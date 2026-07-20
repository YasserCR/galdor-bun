# Quickstart

Ten minutes from an empty directory to an agent that calls a tool, streams its answer, and leaves a trace you can inspect. Every snippet is a complete file — copy it and run it.

## Install

```bash
mkdir weather-agent && cd weather-agent
bun init -y
bun add @galdor/core @galdor/provider-anthropic zod
```

Set your key:

```bash
export ANTHROPIC_API_KEY=sk-ant-...
```

Runs on Bun, which loads the TypeScript source directly, or Node ≥ 22.5, which uses the compiled build. The examples below use `bun run`, but `node --experimental-strip-types` works the same.

## 1. One model call

Start smaller than an agent. This is the whole surface you need for classification, extraction, or any single-shot task:

```ts
// hello.ts
import { newAnthropic } from "@galdor/provider-anthropic";
import { userMessage, messageText } from "@galdor/core/schema";

const provider = newAnthropic({ apiKey: process.env.ANTHROPIC_API_KEY! });

const res = await provider.generate({
  model: "claude-sonnet-4-5",
  messages: [userMessage("Name three uses for a paperclip. Be brief.")],
  maxTokens: 200,
});

console.log(messageText(res.message));
console.log(`\n${res.usage.inputTokens} in, ${res.usage.outputTokens} out`);
```

```bash
bun run hello.ts
```

Swap `newAnthropic` for `newOpenAI({ apiKey, baseURL })` or `newGoogle({ apiKey })` and nothing else changes — that's the point of the `Provider` interface.

## 2. Give it a tool

A tool is a function the model can call. Declare it once with Zod: the schema types your handler, validates what the model sends, and becomes the JSON Schema the model sees.

```ts
// weather.ts
import { z } from "zod";
import { defineTool, Registry, executeCalls, asToolResultMessages } from "@galdor/core/tool";
import { newAnthropic } from "@galdor/provider-anthropic";
import { userMessage, messageText, type Message } from "@galdor/core/schema";

const getWeather = defineTool({
  name: "get_weather",
  description: "current temperature for a city, in celsius",
  input: z.object({ city: z.string() }),
  // A real handler would call an API. This one is enough to see the loop work.
  handler: ({ city }) => ({ city, celsius: 21, sky: "clear" }),
});

const registry = new Registry(getWeather);
const provider = newAnthropic({ apiKey: process.env.ANTHROPIC_API_KEY! });

const messages: Message[] = [userMessage("What should I wear in Quito today?")];

// Turn one: the model decides it needs the tool.
const first = await provider.generate({
  model: "claude-sonnet-4-5",
  messages,
  tools: registry.toolDefs(),
});

// Run whatever it asked for, then hand the results back.
const results = await executeCalls(registry, first.message.toolCalls ?? []);
messages.push(first.message, ...asToolResultMessages(results));

// Turn two: now it can answer.
const second = await provider.generate({
  model: "claude-sonnet-4-5",
  messages,
  tools: registry.toolDefs(),
});

console.log(messageText(second.message));
```

That's the entire agent loop, written out by hand: **ask → run tools → feed results back → ask again**. Worth doing once, because everything after this is that loop with the bookkeeping handled for you.

## 3. Let the agent run the loop

Two turns was manageable. Five isn't, and you don't know in advance how many you'll need:

```ts
// agent.ts
import { z } from "zod";
import { defineTool, Registry } from "@galdor/core/tool";
import { newReAct, seedState } from "@galdor/core/agent";
import { newAnthropic } from "@galdor/provider-anthropic";

const getWeather = defineTool({
  name: "get_weather",
  description: "current temperature for a city, in celsius",
  input: z.object({ city: z.string() }),
  handler: ({ city }) => ({ city, celsius: 21, sky: "clear" }),
});

const packingList = defineTool({
  name: "packing_list",
  description: "suggested clothing for a temperature",
  input: z.object({ celsius: z.number() }),
  handler: ({ celsius }) => ({
    items: celsius < 15 ? ["coat", "scarf"] : ["light jacket"],
  }),
});

const react = newReAct({
  provider: newAnthropic({ apiKey: process.env.ANTHROPIC_API_KEY! }),
  model: "claude-sonnet-4-5",
  tools: new Registry(getWeather, packingList),
  maxIterations: 6,
});

const final = await react.invoke(
  seedState("I'm flying to Quito tomorrow. What should I pack?"),
);

console.log(final.finalText);
console.log(`\n${final.iterations} iterations`);

if (final.stoppedAtIterationCap) {
  console.warn("hit the iteration cap — the answer above is partial");
}
```

The agent calls both tools, chains the result of one into the other, and stops when it has an answer. Always check `stoppedAtIterationCap` before trusting `finalText`.

## 4. Stream it

Waiting for a multi-tool run in silence feels broken. Stream instead:

```ts
// stream.ts
for await (const ev of react.stream(seedState("What should I pack for Quito?"))) {
  switch (ev.type) {
    case "node_start":
      console.log(`→ ${ev.node}`);
      break;
    case "run_end":
      console.log(`\n${ev.state.finalText}`);
      break;
    case "error":
      console.error("failed:", ev.error);
      break;
  }
}
```

`stream()` never rejects — a failed run arrives as an `error` event. Handle it, or you'll treat a failure as a completed run.

To stream individual tokens rather than steps, go one level down to the provider:

```ts
for await (const ev of provider.stream(req)) {
  if (ev.type === "content_delta") process.stdout.write(ev.contentDelta!);
}
```

## 5. See what happened

Turn on tracing and every model call, tool execution and graph hop is recorded to a local SQLite file:

```ts
// traced.ts
import { setupTracing, instrumentProvider, instrumentRegistry } from "@galdor/core/observability";

const { tracer, shutdown } = setupTracing("./traces.db");

const react = newReAct({
  provider: instrumentProvider(rawProvider, tracer),
  model: "claude-sonnet-4-5",
  tools: instrumentRegistry(registry, tracer),
});

try {
  const final = await react.invoke(seedState(question), { runId: crypto.randomUUID() });
  console.log(final.finalText);
} finally {
  await shutdown();   // flushes pending spans — don't skip it
}
```

Spans follow the OpenTelemetry `gen_ai.*` conventions, so they mean something to any OTel tooling. Prompts and completions are **not** captured by default — that's opt-in, because they usually contain user data.

## Where to go next

- [Provider](concepts/provider.md) — streaming, cancellation, the error taxonomy, retry.
- [Tool](concepts/tool.md) — type inference, the registry, concurrent dispatch, failure handling.
- [Agent](concepts/agent.md) — ReAct and plan-and-execute in depth.
- [Graph](concepts/graph.md) — build your own control flow; interrupt and resume for human approval.
- [Testing](concepts/testing.md) — run all of the above in CI without spending a token.

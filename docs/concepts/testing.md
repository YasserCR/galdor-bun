# Testing

Agent code is awkward to test: the interesting logic sits behind a network call that costs money, returns something different every time, and needs a key your CI doesn't have. `@galdor/core/testprovider` gives you a `Provider` that returns exactly what you scripted, so the rest of your code can be tested like ordinary code.

```ts
import { TestProvider } from "@galdor/core/testprovider";
import { test, expect } from "bun:test";

test("summarises the ticket", async () => {
  const provider = new TestProvider({ responses: ["Customer was charged twice."] });

  const summary = await summariseTicket(provider, ticket);

  expect(summary).toBe("Customer was charged twice.");
  expect(provider.remaining()).toBe(0);   // every scripted turn was used
});
```

It implements `Provider`, so anything that takes a provider takes this.

## Scripting turns

Four ways to declare what comes back, and the order they're consumed in matters:

```ts
new TestProvider({
  script: [...],          // 1. consumed first, in declaration order
  responses: [...],       // 2. then these, as plain text
  jsonResponses: [...],   // 3. then these, JSON.stringify'd into the text
  errors: [...],          // 4. then these, thrown
});
```

The group arrays concatenate in that fixed order, so `{ responses: ["a"], errors: [boom] }` gives you `"a"` then a throw — and there's no way to get a throw *between* two responses. When you need interleaving, use `script`:

```ts
const provider = new TestProvider({
  script: [
    { response: "first" },
    { error: new RateLimitError({ ... }) },
    { json: { intent: "refund", amount: 42 } },
  ],
});
```

`{ json: v }` produces a response whose text is `JSON.stringify(v)` — the shortcut for testing anything that parses model output.

## Asserting on what was sent

The provider records every request. `requests()` is where your assertions go:

```ts
test("asks for JSON with the right schema name", async () => {
  const provider = new TestProvider({ jsonResponses: [{ title: "x", steps: [] }] });

  await generateStructured(provider, req, RecipeSchema, { name: "Recipe" });

  const sent = provider.requests()[0]!;
  expect(sent.responseFormat?.type).toBe("json_schema");
  expect(sent.responseFormat?.name).toBe("Recipe");
  expect(sent.messages.at(-1)?.role).toBe("user");
});
```

This is how you test prompt construction — that the system prompt is there, that history was trimmed, that tools were attached — without a network call.

## What it actually checks

Only two things, and it's worth knowing which:

1. **Unscripted calls fail loudly.** Run out of script and the next call throws `ScriptExhaustedError` with the 1-based call number. This is the assertion that catches an agent looping more times than you expected — the failure you'd otherwise discover in production.
2. **Aborted signals are honoured first.** An already-aborted `signal` rejects before the request is recorded and before the script advances, so cancellation tests don't consume a turn.

Everything else is recording, not asserting. It does not check your model name, your messages, or your tools — that's what `requests()` is for.

```ts
test("stops after three iterations", async () => {
  const provider = new TestProvider({ responses: ["a", "b", "c"] });
  await expect(runAgent(provider)).rejects.toThrow(ScriptExhaustedError);
});
```

## Reuse between tests

```ts
provider.reset();        // rewinds the script and clears the request log
provider.remaining();    // scripted turns not yet consumed
```

`remaining() === 0` is the idiomatic end-of-test check: it proves the code took the path you scripted, not a shorter one.

## Capabilities

The default capabilities claim streaming, tool calling and structured output, with an 8192-token window. Override to test the fallback paths:

```ts
// Force generateStructured down its prompt-guided path
const provider = new TestProvider({
  capabilities: {
    streaming: true, toolCalling: true, structuredOutput: false,
    promptCaching: false, visionInput: false, reasoning: false,
    maxContextTokens: 8192,
  },
  responses: ['{"ok":true}'],
});
```

That's how you cover the branch that only runs against backends without native JSON mode, without owning one.

## What it can't do

**It cannot script tool calls.** There's no option to put `toolCalls` on a scripted response, and `stream()` never emits tool-call deltas. So `TestProvider` can't drive a ReAct loop through an actual tool round trip — the model side can't ask for a tool.

To test a tool-calling loop, write a small stub for that test:

```ts
const toolCallingProvider: Provider = {
  name: () => "stub",
  capabilities: () => ({ streaming: false, toolCalling: true, structuredOutput: false,
    promptCaching: false, visionInput: false, reasoning: false, maxContextTokens: 8192 }),
  async generate(req) {
    const calledAlready = req.messages.some((m) => m.role === "tool");
    return calledAlready
      ? { message: assistantMessage("It is 21C."), stopReason: "end_turn", usage: zeroUsage, model: "stub" }
      : {
          message: {
            role: Role.Assistant,
            content: [],
            toolCalls: [{ id: "c1", name: "get_weather", arguments: { city: "Quito" } }],
          },
          stopReason: "tool_use", usage: zeroUsage, model: "stub",
        };
  },
  stream() { throw new Error("not used"); },
};
```

Verbose, but it's the honest way to assert that your tool actually ran and its result reached the next turn.

## Other sharp edges

- **`usage.outputTokens` is a character count**, not a token count — a rough stand-in. Don't assert cost calculations against it.
- **`model` in the response is always `"test"`**, never what you requested. Only the streaming `message_start` event echoes `req.model`.
- **`stopReason` is always `"end_turn"`.** You can't script `max_tokens` or a refusal.
- **`generate` deep-clones its response; `stream` doesn't.** Mutating a streamed `usage` object mutates the script and affects later assertions.
- **A streamed response arrives as one delta.** It won't exercise logic that depends on chunk boundaries.

## Testing without the provider at all

Most of what breaks isn't the model call. Retrieval quality, chunking, routers, state transitions and tool handlers are all ordinary functions:

```ts
test("router escalates unknown intents", () => {
  expect(route({ intent: "wat" } as S)).toBe("escalate");
});

test("tool rejects a negative amount", async () => {
  await expect(refund.executeJSON({ amount: -5 })).rejects.toThrow(InvalidInputError);
});

test("chunker keeps sentences whole", () => {
  const chunks = new Recursive(80, 0).chunk(doc);
  expect(chunks.every((c) => !c.text.startsWith(" "))).toBe(true);
});
```

Reach for a scripted provider when the model is genuinely in the path, and test everything else directly. For end-to-end coverage against a real backend without paying for it twice, record a run once and replay it — see [Replay](replay.md).

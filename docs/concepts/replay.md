# Replay

A test that calls a real model is slow, costs money, and fails for reasons that have nothing to do with your code. Replay lets you pay for a run once: record it, save the fixture, and re-run it forever offline with byte-identical responses.

## How a recording is made

There is no `record()` wrapper. Recording is a side effect of tracing with content capture turned on — the prompts and completions land in the span store, and you reconstruct a fixture from them afterwards.

```ts
import { setupTracing, instrumentProvider } from "@galdor/core/observability";
import { loadFromStore, saveToFile } from "@galdor/core/replay";

const { tracer, store, shutdown } = setupTracing("./traces.db");
const provider = instrumentProvider(rawProvider, tracer, { captureContent: true });

const runId = crypto.randomUUID();
await react.invoke(seedState(question), { runId });
await shutdown();                        // flush before reading back

const recording = loadFromStore(store, runId, { note: "refund flow, happy path" });
await saveToFile("./fixtures/refund.json", recording);
```

`captureContent: true` is mandatory here. Without it the spans carry timings but no `gen_ai.input.messages` / `gen_ai.output.messages`, and `loadFromStore` throws `NoContentError`. Reasoning is not needed: replay matches requests without their reasoning parts, so a run recorded without `captureReasoning` replays too; its replayed responses carry no reasoning.

`loadFromStore` reads every model-call span, `generate` and `stream` alike, in the order the calls started. It also reads runs recorded by earlier galdor versions, which stored the content as `gen_ai.prompt` / `gen_ai.completion`.

The CLI does the same thing in one line if the run is already in your trace database:

```bash
galdor scry replay <run-id> -o fixtures/refund.json --note "refund flow"
```

## Replaying

```ts
import { loadFromFile, ReplayProvider } from "@galdor/core/replay";

const recording = await loadFromFile("./fixtures/refund.json");
const provider = new ReplayProvider(recording.calls);

const final = await newReAct({ provider, model: "claude-sonnet-4-5", tools }).invoke(
  seedState("I was charged twice"),
);

expect(final.finalText).toContain("refunded");
expect(provider.remaining()).toBe(0);
```

`ReplayProvider` implements `Provider`, so nothing else in your code changes. No key, no network, same answer every time.

## Strict and lenient

```ts
new ReplayProvider(calls);              // strict, the default
new ReplayProvider(calls, "lenient");
```

**Strict** replays in order: call one must match recording one. A prompt that has drifted throws `PromptMismatchError` naming the call number and both fingerprints; running past the end throws `ExhaustedError`. This is what you want in CI — it catches prompt changes you didn't intend.

**Lenient** matches by fingerprint regardless of order, which is what you want when the graph has been restructured but the prompts it produces haven't. A prompt with no matching recording throws `UnknownPromptError`.

One sharp edge in lenient mode: when several recordings share a fingerprint they're served in order, and once exhausted **the last one repeats forever** rather than erroring. A loop that runs more times than you recorded won't be caught.

## Fingerprints

A call is identified by a SHA-256 over the model, the prompt messages, the tool definitions, the tool choice and the [provider tools](provider-tools.md) the request declares. Object keys are sorted before hashing, so reordering fields in a tool schema doesn't invalidate a fixture. Provider tools count only when there are some: a fixture recorded with them matches only a request that declares the same ones, and a fixture recorded without them keeps matching the requests it matched before.

**Sampling parameters aren't in the fingerprint.** Changing `temperature`, `maxTokens` or `stopSequences` won't cause a mismatch — the recorded response comes back unchanged. That's convenient when tuning and misleading if you expected the fixture to notice.

The response isn't part of the surface either, so editing a recorded answer by hand to test a downstream branch works fine.

## Errors

| Error | Meaning |
|---|---|
| `PromptMismatchError` | Strict mode: the prompt drifted. `.call`, `.expected`, `.got` |
| `ExhaustedError` | Strict mode: more calls than recordings. `.requested`, `.recorded` |
| `UnknownPromptError` | Lenient mode: no recording matches. `.fingerprint` |
| `NilResponseError` | A recording has no response — a corrupt fixture |
| `FixtureVersionError` | Fixture version doesn't match. `.got`, `.want` |
| `NoContentError` | The run has no captured content — `captureContent` was off |

All are classes, so `instanceof` works.

```ts
catch (err) {
  if (err instanceof PromptMismatchError) {
    console.error(`call ${err.call}: prompt changed — re-record or revert`);
  }
}
```

## Fixture format

Plain JSON, meant to be diffed in review:

```json
{
  "version": 2,
  "runId": "…",
  "note": "refund flow, happy path",
  "calls": [
    { "model": "claude-sonnet-4-5", "prompt": [ … ], "tools": [ … ], "response": { … } }
  ]
}
```

Version matching is **exact** — there's no backward compatibility, so a fixture from an older format fails loudly rather than decoding into something misshapen. Re-record when that happens. Writing `version: 0` in a hand-built recording gets stamped with the current version on save.

## Where it fits

Replay covers the seam a scripted provider can't: the *real* model's real answers, including tool calls, driving your real agent loop. [`TestProvider`](testing.md) is better for unit tests, where you want to script an exact sequence and assert on the requests. Replay is for the end-to-end test you'd otherwise skip because it costs money.

A reasonable split:

- Unit tests — `TestProvider`, no fixtures, run on every save.
- Integration tests — replay fixtures, run in CI, no key needed.
- A nightly job against the live API, to notice when fixtures have gone stale.

## Gotchas

- **`captureContent` is off by default,** and a run recorded without it produces `NoContentError` at fixture-build time — after you've already paid for the run.
- **Fixtures contain whatever was in your prompts.** Treat them as sensitive; review before committing.
- **`loadFromStore` is synchronous; the file functions are async.** Don't `await` the former.
- **Sampling parameters aren't fingerprinted.** A fixture won't detect a temperature change.
- **Lenient mode never exhausts.** It repeats the last matching response indefinitely, so an unbounded loop looks like it succeeded.
- **`shutdown()` before reading back.** Spans are buffered; skip it and the tail of the run is missing from the fixture.

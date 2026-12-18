# Eval

Prompt changes don't have unit tests. You tweak a system message, five cases get better and two get worse, and without measurement you're guessing. `@galdor/core/eval` runs a dataset through your agent, scores every case, and gives you a number to compare against the last one.

```ts
import { run, contains, printSummary } from "@galdor/core/eval";

const report = await run({
  dataset: {
    name: "support-triage",
    version: "3",
    cases: [
      { id: "double-charge", input: "I was charged twice", expected: "refund" },
      { id: "webhook-down",  input: "webhooks stopped firing", expected: "technical" },
    ],
  },
  subject: async (input) => (await classify(input)).intent,
  scorers: [contains()],
});

printSummary(report);
console.log(report.passRate());
```

## The three pieces

**Dataset** — `{ name, version, cases }`, where each case is `{ id, input, expected?, metadata? }`. Version it: a pass rate is only comparable against the same cases.

**Subject** — `(input: string, signal?: AbortSignal) => Promise<string>`. Whatever you're measuring, reduced to string in, string out. An agent, a single provider call, a whole pipeline.

**Scorers** — judge the output. Every scorer runs against every case; a case passes only when all of them pass.

## Built-in scorers

```ts
import { exactMatch, contains, regex, scorerFunc, named, llmJudge } from "@galdor/core/eval";

exactMatch()                       // trims both sides, case-insensitive by default
exactMatch({ caseSensitive: true })
contains()                         // substring, case-insensitive, no trimming
regex("^(refund|technical)$")
```

Both `exactMatch` and `contains` are **case-insensitive by default**, and both fail any case whose `expected` is empty — an unset expectation can never pass.

Write your own with `scorerFunc`:

```ts
const validJSON = scorerFunc("valid_json", async (c, actual) => {
  try {
    JSON.parse(actual);
    return { value: 1, pass: true, explanation: "" };
  } catch (e) {
    return { value: 0, pass: false, explanation: String(e) };
  }
});
```

Scorer names must be unique in a run — `named("strict_match", exactMatch({ caseSensitive: true }))` disambiguates when you want the same scorer twice with different settings.

## LLM as judge

For open-ended answers where no string comparison works:

```ts
const report = await run({
  dataset,
  subject,
  scorers: [
    llmJudge({
      provider,
      model: "claude-sonnet-4-5",
      rubric: "Is the answer factually correct and does it cite a source?",
      passThreshold: 0.8,
    }),
  ],
});
```

The judge is asked to rate 0–100 and reply with a bare integer; the score is normalised to 0–1. Some models explain their verdict first anyway. When the last line of the reply holds only a score (`92`, `Score: 92`, `92/100`), that score is used. Otherwise the reply is read for an explicit score: `N/100`, or a percentage after a score label (`Score: 85%`). A percentage the explanation quotes (`memory at 96%`) is never taken as the score. A reply whose score cannot be told apart from the other numbers it quotes scores 0 and does not pass, and the score's `explanation` holds the reply.

`passThreshold` defaults to **0.7** and `maxTokens` to **2048**. The cap counts the judge's reasoning, which models that think by default spend before they answer, so leave it generous on a reasoning judge. A judge that runs out of tokens before it gives a score, with or without some text first, makes `score` throw an `EvalError` whose message names `maxTokens`; the runner records it as a scorer error, not as a score of 0.

A judge is a model, so it's inconsistent, biased toward verbose answers, and costs money per case. Use it where deterministic scoring genuinely can't reach, and pin the judge model — changing it changes every historical number.

Note that `passThreshold: 0` is **unrepresentable**: non-positive falls back to 0.7. There's no "always pass" threshold.

## Reading the report

```ts
report.passRate();          // 0..1, errored cases count as failures
report.passed;
report.failed;
report.errored;
report.aggregates;          // per scorer: { mean, pass, fail }
report.cases;               // sorted by case id, for stable diffs

printSummary(report);       // human-readable
writeJSON(report);          // machine-readable
```

`Report` is a class with methods. `JSON.stringify` gives you the data but not `passRate()` or `meets()` — a report read back from a file is a plain object.

## Gating CI

`minPass` in the config is **carried, not enforced** — `run` never reads it. Check it yourself:

```ts
const report = await run(cfg);
printSummary(report);

if (!report.meets(0.9)) {
  console.error(`pass rate ${report.passRate()} below 0.9`);
  process.exit(1);
}
```

Or from the CLI, which does apply the gate:

```bash
galdor trial --dataset ./evals/triage.json --provider anthropic --model claude-sonnet-4-5 --min-pass 0.9
```

## Failures are contained, sometimes too well

Two different failures, two different behaviours, and the second one deserves attention:

**A subject that throws** is recorded in `CaseResult.err` and its scorers don't run. The case counts as errored and as a failure.

**A scorer that throws is swallowed.** Judge provider down? Invalid regex? The scorer yields `{ value: 0, pass: false, explanation: "scorer error: ..." }` and the run continues. So a broken judge looks exactly like a model that failed every case — the pass rate collapses and nothing tells you the harness is at fault.

Read `explanation` before believing a sudden regression:

```ts
for (const c of report.cases) {
  if (c.err !== "") console.error(`${c.case.id} errored: ${c.err}`);
  for (const [name, s] of Object.entries(c.scores)) {
    if (s.explanation.startsWith("scorer error:")) {
      console.error(`scorer ${name} is broken: ${s.explanation}`);
    }
  }
}
```

`CaseResult.err` is a string where `""` means success — test `c.err !== ""`, not `if (c.err)`.

## Datasets on disk

```ts
import { loadDataset, saveDataset, validateDataset } from "@galdor/core/eval";

const dataset = await loadDataset("./evals/triage.json");
```

The file is the `Dataset` interface as JSON. `validateDataset` checks structure — non-empty name, version and cases, no duplicate ids — but not field types; a case whose `input` is a number loads fine and fails later.

## Concurrency

`parallel` defaults to **4**. Raise it for a fast local subject, lower it to 1 when you're hitting a rate-limited API:

```ts
await run({ dataset, subject, scorers, parallel: 1, timeoutPerCaseMs: 30_000 });
```

`parallel: 0` means 4, not serial. `timeoutPerCaseMs: 0`, however, means *no* timeout — the one place where zero means off rather than default.

## Gotchas

- **`minPass` is inert.** Call `report.meets()` yourself or the gate never fires.
- **A broken scorer silently fails cases** instead of failing the run. Check `explanation`.
- **Errored cases contribute nothing to aggregates** but still drag `passRate()` down.
- **`parallel: 0` means 4.** For serial execution pass `1`.
- **`passThreshold: 0` is unrepresentable** — it becomes 0.7.
- **Judge scores move when the judge model moves.** Pin it, and re-baseline when you change it.
- **A judge that runs out of tokens is an error, not a fail.** Raise `maxTokens` if a reasoning judge hits the cap before it gives a score; a score on a line the judge finished before the cut still counts.

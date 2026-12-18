import { afterEach, describe, expect, test } from "bun:test";
import { unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Capabilities, Event, Provider, Request, Response } from "../provider/index.ts";
import { ContentType, messageText, Role } from "../schema/index.ts";
import { TestProvider } from "../testprovider/index.ts";
import {
  type Case,
  contains,
  type Dataset,
  EvalError,
  exactMatch,
  formatJSON,
  formatSummary,
  llmJudge,
  loadDataset,
  named,
  parseJudgeScore,
  printSummary,
  Report,
  regex,
  run,
  type Score,
  saveDataset,
  scorerFunc,
  writeJSON,
} from "./index.ts";

const mkCase = (over: Partial<Case> = {}): Case => ({ id: "c", input: "", ...over });

// ── scorers: exactMatch ───────────────────────────────────────────────────────

describe("exactMatch", () => {
  test("trims and folds case by default", async () => {
    const got = await exactMatch().score(mkCase({ expected: "Hello" }), "  hello  ");
    expect(got.pass).toBe(true);
    expect(got.value).toBe(1);
  });

  test("mismatch fails", async () => {
    const got = await exactMatch().score(mkCase({ expected: "yes" }), "no");
    expect(got.pass).toBe(false);
  });

  test("caseSensitive distinguishes case", async () => {
    const got = await exactMatch({ caseSensitive: true }).score(mkCase({ expected: "Yes" }), "yes");
    expect(got.pass).toBe(false);
  });

  test("empty expected never passes (even vs whitespace)", async () => {
    const s = exactMatch();
    for (const actual of ["", "   ", "\t\n"]) {
      const got = await s.score(mkCase({ expected: "" }), actual);
      expect(got.pass).toBe(false);
    }
  });

  test("name", () => {
    expect(exactMatch().name()).toBe("exact_match");
  });
});

// ── scorers: contains ─────────────────────────────────────────────────────────

describe("contains", () => {
  test("case-insensitive substring passes", async () => {
    const got = await contains().score(mkCase({ expected: "Quito" }), "the capital of Ecuador is QUITO.");
    expect(got.pass).toBe(true);
  });

  test("missing substring fails with explanation", async () => {
    const got = await contains().score(mkCase({ expected: "Lima" }), "the capital of Ecuador is Quito.");
    expect(got.pass).toBe(false);
    expect(got.explanation).toContain("Lima");
  });

  test("empty expected fails", async () => {
    const got = await contains().score(mkCase(), "anything");
    expect(got.pass).toBe(false);
  });
});

// ── scorers: regex ────────────────────────────────────────────────────────────

describe("regex", () => {
  test("match passes", async () => {
    const got = await regex(String.raw`^\d+ items?$`).score(mkCase(), "42 items");
    expect(got.pass).toBe(true);
  });

  test("no match fails", async () => {
    const got = await regex(String.raw`^\d+ items?$`).score(mkCase(), "lots of items");
    expect(got.pass).toBe(false);
  });

  test("compile error surfaces (rejects) on first score", async () => {
    // An invalid pattern: unterminated group.
    const s = regex("[invalid(");
    await expect(s.score(mkCase(), "anything")).rejects.toThrow();
  });

  test("a single instance is reusable across many cases", async () => {
    const ds: Case[] = [];
    for (let i = 0; i < 64; i++) ds.push({ id: `c${i}`, input: "x", expected: "x" });
    const report = await run({
      dataset: { name: "regex-reuse", version: "1", cases: ds },
      subject: async () => "42 items",
      scorers: [regex(String.raw`^\d+ items?$`)],
      parallel: 8,
    });
    expect(report.passed).toBe(ds.length);
  });
});

// ── scorers: scorerFunc / named ───────────────────────────────────────────────

describe("scorerFunc", () => {
  test("adapts a function and reports its name", async () => {
    const s = scorerFunc(
      "len_at_least_5",
      async (_c, actual): Promise<Score> =>
        actual.length >= 5 ? { value: 1, pass: true, explanation: "" } : { value: 0, pass: false, explanation: "" },
    );
    expect(s.name()).toBe("len_at_least_5");
    expect((await s.score(mkCase(), "hello")).pass).toBe(true);
    expect((await s.score(mkCase(), "hi")).pass).toBe(false);
  });
});

describe("named", () => {
  test("rewrites the reported name, delegates scoring", async () => {
    const s = named("exact_alias", exactMatch());
    expect(s.name()).toBe("exact_alias");
    const got = await s.score(mkCase({ expected: "hi" }), "hi");
    expect(got.pass).toBe(true);
  });
});

// ── scorers: llmJudge ─────────────────────────────────────────────────────────

describe("llmJudge", () => {
  test("parses a bare integer and applies the default threshold", async () => {
    const judge = llmJudge({
      provider: new TestProvider({ responses: ["85"] }),
      model: "judge",
      rubric: "test rubric",
    });
    const got = await judge.score(mkCase({ input: "x", expected: "y" }), "z");
    expect(got.value).toBeCloseTo(0.85, 5);
    expect(got.pass).toBe(true);
    expect(got.explanation).toContain("85/100");
  });

  test("fails below the default threshold", async () => {
    const judge = llmJudge({
      provider: new TestProvider({ responses: ["Score: 30/100"] }),
      model: "judge",
    });
    const got = await judge.score(mkCase({ input: "x" }), "z");
    expect(got.value).toBeCloseTo(0.3, 5);
    expect(got.pass).toBe(false);
  });

  test("graceful on an unparseable reply (0 / fail, no throw)", async () => {
    const judge = llmJudge({
      provider: new TestProvider({ responses: ["I refuse to answer."] }),
      model: "judge",
    });
    const got = await judge.score(mkCase({ input: "x" }), "z");
    expect(got.value).toBe(0);
    expect(got.pass).toBe(false);
  });

  test("does not misparse ambiguous prose", async () => {
    for (const reply of ["matches reference 95 ... score 100", "version 2 answer scored 88"]) {
      const judge = llmJudge({
        provider: new TestProvider({ responses: [reply] }),
        model: "judge",
      });
      const got = await judge.score(mkCase({ input: "x" }), "z");
      expect(got.value).toBe(0);
      expect(got.pass).toBe(false);
    }
  });

  test("parses explicit N/100 and N% forms", async () => {
    const cases: Array<[string, number]> = [
      ["Score: 30/100", 0.3],
      ["I'd give it 72%", 0.72],
    ];
    for (const [reply, want] of cases) {
      const judge = llmJudge({
        provider: new TestProvider({ responses: [reply] }),
        model: "judge",
      });
      const got = await judge.score(mkCase({ input: "x" }), "z");
      expect(got.value).toBeCloseTo(want, 5);
    }
  });

  test("custom threshold and nameOverride", async () => {
    const judge = llmJudge({
      provider: new TestProvider({ responses: ["60"] }),
      model: "judge",
      passThreshold: 0.5,
      nameOverride: "judge_style",
    });
    expect(judge.name()).toBe("judge_style");
    const got = await judge.score(mkCase({ input: "x" }), "z");
    expect(got.pass).toBe(true); // 0.60 >= 0.50
  });

  test("rejects an empty model", async () => {
    const judge = llmJudge({ provider: new TestProvider({ responses: ["1"] }), model: "" });
    await expect(judge.score(mkCase(), "z")).rejects.toBeInstanceOf(EvalError);
  });

  test("default name is llm_judge", () => {
    expect(llmJudge({ provider: new TestProvider(), model: "j" }).name()).toBe("llm_judge");
  });
});

// ── parseJudgeScore (internal regression guard) ───────────────────────────────

describe("parseJudgeScore", () => {
  test("ignores digits embedded in words; refuses genuine conflicts", () => {
    const cases: Array<[string, number | null]> = [
      ["85", 85],
      ["Based on gpt4 analysis, score 85", 85],
      ["v2 model answered; final 90", 90],
      ["Option 2", 2],
      ["matches 95 ... but only 70", null],
      ["no number here", null],
      ["", null],
      ["150", 100], // clamped
    ];
    for (const [raw, want] of cases) {
      expect(parseJudgeScore(raw)).toBe(want);
    }
  });
});

// A judge that reasons before it answers ends with the score on its own line.
// That line wins over every number the reasoning quotes; a last line that is a
// sentence leaves the reply to the older rules.
describe("parseJudgeScore — score on the last line", () => {
  const reasoned =
    "The report has all four sections. Its root cause matches the reference: " +
    "the v5.8.0 cache drives memory to 96% of its limit. The deploy is at 10:15 and memory " +
    "reaches its limit at 09:40 the next day, which is odd but minor.";
  // noPercent quotes no "N%", so a reply built on it that has no score line
  // falls to the token rule, which refuses its mixed numbers.
  const noPercent = "The v5.8.0 deploy at 10:15 matches the reference; memory peaks at 09:40.";
  const cases: Array<[string, string, number | null]> = [
    ["bare score after reasoning", `${reasoned}\n\n95`, 95],
    ["score label", `${reasoned}\nScore: 88`, 88],
    ["final score label", `${reasoned}\n\nFinal score: 72`, 72],
    ["out of 100", `${reasoned}\n\n**90/100**`, 90],
    ["percent", `${reasoned}\n91%`, 91],
    ["emphasis and period", `${reasoned}\n\n**93**.`, 93],
    ["emphasis on the label", `${reasoned}\n\n**Score:** 92`, 92],
    ["heading and code", `${reasoned}\n## Final score: \`85\``, 85],
    ["zero", "The root cause disagrees with the reference.\n\n0", 0],
    ["over 100 clamps", `${reasoned}\n\n120`, 100],
    ["trailing blank lines", `${reasoned}\n\n95\n\n`, 95],
    ["last line is a sentence", `${noPercent}\nI would give it 95 but the 09:40 time is odd.`, null],
    ["number glued to words", `${noPercent}\nv95`, null],
    ["four digits", `${noPercent}\n\n1015`, null],
  ];
  for (const [name, raw, want] of cases) {
    test(name, () => {
      expect(parseJudgeScore(raw)).toBe(want);
    });
  }
});

// A percentage quoted in the reasoning is not a score. One counts only after a
// score label or on a last line of its own; the token rule leaves percentages
// out, so the score is read from the other numbers or the reply fails to parse.
describe("parseJudgeScore — a quoted percentage is not a score", () => {
  const cases: Array<[string, string, number | null]> = [
    ["quoted percent, score mid-reply", "Memory sits at 96% of its limit. Score: 95 because the cause matches.", 95],
    ["quoted percent beside out-of-100", "Memory sits at 96% of its limit. I rate it 90/100 overall, a strong match.", 90],
    ["labeled percent beside quoted percent", "The 5xx rate was 12% before the fix. Score: 85% for the report.", 85],
    ["rating of", "With memory at 97% the cause is clear; rating of 80% for the report.", 80],
    ["labeled lone percent", "I'd give it 72%", 72],
    ["percent on its own last line", "Strong answer.\n72%", 72],
    ["unlabeled lone percent is not a score", "Strong answer, memory at 96% is explained.", null],
    ["unlabeled percent beside a score token", "Memory at 96% is explained; 90 overall.", 90],
    ["two labeled percents disagree", "Score: 70% at first, then Score: 90% after a second read.", null],
    ["out-of-100 forms disagree", "First 60/100, then 80/100.", null],
  ];
  for (const [name, raw, want] of cases) {
    test(name, () => {
      expect(parseJudgeScore(raw)).toBe(want);
    });
  }
});

// A judge that explains its score before giving it, as some models do despite
// the instruction, is scored by the number on its last line.
test("llmJudge scores a reasoned reply by its last line", async () => {
  const reply =
    "The report has all four sections and its root cause matches the reference. " +
    "Memory sits at 96% and the deploy landed at 10:15; neither changes the verdict.\n\n92";
  const judge = llmJudge({ provider: new TestProvider({ responses: [reply] }), model: "judge" });
  const got = await judge.score(mkCase({ input: "x", expected: "y" }), "z");
  expect(got.pass).toBe(true);
  expect(got.value).toBe(0.92);
});

// ── runner ────────────────────────────────────────────────────────────────────

describe("run", () => {
  test("all pass: counts, passRate, aggregate mean", async () => {
    const report = await run({
      dataset: {
        name: "smoke",
        version: "1",
        cases: [
          { id: "c1", input: "hello", expected: "hello" },
          { id: "c2", input: "world", expected: "world" },
        ],
      },
      subject: async (input) => input,
      scorers: [exactMatch()],
    });
    expect(report.passed).toBe(2);
    expect(report.failed).toBe(0);
    expect(report.errored).toBe(0);
    expect(report.meets(1.0)).toBe(true);
    expect(report.aggregates.exact_match?.mean).toBe(1.0);
  });

  test("partial pass: passRate 0.5", async () => {
    const report = await run({
      dataset: {
        name: "mixed",
        version: "1",
        cases: [
          { id: "c1", input: "hello", expected: "hello" },
          { id: "c2", input: "hello", expected: "world" },
        ],
      },
      subject: async () => "hello",
      scorers: [exactMatch()],
    });
    expect(report.passed).toBe(1);
    expect(report.failed).toBe(1);
    expect(report.passRate()).toBe(0.5);
    expect(report.meets(0.9)).toBe(false);
    expect(report.meets(0.5)).toBe(true);
  });

  test("subject error counts as errored, captured in CaseResult.err", async () => {
    const report = await run({
      dataset: { name: "x", version: "1", cases: [{ id: "c1", input: "x", expected: "x" }] },
      subject: async () => {
        throw new Error("provider down");
      },
      scorers: [exactMatch()],
    });
    expect(report.errored).toBe(1);
    expect(report.passed).toBe(0);
    expect(report.failed).toBe(0);
    expect(report.cases[0]?.err).toContain("provider down");
  });

  test("a case passes only when EVERY scorer passes", async () => {
    const report = await run({
      dataset: {
        name: "x",
        version: "1",
        cases: [{ id: "c1", input: "x", expected: "the cat sat on the mat" }],
      },
      subject: async () => "the cat sat on the mat",
      scorers: [exactMatch(), regex("^bird")],
    });
    expect(report.passed).toBe(0);
    expect(report.failed).toBe(1);
  });

  test("multiple scorers drive independent aggregates", async () => {
    const report = await run({
      dataset: {
        name: "x",
        version: "1",
        cases: [
          { id: "c1", input: "a", expected: "alpha" }, // exact ✓, contains ✓
          { id: "c2", input: "b", expected: "alp" }, // exact ✗, contains ✓ (substring)
        ],
      },
      subject: async () => "alpha",
      scorers: [exactMatch(), contains()],
    });
    expect(report.aggregates.exact_match?.pass).toBe(1);
    expect(report.aggregates.exact_match?.fail).toBe(1);
    expect(report.aggregates.contains?.pass).toBe(2);
  });

  test("rejects bad config", async () => {
    const base = {
      dataset: { name: "x", version: "1", cases: [{ id: "a", input: "" }] },
      subject: async () => "",
      scorers: [exactMatch()],
    };
    // missing subject
    await expect(run({ ...base, subject: undefined as never })).rejects.toBeInstanceOf(EvalError);
    // empty scorers
    await expect(run({ ...base, scorers: [] })).rejects.toBeInstanceOf(EvalError);
    // empty dataset cases
    await expect(run({ ...base, dataset: { name: "x", version: "1", cases: [] } })).rejects.toBeInstanceOf(EvalError);
  });

  test("rejects duplicate scorer names", async () => {
    await expect(
      run({
        dataset: { name: "x", version: "1", cases: [{ id: "c1", input: "x", expected: "x" }] },
        subject: async (i) => i,
        scorers: [exactMatch(), exactMatch()],
      }),
    ).rejects.toBeInstanceOf(EvalError);
  });

  test("named() lets duplicate underlying scorers coexist", async () => {
    const report = await run({
      dataset: { name: "x", version: "1", cases: [{ id: "c1", input: "x", expected: "x" }] },
      subject: async (i) => i,
      scorers: [exactMatch(), named("exact_2", exactMatch())],
    });
    expect(report.passed).toBe(1);
    expect(report.aggregates.exact_match).toBeDefined();
    expect(report.aggregates.exact_2).toBeDefined();
  });

  test("pre-cancelled signal records cases as errored, never passes", async () => {
    const report = await run(
      {
        dataset: {
          name: "x",
          version: "1",
          cases: [
            { id: "c1", input: "x", expected: "x" },
            { id: "c2", input: "x", expected: "x" },
          ],
        },
        subject: async (i) => i,
        scorers: [exactMatch()],
        parallel: 2,
      },
      AbortSignal.abort(),
    );
    expect(report.passed).toBe(0);
    expect(report.errored).toBe(2);
    expect(report.meets(1.0)).toBe(false);
  });

  test("a throwing scorer is contained (degrades to a failing case)", async () => {
    const boom = named("boom_scorer", {
      name: () => "boom_scorer",
      score: async (): Promise<Score> => {
        throw new Error("scorer exploded");
      },
    });
    const report = await run({
      dataset: { name: "x", version: "1", cases: [{ id: "c1", input: "x", expected: "x" }] },
      subject: async (i) => i,
      scorers: [boom],
      parallel: 1,
    });
    expect(report.passed).toBe(0);
    expect(report.failed).toBe(1);
    expect(report.cases[0]?.scores.boom_scorer?.explanation).toContain("scorer error");
  });

  test("preserves case order by id", async () => {
    const report = await run({
      dataset: {
        name: "x",
        version: "1",
        cases: [
          { id: "c", input: "x", expected: "x" },
          { id: "a", input: "x", expected: "x" },
          { id: "b", input: "x", expected: "x" },
        ],
      },
      subject: async () => "x",
      scorers: [exactMatch()],
    });
    expect(report.cases.map((c) => c.case.id)).toEqual(["a", "b", "c"]);
  });

  test("bounded concurrency: never exceeds `parallel` in flight", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const ds: Case[] = [];
    for (let i = 0; i < 8; i++) ds.push({ id: `c${i}`, input: "x", expected: "x" });
    await run({
      dataset: { name: "slow", version: "1", cases: ds },
      subject: async (i) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await Bun.sleep(20);
        inFlight--;
        return i;
      },
      scorers: [exactMatch()],
      parallel: 4,
    });
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(maxInFlight).toBeGreaterThan(1); // actually concurrent
  });

  test("per-case timeout records a timed-out case as errored", async () => {
    const report = await run({
      dataset: { name: "x", version: "1", cases: [{ id: "slow", input: "x", expected: "x" }] },
      subject: (_i, signal) =>
        new Promise<string>((resolve, reject) => {
          const t = setTimeout(() => resolve("x"), 1000);
          signal?.addEventListener("abort", () => {
            clearTimeout(t);
            reject(new Error("aborted"));
          });
        }),
      scorers: [exactMatch()],
      timeoutPerCaseMs: 20,
    });
    expect(report.errored).toBe(1);
    expect(report.passed).toBe(0);
  });

  test("end-to-end with a TestProvider-backed subject + llmJudge", async () => {
    // The subject is a Provider call; the judge is a second Provider call.
    const subjectProvider = new TestProvider({ responses: ["Paris", "Berlin"] });
    const judgeProvider = new TestProvider({ responses: ["100", "100"] });
    const subject = async (input: string): Promise<string> => {
      const resp = await subjectProvider.generate({
        model: "subject",
        messages: [{ role: Role.User, content: [{ type: "text", text: input }] }],
      });
      return messageText(resp.message);
    };
    const report = await run({
      dataset: {
        name: "capitals",
        version: "1",
        cases: [
          { id: "fr", input: "Capital of France?", expected: "Paris" },
          { id: "de", input: "Capital of Germany?", expected: "Berlin" },
        ],
      },
      subject,
      scorers: [contains(), llmJudge({ provider: judgeProvider, model: "judge", rubric: "correct?" })],
    });
    expect(report.passed).toBe(2);
    expect(report.passRate()).toBe(1);
    expect(report.aggregates.llm_judge?.mean).toBe(1);
    expect(report.aggregates.contains?.pass).toBe(2);
  });
});

// ── Report (data shape + helpers) ─────────────────────────────────────────────

describe("Report", () => {
  test("passRate/meets with an explicit construction", () => {
    const r = new Report("x", "1", new Date());
    r.cases = new Array(4).fill(null).map((_, i) => ({
      case: { id: `c${i}`, input: "" },
      actual: "",
      err: "",
      scores: {},
      pass: false,
      durationMs: 0,
    }));
    r.passed = 1;
    expect(r.meets(0)).toBe(true); // a 0 threshold accepts any pass rate
    expect(r.meets(1.0)).toBe(false); // 25% < 100%
    expect(r.passRate()).toBe(0.25);
  });

  test("empty report has passRate 0", () => {
    expect(new Report("x", "1", new Date()).passRate()).toBe(0);
  });
});

// ── loader ────────────────────────────────────────────────────────────────────

describe("loadDataset / saveDataset", () => {
  const written: string[] = [];
  afterEach(() => {
    for (const p of written.splice(0)) {
      try {
        unlinkSync(p);
      } catch {
        /* ignore */
      }
    }
  });

  test("roundtrip preserves cases and metadata", async () => {
    const path = join(tmpdir(), `eval-ds-${Date.now()}-${Math.random()}.json`);
    written.push(path);
    const original: Dataset = {
      name: "loader-test",
      version: "1",
      cases: [
        { id: "a", input: "hello", expected: "world" },
        { id: "b", input: "ping", expected: "pong", metadata: { tag: "smoke" } },
      ],
    };
    await saveDataset(original, path);
    const loaded = await loadDataset(path);
    expect(loaded.name).toBe("loader-test");
    expect(loaded.cases).toHaveLength(2);
    expect(loaded.cases[1]?.metadata?.tag).toBe("smoke");
  });

  test("rejects duplicate case ids", async () => {
    const path = join(tmpdir(), `eval-dup-${Date.now()}-${Math.random()}.json`);
    written.push(path);
    await Bun.write(
      path,
      JSON.stringify({
        name: "x",
        version: "1",
        cases: [
          { id: "a", input: "i" },
          { id: "a", input: "j" },
        ],
      }),
    );
    await expect(loadDataset(path)).rejects.toBeInstanceOf(EvalError);
  });

  test("rejects a missing file", async () => {
    await expect(loadDataset(join(tmpdir(), "definitely-missing-xyz.json"))).rejects.toBeInstanceOf(EvalError);
  });
});

describe("report", () => {
  async function sampleReport(): Promise<Report> {
    const dataset: Dataset = {
      name: "smoke",
      version: "v1",
      cases: [
        { id: "a", input: "hi", expected: "hi" },
        { id: "b", input: "bye", expected: "hello" },
      ],
    };
    // Subject echoes its input, so case "a" passes exactMatch and "b" fails.
    return run({ dataset, subject: async (input) => input, scorers: [exactMatch()] });
  }

  test("formatSummary renders the dataset line, counters, aggregates, and failures", async () => {
    const report = await sampleReport();
    const text = formatSummary(report);
    expect(text).toContain("Dataset:  smoke @ v1");
    expect(text).toContain("Cases:    2  (pass 1, fail 1, error 0)");
    expect(text).toContain("Pass rate: 50.0%");
    expect(text).toContain("Per-scorer aggregates:");
    expect(text).toContain("exact_match");
    expect(text).toContain("Cases needing attention:");
    expect(text).toContain("[FAIL] b");
  });

  test("printSummary writes the same text through a sink", async () => {
    const report = await sampleReport();
    let sink = "";
    printSummary(report, (s) => {
      sink += s;
    });
    expect(sink).toBe(formatSummary(report));
  });

  test("formatJSON/writeJSON emit valid JSON with a trailing newline", async () => {
    const report = await sampleReport();
    const json = formatJSON(report);
    expect(json.endsWith("\n")).toBe(true);
    const parsed = JSON.parse(json);
    expect(parsed.dataset).toBe("smoke");
    expect(parsed.passed).toBe(1);
    expect(parsed.failed).toBe(1);
    let sink = "";
    writeJSON(report, (s) => {
      sink += s;
    });
    expect(sink).toBe(json);
  });
});

/**
 * Answers like a reasoning model whose output cap ran out while it was
 * thinking: no text, stop reason max_tokens. It keeps the cap it was given.
 */
class TruncatingJudge implements Provider {
  maxTokens = 0;
  /** Text written before the cap cut the reply off; none by default. */
  constructor(readonly text = "") {}
  name() {
    return "truncating";
  }
  capabilities(): Capabilities {
    return {
      streaming: false,
      toolCalling: false,
      structuredOutput: false,
      promptCaching: false,
      visionInput: false,
      reasoning: true,
      maxContextTokens: 0,
    };
  }
  async generate(req: Request): Promise<Response> {
    this.maxTokens = req.maxTokens ?? 0;
    return {
      message: {
        role: Role.Assistant,
        content: [
          { type: ContentType.Thinking, text: "Let me think" },
          ...(this.text ? [{ type: ContentType.Text, text: this.text }] : []),
        ],
      },
      stopReason: "max_tokens",
      usage: { inputTokens: 1, outputTokens: 2048, cacheCreationTokens: 0, cacheReadTokens: 0 },
      model: "x",
    };
  }
  async *stream(): AsyncIterable<Event> {
    throw new Error("not used");
  }
}

describe("llmJudge — truncated reply", () => {
  test("a judge out of tokens is a scorer error naming maxTokens", async () => {
    const p = new TruncatingJudge();
    const err = await llmJudge({ provider: p, model: "x" })
      .score(mkCase({ input: "q" }), "a")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EvalError);
    expect((err as Error).message).toContain("maxTokens");
    expect(p.maxTokens).toBe(2048);
  });
});

describe("llmJudge — reply cut off after some text", () => {
  test("no score before the cut is a scorer error naming maxTokens", async () => {
    const err = await llmJudge({ provider: new TruncatingJudge("The answer covers the main points but"), model: "x" })
      .score(mkCase({ input: "q" }), "a")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EvalError);
    expect((err as Error).message).toContain("maxTokens");
  });

  // A number on the line the cut stopped is no score: the line is unfinished
  // ("Score: 8" may have been going to read 80).
  for (const text of ["The candidate lists 3", "Reasoning first. Score: 8"]) {
    test(`a number in the line the cut stopped is no score: ${JSON.stringify(text)}`, async () => {
      const err = await llmJudge({ provider: new TruncatingJudge(text), model: "x" })
        .score(mkCase({ input: "q" }), "a")
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(EvalError);
      expect((err as Error).message).toContain("maxTokens");
    });
  }

  test("a score given before the cut still counts", async () => {
    const got = await llmJudge({ provider: new TruncatingJudge("**Score:** 80\n\nReasoning: the answer covers"), model: "x" }).score(
      mkCase({ input: "q" }),
      "a",
    );
    expect(got.value).toBe(0.8);
  });
});

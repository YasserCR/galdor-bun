import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { defineInputGuard, defineOutputGuard, isBlocked } from "../guardrail/index.ts";
import type { Capabilities, Event, Provider, Request, Response } from "../provider/index.ts";
import { assistantMessage, type Message, messageText, Role, textPart, userMessage } from "../schema/index.ts";
import { TestProvider } from "../testprovider/index.ts";
import { defineTool, Registry } from "../tool/index.ts";
import {
  MaxIterationsError,
  newPlanAndExecute,
  newReAct,
  parsePlan,
  parseReplan,
  run,
  runPlanAndExecute,
  seedState,
  stripFences,
} from "./index.ts";

const caps: Capabilities = {
  streaming: true,
  toolCalling: true,
  structuredOutput: true,
  promptCaching: false,
  visionInput: false,
  reasoning: false,
  maxContextTokens: 8192,
};

/** A provider that replays scripted Response objects (incl. tool-call turns). */
class ScriptedProvider implements Provider {
  #calls: Response[];
  #i = 0;
  seen: Request[] = [];
  constructor(calls: Response[]) {
    this.#calls = calls;
  }
  name() {
    return "scripted";
  }
  capabilities() {
    return caps;
  }
  async generate(req: Request): Promise<Response> {
    this.seen.push(req);
    const r = this.#calls[this.#i++];
    if (!r) throw new Error("scripted: out of responses");
    return structuredClone(r);
  }
  // eslint-disable-next-line require-yield
  async *stream(): AsyncIterable<Event> {
    throw new Error("not used");
  }
}

const toolCallTurn = (id: string, name: string, args: unknown): Response => ({
  message: { role: Role.Assistant, content: [], toolCalls: [{ id, name, arguments: args as never }] },
  stopReason: "tool_use",
  usage: { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 },
  model: "test",
});

const textTurn = (text: string): Response => ({
  message: assistantMessage(text),
  stopReason: "end_turn",
  usage: { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 },
  model: "test",
});

describe("ReAct — no tools", () => {
  test("returns the model's text answer in one iteration", async () => {
    const p = new TestProvider({ responses: ["Quito"] });
    const out = await run({ provider: p, model: "m" }, "capital of Ecuador?");
    expect(out).toBe("Quito");
    expect(p.requests()).toHaveLength(1);
  });
});

describe("ReAct — tool loop", () => {
  test("executes a tool call, then returns the final text", async () => {
    const add = defineTool({
      name: "add",
      input: z.object({ a: z.number(), b: z.number() }),
      handler: ({ a, b }) => ({ sum: a + b }),
    });
    const tools = new Registry(add);
    const provider = new ScriptedProvider([toolCallTurn("c1", "add", { a: 2, b: 3 }), textTurn("the sum is 5")]);

    const r = newReAct({ provider, tools, model: "m" });
    const final = await r.invoke({ messages: [], finalText: "", iterations: 0, stoppedAtIterationCap: false });

    expect(final.finalText).toBe("the sum is 5");
    expect(final.iterations).toBe(2);
    // a tool-result message was appended between the two assistant turns
    const toolMsg = final.messages.find((m: Message) => m.role === Role.Tool);
    expect(toolMsg?.content[0]).toEqual(textPart('{"sum":5}'));
  });

  test("forceToolUse forces the first turn after each user message only", async () => {
    const add = defineTool({
      name: "add",
      input: z.object({ a: z.number(), b: z.number() }),
      handler: ({ a, b }) => ({ sum: a + b }),
    });
    const provider = new ScriptedProvider([
      toolCallTurn("c1", "add", { a: 2, b: 3 }),
      textTurn("It is 5."),
      toolCallTurn("c2", "add", { a: 2, b: 3 }),
      textTurn("Still 5."),
    ]);
    const r = newReAct({ provider, tools: new Registry(add), model: "m", forceToolUse: true });
    const first = await r.invoke(seedState("2+3?"));
    expect(first.finalText).toBe("It is 5.");
    expect(first.stoppedAtIterationCap).toBe(false);
    const second = await r.invoke({ ...first, messages: [...first.messages, userMessage("again?")] });
    expect(second.finalText).toBe("Still 5.");
    expect(provider.seen.map((q) => q.toolChoice)).toEqual(["required", "auto", "required", "auto"]);
  });

  test("stops at the iteration cap when tools never resolve", async () => {
    const echo = defineTool({ name: "echo", input: z.object({}), handler: () => ({}) });
    const tools = new Registry(echo);
    // Always asks for a tool → never terminates on its own.
    const provider = new ScriptedProvider([toolCallTurn("c1", "echo", {}), toolCallTurn("c2", "echo", {}), toolCallTurn("c3", "echo", {})]);
    await expect(run({ provider, tools, model: "m", maxIterations: 2 }, "go")).rejects.toBeInstanceOf(MaxIterationsError);
  });
});

describe("ReAct — validation", () => {
  test("missing provider/model is rejected", () => {
    // @ts-expect-error intentionally missing provider
    expect(() => newReAct({ model: "m" })).toThrow(/provider is required/);
  });

  test("forceToolUse without tools is rejected", () => {
    const p = new TestProvider();
    expect(() => newReAct({ provider: p, model: "m", forceToolUse: true })).toThrow(/forceToolUse/);
  });
});

describe("Plan-and-Execute", () => {
  test("plans one step, executes it, then finishes via the replanner", async () => {
    // One shared provider serves planner, executor (inner ReAct), replanner.
    const p = new TestProvider({
      responses: ['["do the thing"]', "did the thing", '{"plan":[],"final":"all done"}'],
    });
    const out = await runPlanAndExecute({ provider: p, model: "m" }, "please do it");
    expect(out).toBe("all done");
    // planner + 1 executor turn + replanner = 3 provider calls
    expect(p.requests()).toHaveLength(3);
  });

  test("an empty initial plan ends the run without an error or a step", async () => {
    // parsePlan documents an empty array as a valid plan.
    const p = new TestProvider({ responses: ["[]"] });
    const r = newPlanAndExecute({ provider: p, model: "m" });
    const final = await r.invoke({ input: "x", plan: [], past: [], final: "", iter: 0 });
    expect(final.final).toBe("");
    expect(final.past).toEqual([]);
    expect(final.plan).toEqual([]);
    expect(final.iter).toBe(0);
    // Only the planner was called.
    expect(p.requests()).toHaveLength(1);

    const fenced = new TestProvider({ responses: ["```json\n[]\n```"] });
    expect(await runPlanAndExecute({ provider: fenced, model: "m" }, "x")).toBe("");
  });
});

/** Run `fn` and return what it rejected with, failing the test if it resolved. */
async function rejection(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

const denyAll = defineInputGuard({
  name: "deny",
  check: () => {
    throw new Error("blocked by policy");
  },
});

describe("ReAct — guardrails", () => {
  test("an input guard blocks before the model is called", async () => {
    const p = new TestProvider({ responses: ["never reached"] });
    const err = await rejection(() => run({ provider: p, model: "m", inputGuards: [denyAll] }, "secret input"));
    expect(isBlocked(err)).toBe(true);
    expect(p.requests()).toHaveLength(0);
  });

  test("an output guard blocks the model response", async () => {
    const p = new TestProvider({ responses: ["refused answer"] });
    const noRefusal = defineOutputGuard({
      name: "no-refusal",
      check: (m) => {
        if (messageText(m) === "refused answer") throw new Error("refusal detected");
      },
    });
    const err = await rejection(() => run({ provider: p, model: "m", outputGuards: [noRefusal] }, "question"));
    expect(isBlocked(err)).toBe(true);
    expect((err as Error).message).toContain("guardrail: no-refusal: refusal detected");
  });

  test("a clean answer passes the output guards", async () => {
    const p = new TestProvider({ responses: ["fine answer"] });
    const pass = defineOutputGuard({ name: "pass", check: () => {} });
    expect(await run({ provider: p, model: "m", outputGuards: [pass] }, "question")).toBe("fine answer");
  });

  test("tool-calling turns are output-guarded too", async () => {
    const echo = defineTool({ name: "echo", input: z.object({}), handler: () => ({}) });
    const provider = new ScriptedProvider([toolCallTurn("c1", "echo", {}), textTurn("done")]);
    const noEcho = defineOutputGuard({
      name: "no-echo",
      check: (m) => {
        if (m.toolCalls?.some((c) => c.name === "echo")) throw new Error("echo is not allowed");
      },
    });
    const err = await rejection(() => run({ provider, tools: new Registry(echo), model: "m", outputGuards: [noEcho] }, "go"));
    expect(isBlocked(err)).toBe(true);
    expect(provider.seen).toHaveLength(1);
  });

  test("each user message is input-guarded exactly once across invocations", async () => {
    const p = new TestProvider({ responses: ["turn one", "turn two"] });
    const seen: string[] = [];
    const record = defineInputGuard({ name: "record", check: (m) => void seen.push(messageText(m)) });
    const r = newReAct({ provider: p, model: "m", inputGuards: [record] });
    const s = await r.invoke(seedState("first", ["be brief"]));
    s.messages.push(userMessage("second"));
    await r.invoke(s);
    // No skipping the second turn, no re-judging the first, and system or
    // assistant messages are not input.
    expect(seen).toEqual(["first", "second"]);
  });

  test("a user message appended before a later invocation is still guarded", async () => {
    const p = new TestProvider({ responses: ["turn one", "never reached"] });
    const noPII = defineInputGuard({
      name: "no-pii",
      check: (m) => {
        if (messageText(m).includes("4111")) throw new Error("credit-card number detected");
      },
    });
    const r = newReAct({ provider: p, model: "m", inputGuards: [noPII] });
    const s = await r.invoke(seedState("hello"));
    s.messages.push(userMessage("my card is 4111 1111 1111 1111"));
    const err = await rejection(() => r.invoke(s));
    expect(isBlocked(err)).toBe(true);
    expect(p.requests()).toHaveLength(1);
  });

  test("a stale inputGuarded mark past the end is clamped", async () => {
    const p = new TestProvider({ responses: ["ok"] });
    const seen: string[] = [];
    const record = defineInputGuard({ name: "record", check: (m) => void seen.push(messageText(m)) });
    const r = newReAct({ provider: p, model: "m", inputGuards: [record] });
    const final = await r.invoke({ ...seedState("hi"), inputGuarded: 99 });
    expect(seen).toEqual([]);
    expect(final.inputGuarded).toBe(1);
  });

  // A caller that trims a carried-over history to a window and appends a new
  // turn must not slip that turn below the stale mark.
  test("a turn appended after trimming the history is guarded", async () => {
    const p = new TestProvider({ responses: ["turn one", "turn two", "never reached"] });
    const noPII = defineInputGuard({
      name: "no-pii",
      check: (m) => {
        if (messageText(m).includes("4111")) throw new Error("credit-card number detected");
      },
    });
    const r = newReAct({ provider: p, model: "m", inputGuards: [noPII] });
    let s = await r.invoke(seedState("hello"));
    s = await r.invoke({ ...s, messages: [...s.messages, userMessage("and again")] });
    // Keep the last two messages, then add a turn: the new list is shorter than
    // the mark, so a bare position would skip it.
    const trimmed = { ...s, messages: [...s.messages.slice(-2), userMessage("my card is 4111 1111 1111 1111")] };
    const err = await rejection(() => r.invoke(trimmed));
    expect(isBlocked(err)).toBe(true);
    expect(p.requests()).toHaveLength(2);
  });

  test("a rewritten history is re-vetted; an untouched one is not", async () => {
    const p = new TestProvider({ responses: ["a1", "a2", "a3"] });
    const seen: string[] = [];
    const record = defineInputGuard({ name: "record", check: (m) => void seen.push(messageText(m)) });
    const r = newReAct({ provider: p, model: "m", inputGuards: [record] });
    let s = await r.invoke(seedState("u1"));
    s = await r.invoke({ ...s, messages: [...s.messages, userMessage("u2")] });
    // Drop the first exchange (u1, a1) and add u3.
    await r.invoke({ ...s, messages: [...s.messages.slice(2), userMessage("u3")] });
    expect(seen).toEqual(["u1", "u2", "u2", "u3"]);
  });

  test("the digest survives a JSON round trip", async () => {
    const p = new TestProvider({ responses: ["a1", "a2"] });
    const seen: string[] = [];
    const record = defineInputGuard({ name: "record", check: (m) => void seen.push(messageText(m)) });
    const r = newReAct({ provider: p, model: "m", inputGuards: [record] });
    const s = await r.invoke(seedState("u1"));
    expect(s.inputGuardedDigest).toBeString();
    const restored = JSON.parse(JSON.stringify(s)) as typeof s;
    await r.invoke({ ...restored, messages: [...restored.messages, userMessage("u2")] });
    // A persisted state keeps its meaning: u1 is not judged twice.
    expect(seen).toEqual(["u1", "u2"]);
  });

  test("a state without a digest trusts its mark", async () => {
    const p = new TestProvider({ responses: ["a2"] });
    const seen: string[] = [];
    const record = defineInputGuard({ name: "record", check: (m) => void seen.push(messageText(m)) });
    const r = newReAct({ provider: p, model: "m", inputGuards: [record] });
    await r.invoke({
      ...seedState("u1"),
      messages: [userMessage("u1"), assistantMessage("a1"), userMessage("u2")],
      inputGuarded: 2,
    });
    expect(seen).toEqual(["u2"]);
  });
});

describe("Plan-and-Execute — guardrails", () => {
  test("an input guard blocks before the planner runs", async () => {
    const p = new TestProvider({ responses: ['["step"]'] });
    const err = await rejection(() => runPlanAndExecute({ provider: p, model: "m", inputGuards: [denyAll] }, "secret request"));
    expect(isBlocked(err)).toBe(true);
    expect(p.requests()).toHaveLength(0);
  });

  test("an output guard blocks the final answer", async () => {
    const p = new TestProvider({ responses: ['["step"]', "did it", '{"plan":[],"final":"forbidden answer"}'] });
    const noSecret = defineOutputGuard({
      name: "no-secret",
      check: (m) => {
        if (messageText(m) === "forbidden answer") throw new Error("forbidden content");
      },
    });
    const err = await rejection(() => runPlanAndExecute({ provider: p, model: "m", outputGuards: [noSecret] }, "request"));
    expect(isBlocked(err)).toBe(true);
  });

  test("an output guard vets executor turns before the replanner sees them", async () => {
    const p = new TestProvider({ responses: ['["fetch the secret"]', "the secret is hunter2", '{"plan":[],"final":"x"}'] });
    const noSecret = defineOutputGuard({
      name: "no-secret",
      check: (m) => {
        if (messageText(m).includes("hunter2")) throw new Error("secret detected");
      },
    });
    const err = await rejection(() => runPlanAndExecute({ provider: p, model: "m", outputGuards: [noSecret] }, "do the thing"));
    expect(isBlocked(err)).toBe(true);
    // plan + the blocked executor turn; the replanner never runs.
    expect(p.requests()).toHaveLength(2);
  });

  // A guard attributing its verdicts reads the run id and values; executor
  // turns run in a nested loop and must see the same ones as the outer run.
  test("guards see the caller's run id and values on every turn", async () => {
    const p = new TestProvider({ responses: ['["step"]', "did it", '{"plan":[],"final":"done"}'] });
    const seen: string[] = [];
    const record = (where: string) => (_m: Message, ctx?: { runId?: string; values?: Map<string, unknown> }) => {
      seen.push(`${where} ${ctx?.runId ?? "-"} ${String(ctx?.values?.get("tenant") ?? "-")}`);
    };
    const r = newPlanAndExecute({
      provider: p,
      model: "m",
      inputGuards: [defineInputGuard({ name: "in", check: record("input") })],
      outputGuards: [defineOutputGuard({ name: "out", check: record("output") })],
    });
    const final = await r.invoke(
      { input: "request", plan: [], past: [], final: "", iter: 0 },
      { runId: "run-7", values: new Map([["tenant", "acme"]]) },
    );
    expect(final.final).toBe("done");
    expect(seen).toEqual(["input run-7 acme", "output run-7 acme", "output run-7 acme"]);
  });
});

describe("parsing helpers", () => {
  test("stripFences removes ```json fences", () => {
    expect(stripFences('```json\n["a"]\n```')).toContain('["a"]');
  });

  test("parsePlan tolerates prose and fences around the array", () => {
    expect(parsePlan('Here you go:\n```json\n["x","y"]\n```')).toEqual(["x", "y"]);
  });

  test("parseReplan reads plan and final", () => {
    expect(parseReplan('{"plan":["next"],"final":""}')).toEqual({ plan: ["next"], final: "" });
    expect(parseReplan('{"plan":[],"final":"answer"}')).toEqual({ plan: [], final: "answer" });
  });

  test("parsePlan rejects non-array JSON", () => {
    expect(() => parsePlan('{"not":"an array"}')).toThrow(/JSON array/);
  });
});

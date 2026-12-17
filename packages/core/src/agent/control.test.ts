import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { compactorFunc, window } from "../compact/index.ts";
import { InterruptedError, MemoryCheckpointer, NodeError } from "../graph/index.ts";
import { type Capabilities, type Event, EventType, type Provider, type Request, type Response } from "../provider/index.ts";
import {
  assistantMessage,
  type JSONValue,
  type Message,
  messageText,
  Role,
  systemMessage,
  type ToolCall,
  toolResultMessage,
  usageTotal,
  userMessage,
} from "../schema/index.ts";
import { TestProvider } from "../testprovider/index.ts";
import { defineTool, Registry } from "../tool/index.ts";
import { ApprovalPendingError, ClientToolCallsError, newReAct, pendingToolCalls, run, type State, TokenBudgetError } from "./index.ts";

const caps: Capabilities = {
  streaming: false,
  toolCalling: true,
  structuredOutput: true,
  promptCaching: false,
  visionInput: false,
  reasoning: false,
  maxContextTokens: 8192,
};

/** Replays scripted assistant messages; every call reports 10 input and 5 output tokens. */
class ScriptedProvider implements Provider {
  calls = 0;
  lastReq: Request | undefined;
  constructor(readonly plan: Message[]) {}
  name() {
    return "scripted";
  }
  capabilities() {
    return caps;
  }
  async generate(req: Request): Promise<Response> {
    this.lastReq = req;
    const m = this.plan[this.calls++];
    if (!m) throw new Error("scripted: plan exhausted");
    return {
      message: structuredClone(m),
      stopReason: m.toolCalls?.length ? "tool_use" : "end_turn",
      usage: { inputTokens: 10, outputTokens: 5, cacheCreationTokens: 0, cacheReadTokens: 0 },
      model: "m",
    };
  }
  async *stream(): AsyncIterable<Event> {
    throw new Error("not used");
  }
}

const callMsg = (...calls: [string, string, JSONValue][]): Message => ({
  role: Role.Assistant,
  content: [],
  toolCalls: calls.map(([id, name, args]): ToolCall => ({ id, name, arguments: args })),
});
const addCall = (id: string): Message => callMsg([id, "add", { a: 1, b: 2 }]);

const tools = () =>
  new Registry(
    defineTool({
      name: "add",
      input: z.object({ a: z.number(), b: z.number() }),
      handler: ({ a, b }) => ({ sum: a + b }),
    }),
  );

const start = (): State => ({ messages: [userMessage("go")], finalText: "", iterations: 0, stoppedAtIterationCap: false });

async function interrupted(p: Promise<unknown>): Promise<State> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(InterruptedError);
  return (err as InterruptedError).state as State;
}

describe("ReAct — usage and token budget", () => {
  test("a budget stops the loop before the next model call", async () => {
    const p = new ScriptedProvider([addCall("c1"), addCall("c2"), assistantMessage("done")]);
    // Each call reports 15 tokens; a budget of 20 allows two calls.
    await expect(run({ provider: p, model: "m", tools: tools(), tokenBudget: 20 }, "go")).rejects.toBeInstanceOf(TokenBudgetError);
    expect(p.calls).toBe(2);
  });

  test("usage totals every model call", async () => {
    const p = new ScriptedProvider([addCall("c1"), assistantMessage("done")]);
    const final = await newReAct({ provider: p, model: "m", tools: tools() }).invoke(start());
    expect(usageTotal(final.usage!)).toBe(30);
    expect(final.stoppedAtBudget).toBeFalsy();
  });

  test("a negative budget is rejected", () => {
    expect(() => newReAct({ provider: new ScriptedProvider([]), model: "m", tokenBudget: -1 })).toThrow(/tokenBudget/);
  });
});

describe("ReAct — compaction", () => {
  test("the compactor shortens the conversation before the model call", async () => {
    const p = new ScriptedProvider([assistantMessage("ok")]);
    let seen = 0;
    const compact = compactorFunc((msgs, ctx) => {
      seen = msgs.length;
      return window(1).compact(msgs, ctx);
    });
    const history = [systemMessage("sys"), userMessage("one"), assistantMessage("a1"), userMessage("two")];
    const final = await newReAct({ provider: p, model: "m", compact }).invoke({ ...start(), messages: history });
    expect(seen).toBe(4);
    expect(final.compactions).toBe(1);
    expect(p.lastReq?.messages).toHaveLength(2);
    expect(messageText(p.lastReq!.messages[1]!)).toBe("two");
    expect(final.messages).toHaveLength(3);
  });

  test("a compactor error fails the run", async () => {
    const p = new ScriptedProvider([assistantMessage("ok")]);
    const failing = compactorFunc(() => {
      throw new Error("nope");
    });
    await expect(newReAct({ provider: p, model: "m", compact: failing }).invoke(start())).rejects.toThrow(/compact/);
  });
});

describe("ReAct — approvals", () => {
  test("approve decides while the run waits", async () => {
    const p = new ScriptedProvider([callMsg(["ok", "add", { a: 1, b: 2 }], ["no", "add", { a: 5, b: 5 }]), assistantMessage("done")]);
    const asked: string[] = [];
    const r = newReAct({
      provider: p,
      model: "m",
      tools: tools(),
      approve: (c) => {
        asked.push(c.id);
        return { approved: c.id === "ok", reason: "too big" };
      },
    });
    const final = await r.invoke(start());
    expect(asked).toEqual(["ok", "no"]);
    const [approved, denied] = final.messages.slice(2, 4);
    expect(approved?.toolCallId).toBe("ok");
    expect(messageText(approved!)).toContain('"sum":3');
    expect(denied?.toolCallId).toBe("no");
    expect(messageText(denied!)).toContain("denied");
    expect(messageText(denied!)).toContain("too big");
    expect(final.approvals?.ok?.approved).toBe(true);
    expect(final.approvals?.no?.approved).toBe(false);
  });

  test("without approve the run pauses, and continues when invoked again with decisions", async () => {
    const p = new ScriptedProvider([addCall("c1"), assistantMessage("done")]);
    const r = newReAct({ provider: p, model: "m", tools: tools(), needsApproval: (c) => c.name === "add" });
    const paused = await interrupted(r.invoke(start()));
    expect(pendingToolCalls(paused).map((c) => c.id)).toEqual(["c1"]);
    // Re-invoking without a decision pauses again, without a model call.
    const again = await interrupted(r.invoke(paused));
    expect(p.calls).toBe(1);
    const final = await r.invoke({ ...again, approvals: { c1: { approved: true } } });
    expect(final.finalText).toBe("done");
    expect(p.calls).toBe(2);
    expect(messageText(final.messages[2]!)).toContain('"sum":3');
  });

  test("with a checkpointer the run continues through resume", async () => {
    const p = new ScriptedProvider([addCall("c1"), assistantMessage("done")]);
    const r = newReAct({ provider: p, model: "m", tools: tools(), needsApproval: () => true });
    const checkpointer = new MemoryCheckpointer<State>();
    const opts = { runId: "run-1", checkpointer };
    await interrupted(r.invoke(start(), opts));
    const ck = await checkpointer.load("run-1");
    expect(ck).toBeDefined();

    // Resuming without a decision fails instead of running the tool.
    const err = await r.resume(opts).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NodeError);
    expect((err as NodeError).cause).toBeInstanceOf(ApprovalPendingError);

    const decided: State = { ...ck!.state, approvals: { c1: { approved: false, reason: "not today" } } };
    const final = await r.resume({ ...opts, overrideState: decided });
    expect(final.finalText).toBe("done");
    expect(messageText(final.messages[2]!)).toContain("not today");
  });

  test("approval settings require tools", () => {
    expect(() => newReAct({ provider: new ScriptedProvider([]), model: "m", needsApproval: () => true })).toThrow(/require Config.tools/);
  });
});

describe("ReAct — client tools", () => {
  const plan = () => [callMsg(["s1", "add", { a: 2, b: 2 }], ["u1", "confirm", { question: "ok?" }]), assistantMessage("done")];
  const confirm = { name: "confirm", description: "", schema: { type: "object" } };

  test("run reports the client calls", async () => {
    const err = await run({ provider: new ScriptedProvider(plan()), model: "m", tools: tools(), clientTools: [confirm] }, "go").catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ClientToolCallsError);
    expect((err as ClientToolCallsError).calls.map((c) => c.id)).toEqual(["u1"]);
  });

  test("the loop runs server calls, stops, and continues with the caller's results", async () => {
    const p = new ScriptedProvider(plan());
    const r = newReAct({ provider: p, model: "m", tools: tools(), clientTools: [confirm] });
    const stopped = await r.invoke(start());
    expect(pendingToolCalls(stopped).map((c) => c.id)).toEqual(["u1"]);
    expect(messageText(stopped.messages.at(-1)!)).toContain('"sum":4');
    expect(p.lastReq?.tools?.map((t) => t.name)).toEqual(["add", "confirm"]);
    const final = await r.invoke({ ...stopped, messages: [...stopped.messages, toolResultMessage("u1", "yes")] });
    expect(final.finalText).toBe("done");
  });

  test("bad client tool lists are rejected", () => {
    const p = new ScriptedProvider([]);
    for (const bad of [[{ ...confirm, name: "add" }], [{ ...confirm, name: "" }], [confirm, confirm]]) {
      expect(() => newReAct({ provider: p, model: "m", tools: tools(), clientTools: bad })).toThrow();
    }
  });
});

describe("ReAct — onStream", () => {
  test("streams each model call and passes on every event", async () => {
    const p = new TestProvider({ responses: ["hello there"] });
    const types: string[] = [];
    let deltas = "";
    const text = await run(
      {
        provider: p,
        model: "m",
        onStream: (ev) => {
          types.push(ev.type);
          deltas += ev.contentDelta ?? "";
        },
      },
      "hi",
    );
    expect(text).toBe("hello there");
    expect(deltas).toBe("hello there");
    expect(types[0]).toBe(EventType.MessageStart);
    expect(types.at(-1)).toBe(EventType.MessageStop);
  });

  test("a provider that does not stream is called through generate", async () => {
    const p = new ScriptedProvider([assistantMessage("plain")]);
    let events = 0;
    const text = await run({ provider: p, model: "m", onStream: () => events++ }, "hi");
    expect(text).toBe("plain");
    expect(events).toBe(0);
  });
});

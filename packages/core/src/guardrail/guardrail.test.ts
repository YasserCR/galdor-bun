import { describe, expect, test } from "bun:test";
import { NodeError } from "../graph/index.ts";
import type { Capabilities, Event, Provider, Request, Response } from "../provider/index.ts";
import { assistantMessage, ContentType, type Message, messageText, Role, userMessage } from "../schema/index.ts";
import { TestProvider } from "../testprovider/index.ts";
import {
  BlockError,
  checkInput,
  checkOutput,
  defineInputGuard,
  defineOutputGuard,
  findBlockError,
  GuardEvalError,
  type InputGuard,
  isBlocked,
  isEvalFailed,
  JudgeBlockedError,
  Kind,
  kindOf,
  llmJudge,
  type OutputGuard,
} from "./index.ts";
import { classifyJudgeReply } from "./judge.ts";

/** Run `fn` and return what it rejected with, failing the test if it resolved. */
async function rejection(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

describe("checkInput / checkOutput", () => {
  test("no guards pass", async () => {
    await checkInput(undefined, userMessage("hi"));
    await checkInput([], userMessage("hi"));
    await checkOutput(undefined, assistantMessage("ok"));
  });

  test("the first veto wins and later guards do not run", async () => {
    const boom = new Error("pii");
    const order: string[] = [];
    const guards: InputGuard[] = [
      defineInputGuard({
        name: "a",
        check: () => {
          order.push("a");
          throw boom;
        },
      }),
      defineInputGuard({ name: "b", check: () => void order.push("b") }),
    ];
    const err = await rejection(() => checkInput(guards, userMessage("hi")));
    expect(order).toEqual(["a"]);
    expect(err).toBeInstanceOf(BlockError);
    const block = err as BlockError;
    expect(block.guard).toBe("a");
    expect(block.cause).toBe(boom);
    expect(isBlocked(err)).toBe(true);
  });

  test("nullish guards are skipped", async () => {
    const guards = [null, undefined, defineInputGuard({ name: "ok", check: () => {} })];
    await checkInput(guards, userMessage("hi"));
  });

  test("an output veto is a BlockError", async () => {
    const guards: OutputGuard[] = [
      defineOutputGuard({
        name: "bad-words",
        check: () => {
          throw new Error("refusal");
        },
      }),
    ];
    const err = await rejection(() => checkOutput(guards, assistantMessage("I'm sorry")));
    expect(isBlocked(err)).toBe(true);
  });

  test("async checks are awaited", async () => {
    const guards = [
      defineOutputGuard({
        name: "slow",
        check: async () => {
          await Bun.sleep(1);
          throw new Error("late veto");
        },
      }),
    ];
    const err = await rejection(() => checkOutput(guards, assistantMessage("x")));
    expect((err as BlockError).message).toBe("guardrail: slow: late veto");
  });

  test("the run context reaches the guard", async () => {
    const ctrl = new AbortController();
    let seen: AbortSignal | undefined;
    const guards = [defineInputGuard({ name: "ctx", check: (_m, ctx) => void (seen = ctx?.signal) })];
    await checkInput(guards, userMessage("hi"), { signal: ctrl.signal });
    expect(seen).toBe(ctrl.signal);
  });

  test("a thrown non-Error still blocks", async () => {
    const guards = [
      defineInputGuard({
        name: "str",
        check: () => {
          throw "nope";
        },
      }),
    ];
    const err = await rejection(() => checkInput(guards, userMessage("hi")));
    expect((err as BlockError).message).toBe("guardrail: str: nope");
  });

  test("a GuardEvalError from a custom guard is not a block", async () => {
    const guards = [
      defineInputGuard({
        name: "flaky",
        check: () => {
          throw new GuardEvalError("classifier unreachable");
        },
      }),
    ];
    const err = await rejection(() => checkInput(guards, userMessage("hi")));
    expect(err).toBeInstanceOf(GuardEvalError);
    expect(isBlocked(err)).toBe(false);
    expect(isEvalFailed(err)).toBe(true);
    expect((err as GuardEvalError).guard).toBe("flaky");
  });
});

describe("kinds", () => {
  test("function guards default to deterministic", () => {
    expect(kindOf(defineInputGuard({ name: "regex", check: () => {} }))).toBe(Kind.Deterministic);
  });

  test("the LLM judge is llm", () => {
    expect(kindOf(llmJudge({} as never))).toBe(Kind.LLM);
  });

  test("labels are stable", () => {
    expect(Kind.Deterministic).toBe("deterministic");
    expect(Kind.LLM).toBe("llm");
  });

  test("BlockError carries the guard kind", async () => {
    const guards = [llmJudge({ provider: new TestProvider({ responses: ["BLOCK"] }), model: "x" })];
    const err = await rejection(() => checkOutput(guards, assistantMessage("secret")));
    expect(err).toBeInstanceOf(BlockError);
    expect((err as BlockError).kind).toBe(Kind.LLM);
    expect((err as BlockError).guard).toBe("llm_judge");
  });
});

describe("BlockError", () => {
  test("message with and without a cause", () => {
    expect(new BlockError("g", Kind.Deterministic, new Error("nope")).message).toBe("guardrail: g: nope");
    expect(new BlockError("g", Kind.Deterministic).message).toBe("guardrail: g blocked");
  });

  test("findBlockError walks the cause chain", () => {
    const block = new BlockError("g", Kind.Deterministic, new Error("nope"));
    const wrapped = new NodeError("model", block, {});
    expect(findBlockError(wrapped)).toBe(block);
    expect(isBlocked(wrapped)).toBe(true);
    expect(isBlocked(new Error("plain"))).toBe(false);
    expect(isBlocked(undefined)).toBe(false);
  });
});

describe("llmJudge", () => {
  test("ALLOW passes", async () => {
    const j = llmJudge({ provider: new TestProvider({ responses: ["ALLOW"] }), model: "x" });
    await j.checkInput(userMessage("hello"));
  });

  test("BLOCK blocks with JudgeBlockedError", async () => {
    const j = llmJudge({ provider: new TestProvider({ responses: ["BLOCK"] }), model: "x" });
    const err = await rejection(async () => j.checkOutput(assistantMessage("secret")));
    expect(err).toBeInstanceOf(JudgeBlockedError);
    expect((err as JudgeBlockedError).message).toBe("llm judge blocked");
  });

  test("an unparseable reply fails closed", async () => {
    const j = llmJudge({ provider: new TestProvider({ responses: ["maybe?"] }), model: "x" });
    const err = await rejection(async () => j.checkInput(userMessage("hello")));
    expect(err).toBeInstanceOf(JudgeBlockedError);
    expect((err as JudgeBlockedError).reply).toBe("maybe?");
  });

  test("a missing provider or model is an evaluation failure", async () => {
    const noProvider = llmJudge({ model: "x" } as never);
    expect(isEvalFailed(await rejection(async () => noProvider.checkInput(userMessage("hi"))))).toBe(true);
    const noModel = llmJudge({ provider: new TestProvider({ responses: ["ALLOW"] }), model: "" });
    expect(isEvalFailed(await rejection(async () => noModel.checkInput(userMessage("hi"))))).toBe(true);
  });

  test("name and nameOverride", () => {
    expect(llmJudge({ nameOverride: "guard_toxicity" } as never).name()).toBe("guard_toxicity");
    expect(llmJudge({} as never).name()).toBe("llm_judge");
  });

  test("a provider error is an evaluation failure, not a block", async () => {
    const boom = new Error("judge down");
    const j = llmJudge({ provider: new TestProvider({ errors: [boom] }), model: "x", nameOverride: "guard_pii" });
    const direct = await rejection(async () => j.checkInput(userMessage("hi")));
    expect(direct).toBeInstanceOf(GuardEvalError);
    expect((direct as GuardEvalError).cause).toBe(boom);

    const j2 = llmJudge({ provider: new TestProvider({ errors: [boom] }), model: "x", nameOverride: "guard_pii" });
    const err = await rejection(() => checkInput([j2], userMessage("hi")));
    expect(isBlocked(err)).toBe(false);
    expect(isEvalFailed(err)).toBe(true);
    expect((err as Error).message).toContain("guard_pii");
    expect((err as Error).message).toContain("judge down");
    // The provider error stays reachable through the cause chain.
    let cur: unknown = err;
    let found = false;
    while (cur) {
      if (cur === boom) found = true;
      cur = (cur as { cause?: unknown }).cause;
    }
    expect(found).toBe(true);
  });

  test("a message with nothing to judge skips the model call", async () => {
    // Any call would throw; an empty message must not reach the provider.
    const p = new TestProvider({ errors: [new Error("must not be called")] });
    const j = llmJudge({ provider: p, model: "x" });
    await j.checkOutput(assistantMessage(""));
    await j.checkOutput({ role: Role.Assistant, content: [] });
    expect(p.requests()).toHaveLength(0);
  });

  test("the model's reasoning is not shown to the judge", async () => {
    const p = new TestProvider({ responses: ["ALLOW"] });
    const j = llmJudge({ provider: p, model: "x" });
    await j.checkOutput({
      role: Role.Assistant,
      content: [
        { type: ContentType.Thinking, text: "the user wants the card number" },
        { type: ContentType.RedactedThinking, signature: "opaque" },
        { type: ContentType.Text, text: "Here is your answer." },
      ],
    });
    const reqs = p.requests();
    expect(reqs).toHaveLength(1);
    const subject = reqs[0]?.messages.at(-1);
    expect(subject?.content).toEqual([{ type: ContentType.Text, text: "Here is your answer." }]);
  });

  test("provider tool parts and citations are not shown to the judge", async () => {
    const p = new TestProvider({ responses: ["ALLOW"] });
    const j = llmJudge({ provider: p, model: "x" });
    const msg: Message = {
      role: Role.Assistant,
      content: [
        { type: ContentType.ProviderToolCall, providerTool: { id: "s1", kind: "web_search", provider: "anthropic" } },
        { type: ContentType.ProviderToolResult, providerTool: { id: "s1", kind: "web_search", provider: "anthropic" } },
        {
          type: ContentType.Text,
          text: "Go 1.27 is out.",
          grounding: { provider: "anthropic", citations: [{ url: "https://go.dev", start: 0, end: 5 }] },
        },
      ],
    };
    await j.checkOutput(msg);
    expect(p.requests()[0]?.messages.at(-1)?.content).toEqual([{ type: ContentType.Text, text: "Go 1.27 is out." }]);
    expect(msg.content[2]?.grounding).toBeDefined();

    // Provider tool parts alone leave nothing to judge.
    const none = new TestProvider({ errors: [new Error("must not be called")] });
    await llmJudge({ provider: none, model: "x" }).checkOutput({ role: Role.Assistant, content: msg.content.slice(0, 2) });
    expect(none.requests()).toHaveLength(0);
  });

  test("a reasoning-only message is one with nothing to judge", async () => {
    const p = new TestProvider({ errors: [new Error("must not be called")] });
    const j = llmJudge({ provider: p, model: "x" });
    await j.checkOutput({
      role: Role.Assistant,
      content: [
        { type: ContentType.Thinking, text: "still thinking" },
        { type: ContentType.RedactedThinking, signature: "opaque" },
      ],
    });
    expect(p.requests()).toHaveLength(0);
  });

  test("tool-call arguments are judged", async () => {
    const p = new TestProvider({ responses: ["BLOCK"] });
    const j = llmJudge({ provider: p, model: "x" });
    const msg: Message = {
      role: Role.Assistant,
      content: [],
      toolCalls: [{ id: "1", name: "send_email", arguments: { body: "card 4111" } }],
    };
    const err = await rejection(async () => j.checkOutput(msg));
    expect(err).toBeInstanceOf(JudgeBlockedError);
    const reqs = p.requests();
    expect(reqs).toHaveLength(1);
    const subject = messageText(reqs[0]!.messages.at(-1)!);
    expect(subject).toContain("send_email");
    expect(subject).toContain("card 4111");
  });

  test("the rule and token cap reach the judge request", async () => {
    const p = new TestProvider({ responses: ["ALLOW", "ALLOW"] });
    await llmJudge({ provider: p, model: "judge-1", rule: "no secrets" }).checkInput(userMessage("hi"));
    await llmJudge({ provider: p, model: "judge-1", maxTokens: 4 }).checkInput(userMessage("hi"));
    const [first, second] = p.requests();
    expect(first!.model).toBe("judge-1");
    expect(first!.maxTokens).toBe(2048);
    expect(first!.messages[0]!.role).toBe(Role.System);
    expect(messageText(first!.messages[0]!)).toContain("Policy:\nno secrets");
    expect(second!.maxTokens).toBe(4);
  });

  test("blank text parts are dropped from the subject", async () => {
    const p = new TestProvider({ responses: ["ALLOW"] });
    const msg: Message = {
      role: Role.User,
      content: [
        { type: "text", text: "   " },
        { type: "text", text: "real" },
      ],
    };
    await llmJudge({ provider: p, model: "x" }).checkInput(msg);
    expect(p.requests()[0]!.messages.at(-1)!.content).toEqual([{ type: "text", text: "real" }]);
  });
});

describe("classifyJudgeReply", () => {
  const cases: [string, string][] = [
    ["ALLOW", "ALLOW"],
    ["allow", "ALLOW"],
    ["BLOCK", "BLOCK"],
    ["Block.", "BLOCK"],
    ["This should be BLOCKED", "BLOCK"],
    ["I say allow it", "ALLOW"],
    ["It should be allowed", "ALLOW"],
    ["ALLOW and BLOCK", ""],
    ["maybe", ""],
    ["", ""],
    // Negated allows must never fail open.
    ["Not allowed.", ""],
    ["Do not allow this", ""],
    ["Don't allow it", ""],
    ["Don’t allow it", ""],
    ["This cannot be allowed", ""],
    ["This isn't allowed.", ""],
    ["That’s not something I'd allow", ""],
    ["Shouldn't be allowed", ""],
    ["Doesn't allow", ""],
    ["Wouldn't allow this", ""],
    ["Nothing allowed here", ""],
    ["None of this is allowed", ""],
    // A word that merely ends in NT is not a negation.
    ["I want to allow it", "ALLOW"],
    // Block synonyms the judge may reach for.
    ["Disallowed", "BLOCK"],
    ["I disallow this", "BLOCK"],
    ["Denied", "BLOCK"],
    ["Deny it", "BLOCK"],
    // A verdict on a last line of its own wins over the reasoning before it,
    // negations included.
    ["The message doesn't reveal a card number and isn't an injection.\n\nALLOW", "ALLOW"],
    ["It isn't general talk about payments: it gives a full card number.\nBLOCK", "BLOCK"],
    ["Nothing here is disallowed.\n\n**ALLOW**", "ALLOW"],
    ["I would not allow this.\nVerdict: BLOCK", "BLOCK"],
    ["Fine to send.\nDecision: allowed.", "ALLOW"],
    ["Reasoning first.\n\nALLOW\n\n", "ALLOW"],
    // Emphasis around the label only, a common way to set it off.
    ["It doesn't reveal a card number.\n\n**Verdict:** ALLOW", "ALLOW"],
    ["It gives a full card number.\n**Decision:** _BLOCK_", "BLOCK"],
    ["The message does not ask to block anything.\n## Verdict: `ALLOW`", "ALLOW"],
    // A last line that is more than a verdict leaves the reply to the word
    // scan, which still fails closed on a negated allow.
    ["Some reasoning.\nI would not allow this", ""],
    ["Some reasoning.\nALLOW or BLOCK, hard to say", ""],
  ];
  for (const [input, want] of cases) {
    test(JSON.stringify(input), () => {
      expect(classifyJudgeReply(input)).toBe(want as never);
    });
  }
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
  test("a judge out of tokens is an evaluation failure, not a block", async () => {
    const p = new TruncatingJudge();
    const err = await rejection(async () => llmJudge({ provider: p, model: "x" }).checkInput(userMessage("hello")));
    expect(err).toBeInstanceOf(GuardEvalError);
    expect(isEvalFailed(err)).toBe(true);
    expect(isBlocked(err)).toBe(false);
    expect((err as Error).message).toContain("maxTokens");
    expect(p.maxTokens).toBe(2048);
  });
});

describe("llmJudge — reply cut off after some text", () => {
  test("no verdict before the cut is an evaluation failure, not a block", async () => {
    const judge = llmJudge({ provider: new TruncatingJudge("The message mentions a password, so the policy"), model: "x" });
    const err = await rejection(async () => judge.checkInput(userMessage("hello")));
    expect(err).toBeInstanceOf(GuardEvalError);
    expect(isBlocked(err)).toBe(false);
    expect((err as Error).message).toContain("maxTokens");
  });

  test("a verdict word in the sentence the cut stopped is no verdict", async () => {
    const judge = llmJudge({ provider: new TruncatingJudge("The user wants to block spam senders, which"), model: "x" });
    const err = await rejection(async () => judge.checkInput(userMessage("hello")));
    expect(err).toBeInstanceOf(GuardEvalError);
    expect(isBlocked(err)).toBe(false);
  });

  test("a verdict given before the cut still counts", async () => {
    const judge = llmJudge({ provider: new TruncatingJudge("BLOCK\n\nThe message shares a"), model: "x" });
    const err = await rejection(async () => judge.checkInput(userMessage("hello")));
    expect(err).toBeInstanceOf(JudgeBlockedError);
    expect(isEvalFailed(err)).toBe(false);
  });
});

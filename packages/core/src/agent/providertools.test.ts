import { describe, expect, test } from "bun:test";
import { type Capabilities, type Event, type Provider, type Request, type Response, validateRequest } from "../provider/index.ts";
import {
  assistantMessage,
  type Message,
  type ProviderTool,
  ProviderToolKind,
  providerToolCallPart,
  providerToolResultPart,
  Role,
  StopReason,
  textPart,
  userMessage,
} from "../schema/index.ts";
import { MaxIterationsError, newReAct, run, runPlanAndExecute, TokenBudgetError } from "./index.ts";

const caps: Capabilities = {
  streaming: false,
  toolCalling: true,
  structuredOutput: false,
  promptCaching: false,
  visionInput: false,
  reasoning: false,
  providerTools: true,
  maxContextTokens: 8192,
};

/** Answers with a scripted sequence of replies and stop reasons, recording every request. */
class PausingProvider implements Provider {
  readonly reqs: Request[] = [];
  constructor(
    private readonly replies: Message[],
    private readonly stops: StopReason[],
  ) {}
  name(): string {
    return "pausing";
  }
  capabilities(): Capabilities {
    return caps;
  }
  generate(req: Request): Promise<Response> {
    const i = this.reqs.length;
    this.reqs.push(req);
    if (i >= this.replies.length) return Promise.reject(new Error("PausingProvider: script exhausted"));
    return Promise.resolve({
      message: this.replies[i]!,
      stopReason: this.stops[i]!,
      usage: { inputTokens: 10, outputTokens: 5, cacheCreationTokens: 0, cacheReadTokens: 0, webSearches: 1 },
      model: req.model,
    });
  }
  async *stream(): AsyncIterable<Event> {
    throw new Error("PausingProvider: no streaming");
  }
}

function searchReply(text: string, id: string): Message {
  return {
    role: Role.Assistant,
    content: [
      providerToolCallPart({ id, kind: ProviderToolKind.WebSearch, name: "web_search" }),
      providerToolResultPart({ id, kind: ProviderToolKind.WebSearch, name: "web_search" }),
      textPart(text),
    ],
  };
}

const webSearch: ProviderTool[] = [{ kind: ProviderToolKind.WebSearch }];

describe("ReAct — provider tools", () => {
  test("provider tools reach every request", async () => {
    const p = new PausingProvider([searchReply("Go 1.27 is out.", "s1")], [StopReason.EndTurn]);
    const out = await run({ provider: p, model: "m", providerTools: webSearch }, "latest Go?");
    expect(out).toBe("Go 1.27 is out.");
    expect(p.reqs).toHaveLength(1);
    expect(p.reqs[0]!.providerTools).toEqual(webSearch);
    // toolChoice applies to tools only.
    expect(p.reqs[0]!.toolChoice).toBeUndefined();
  });

  // A reply stopped with PauseTurn is sent back, with the same provider tools,
  // until the turn ends, and finalText holds the text of the whole turn.
  test("continues a paused turn", async () => {
    const p = new PausingProvider(
      [searchReply("Searching. ", "s1"), searchReply("Go 1.27 is out.", "s2")],
      [StopReason.PauseTurn, StopReason.EndTurn],
    );
    const final = await newReAct({ provider: p, model: "m", providerTools: webSearch }).invoke({
      messages: [userMessage("latest Go?")],
      finalText: "",
      iterations: 0,
      stoppedAtIterationCap: false,
    });
    expect(final.finalText).toBe("Searching. Go 1.27 is out.");
    expect(final.iterations).toBe(2);
    expect(p.reqs).toHaveLength(2);
    const second = p.reqs[1]!;
    expect(second.messages).toHaveLength(2);
    expect(second.messages[1]!.content[0]!.providerTool?.id).toBe("s1");
    expect(second.providerTools).toHaveLength(1);
    expect(final.usage?.webSearches).toBe(2);
  });

  test("a paused turn stops at the iteration cap", async () => {
    const p = new PausingProvider(
      [searchReply("one ", "s1"), searchReply("two ", "s2"), searchReply("three", "s3")],
      [StopReason.PauseTurn, StopReason.PauseTurn, StopReason.PauseTurn],
    );
    const err = await run({ provider: p, model: "m", providerTools: webSearch, maxIterations: 2 }, "q").catch((e) => e);
    expect(err).toBeInstanceOf(MaxIterationsError);
    expect((err as MaxIterationsError).finalText).toBe("one two ");
    expect(p.reqs).toHaveLength(2);
  });

  test("a paused turn stops at the token budget", async () => {
    const p = new PausingProvider(
      [searchReply("one ", "s1"), searchReply("two ", "s2"), searchReply("three", "s3")],
      [StopReason.PauseTurn, StopReason.PauseTurn, StopReason.PauseTurn],
    );
    const err = await run({ provider: p, model: "m", providerTools: webSearch, tokenBudget: 30 }, "q").catch((e) => e);
    expect(err).toBeInstanceOf(TokenBudgetError);
    expect((err as TokenBudgetError).finalText).toBe("one two ");
    expect(p.reqs).toHaveLength(2);
  });

  test("provider tools need the capability", () => {
    const req: Request = { model: "m", messages: [], providerTools: webSearch };
    expect(validateRequest({ ...caps, providerTools: false }, req)).not.toBeNull();
    const { providerTools: _, ...absent } = caps;
    expect(validateRequest(absent, req)).not.toBeNull();
    expect(validateRequest(caps, req)).toBeNull();
  });
});

describe("Plan-and-Execute — provider tools", () => {
  // The executor of a step carries the provider tools and resumes a paused
  // turn; the planner and replanner run without them.
  test("the executor runs provider tools", async () => {
    const p = new PausingProvider(
      [
        assistantMessage('["find the latest Go release"]'),
        searchReply("Searching. ", "s1"),
        searchReply("Go 1.27.5.", "s2"),
        assistantMessage('{"plan": [], "final": "Go 1.27.5 is the latest."}'),
      ],
      [StopReason.EndTurn, StopReason.PauseTurn, StopReason.EndTurn, StopReason.EndTurn],
    );
    const final = await runPlanAndExecute({ provider: p, model: "m", providerTools: webSearch }, "latest Go?");
    expect(final).toBe("Go 1.27.5 is the latest.");
    expect(p.reqs.map((r, i) => ((r.providerTools?.length ?? 0) > 0 ? i : -1)).filter((i) => i >= 0)).toEqual([1, 2]);
  });
});

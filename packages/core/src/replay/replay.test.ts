import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { END, Graph, START } from "../graph/index.ts";
import { instrumentProvider, setupTracing, traceHooks } from "../observability/index.ts";
import { type Capabilities, collectStream, type Event, EventType, type Provider, type Request, type Response } from "../provider/index.ts";
import {
  assistantMessage,
  ContentType,
  type Message,
  Role,
  StopReason,
  systemMessage,
  type ToolDef,
  textPart,
  thinkingPart,
  type Usage,
  userMessage,
} from "../schema/index.ts";
import { type Span, Store } from "../store/index.ts";
import {
  CURRENT_FIXTURE_VERSION,
  ExhaustedError,
  fingerprint,
  loadFromFile,
  loadFromStore,
  NoContentError,
  PromptMismatchError,
  type RecordedCall,
  type Recording,
  ReplayProvider,
  saveToFile,
  UnknownPromptError,
} from "./index.ts";

const usage = (): Usage => ({
  inputTokens: 1,
  outputTokens: 2,
  cacheCreationTokens: 0,
  cacheReadTokens: 0,
});

function call(prompt: Message[], answer: string, model = "m"): RecordedCall {
  const response: Response = {
    message: assistantMessage(answer),
    stopReason: StopReason.EndTurn,
    usage: usage(),
    model,
  };
  return { model, prompt, response };
}

const tmp = mkdtempSync(join(tmpdir(), "replay-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("fingerprint", () => {
  test("is deterministic for the same surface", () => {
    const a = call([userMessage("hello")], "hi");
    const b = call([userMessage("hello")], "different answer");
    // Response is not part of the surface: same prompt/model/tools → same fp.
    expect(fingerprint(a)).toBe(fingerprint(b));
    expect(fingerprint(a)).toMatch(/^[0-9a-f]{64}$/);
  });

  test("changes when a tool call's signature changes", () => {
    const withSig = (sig?: string) =>
      call(
        [
          userMessage("hello"),
          {
            role: Role.Assistant,
            content: [],
            toolCalls: [{ id: "1", name: "f", arguments: {}, ...(sig ? { signature: sig } : {}) }],
          },
        ],
        "hi",
      );
    expect(fingerprint(withSig("sig-a"))).not.toBe(fingerprint(withSig("sig-b")));
    expect(fingerprint(withSig("sig-a"))).not.toBe(fingerprint(withSig()));
  });

  test("changes when the model changes", () => {
    const a = call([userMessage("hello")], "hi", "model-a");
    const b = call([userMessage("hello")], "hi", "model-b");
    expect(fingerprint(a)).not.toBe(fingerprint(b));
  });

  test("changes when the prompt changes", () => {
    const a = call([userMessage("hello")], "hi");
    const b = call([userMessage("goodbye")], "hi");
    expect(fingerprint(a)).not.toBe(fingerprint(b));
  });

  test("changes when the tool set changes", () => {
    const tools: ToolDef[] = [{ name: "search", description: "find", schema: { type: "object" } }];
    const a = call([userMessage("hello")], "hi");
    const b: RecordedCall = { ...call([userMessage("hello")], "hi"), tools };
    expect(fingerprint(a)).not.toBe(fingerprint(b));
  });

  test("is stable across nested-key reordering in tool schemas", () => {
    const a: RecordedCall = {
      ...call([userMessage("x")], "y"),
      tools: [{ name: "t", description: "d", schema: { a: 1, b: 2 } }],
    };
    const b: RecordedCall = {
      ...call([userMessage("x")], "y"),
      tools: [{ name: "t", description: "d", schema: { b: 2, a: 1 } }],
    };
    expect(fingerprint(a)).toBe(fingerprint(b));
  });
});

describe("fingerprint and reasoning", () => {
  test("a request sent back with reasoning matches a recording without it", () => {
    const signed = { ...thinkingPart("chain of thought"), signature: "sig" };
    const redacted = { type: ContentType.RedactedThinking, text: "opaque" };
    const toolCalls = [{ id: "c1", name: "t", arguments: {} }];
    const withReasoning = call(
      [
        userMessage("u"),
        { role: Role.Assistant, content: [signed, redacted, textPart("a")] },
        { role: Role.Assistant, content: [signed], toolCalls },
      ],
      "x",
    );
    const without = call(
      [userMessage("u"), { role: Role.Assistant, content: [textPart("a")] }, { role: Role.Assistant, content: [], toolCalls }],
      "x",
    );
    expect(fingerprint(withReasoning)).toBe(fingerprint(without));
    expect(withReasoning.prompt[1]!.content).toHaveLength(3);
  });
});

describe("saveToFile / loadFromFile", () => {
  test("round-trips a recording", async () => {
    const rec: Recording = {
      version: CURRENT_FIXTURE_VERSION,
      runId: "run-1",
      note: "smoke",
      calls: [call([systemMessage("sys"), userMessage("q1")], "a1"), call([userMessage("q2")], "a2")],
    };
    const path = join(tmp, "fixture.json");
    await saveToFile(path, rec);
    const loaded = await loadFromFile(path);
    expect(loaded).toEqual(rec);
  });

  test("stamps the version when zero", async () => {
    const rec = { version: 0, calls: [call([userMessage("q")], "a")] } as Recording;
    const path = join(tmp, "fixture-v0.json");
    await saveToFile(path, rec);
    const loaded = await loadFromFile(path);
    expect(loaded.version).toBe(CURRENT_FIXTURE_VERSION);
  });

  test("rejects an unsupported fixture version", async () => {
    const path = join(tmp, "bad-version.json");
    await saveToFile(path, { version: 1, calls: [] } as Recording);
    await expect(loadFromFile(path)).rejects.toThrow(/version 1 unsupported/);
  });
});

describe("strict mode", () => {
  test("serves recorded responses in order", async () => {
    const c1 = call([userMessage("q1")], "a1");
    const c2 = call([userMessage("q2")], "a2");
    const p = new ReplayProvider([c1, c2], "strict");

    expect(p.remaining()).toBe(2);
    const r1 = await p.generate({ model: "m", messages: [userMessage("q1")] });
    expect(r1.message.content[0]?.text).toBe("a1");
    expect(p.remaining()).toBe(1);
    const r2 = await p.generate({ model: "m", messages: [userMessage("q2")] });
    expect(r2.message.content[0]?.text).toBe("a2");
    expect(p.remaining()).toBe(0);
  });

  test("throws PromptMismatchError on a mismatched call", async () => {
    const p = new ReplayProvider([call([userMessage("q1")], "a1")], "strict");
    await expect(p.generate({ model: "m", messages: [userMessage("WRONG")] })).rejects.toBeInstanceOf(PromptMismatchError);
  });

  test("throws ExhaustedError past the last recorded call", async () => {
    const p = new ReplayProvider([call([userMessage("q1")], "a1")], "strict");
    await p.generate({ model: "m", messages: [userMessage("q1")] });
    await expect(p.generate({ model: "m", messages: [userMessage("q1")] })).rejects.toBeInstanceOf(ExhaustedError);
  });

  test("reset rewinds the counter", async () => {
    const p = new ReplayProvider([call([userMessage("q1")], "a1")], "strict");
    await p.generate({ model: "m", messages: [userMessage("q1")] });
    expect(p.remaining()).toBe(0);
    p.reset();
    expect(p.remaining()).toBe(1);
    const r = await p.generate({ model: "m", messages: [userMessage("q1")] });
    expect(r.message.content[0]?.text).toBe("a1");
  });

  test("returned response is a defensive copy", async () => {
    const p = new ReplayProvider([call([userMessage("q1")], "a1")], "strict");
    const r = await p.generate({ model: "m", messages: [userMessage("q1")] });
    r.message.content[0]!.text = "mutated";
    p.reset();
    const r2 = await p.generate({ model: "m", messages: [userMessage("q1")] });
    expect(r2.message.content[0]?.text).toBe("a1");
  });
});

describe("lenient mode", () => {
  test("matches by fingerprint regardless of order", async () => {
    const c1 = call([userMessage("q1")], "a1");
    const c2 = call([userMessage("q2")], "a2");
    const p = new ReplayProvider([c1, c2], "lenient");

    // Out of recorded order.
    const r2 = await p.generate({ model: "m", messages: [userMessage("q2")] });
    expect(r2.message.content[0]?.text).toBe("a2");
    const r1 = await p.generate({ model: "m", messages: [userMessage("q1")] });
    expect(r1.message.content[0]?.text).toBe("a1");
    // A repeated prompt keeps replaying its final recorded response.
    const r1again = await p.generate({ model: "m", messages: [userMessage("q1")] });
    expect(r1again.message.content[0]?.text).toBe("a1");
  });

  test("serves same-fingerprint calls in recorded order then clamps", async () => {
    const c1 = call([userMessage("dup")], "first");
    const c2 = call([userMessage("dup")], "second");
    const p = new ReplayProvider([c1, c2], "lenient");
    const a = await p.generate({ model: "m", messages: [userMessage("dup")] });
    const b = await p.generate({ model: "m", messages: [userMessage("dup")] });
    const c = await p.generate({ model: "m", messages: [userMessage("dup")] });
    expect(a.message.content[0]?.text).toBe("first");
    expect(b.message.content[0]?.text).toBe("second");
    expect(c.message.content[0]?.text).toBe("second"); // clamped to last
  });

  test("throws UnknownPromptError for an unrecorded prompt", async () => {
    const p = new ReplayProvider([call([userMessage("q1")], "a1")], "lenient");
    await expect(p.generate({ model: "m", messages: [userMessage("nope")] })).rejects.toBeInstanceOf(UnknownPromptError);
  });
});

describe("stream", () => {
  test("replays the matched response as a synthetic stream", async () => {
    const p = new ReplayProvider([call([userMessage("q1")], "streamed answer")], "strict");
    const resp = await collectStream(p.stream({ model: "m", messages: [userMessage("q1")] }));
    expect(resp.message.content[0]?.text).toBe("streamed answer");
    expect(resp.stopReason).toBe(StopReason.EndTurn);
    expect(p.remaining()).toBe(0); // stream consumed a recorded call too
  });

  test("advertises streaming capability", () => {
    const caps: Capabilities = new ReplayProvider([], "strict").capabilities();
    expect(caps.streaming).toBe(true);
    expect(caps.toolCalling).toBe(true);
  });
});

describe("loadFromStore", () => {
  test("reconstructs calls from generate and stream spans in start-time order", () => {
    const store = Store.open(":memory:");
    const span = (id: string, name: string, start: bigint, q: string, a: string): Span => ({
      spanId: id,
      traceId: "t1",
      parentSpanId: "",
      name,
      startTimeUnixNano: start,
      endTimeUnixNano: start + 1n,
      statusCode: "ok",
      statusMessage: "",
      runId: "run1",
      events: [],
      attributes: {
        "gen_ai.request.model": "m",
        "gen_ai.response.model": "m",
        "gen_ai.response.finish_reasons": "end_turn",
        "gen_ai.usage.input_tokens": 3,
        "gen_ai.usage.output_tokens": 4,
        "gen_ai.prompt": JSON.stringify([userMessage(q)]),
        "gen_ai.completion": JSON.stringify(assistantMessage(a)),
      },
    });
    store.insertSpans([span("s2", "galdor.provider.stream", 20n, "q2", "a2"), span("s1", "galdor.provider.generate", 10n, "q1", "a1")]);

    const rec = loadFromStore(store, "run1", { note: "from store" });
    store.close();

    expect(rec.version).toBe(CURRENT_FIXTURE_VERSION);
    expect(rec.runId).toBe("run1");
    expect(rec.note).toBe("from store");
    expect(rec.calls.map((c) => c.spanId)).toEqual(["s1", "s2"]); // sorted by start time
    expect(rec.calls[0]?.prompt[0]?.content[0]?.text).toBe("q1");
    expect(rec.calls[0]?.response.message.content[0]?.text).toBe("a1");
    expect(rec.calls[0]?.response.usage.inputTokens).toBe(3);
    // Earlier versions recorded galdor's stop reason as the finish_reasons string.
    expect(rec.calls[0]?.response.stopReason).toBe(StopReason.EndTurn);

    // The reconstructed recording is replayable.
    const p = new ReplayProvider(rec.calls, "strict");
    expect(p.remaining()).toBe(2);
  });

  test("throws NoContentError when spans lack captured bodies", () => {
    const store = Store.open(":memory:");
    store.insertSpans([
      {
        spanId: "s1",
        traceId: "t1",
        parentSpanId: "",
        name: "galdor.provider.generate",
        startTimeUnixNano: 1n,
        endTimeUnixNano: 2n,
        statusCode: "ok",
        statusMessage: "",
        runId: "run1",
        events: [],
        attributes: { "gen_ai.request.model": "m" },
      },
    ]);
    expect(() => loadFromStore(store, "run1")).toThrow(NoContentError);
    store.close();
  });

  test("reads spans recorded with the semantic conventions' content attributes", () => {
    const store = Store.open(":memory:");
    store.insertSpans([
      {
        spanId: "s1",
        traceId: "t1",
        parentSpanId: "",
        name: "chat m",
        startTimeUnixNano: 1n,
        endTimeUnixNano: 2n,
        statusCode: "ok",
        statusMessage: "",
        runId: "run1",
        events: [],
        attributes: {
          "gen_ai.operation.name": "chat",
          "gen_ai.request.model": "m",
          "gen_ai.response.model": "m-1",
          "gen_ai.response.id": "resp-1",
          "gen_ai.response.finish_reasons": ["tool_call"],
          "galdor.response.stop_reason": "tool_use",
          "gen_ai.usage.input_tokens": 3,
          "gen_ai.usage.output_tokens": 4,
          "gen_ai.usage.cache_read.input_tokens": 2,
          "gen_ai.usage.reasoning.output_tokens": 1,
          "gen_ai.input.messages": `[{"role":"user","parts":[{"type":"text","content":"weather?"}]}]`,
          "gen_ai.output.messages": `[{"role":"assistant","parts":[{"type":"tool_call","id":"c1","name":"weather","arguments":{"city":"Lima"}}]}]`,
          "gen_ai.tool.definitions": `[{"type":"function","name":"weather","parameters":{"type":"object"}}]`,
          "galdor.request.tool_choice": "auto",
        },
      },
    ]);
    const rec = loadFromStore(store, "run1");
    store.close();
    const c = rec.calls[0]!;
    expect(c.prompt).toEqual([userMessage("weather?")]);
    expect(c.tools).toEqual([{ name: "weather", description: "", schema: { type: "object" } }]);
    expect(c.toolChoice).toBe("auto");
    expect(c.response.id).toBe("resp-1");
    expect(c.response.model).toBe("m-1");
    expect(c.response.stopReason).toBe(StopReason.ToolUse);
    expect(c.response.usage).toEqual({ inputTokens: 3, outputTokens: 4, cacheCreationTokens: 0, cacheReadTokens: 2, reasoningTokens: 1 });
    expect(c.response.message.toolCalls).toEqual([{ id: "c1", name: "weather", arguments: { city: "Lima" } }]);
  });

  test("a run recorded through instrumentProvider replays against the same requests", async () => {
    const tracing = setupTracing(":memory:", { checkpointIntervalMs: 0 });
    const tools: ToolDef[] = [{ name: "lookup", description: "Look it up", schema: { type: "object" } }];
    let turn = 0;
    const live: Provider = {
      name: () => "anthropic",
      capabilities: () => ({}) as Capabilities,
      async generate(): Promise<Response> {
        turn++;
        if (turn === 1) {
          return {
            message: {
              role: Role.Assistant,
              content: [{ type: "thinking", text: "need a lookup", signature: "sig" }],
              toolCalls: [{ id: "c1", name: "lookup", arguments: { q: "x" } }],
            },
            stopReason: StopReason.ToolUse,
            usage: usage(),
            model: "m",
            id: "msg_1",
          };
        }
        return { message: assistantMessage("done"), stopReason: StopReason.EndTurn, usage: usage(), model: "m" };
      },
      async *stream(): AsyncIterable<Event> {
        yield { type: EventType.ContentDelta, contentDelta: "streamed" };
        yield { type: EventType.MessageStop, stopReason: StopReason.EndTurn, usage: usage(), model: "m" };
      },
    };
    const traced = instrumentProvider(live, tracing.tracer, { captureContent: true, captureReasoning: true });
    const first: Request = { model: "m", messages: [systemMessage("sys"), userMessage("q")], tools, toolChoice: "auto" };
    const third: Request = { model: "m", messages: [userMessage("stream please")] };
    let r1: Response | undefined;
    let second: Request | undefined;
    // The calls share a trace, as they do inside a traced graph run. Span start
    // times have millisecond resolution, so the calls are spaced apart to keep
    // their recorded order unambiguous.
    const g = new Graph<{ n: number }>()
      .addNode("calls", async (st, ctx) => {
        r1 = await traced.generate(first, ctx);
        await Bun.sleep(3);
        second = {
          ...first,
          messages: [...first.messages, r1.message, { role: Role.Tool, toolCallId: "c1", content: [{ type: "text", text: "found" }] }],
        };
        await traced.generate(second, ctx);
        await Bun.sleep(3);
        await collectStream(traced.stream(third, ctx));
        return st;
      })
      .addEdge(START, "calls")
      .addEdge("calls", END)
      .compile();
    await g.invoke({ n: 0 }, { runId: "run-rec", hooks: traceHooks(tracing.tracer) });

    const rec = loadFromStore(tracing.store, "run-rec");
    await tracing.shutdown();
    expect(rec.calls).toHaveLength(3);

    const p = new ReplayProvider(rec.calls, "strict");
    const replayed = await p.generate(first);
    expect(replayed.message).toEqual(r1!.message);
    expect(replayed.id).toBe("msg_1");
    expect(messageTextOf(await p.generate(second!))).toBe("done");
    expect(messageTextOf(await p.generate(third))).toBe("streamed");
  });

  test("an empty and an absent tool-call list fingerprint the same", () => {
    const withEmpty = call([{ role: Role.Assistant, content: [textOnly("x")], toolCalls: [] }], "a");
    const withAbsent = call([{ role: Role.Assistant, content: [textOnly("x")] }], "a");
    expect(fingerprint(withEmpty)).toBe(fingerprint(withAbsent));
  });
});

function textOnly(text: string): Message["content"][number] {
  return { type: "text", text };
}

function messageTextOf(r: Response): string {
  return r.message.content.map((p) => p.text ?? "").join("");
}

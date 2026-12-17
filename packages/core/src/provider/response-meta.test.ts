import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { ContentType, Role, StopReason, usageAdd } from "../schema/index.ts";
import { callIdFromContext, defineTool, executeCalls, Registry, withCallId } from "../tool/index.ts";
import { collectStream, type Event, EventType } from "./index.ts";

async function* events(list: Event[]): AsyncIterable<Event> {
  for (const ev of list) yield ev;
}

describe("usageAdd", () => {
  test("sums every count and keeps reasoning tokens when either side has them", () => {
    const a = { inputTokens: 10, outputTokens: 5, cacheCreationTokens: 2, cacheReadTokens: 1 };
    const b = { inputTokens: 1, outputTokens: 2, cacheCreationTokens: 3, cacheReadTokens: 4, reasoningTokens: 7 };
    expect(usageAdd(a, b)).toEqual({
      inputTokens: 11,
      outputTokens: 7,
      cacheCreationTokens: 5,
      cacheReadTokens: 5,
      reasoningTokens: 7,
    });
    expect(usageAdd(a, a).reasoningTokens).toBeUndefined();
  });
});

describe("collectStream", () => {
  test("keeps the response ID from either end of the stream", async () => {
    const fromStart = await collectStream(
      events([
        { type: EventType.MessageStart, model: "m", responseId: "msg_1" },
        { type: EventType.MessageStop, stopReason: StopReason.EndTurn },
      ]),
    );
    expect(fromStart.id).toBe("msg_1");
    const fromStop = await collectStream(
      events([
        { type: EventType.MessageStart, model: "m" },
        { type: EventType.MessageStop, responseId: "resp_2" },
      ]),
    );
    expect(fromStop.id).toBe("resp_2");
    const none = await collectStream(events([{ type: EventType.MessageStop }]));
    expect("id" in none).toBe(false);
  });

  test("keeps redacted thinking parts from the terminal message", async () => {
    const resp = await collectStream(
      events([
        { type: EventType.ContentDelta, contentDelta: "answer" },
        {
          type: EventType.MessageStop,
          message: {
            role: Role.Assistant,
            content: [
              { type: ContentType.Thinking, text: "", signature: "sig" },
              { type: ContentType.RedactedThinking, text: "opaque" },
              { type: ContentType.Text, text: "answer" },
            ],
          },
        },
      ]),
    );
    expect(resp.message.content.map((p) => p.type)).toEqual([ContentType.Thinking, ContentType.RedactedThinking, ContentType.Text]);
  });

  test("a stream that reports only reasoning tokens keeps its usage", async () => {
    const usage = { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, reasoningTokens: 3 };
    const resp = await collectStream(events([{ type: EventType.MessageStop, usage }]));
    expect(resp.usage.reasoningTokens).toBe(3);
  });
});

describe("tool call ID in the context", () => {
  test("withCallId does not modify the parent context", () => {
    const parent = { runId: "r" };
    const child = withCallId(parent, "call_1");
    expect(callIdFromContext(child)).toBe("call_1");
    expect(callIdFromContext(parent)).toBe("");
    expect(callIdFromContext(undefined)).toBe("");
  });

  test("executeCalls gives each tool its own call ID", async () => {
    const seen: string[] = [];
    const reg = new Registry();
    reg.add(
      defineTool({
        name: "echo",
        description: "records its call ID",
        input: z.object({}),
        handler: (_in, ctx) => {
          seen.push(callIdFromContext(ctx));
          return "ok";
        },
      }),
    );
    await executeCalls(reg, [
      { id: "a", name: "echo", arguments: {} },
      { id: "b", name: "echo", arguments: {} },
    ]);
    expect(seen.sort()).toEqual(["a", "b"]);
  });
});

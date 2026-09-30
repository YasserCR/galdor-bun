import { describe, expect, test } from "bun:test";
import { ReplayProvider } from "../replay/index.ts";
import { Role, StopReason, userMessage } from "../schema/index.ts";
import { collectStream, type Event, EventType, type Response } from "./index.ts";

async function* events(list: Event[]): AsyncIterable<Event> {
  for (const ev of list) yield ev;
}

const usage = { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 };

describe("tool-call signature", () => {
  test("collectStream keeps a signature that arrives on a later delta", async () => {
    const resp = await collectStream(
      events([
        { type: EventType.MessageStart, model: "m" },
        { type: EventType.ToolCallDelta, toolCallDelta: { id: "c1", name: "weather", argumentsDelta: '{"city":' } },
        { type: EventType.ToolCallDelta, toolCallDelta: { id: "c1", name: "", argumentsDelta: '"Quito"}', signature: "sig-1" } },
        { type: EventType.ToolCallDelta, toolCallDelta: { id: "c1", name: "", argumentsDelta: "" } },
        { type: EventType.MessageStop, stopReason: StopReason.ToolUse },
      ]),
    );
    expect(resp.message.toolCalls).toEqual([{ id: "c1", name: "weather", arguments: { city: "Quito" }, signature: "sig-1" }]);
  });

  test("collectStream leaves the field off when no delta carries one", async () => {
    const resp = await collectStream(
      events([
        { type: EventType.ToolCallDelta, toolCallDelta: { id: "c1", name: "weather", argumentsDelta: "{}" } },
        { type: EventType.MessageStop, stopReason: StopReason.ToolUse },
      ]),
    );
    expect("signature" in resp.message.toolCalls![0]!).toBe(false);
  });

  test("a replayed stream carries the recorded signature", async () => {
    const response: Response = {
      message: {
        role: Role.Assistant,
        content: [],
        toolCalls: [{ id: "c1", name: "weather", arguments: { city: "Quito" }, signature: "sig-rec" }],
      },
      stopReason: StopReason.ToolUse,
      usage,
      model: "m",
    };
    const p = new ReplayProvider([{ model: "m", prompt: [userMessage("q")], response }], "strict");
    const resp = await collectStream(p.stream({ model: "m", messages: [userMessage("q")] }));
    expect(resp.message.toolCalls?.[0]?.signature).toBe("sig-rec");
  });
});

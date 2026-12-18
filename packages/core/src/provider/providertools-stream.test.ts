import { describe, expect, test } from "bun:test";
import {
  type ContentPart,
  messageText,
  ProviderToolKind,
  providerToolCallPart,
  providerToolResultPart,
  Role,
  StopReason,
  textPart,
  thinkingPart,
} from "../schema/index.ts";
import { collectStream, type Event, EventType } from "./index.ts";

async function* events(list: Event[]): AsyncIterable<Event> {
  for (const ev of list) yield ev;
}

describe("collectStream with provider tools", () => {
  // A stream whose terminal message holds provider tool parts and cited text
  // keeps that content as the adapter assembled it, instead of one rebuilt text
  // part.
  test("keeps the terminal message's structured content", async () => {
    const cited: ContentPart = {
      ...textPart("Go 1.27 is out."),
      grounding: { citations: [{ url: "https://go.dev/doc/go1.27" }] },
    };
    const content: ContentPart[] = [
      thinkingPart("look it up"),
      providerToolCallPart({ id: "s1", kind: ProviderToolKind.WebSearch }),
      providerToolResultPart({ id: "s1", kind: ProviderToolKind.WebSearch }),
      textPart("Per the release notes, "),
      cited,
    ];
    const resp = await collectStream(
      events([
        { type: EventType.MessageStart, model: "m" },
        { type: EventType.ContentDelta, contentDelta: "Per the release notes, " },
        { type: EventType.ContentDelta, contentDelta: "Go 1.27 is out." },
        {
          type: EventType.MessageStop,
          stopReason: StopReason.EndTurn,
          message: { role: Role.Assistant, content },
        },
      ]),
    );
    const got = resp.message.content;
    expect(got).toHaveLength(content.length);
    expect(got[1]!.providerTool?.id).toBe("s1");
    expect(got[4]!.grounding).toBeDefined();
    expect(messageText(resp.message)).toBe("Per the release notes, Go 1.27 is out.");
  });

  // A terminal message without provider tool parts or citations does not
  // replace the content rebuilt from the deltas.
  test("a plain terminal message still rebuilds from the deltas", async () => {
    const resp = await collectStream(
      events([
        { type: EventType.ContentDelta, contentDelta: "hello" },
        {
          type: EventType.MessageStop,
          stopReason: StopReason.EndTurn,
          message: { role: Role.Assistant, content: [textPart("ignored")] },
        },
      ]),
    );
    expect(resp.message.content).toEqual([textPart("hello")]);
  });

  // Web searches alone make a usage report worth keeping.
  test("keeps a usage that only counts web searches", async () => {
    const usage = { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, webSearches: 2 };
    const resp = await collectStream(events([{ type: EventType.MessageStop, stopReason: StopReason.EndTurn, usage }]));
    expect(resp.usage.webSearches).toBe(2);
  });
});

import { describe, expect, test } from "bun:test";
import { type ContentPart, imagePartURL, type Message, textPart, thinkingPart } from "@galdor/core/schema";
import { buildRequest } from "./convert.ts";
import { buildResponsesRequest } from "./responses.ts";

const img = imagePartURL("https://x/y.png");

// A text part with no text beside an image is left out: the API rejects it,
// and the turn stays in the history. Text with content keeps its place.
const cases: [string, ContentPart[], ("text" | "image")[]][] = [
  ["empty text before the image", [textPart(""), img], ["image"]],
  ["white space beside the image", [textPart(" \n\t"), img, textPart(" ")], ["image"]],
  ["text kept verbatim and in order", [textPart(" look "), img, textPart("and this")], ["text", "image", "text"]],
];

const chat = (m: Message) => buildRequest({ model: "m", messages: [m] }, false).messages[0];

describe("blank text beside an image", () => {
  for (const [name, content, shape] of cases) {
    test(`Chat Completions: ${name}`, () => {
      const got = chat({ role: "user", content });
      const want = shape.map((k, i) =>
        k === "image"
          ? { type: "image_url", image_url: { url: "https://x/y.png" } }
          : { type: "text", text: i === 0 ? " look " : "and this" },
      );
      expect(got?.content).toEqual(want);
    });

    test(`Responses: ${name}`, () => {
      const w = buildResponsesRequest({ model: "m", messages: [{ role: "user", content }] }, false);
      const want = shape.map((k, i) =>
        k === "image"
          ? { type: "input_image", image_url: "https://x/y.png" }
          : { type: "input_text", text: i === 0 ? " look " : "and this" },
      );
      expect(w.input[0]?.content).toEqual(want);
    });
  }
});

describe("assistant turn with no text left", () => {
  const call = { id: "call_1", name: "weather", arguments: {} };

  test("with tool calls it carries no content", () => {
    const got = chat({ role: "assistant", content: [thinkingPart("plan"), textPart("")], toolCalls: [call] });
    expect(got?.content).toBeUndefined();
    expect(got?.tool_calls?.[0]?.id).toBe("call_1");
  });

  test("without tool calls it carries an empty string, as an empty text message does", () => {
    expect(chat({ role: "assistant", content: [thinkingPart("plan"), textPart(" ")] })?.content).toBe("");
    expect(chat({ role: "assistant", content: [thinkingPart("plan")] })?.content).toBe("");
    expect(chat({ role: "assistant", content: [textPart("")] })?.content).toBe("");
  });
});

import { describe, expect, test } from "bun:test";
import { InvalidRequestError } from "@galdor/core/provider";
import { assistantMessage, type Message, systemMessage, toolResultMessage, userMessage } from "@galdor/core/schema";
import { buildRequest } from "./convert.ts";

describe("buildRequest: empty text blocks", () => {
  // A model that answers with tool calls and no prose leaves a blank text part.
  // Sent as an empty text block, the API rejected the whole request with
  // "messages.N.content.0.text.text: Field required" — a normal exchange
  // failing on a block that carried nothing.
  test("blank text parts, system messages and tool results are not sent", () => {
    const assistant: Message = {
      ...assistantMessage(""),
      toolCalls: [{ id: "call_1", name: "search", arguments: {} }],
    };

    const req = buildRequest(
      {
        model: "claude-haiku-4-5",
        messages: [systemMessage(""), userMessage("hola"), assistant, toolResultMessage("call_1", "")],
      },
      false,
    );

    expect(req.system).toBeUndefined();

    for (const m of req.messages) {
      for (const b of m.content) {
        if (b.type === "text") expect(b.text).not.toBe("");
        for (const inner of b.content ?? []) {
          if (inner.type === "text") expect(inner.text).not.toBe("");
        }
      }
    }

    // The assistant turn keeps its tool call even though its prose was blank.
    const toolUse = req.messages.flatMap((m) => m.content).filter((b) => b.type === "tool_use");
    expect(toolUse).toHaveLength(1);

    // content is optional on a tool_result, so an empty result leaves it off.
    const result = req.messages.flatMap((m) => m.content).find((b) => b.type === "tool_result");
    expect(result).toBeDefined();
    expect(result!.content).toBeUndefined();
  });

  // Text that is present but carries nothing is dropped like empty text, while
  // text with content is sent verbatim, surrounding whitespace included.
  test("whitespace-only text is treated as blank", () => {
    const assistant: Message = {
      ...assistantMessage(" \n\t"),
      toolCalls: [{ id: "call_1", name: "search", arguments: {} }],
    };
    const req = buildRequest(
      {
        model: "claude-haiku-4-5",
        messages: [systemMessage("   "), userMessage("  hola  "), assistant, toolResultMessage("call_1", "\n")],
      },
      false,
    );
    expect(req.system).toBeUndefined();
    expect(req.messages[0]?.content[0]).toEqual({ type: "text", text: "  hola  " });
    for (const b of req.messages.flatMap((m) => m.content)) {
      if (b.type === "text") expect((b.text ?? "").trim()).not.toBe("");
      if (b.type === "tool_result") expect(b.content).toBeUndefined();
    }
    expect(() => buildRequest({ model: "claude-haiku-4-5", messages: [userMessage("  ")] }, false)).toThrow(InvalidRequestError);
  });

  // What used to be a remote 400 is now a local error naming the message.
  for (const [name, msg] of [
    ["user", userMessage("")],
    ["assistant", assistantMessage("")],
  ] as const) {
    test(`a ${name} message with nothing to send is an invalid request`, () => {
      expect(() => buildRequest({ model: "claude-haiku-4-5", messages: [msg] }, false)).toThrow(InvalidRequestError);
    });
  }
});

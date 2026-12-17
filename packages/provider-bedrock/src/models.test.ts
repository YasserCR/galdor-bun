import { describe, expect, test } from "bun:test";
import { ContentType, userMessage } from "@galdor/core/schema";
import { buildConverseRequest, type ConverseResponse, responseFromWire } from "./convert.ts";
import { adaptiveThinking, forcedToolChoiceUnsupported, parseClaudeModel } from "./models.ts";

describe("parseClaudeModel", () => {
  test.each([
    ["global.anthropic.claude-opus-5-5", "opus", 5, 5, false, true],
    ["anthropic.claude-opus-4-6-v1", "opus", 4, 6, false, true],
    ["us.anthropic.claude-haiku-4-5-20251001-v1:0", "haiku", 4, 5, false, true],
    ["anthropic.claude-sonnet-4-20250514-v1:0", "sonnet", 4, 0, false, true],
    ["anthropic.claude-fable-5", "fable", 5, 0, false, true],
    ["arn:aws:bedrock:us-east-1:000000000000:inference-profile/global.anthropic.claude-sonnet-5-5", "sonnet", 5, 5, false, true],
    ["anthropic.claude-3-5-haiku-20241022-v1:0", "", 0, 0, true, true],
    ["amazon.nova-pro-v1:0", "", 0, 0, false, false],
    ["arn:aws:bedrock:us-east-1:000000000000:application-inference-profile/abc123", "", 0, 0, false, false],
  ] as const)("%s", (id, family, major, minor, legacy, ok) => {
    expect(parseClaudeModel(id)).toEqual({ family, major, minor, legacy, ok });
  });
});

describe("adaptiveThinking and forcedToolChoiceUnsupported", () => {
  test.each([
    ["global.anthropic.claude-haiku-4-5-20251001-v1:0", false, false],
    ["anthropic.claude-opus-4-5-20251101-v1:0", false, false],
    ["anthropic.claude-sonnet-4-6", true, false],
    ["global.anthropic.claude-opus-4-8", true, false],
    ["global.anthropic.claude-haiku-5-5", true, false],
    ["global.anthropic.claude-sonnet-5", true, false],
    ["global.anthropic.claude-sonnet-5-5", true, true],
    ["us.anthropic.claude-opus-5-5", true, true],
    ["global.anthropic.claude-fable-5", true, false],
    ["global.anthropic.claude-fable-5-2", true, true],
    ["anthropic.claude-3-5-haiku-20241022-v1:0", false, false],
    ["amazon.nova-pro-v1:0", false, false],
  ] as const)("%s", (id, adaptive, noForce) => {
    expect(adaptiveThinking(id)).toBe(adaptive);
    expect(forcedToolChoiceUnsupported(id)).toBe(noForce);
  });
});

describe("buildConverseRequest: reasoning", () => {
  test("Claude 4.6+ gets adaptive thinking with the effort, no budget, the caller's maxTokens", () => {
    const got = buildConverseRequest({
      model: "global.anthropic.claude-sonnet-5-5",
      temperature: 0.5,
      maxTokens: 2048,
      messages: [userMessage("hi")],
      reasoning: { enabled: true, budget: 8192, effort: "high" },
    });
    const fields = got.additionalModelRequestFields ?? {};
    expect(fields.reasoning_config).toBeUndefined();
    expect(fields.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(fields.output_config).toEqual({ effort: "high" });
    expect(got.inferenceConfig?.temperature).toBeUndefined();
    expect(got.inferenceConfig?.maxTokens).toBe(2048);

    // Without an effort, no output_config.
    const plain = buildConverseRequest({
      model: "global.anthropic.claude-opus-4-7",
      messages: [userMessage("hi")],
      reasoning: { enabled: true },
    });
    expect(plain.additionalModelRequestFields?.output_config).toBeUndefined();
  });

  test("older Claude keeps a reasoning_config budget", () => {
    const got = buildConverseRequest({
      model: "global.anthropic.claude-haiku-4-5-20251001-v1:0",
      messages: [userMessage("hi")],
      reasoning: { enabled: true, budget: 2048, effort: "high" },
    });
    expect(got.additionalModelRequestFields).toEqual({ reasoning_config: { type: "enabled", budget_tokens: 2048 } });
    expect(got.inferenceConfig?.maxTokens).toBe(2048 + 1024);
  });
});

describe("buildConverseRequest: forced tool choice", () => {
  test.each([
    ["global.anthropic.claude-opus-5-5", { auto: {} }],
    ["global.anthropic.claude-haiku-5-5", { any: {} }],
    ["global.anthropic.claude-haiku-4-5-20251001-v1:0", { any: {} }],
  ] as const)("%s", (model, want) => {
    const got = buildConverseRequest({
      model,
      messages: [userMessage("hi")],
      tools: [{ name: "t", description: "", schema: { type: "object" } }],
      toolChoice: "required",
    });
    expect(got.toolConfig?.toolChoice).toEqual(want);
  });
});

describe("reasoning round trip", () => {
  test("a signed empty block and a redacted block are kept and sent back", () => {
    const redacted = Buffer.from([1, 2, 3]).toString("base64");
    const resp = responseFromWire({
      output: {
        message: {
          role: "assistant",
          content: [
            { reasoningContent: { reasoningText: { text: "", signature: "sig-1" } } },
            { reasoningContent: { redactedContent: redacted } },
            { text: "answer" },
          ],
        },
      },
      stopReason: "end_turn",
    } satisfies ConverseResponse);
    expect(resp.message.content).toEqual([
      { type: ContentType.Thinking, text: "", signature: "sig-1" },
      { type: ContentType.RedactedThinking, signature: redacted },
      { type: ContentType.Text, text: "answer" },
    ]);

    // Both go back on the next turn.
    const next = buildConverseRequest({ model: "global.anthropic.claude-sonnet-5-5", messages: [userMessage("hi"), resp.message] });
    expect(next.messages[1]?.content).toEqual([
      { reasoningContent: { reasoningText: { text: "", signature: "sig-1" } } },
      { reasoningContent: { redactedContent: redacted } },
      { text: "answer" },
    ]);
  });

  test("a redacted part whose signature is not base64 is not sent", () => {
    const next = buildConverseRequest({
      model: "global.anthropic.claude-sonnet-5-5",
      messages: [
        userMessage("hi"),
        {
          role: "assistant",
          content: [
            { type: ContentType.RedactedThinking, signature: "not base64!" },
            { type: ContentType.Text, text: "answer" },
          ],
        },
      ],
    });
    expect(next.messages[1]?.content).toEqual([{ text: "answer" }]);
  });
});

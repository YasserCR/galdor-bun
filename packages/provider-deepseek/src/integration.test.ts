/**
 * These tests hit the real DeepSeek API and consume tokens. They run only when
 * GALDOR_INTEGRATION=1 and DEEPSEEK_API_KEY are both set:
 *
 *   GALDOR_INTEGRATION=1 DEEPSEEK_API_KEY=sk-... bun test packages/provider-deepseek
 */

import { describe, expect, test } from "bun:test";
import { AuthError, collectStream, type Request, type Response } from "@galdor/core/provider";
import { ContentType, isProviderToolPart, messageText, ProviderToolKind, toolResultMessage, userMessage } from "@galdor/core/schema";
import { DeepSeekProvider } from "./index.ts";

const key = process.env.DEEPSEEK_API_KEY ?? "";
const enabled = process.env.GALDOR_INTEGRATION === "1" && key !== "";
const TIMEOUT = 240_000;

describe.skipIf(!enabled)("DeepSeek integration", () => {
  // Built only when enabled: the describe body runs even when its tests skip.
  const p = enabled ? new DeepSeekProvider({ apiKey: key }) : (undefined as unknown as DeepSeekProvider);

  for (const model of ["deepseek-flash", "deepseek-v4-pro"]) {
    test(
      `generate on ${model}, thinking off`,
      async () => {
        const resp = await p.generate({ model, maxTokens: 32, messages: [userMessage("Reply with the single word: pong")] });
        expect(messageText(resp.message)).not.toBe("");
        expect(resp.usage.reasoningTokens ?? 0).toBe(0);
      },
      TIMEOUT,
    );
  }

  test(
    "stream with reasoning: thinking, then text",
    async () => {
      const resp = await collectStream(
        p.stream({
          model: "deepseek-flash",
          maxTokens: 2048,
          reasoning: { enabled: true, effort: "low" },
          messages: [userMessage("What is 17 * 23? Answer with the number only.")],
        }),
      );
      expect(messageText(resp.message)).not.toBe("");
      expect(resp.message.content.length).toBeGreaterThanOrEqual(2);
      expect(resp.message.content[0]!.type).toBe(ContentType.Thinking);
    },
    TIMEOUT,
  );

  // The steps of a search go back on the next turn: DeepSeek accepts them, and
  // the model answers from what it found.
  test(
    "web search over two turns",
    async () => {
      const providerTools = [{ kind: ProviderToolKind.WebSearch }];
      const messages = [userMessage("Search the web: what is the latest stable Go release? One sentence.")];
      for (let turn = 0; turn < 2; turn++) {
        const resp = await p.generate({ model: "deepseek-flash", maxTokens: 1024, messages, providerTools });
        expect(messageText(resp.message)).not.toBe("");
        if (turn === 0) {
          expect(isProviderToolPart(resp.message.content[0]!)).toBe(true);
          expect(resp.usage.webSearches ?? 0).toBeGreaterThan(0);
        }
        messages.push(resp.message, userMessage("And the release before it? One sentence."));
      }
    },
    TIMEOUT,
  );

  // A request that declares both is accepted, and the function call and its
  // thinking go back accepted on the next request.
  for (const streamed of [false, true]) {
    test(
      `functions with web search (${streamed ? "stream" : "generate"})`,
      async () => {
        const req: Request = {
          model: "deepseek-flash",
          maxTokens: 2048,
          tools: [
            {
              name: "local_time",
              description: "Current local time in a city.",
              schema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
            },
          ],
          providerTools: [{ kind: ProviderToolKind.WebSearch }],
          messages: [userMessage("Two things: call local_time for Lima, and search the web for the most recent stable Go release.")],
        };
        const ask = (): Promise<Response> => (streamed ? collectStream(p.stream(req)) : p.generate(req));

        // The turn runs the search and returns the function call, or answers
        // after both.
        let searched = false;
        for (let i = 0; i < 3; i++) {
          const resp = await ask();
          for (const part of resp.message.content) {
            if (isProviderToolPart(part) && part.providerTool?.kind === ProviderToolKind.WebSearch) searched = true;
          }
          req.messages.push(resp.message);
          if (!resp.message.toolCalls?.length) break;
          for (const c of resp.message.toolCalls) req.messages.push(toolResultMessage(c.id, `{"time":"14:05"}`));
        }
        expect(searched).toBe(true);
      },
      TIMEOUT,
    );
  }

  test(
    "a bad key is an auth error",
    async () => {
      const bad = new DeepSeekProvider({ apiKey: "sk-invalid" });
      const err = await bad.generate({ model: "deepseek-flash", messages: [userMessage("hi")] }).catch((e) => e);
      expect(err).toBeInstanceOf(AuthError);
    },
    TIMEOUT,
  );
});

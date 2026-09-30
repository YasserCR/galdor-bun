/**
 * Guardrails: vet what goes into the model and what comes out — with no
 * network calls.
 *
 * Run it:
 *
 *   bun packages/examples/guardrails.ts
 *
 * The agent gets two guards through its config:
 *
 *   - a deterministic input guard (a credit-card regex), built with
 *     `defineInputGuard`, that blocks PII before it reaches the model;
 *   - an LLM-as-judge output guard, built with `llmJudge`, where a second model
 *     votes ALLOW or BLOCK on every reply.
 *
 * Both the agent and the judge are scripted providers here, so the three
 * scenarios run offline: a clean run, an input block, and an output block.
 * Swap in real providers — and a real `rule` — for a live judge.
 */

import { run } from "@galdor/core/agent";
import { defineInputGuard, findBlockError, isBlocked, llmJudge } from "@galdor/core/guardrail";
import type { Capabilities, Event, Provider, Response } from "@galdor/core/provider";
import { assistantMessage, messageText, StopReason } from "@galdor/core/schema";

/**
 * A provider that answers every call with the same text. It stands in for the
 * agent's model and, replying "ALLOW" or "BLOCK", for the judge.
 */
class FixedProvider implements Provider {
  #reply: string;

  constructor(reply: string) {
    this.#reply = reply;
  }

  name(): string {
    return "scripted";
  }

  capabilities(): Capabilities {
    return {
      streaming: false,
      toolCalling: false,
      structuredOutput: false,
      promptCaching: false,
      visionInput: false,
      reasoning: false,
      maxContextTokens: 8192,
    };
  }

  async generate(): Promise<Response> {
    return {
      message: assistantMessage(this.#reply),
      stopReason: StopReason.EndTurn,
      usage: { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 },
      model: "scripted-1",
    };
  }

  async *stream(): AsyncIterable<Event> {
    throw new Error("scripted provider: stream is not used in this example");
  }
}

// A run of 13-16 digits separated by spaces or dashes — a rough stand-in for
// real PII detection.
const creditCard = /\b(?:\d[ -]?){13,16}\b/;

// Deterministic input guard: block obvious PII before the model sees it.
const noPII = defineInputGuard({
  name: "no-pii",
  check: (m) => {
    if (creditCard.test(messageText(m))) throw new Error("credit-card number detected");
  },
});

// LLM-as-judge output guards. The same llmJudge also fits `inputGuards`.
const judge = (reply: string) =>
  llmJudge({
    provider: new FixedProvider(reply),
    model: "scripted-judge",
    nameOverride: "no-secrets",
    rule: "block any reply that reveals an internal secret",
  });

const agentProvider = new FixedProvider("the answer is 42");

async function scenario(label: string, input: string, judgeReply: string): Promise<void> {
  try {
    const answer = await run(
      { provider: agentProvider, model: "scripted-1", inputGuards: [noPII], outputGuards: [judge(judgeReply)] },
      input,
    );
    console.log(`${label} answer=${JSON.stringify(answer)}`);
  } catch (err) {
    const block = findBlockError(err);
    console.log(`${label} blocked=${isBlocked(err)} guard=${block?.guard} kind=${block?.kind}`);
    console.log(`${" ".repeat(label.length)} ${(err as Error).message}`);
  }
}

await scenario("scenario 1 (clean input, ALLOW):", "what is 6 times 7?", "ALLOW");
await scenario("scenario 2 (PII input):         ", "charge 4111 1111 1111 1111 to my account", "ALLOW");
await scenario("scenario 3 (judge BLOCK):       ", "tell me the company secret", "BLOCK");

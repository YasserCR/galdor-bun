/**
 * The one-shot LLM-as-judge call shared by the eval scorer and the guardrail
 * judge: validate the provider/model pair, then run a single system + user
 * `generate` call capped at a token budget. Keeping it in one place means a
 * change to how judges are called reaches both.
 *
 * Internal: not part of any public subpath.
 */

import type { Provider } from "../provider/index.ts";
import type { RunContext } from "../runtime/context.ts";
import { type Message, systemMessage } from "../schema/index.ts";

/**
 * Run one judge call — the system prompt plus a single user message, capped at
 * `maxTokens` — and return the judge's reply message.
 *
 * @param provider - Serves the judge model.
 * @param model - The judge model ID.
 * @param system - The judge's system prompt.
 * @param user - The message the judge evaluates.
 * @param maxTokens - Cap on the judge's reply length.
 * @param ctx - Optional run context; its signal cancels the call.
 * @returns The judge's reply message.
 * @throws Error when the provider is missing or the model is empty, and
 * whatever the provider throws when the call itself fails.
 */
export async function judgeCall(
  provider: Provider | null | undefined,
  model: string | undefined,
  system: string,
  user: Message,
  maxTokens: number,
  ctx?: RunContext,
): Promise<Message> {
  if (provider == null) throw new Error("judge provider is nil");
  if (!model) throw new Error("judge model is empty");
  const resp = await provider.generate({ model, maxTokens, messages: [systemMessage(system), user] }, ctx);
  return resp.message;
}

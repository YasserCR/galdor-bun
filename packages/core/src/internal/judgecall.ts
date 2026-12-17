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
import { type Message, messageText, StopReason, systemMessage } from "../schema/index.ts";

/**
 * The judges' default output cap. A judge answers in a word or a number, but a
 * reasoning model spends output tokens thinking first, and a cap that leaves no
 * room for that ends the reply before it starts.
 */
export const DEFAULT_MAX_TOKENS = 2048;

/** A judge that ran out of output tokens before it answered. */
export class JudgeTruncatedError extends Error {
  override name = "JudgeTruncatedError";
  /** The cap the judge was given. */
  readonly maxTokens: number;
  constructor(maxTokens: number) {
    super(`the judge ran out of output tokens before it answered; raise maxTokens (maxTokens ${maxTokens})`);
    this.maxTokens = maxTokens;
  }
}

/**
 * Run one judge call — the system prompt plus a single user message, capped at
 * `maxTokens` — and return the judge's reply message, with `cut` set when the
 * cap ended it. A caller that cannot read a verdict in a cut reply reports
 * {@link JudgeTruncatedError}.
 *
 * @param provider - Serves the judge model.
 * @param model - The judge model ID.
 * @param system - The judge's system prompt.
 * @param user - The message the judge evaluates.
 * @param maxTokens - Cap on the judge's reply length.
 * @param ctx - Optional run context; its signal cancels the call.
 * @returns The judge's reply message and whether the cap cut it off.
 * @throws {JudgeTruncatedError} When the reply was cut off by the cap before it
 * had any text.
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
): Promise<{ message: Message; cut: boolean }> {
  if (provider == null) throw new Error("judge provider is nil");
  if (!model) throw new Error("judge model is empty");
  const resp = await provider.generate({ model, maxTokens, messages: [systemMessage(system), user] }, ctx);
  const cut = resp.stopReason === StopReason.MaxTokens;
  if (cut && messageText(resp.message).trim() === "") {
    throw new JudgeTruncatedError(maxTokens);
  }
  return { message: resp.message, cut };
}

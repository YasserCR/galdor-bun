/**
 * core/compact — shortens a conversation that is outgrowing the model's
 * context window.
 *
 * A {@link Compactor} takes the running message list and returns a shorter one
 * that keeps what the model needs to carry on. Two are provided:
 *
 *   - {@link window} keeps the system messages and the most recent turns.
 *   - {@link summarize} replaces the older turns with a summary written by a
 *     model, once the conversation passes a token threshold.
 *
 * Both keep a tool call and its results together: the shortened list never
 * starts with a tool result whose call was dropped. Plug one into the agent's
 * `compact` option, or call it yourself before each model call.
 *
 * @example
 * ```ts
 * import { summarize, window } from "@galdor/core/compact";
 *
 * const short = await window(40).compact(messages);
 * const summarizer = summarize({ provider, model: "claude-haiku-5-5", threshold: 150_000 });
 * ```
 */

import type { Provider } from "../provider/index.ts";
import type { RunContext } from "../runtime/context.ts";
import {
  ContentType,
  type JSONValue,
  type Message,
  messageText,
  Role,
  systemMessage,
  textPart,
  type Usage,
  userMessage,
} from "../schema/index.ts";

/**
 * Shortens a conversation. It returns `msgs` unchanged when there is nothing to
 * do, and must not modify `msgs` in place.
 */
export interface Compactor {
  /**
   * @param msgs - The running conversation.
   * @param ctx - Optional run context; its signal cancels a model call.
   * @returns The shortened conversation, or `msgs` itself when nothing changed.
   */
  compact(msgs: Message[], ctx?: RunContext): Promise<Message[]>;
}

/** A function that can act as a {@link Compactor}; see {@link compactorFunc}. */
export type CompactFunc = (msgs: Message[], ctx?: RunContext) => Message[] | Promise<Message[]>;

/**
 * Adapt a function to {@link Compactor}.
 *
 * @param fn - Returns the shortened conversation, or `msgs` unchanged.
 * @returns A compactor that calls `fn`.
 * @example
 * ```ts
 * const dropImages = compactorFunc((msgs) =>
 *   msgs.map((m) => ({ ...m, content: m.content.filter((p) => p.type !== "image") })),
 * );
 * ```
 */
export function compactorFunc(fn: CompactFunc): Compactor {
  return { compact: async (msgs, ctx) => fn(msgs, ctx) };
}

/**
 * A rough token count for `msgs`: about four characters per token for text,
 * tool arguments and reasoning, and a flat 1,000 per image. It is meant for
 * deciding when to compact, not for billing; providers count differently.
 *
 * @param msgs - The messages to measure.
 * @returns The estimated number of tokens.
 */
export function estimate(msgs: Message[]): number {
  let chars = 0;
  let images = 0;
  for (const m of msgs) {
    chars += 8; // role and framing
    for (const p of m.content) {
      if (p.type === ContentType.Image) images++;
      else chars += p.text?.length ?? 0;
    }
    for (const c of m.toolCalls ?? []) {
      chars += c.name.length + compactJSON(c.arguments).length;
    }
  }
  return Math.floor(chars / 4) + images * 1000;
}

/**
 * Keep every system message and the last `n` other messages. The cut moves
 * earlier when it would separate tool results from the assistant message that
 * requested them. `n <= 0` keeps everything.
 *
 * @param n - How many non-system messages to keep.
 * @returns A compactor that needs no model and costs nothing.
 */
export function window(n: number): Compactor {
  return {
    async compact(msgs) {
      const [system, rest] = splitSystem(msgs);
      if (n <= 0 || rest.length <= n) return msgs;
      const cut = safeCut(rest, rest.length - n);
      if (cut === 0) return msgs;
      return [...system, ...rest.slice(cut)];
    },
  };
}

/** Configuration for {@link summarize}. */
export interface SummarizeConfig {
  /** Writes the summary. Required. A small, fast model is usually enough. */
  provider: Provider;
  /** The summarizing model. Required. */
  model: string;
  /**
   * The estimated size, in tokens, past which the conversation is compacted
   * (see {@link estimate}). Required; must be positive.
   */
  threshold: number;
  /**
   * How many of the latest non-system messages stay word for word. The cut
   * moves earlier to keep tool calls with their results. Default 8.
   */
  keepRecent?: number;
  /** Replaces the default summarization instructions. */
  instructions?: string;
  /** Caps the summary's length. Default 2048. */
  maxTokens?: number;
  /**
   * Names tools whose results must survive compaction word for word, such as
   * the skill module's `ACTIVATE_TOOL_NAME`: their latest result for each
   * distinct input is copied into the summary message as is.
   */
  keepTools?: string[];
  /**
   * Receives the tokens each summarization call used, so they can be counted
   * with the rest of the run.
   */
  onUsage?: (usage: Usage) => void;
}

/** Opens every summary message {@link summarize} writes. */
export const SUMMARY_PREFIX = "[Summary of the earlier conversation]";

const DEFAULT_INSTRUCTIONS = `You are compacting a conversation between a user and an AI assistant so the assistant can continue the work with less context. Write a concise summary of the conversation below. Keep:
- the user's goal and every requirement or constraint they stated;
- decisions made and the reasons given;
- facts learned from tool results that are still needed: names, identifiers, numbers, paths, URLs;
- what has been done and what remains to be done.
Drop greetings, repetition and tool output that is no longer relevant. Write in the conversation's language. Reply with the summary only.`;

/**
 * Build a compactor that, once the conversation's estimated size passes
 * `cfg.threshold`, asks a model to summarize everything but the system
 * messages and the latest `cfg.keepRecent` messages, and puts the summary in
 * their place.
 *
 * The summary goes into a user message that opens with {@link SUMMARY_PREFIX}.
 * When the kept messages already start with a user message, the summary is
 * added to the front of that message instead, so roles keep alternating for
 * providers that require it.
 *
 * @param cfg - The summarizing model and limits; see {@link SummarizeConfig}.
 * @returns The compactor. Its `compact` throws when the summarization call
 * fails or returns an empty summary.
 * @throws Error when the provider or model is missing, or the threshold is not
 * positive.
 */
export function summarize(cfg: SummarizeConfig): Compactor {
  if (cfg.provider == null) throw new Error("compact: SummarizeConfig.provider is required");
  if (!cfg.model) throw new Error("compact: SummarizeConfig.model is required");
  if (!(cfg.threshold > 0)) throw new Error("compact: SummarizeConfig.threshold must be positive");
  const keepRecent = cfg.keepRecent && cfg.keepRecent > 0 ? cfg.keepRecent : 8;
  const maxTokens = cfg.maxTokens && cfg.maxTokens > 0 ? cfg.maxTokens : 2048;
  const instructions = cfg.instructions ? cfg.instructions : DEFAULT_INSTRUCTIONS;
  const keep = new Set(cfg.keepTools ?? []);

  return {
    async compact(msgs, ctx) {
      if (estimate(msgs) <= cfg.threshold) return msgs;
      const [system, rest] = splitSystem(msgs);
      let cut = 0;
      if (rest.length > keepRecent) cut = safeCut(rest, rest.length - keepRecent);
      if (cut === 0) return msgs;
      const old = rest.slice(0, cut);
      const recent = rest.slice(cut);

      let resp: Awaited<ReturnType<Provider["generate"]>>;
      try {
        resp = await cfg.provider.generate(
          {
            model: cfg.model,
            messages: [systemMessage(instructions), userMessage(transcript(old))],
            maxTokens,
          },
          ctx,
        );
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(`compact: summarize: ${detail}`, { cause: err });
      }
      cfg.onUsage?.(resp.usage);
      const summary = messageText(resp.message).trim();
      if (summary === "") throw new Error("compact: summarize: the model returned an empty summary");

      let text = `${SUMMARY_PREFIX}\n${summary}`;
      const kept = keptResults(old, keep);
      if (kept !== "") text += `\n\n${kept}`;

      const first = recent[0];
      if (first && first.role === Role.User && !first.toolCallId) {
        const merged: Message = { ...first, content: [textPart(`${text}\n\n`), ...first.content] };
        return [...system, merged, ...recent.slice(1)];
      }
      return [...system, userMessage(text), ...recent];
    },
  };
}

/** Separate system messages from the rest, keeping order. */
function splitSystem(msgs: Message[]): [Message[], Message[]] {
  const system: Message[] = [];
  const rest: Message[] = [];
  for (const m of msgs) (m.role === Role.System ? system : rest).push(m);
  return [system, rest];
}

/**
 * Move `cut` earlier until `rest.slice(cut)` does not start with a tool result,
 * so no result is kept without the call that produced it.
 */
function safeCut(rest: Message[], cut: number): number {
  while (cut > 0 && cut < rest.length && rest[cut]?.role === Role.Tool) cut--;
  return cut;
}

/** Render messages as plain text for the summarizer. */
function transcript(msgs: Message[]): string {
  let b = "Conversation to summarize:\n\n";
  for (const m of msgs) {
    if (m.role === Role.Tool) {
      b += `[tool result ${m.toolCallId ?? ""}]\n${messageText(m)}\n\n`;
      continue;
    }
    const text = messageText(m).trim();
    if (text !== "") b += `[${m.role}]\n${text}\n\n`;
    for (const c of m.toolCalls ?? []) {
      b += `[${m.role} calls tool ${c.name} (${c.id})]\n${compactJSON(c.arguments)}\n\n`;
    }
  }
  return b;
}

function compactJSON(v: JSONValue): string {
  try {
    return JSON.stringify(v) ?? "null";
  } catch {
    return String(v);
  }
}

/**
 * Copy, word for word, the latest result of each call to one of the keep
 * tools, deduplicated by call arguments.
 */
function keptResults(msgs: Message[], keep: Set<string>): string {
  if (keep.size === 0) return "";
  const calls = new Map<string, string>(); // call ID -> "name args"
  for (const m of msgs) {
    for (const c of m.toolCalls ?? []) {
      if (keep.has(c.name)) calls.set(c.id, `${c.name} ${compactJSON(c.arguments)}`);
    }
  }
  const latest = new Map<string, string>(); // insertion order = first seen
  for (const m of msgs) {
    if (m.role !== Role.Tool || m.toolCallId === undefined) continue;
    const key = calls.get(m.toolCallId);
    if (key === undefined) continue;
    latest.set(key, messageText(m));
  }
  if (latest.size === 0) return "";
  let b = "Tool results kept from the earlier conversation, word for word:";
  for (const [key, result] of latest) b += `\n\n[${key}]\n${result}`;
  return b;
}

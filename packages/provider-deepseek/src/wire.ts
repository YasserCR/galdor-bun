/**
 * Wire types for DeepSeek's Chat Completions API at
 * https://api.deepseek.com/chat/completions, in its snake_case JSON. They are
 * kept apart from galdor's shared schema so changes to the wire format never
 * leak upward.
 */

import type { JSONValue } from "@galdor/core/schema";

/** The adapter's identifier, reported by `name()` and carried on its errors and parts. */
export const PROVIDER_NAME = "deepseek";

/** Serialized request body for /chat/completions. */
export interface ChatRequest {
  model: string;
  messages: WireMessage[];
  /** Turns thinking on or off. Omitted, DeepSeek thinks. */
  thinking?: { type: "enabled" | "disabled" };
  reasoning_effort?: string;
  max_tokens?: number;
  temperature?: number;
  top_p?: number;
  stop?: string[];
  stream?: boolean;
  stream_options?: { include_usage: boolean };
  /** Function tools, and web tools in DeepSeek's own declaration. */
  tools?: WireTool[];
  tool_choice?: string;
  response_format?: { type: string };
  user_id?: string;
}

/**
 * A function tool, or a web tool declared by its native JSON object (such as
 * `{"type":"deepseek_web_search"}`).
 */
export type WireTool = { type: "function"; function: WireFuncDecl } | { [key: string]: JSONValue };

export interface WireFuncDecl {
  name: string;
  description?: string;
  parameters: JSONValue;
}

/**
 * One entry in the chat history, sent or received. `content` is a string, or a
 * list of parts for a user message with images.
 */
export interface WireMessage {
  role: string;
  content?: string | WireContentPart[] | null;
  tool_calls?: WireToolCall[];
  tool_call_id?: string;
  /**
   * The model's thinking. With tools in the request, DeepSeek requires it back
   * on every earlier assistant turn.
   */
  reasoning_content?: string;
  /** The steps in which the model ran web tools, which go back unchanged on the next request. */
  server_tool_calls?: JSONValue[];
  /** The sources the reply cites. Response only. */
  annotations?: JSONValue;
}

export interface WireContentPart {
  type: string;
  text?: string;
  image_url?: { url: string };
}

export interface WireToolCall {
  id?: string;
  type?: string;
  function?: WireFuncCall;
  /** Set on streaming deltas only. */
  index?: number;
}

export interface WireFuncCall {
  name?: string;
  arguments?: string;
}

/** Decoded body of a non-streaming /chat/completions response. */
export interface ChatResponse {
  id?: string;
  model?: string;
  choices?: WireChoice[];
  usage?: WireUsage;
}

export interface WireChoice {
  index?: number;
  message?: WireMessage;
  finish_reason?: string | null;
}

/** Token accounting as DeepSeek reports it. */
export interface WireUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_cache_hit_tokens?: number;
  completion_tokens_details?: { reasoning_tokens?: number } | null;
  server_tool_use?: { tool_search?: number } | null;
}

/**
 * One streaming chunk. A generation that fails after the stream began ends with
 * a chunk carrying `error` and no choices.
 */
export interface ChatChunk {
  id?: string;
  model?: string;
  choices?: ChunkChoice[];
  usage?: WireUsage | null;
  error?: WireError | null;
}

export interface ChunkChoice {
  delta?: WireDelta;
  finish_reason?: string | null;
}

/** A chunk's increment. The last chunk's delta carries the whole reply's web tool steps and annotations. */
export interface WireDelta {
  content?: string | null;
  reasoning_content?: string | null;
  tool_calls?: WireToolCall[];
  server_tool_calls?: JSONValue[];
  annotations?: JSONValue;
}

export interface WireError {
  type?: string;
  code?: unknown;
  message?: string;
}

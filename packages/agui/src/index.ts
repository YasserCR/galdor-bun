/**
 * Serve a galdor agent over AG-UI 1.0, the protocol agent front ends such as
 * CopilotKit use to talk to an agent backend.
 *
 * The client posts a `RunAgentInput` with the conversation; {@link Handler}
 * runs the agent and streams the run back as server-sent events: text as it is
 * generated, tool calls and their results, and how the run ended. Tools the
 * client sends are offered to the model and left for the client to run; tool
 * approvals become `interrupt` outcomes answered through `resume`.
 *
 * @example
 * ```ts
 * import { newHandler } from "@galdor/agui";
 *
 * const h = newHandler({ agent: { provider, model: "claude-sonnet-4-5", tools } });
 * Bun.serve({ port: 8080, idleTimeout: 0, fetch: h.fetch });
 * ```
 */

export { type Config, Handler, INTERRUPT_REASON_APPROVAL, inputFromContext, newHandler } from "./handler.ts";
export { type FetchHandler, nodeListener } from "./node.ts";
export {
  type ContentPart,
  type ContentSource,
  type Context,
  type Event,
  EventType,
  type FunctionCall,
  type Interrupt,
  type Message,
  type Outcome,
  PROTOCOL_VERSION,
  type ResumeEntry,
  type RunAgentInput,
  type TokenUsage,
  type Tool,
  type ToolCall,
} from "./protocol.ts";

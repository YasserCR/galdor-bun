/**
 * @galdor/a2a — Agent-to-Agent (A2A) protocol over JSON-RPC 2.0 and HTTP.
 *
 * Expose an agent over HTTP with {@link newServer}, which returns a
 * Bun.serve-compatible fetch handler, and call a remote agent with
 * {@link Client}. Shared wire types, constants and helpers live alongside.
 */

export type { SendOptions } from "./client.ts";
export { Client } from "./client.ts";
export type { Handler, HandlerFn } from "./server.ts";
export { handlerFunc, newServer, Server } from "./server.ts";
export type {
  AgentCapabilities,
  AgentCard,
  AgentProvider,
  AgentSkill,
  Artifact,
  Part,
  Role,
  RPCErrorObject,
  RPCId,
  RPCRequest,
  RPCResponse,
  Task,
  TaskMessage,
  TaskState,
  TaskStatus,
  TasksGetParams,
  TasksSendParams,
} from "./types.ts";
export {
  A2AError,
  AGENT_CARD_PATH,
  agentText,
  appendMessage,
  ERR_INTERNAL_ERROR,
  ERR_INVALID_PARAMS,
  ERR_INVALID_REQUEST,
  ERR_INVALID_TASK_STATE,
  ERR_METHOD_NOT_FOUND,
  ERR_PARSE_ERROR,
  ERR_TASK_NOT_FOUND,
  isTerminalState,
  METHOD_TASKS_GET,
  METHOD_TASKS_SEND,
  messageText,
  PROTOCOL_VERSION,
  RPCError,
  textPart,
  userText,
} from "./types.ts";

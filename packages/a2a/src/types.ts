/**
 * Wire types, constants, message helpers and errors for the Agent2Agent (A2A)
 * protocol, version 1.0, over its JSON-RPC binding.
 *
 * Field names are camelCase and serialize directly to the on-wire JSON. Data
 * shapes are plain interfaces; failures are represented as {@link Error}
 * subclasses ({@link A2AError}, {@link RPCError}).
 *
 * A client sends a {@link Message}; the agent answers with a {@link Task} that
 * tracks the work, and the result lives in the task's {@link Artifact}s.
 */

/**
 * The A2A protocol version this package speaks. The client sends it in the
 * `A2A-Version` header of every request; the server serves requests that
 * declare it and rejects others.
 */
export const PROTOCOL_VERSION = "1.0";

/**
 * Well-known location of an agent's card, relative to the agent's origin.
 * Clients discover an agent at `<origin>/.well-known/agent-card.json`.
 */
export const AGENT_CARD_PATH = "/.well-known/agent-card.json";

/** Where clients of the pre-1.0 protocol look for the card. */
export const LEGACY_AGENT_CARD_PATH = "/.well-known/agent.json";

/** The JSON-RPC protocol binding an {@link AgentInterface} may declare. */
export const BINDING_JSONRPC = "JSONRPC";
/** The gRPC protocol binding an {@link AgentInterface} may declare. */
export const BINDING_GRPC = "GRPC";
/** The HTTP+JSON protocol binding an {@link AgentInterface} may declare. */
export const BINDING_HTTP_JSON = "HTTP+JSON";

/** HTTP header carrying the protocol version of a request. */
export const HEADER_VERSION = "A2A-Version";
/** HTTP header listing the extension URIs a client supports. */
export const HEADER_EXTENSIONS = "A2A-Extensions";

// JSON-RPC methods.
/** Sends a message and answers with a task or a message. */
export const METHOD_SEND_MESSAGE = "SendMessage";
/** Sends a message and streams the task's events. */
export const METHOD_SEND_STREAMING_MESSAGE = "SendStreamingMessage";
/** Fetches a task. */
export const METHOD_GET_TASK = "GetTask";
/** Lists tasks. */
export const METHOD_LIST_TASKS = "ListTasks";
/** Cancels a task. */
export const METHOD_CANCEL_TASK = "CancelTask";
/** Streams the events of a running task. */
export const METHOD_SUBSCRIBE_TO_TASK = "SubscribeToTask";
/** Registers a push-notification webhook. */
export const METHOD_CREATE_PUSH_CONFIG = "CreateTaskPushNotificationConfig";
/** Fetches a push-notification webhook. */
export const METHOD_GET_PUSH_CONFIG = "GetTaskPushNotificationConfig";
/** Lists push-notification webhooks. */
export const METHOD_LIST_PUSH_CONFIGS = "ListTaskPushNotificationConfigs";
/** Removes a push-notification webhook. */
export const METHOD_DELETE_PUSH_CONFIG = "DeleteTaskPushNotificationConfig";
/** Fetches the card the agent shows authenticated clients. */
export const METHOD_GET_EXTENDED_AGENT_CARD = "GetExtendedAgentCard";

/**
 * Pre-1.0 method for creating or continuing a task. The server still serves it
 * in the pre-1.0 wire format.
 *
 * @deprecated Use {@link METHOD_SEND_MESSAGE}.
 */
export const METHOD_TASKS_SEND = "tasks/send";
/**
 * Pre-1.0 method for fetching a task. The server still serves it in the
 * pre-1.0 wire format.
 *
 * @deprecated Use {@link METHOD_GET_TASK}.
 */
export const METHOD_TASKS_GET = "tasks/get";

// JSON-RPC 2.0 standard error codes.
/** Malformed JSON in the request body. */
export const ERR_PARSE_ERROR = -32700;
/** Request envelope is not a valid JSON-RPC request. */
export const ERR_INVALID_REQUEST = -32600;
/** Requested method is not implemented. */
export const ERR_METHOD_NOT_FOUND = -32601;
/** Method params are missing or invalid. */
export const ERR_INVALID_PARAMS = -32602;
/** Unexpected server-side failure. */
export const ERR_INTERNAL_ERROR = -32603;

// A2A error codes.
/** No task exists for the supplied id. */
export const ERR_TASK_NOT_FOUND = -32001;
/** Cancel of a task in a terminal state. */
export const ERR_TASK_NOT_CANCELABLE = -32002;
/** The agent does not send push notifications. */
export const ERR_PUSH_NOTIFICATION_NOT_SUPPORTED = -32003;
/** The operation is not supported, or not in the task's state. */
export const ERR_UNSUPPORTED_OPERATION = -32004;
/** A media type the agent does not accept. */
export const ERR_CONTENT_TYPE_NOT_SUPPORTED = -32005;
/** An agent's reply that breaks the protocol. */
export const ERR_INVALID_AGENT_RESPONSE = -32006;
/** The card declares an extended card the agent has not configured. */
export const ERR_EXTENDED_AGENT_CARD_NOT_CONFIGURED = -32007;
/** A required extension is missing from `A2A-Extensions`. */
export const ERR_EXTENSION_SUPPORT_REQUIRED = -32008;
/** The request's `A2A-Version` is not supported. */
export const ERR_VERSION_NOT_SUPPORTED = -32009;

/**
 * Pre-1.0 code for a request the task's state does not allow. The server
 * returns it only on `tasks/send`.
 *
 * @deprecated A2A 1.0 answers a message to a finished task with
 * {@link ERR_UNSUPPORTED_OPERATION} and a cancel of one with
 * {@link ERR_TASK_NOT_CANCELABLE}.
 */
export const ERR_INVALID_TASK_STATE = -32002;

/** The `google.rpc.ErrorInfo` reasons of the A2A error codes. */
export const ERROR_REASONS: Readonly<Record<number, string>> = {
  [ERR_TASK_NOT_FOUND]: "TASK_NOT_FOUND",
  [ERR_TASK_NOT_CANCELABLE]: "TASK_NOT_CANCELABLE",
  [ERR_PUSH_NOTIFICATION_NOT_SUPPORTED]: "PUSH_NOTIFICATION_NOT_SUPPORTED",
  [ERR_UNSUPPORTED_OPERATION]: "UNSUPPORTED_OPERATION",
  [ERR_CONTENT_TYPE_NOT_SUPPORTED]: "CONTENT_TYPE_NOT_SUPPORTED",
  [ERR_INVALID_AGENT_RESPONSE]: "INVALID_AGENT_RESPONSE",
  [ERR_EXTENDED_AGENT_CARD_NOT_CONFIGURED]: "EXTENDED_AGENT_CARD_NOT_CONFIGURED",
  [ERR_EXTENSION_SUPPORT_REQUIRED]: "EXTENSION_SUPPORT_REQUIRED",
  [ERR_VERSION_NOT_SUPPORTED]: "VERSION_NOT_SUPPORTED",
};

/** The `google.rpc.ErrorInfo` domain of A2A errors. */
export const ERROR_DOMAIN = "a2a-protocol.org";
/** The `@type` of a `google.rpc.ErrorInfo` error detail. */
export const ERROR_INFO_TYPE = "type.googleapis.com/google.rpc.ErrorInfo";
/** The `@type` of a `google.rpc.BadRequest` error detail. */
export const BAD_REQUEST_TYPE = "type.googleapis.com/google.rpc.BadRequest";

// ── Agent Card ───────────────────────────────────────────────────────────────

/** AgentInterface is one endpoint that serves the agent. */
export interface AgentInterface {
  url: string;
  /** {@link BINDING_JSONRPC}, {@link BINDING_GRPC}, {@link BINDING_HTTP_JSON}, or a URI. */
  protocolBinding: string;
  tenant?: string;
  protocolVersion: string;
}

/** AgentProvider identifies the organization running the agent. */
export interface AgentProvider {
  url: string;
  organization: string;
}

/**
 * AgentExtension declares a protocol extension the agent supports. A client
 * must declare a `required` extension in `A2A-Extensions` to use the agent.
 */
export interface AgentExtension {
  uri?: string;
  description?: string;
  required?: boolean;
  params?: Record<string, unknown>;
}

/** AgentCapabilities lists the optional features the agent supports. */
export interface AgentCapabilities {
  streaming?: boolean;
  pushNotifications?: boolean;
  extensions?: AgentExtension[];
  extendedAgentCard?: boolean;
}

/** StringList is a list of strings. */
export interface StringList {
  list: string[];
}

/** SecurityRequirement maps security scheme names to the scopes required. */
export interface SecurityRequirement {
  schemes: Record<string, StringList>;
}

/** AgentSkill is one thing the agent can do. */
export interface AgentSkill {
  id: string;
  name: string;
  /** Required on the wire; the server publishes `""` when unset. */
  description?: string;
  /** Required on the wire; the server publishes `[]` when unset. */
  tags?: string[];
  examples?: string[];
  inputModes?: string[];
  outputModes?: string[];
  securityRequirements?: SecurityRequirement[];
}

/** AgentCardSignature is a JWS signature over the card. */
export interface AgentCardSignature {
  protected: string;
  signature: string;
  header?: Record<string, unknown>;
}

/** APIKeySecurityScheme is an API key sent in a header, query or cookie. */
export interface APIKeySecurityScheme {
  description?: string;
  /** `"header"`, `"query"` or `"cookie"`. */
  location: string;
  name: string;
}

/** HTTPAuthSecurityScheme is HTTP authentication, such as Bearer. */
export interface HTTPAuthSecurityScheme {
  description?: string;
  scheme: string;
  bearerFormat?: string;
}

/** AuthorizationCodeOAuthFlow is the OAuth 2.0 authorization code flow. */
export interface AuthorizationCodeOAuthFlow {
  authorizationUrl: string;
  tokenUrl: string;
  refreshUrl?: string;
  scopes: Record<string, string>;
  pkceRequired?: boolean;
}

/** ClientCredentialsOAuthFlow is the OAuth 2.0 client credentials flow. */
export interface ClientCredentialsOAuthFlow {
  tokenUrl: string;
  refreshUrl?: string;
  scopes: Record<string, string>;
}

/** DeviceCodeOAuthFlow is the OAuth 2.0 device authorization flow. */
export interface DeviceCodeOAuthFlow {
  deviceAuthorizationUrl: string;
  tokenUrl: string;
  refreshUrl?: string;
  scopes: Record<string, string>;
}

/** OAuthFlows holds one OAuth 2.0 flow. */
export interface OAuthFlows {
  authorizationCode?: AuthorizationCodeOAuthFlow;
  clientCredentials?: ClientCredentialsOAuthFlow;
  deviceCode?: DeviceCodeOAuthFlow;
}

/** OAuth2SecurityScheme is OAuth 2.0. */
export interface OAuth2SecurityScheme {
  description?: string;
  flows: OAuthFlows;
  oauth2MetadataUrl?: string;
}

/** OpenIDConnectSecurityScheme is OpenID Connect discovery. */
export interface OpenIDConnectSecurityScheme {
  description?: string;
  openIdConnectUrl: string;
}

/** MutualTLSSecurityScheme is mutual TLS. */
export interface MutualTLSSecurityScheme {
  description?: string;
}

/** SecurityScheme describes one way to authenticate. Exactly one field is set. */
export interface SecurityScheme {
  apiKeySecurityScheme?: APIKeySecurityScheme;
  httpAuthSecurityScheme?: HTTPAuthSecurityScheme;
  oauth2SecurityScheme?: OAuth2SecurityScheme;
  openIdConnectSecurityScheme?: OpenIDConnectSecurityScheme;
  mtlsSecurityScheme?: MutualTLSSecurityScheme;
}

/**
 * AgentCard is the self-description an agent publishes at
 * {@link AGENT_CARD_PATH}: who it is, how to reach it, what it can do and how
 * to authenticate.
 */
export interface AgentCard {
  name: string;
  /** Required on the wire; the server publishes `""` when unset. */
  description?: string;
  /**
   * The endpoints that serve the agent, in order of preference. When empty,
   * the server derives a JSON-RPC interface from the deprecated `url`.
   */
  supportedInterfaces?: AgentInterface[];
  provider?: AgentProvider;
  /** Required on the wire; the server publishes `""` when unset. */
  version?: string;
  documentationUrl?: string;
  capabilities: AgentCapabilities;
  securitySchemes?: Record<string, SecurityScheme>;
  securityRequirements?: SecurityRequirement[];
  /** The server publishes `["text/plain"]` when unset. */
  defaultInputModes?: string[];
  /** The server publishes `["text/plain"]` when unset. */
  defaultOutputModes?: string[];
  skills: AgentSkill[];
  signatures?: AgentCardSignature[];
  iconUrl?: string;
  /**
   * The agent's JSON-RPC endpoint in the pre-1.0 card. The server publishes it
   * for older clients and, when `supportedInterfaces` is empty, derives a
   * JSON-RPC interface from it.
   *
   * @deprecated Declare the endpoint in `supportedInterfaces`.
   */
  url?: string;
}

/**
 * Returns the card's first interface with the given binding that speaks
 * {@link PROTOCOL_VERSION}.
 *
 * @param card - The agent's card.
 * @param binding - The protocol binding, such as {@link BINDING_JSONRPC}.
 * @returns The interface, or `undefined` when the card declares none.
 */
export function cardInterface(card: AgentCard, binding: string): AgentInterface | undefined {
  return (card.supportedInterfaces ?? []).find((i) => i.protocolBinding === binding && sameVersion(i.protocolVersion, PROTOCOL_VERSION));
}

// ── Tasks and messages ───────────────────────────────────────────────────────

/** TaskState values: the lifecycle states of a task. */
export const TaskState = {
  Unspecified: "TASK_STATE_UNSPECIFIED",
  /** Created, not started. */
  Submitted: "TASK_STATE_SUBMITTED",
  /** The handler is running. */
  Working: "TASK_STATE_WORKING",
  /** Finished. */
  Completed: "TASK_STATE_COMPLETED",
  /** Finished with an error. */
  Failed: "TASK_STATE_FAILED",
  /** Canceled by a client. */
  Canceled: "TASK_STATE_CANCELED",
  /** The agent waits for the client's next message. */
  InputRequired: "TASK_STATE_INPUT_REQUIRED",
  /** The agent declined the task. */
  Rejected: "TASK_STATE_REJECTED",
  /** The agent waits for the client to authenticate. */
  AuthRequired: "TASK_STATE_AUTH_REQUIRED",
} as const;

/** TaskState is the lifecycle state of a task. */
export type TaskState = (typeof TaskState)[keyof typeof TaskState];

/** Role values: who sent a message. */
export const Role = {
  Unspecified: "ROLE_UNSPECIFIED",
  User: "ROLE_USER",
  Agent: "ROLE_AGENT",
} as const;

/** Role identifies who sent a message. */
export type Role = (typeof Role)[keyof typeof Role];

/**
 * Part is one piece of content: text, raw bytes, a URL, or structured data.
 * Exactly one of `text`, `raw`, `url` and `data` is set; {@link partKind}
 * reports which.
 */
export interface Part {
  text?: string;
  /**
   * File content as Base64. Parts built here use the standard alphabet with
   * padding; standard and URL-safe Base64, padded or not, are read.
   * {@link partBytes} decodes it.
   */
  raw?: string;
  url?: string;
  /** Any JSON value. */
  data?: unknown;
  metadata?: Record<string, unknown>;
  filename?: string;
  mediaType?: string;
  /**
   * The pre-1.0 part kind: `"text"`, `"file"` or `"data"`. It is set on parts
   * read from the wire and by {@link textPart}; it is never sent.
   *
   * @deprecated Use {@link partKind}.
   */
  type?: string;
}

/** Which content a {@link Part} carries. */
export type PartKind = "text" | "raw" | "url" | "data";

/**
 * Message is one communication turn between a client and an agent.
 *
 * `messageId` is required on the wire: the client fills it on messages it
 * sends, and the server on messages a handler adds.
 */
export interface Message {
  messageId?: string;
  contextId?: string;
  taskId?: string;
  role: Role;
  parts: Part[];
  metadata?: Record<string, unknown>;
  extensions?: string[];
  referenceTaskIds?: string[];
}

/**
 * One turn in a task's message log.
 *
 * @deprecated Use {@link Message}.
 */
export type TaskMessage = Message;

/** TaskStatus is a task's state at a point in time. */
export interface TaskStatus {
  state: TaskState;
  /** Optional status message, such as an input-required prompt or a failure message. */
  message?: Message;
  /** UTC timestamp with millisecond precision, as `Date.prototype.toISOString` writes it. */
  timestamp?: string;
}

/**
 * Artifact is an output a task produced. `artifactId` is required on the wire;
 * the server assigns one to an artifact a handler adds without it.
 */
export interface Artifact {
  artifactId?: string;
  name?: string;
  description?: string;
  parts: Part[];
  metadata?: Record<string, unknown>;
  extensions?: string[];
}

/** Task is a stateful unit of work the agent performs for a client. */
export interface Task {
  id: string;
  /** Groups the tasks and messages of one conversation. */
  contextId: string;
  status: TaskStatus;
  /** The task's outputs. */
  artifacts?: Artifact[];
  /** The message log: the client's messages and the agent's turns. */
  history?: Message[];
  metadata?: Record<string, unknown>;
  /**
   * Mirrors `contextId` on tasks that the server and the client return. It is
   * never sent.
   *
   * @deprecated Use `contextId`.
   */
  sessionId?: string;
}

/** TaskStatusUpdateEvent reports a change in a task's status. */
export interface TaskStatusUpdateEvent {
  taskId: string;
  contextId: string;
  status: TaskStatus;
  metadata?: Record<string, unknown>;
}

/** TaskArtifactUpdateEvent reports a new artifact, or a chunk of one. */
export interface TaskArtifactUpdateEvent {
  taskId: string;
  contextId: string;
  artifact: Artifact;
  /** The parts extend the artifact with the same id sent before. */
  append?: boolean;
  /** This is the artifact's final chunk. */
  lastChunk?: boolean;
  metadata?: Record<string, unknown>;
}

/** StreamResponse is one event of a stream. Exactly one field is set. */
export interface StreamResponse {
  task?: Task;
  message?: Message;
  statusUpdate?: TaskStatusUpdateEvent;
  artifactUpdate?: TaskArtifactUpdateEvent;
}

/**
 * SendMessageResponse is the result of SendMessage: a task, or a direct
 * message for an interaction that needs no task.
 */
export interface SendMessageResponse {
  task?: Task;
  message?: Message;
}

/** AuthenticationInfo is how the agent authenticates to a webhook. */
export interface AuthenticationInfo {
  scheme: string;
  credentials?: string;
}

/** TaskPushNotificationConfig registers a webhook for a task's updates. */
export interface TaskPushNotificationConfig {
  tenant?: string;
  id?: string;
  taskId?: string;
  url: string;
  token?: string;
  authentication?: AuthenticationInfo;
}

/** SendMessageConfiguration tunes how SendMessage runs. */
export interface SendMessageConfiguration {
  acceptedOutputModes?: string[];
  taskPushNotificationConfig?: TaskPushNotificationConfig;
  /** The most recent messages to return in the task: `0` for none. */
  historyLength?: number;
  /**
   * Return the task as soon as it is created, instead of when it finishes or
   * needs input.
   */
  returnImmediately?: boolean;
}

/** SendMessageRequest is the params of SendMessage and SendStreamingMessage. */
export interface SendMessageRequest {
  tenant?: string;
  message: Message;
  configuration?: SendMessageConfiguration;
  metadata?: Record<string, unknown>;
}

/** GetTaskRequest is the params of GetTask. */
export interface GetTaskRequest {
  tenant?: string;
  id: string;
  historyLength?: number;
}

/** ListTasksRequest is the params of ListTasks. Every filter is optional. */
export interface ListTasksRequest {
  tenant?: string;
  contextId?: string;
  status?: TaskState;
  /** Between 1 and 100; 50 when unset. */
  pageSize?: number;
  /** The previous page's `nextPageToken`. */
  pageToken?: string;
  historyLength?: number;
  /** Only tasks whose status changed after this time. */
  statusTimestampAfter?: string | Date;
  includeArtifacts?: boolean;
}

/** ListTasksResponse is the result of ListTasks. */
export interface ListTasksResponse {
  tasks: Task[];
  /** Empty on the last page. */
  nextPageToken: string;
  pageSize: number;
  totalSize: number;
}

/** CancelTaskRequest is the params of CancelTask. */
export interface CancelTaskRequest {
  tenant?: string;
  id: string;
  metadata?: Record<string, unknown>;
}

/** SubscribeToTaskRequest is the params of SubscribeToTask. */
export interface SubscribeToTaskRequest {
  tenant?: string;
  id: string;
}

/**
 * GetTaskPushNotificationConfigRequest is the params of
 * GetTaskPushNotificationConfig and DeleteTaskPushNotificationConfig.
 */
export interface GetTaskPushNotificationConfigRequest {
  tenant?: string;
  taskId: string;
  id: string;
}

/** ListTaskPushNotificationConfigsRequest is the params of ListTaskPushNotificationConfigs. */
export interface ListTaskPushNotificationConfigsRequest {
  tenant?: string;
  taskId: string;
  pageSize?: number;
  pageToken?: string;
}

/** ListTaskPushNotificationConfigsResponse is the result of ListTaskPushNotificationConfigs. */
export interface ListTaskPushNotificationConfigsResponse {
  configs: TaskPushNotificationConfig[];
  nextPageToken?: string;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Reports which content a part carries.
 *
 * @param p - The part.
 * @returns `"raw"`, `"url"`, `"data"`, or `"text"` when none of those is set.
 */
export function partKind(p: Part): PartKind {
  if (p.raw !== undefined) return "raw";
  if (p.url !== undefined && p.url !== "") return "url";
  if (p.data !== undefined) return "data";
  return "text";
}

/**
 * Builds a text {@link Part}.
 *
 * @param s - The text content.
 * @returns A text part.
 */
export function textPart(s: string): Part {
  return { text: s, type: "text" };
}

/**
 * Builds a structured-data {@link Part}.
 *
 * @param v - Any JSON-serializable value.
 * @returns A data part with media type `application/json`.
 */
export function dataPart(v: unknown): Part {
  return { data: v, mediaType: "application/json" };
}

/**
 * Builds a {@link Part} holding the raw bytes of a file, sent as Base64.
 *
 * @param filename - The file's name; may be empty.
 * @param mediaType - The file's media type; may be empty.
 * @param bytes - The file content.
 * @returns A raw part.
 */
export function filePart(filename: string, mediaType: string, bytes: Uint8Array): Part {
  return withNames({ raw: encodeBase64(bytes) }, filename, mediaType);
}

/**
 * Builds a {@link Part} pointing at content by URL.
 *
 * @param url - Where the content lives.
 * @param filename - The file's name; may be empty.
 * @param mediaType - The content's media type; may be empty.
 * @returns A URL part.
 */
export function urlPart(url: string, filename = "", mediaType = ""): Part {
  return withNames({ url }, filename, mediaType);
}

function withNames(p: Part, filename: string, mediaType: string): Part {
  if (filename !== "") p.filename = filename;
  if (mediaType !== "") p.mediaType = mediaType;
  return p;
}

/**
 * Decodes the raw bytes of a part.
 *
 * @param p - The part.
 * @returns The bytes, or `undefined` when the part carries no raw content.
 * @throws {A2AError} When `raw` is not valid Base64.
 */
export function partBytes(p: Part): Uint8Array | undefined {
  if (p.raw === undefined) return undefined;
  const b = decodeBase64(p.raw);
  if (b === undefined) throw new A2AError("a2a: part raw: invalid Base64");
  return b;
}

/**
 * Builds a user message holding one text part, with a fresh message id.
 *
 * @param s - The user's text.
 * @returns A message with role {@link Role.User}.
 * @example
 * await client.sendTask(userText("What is the weather?"));
 */
export function userText(s: string): Message {
  return { messageId: crypto.randomUUID(), role: Role.User, parts: [textPart(s)] };
}

/**
 * Builds an agent message holding one text part, with a fresh message id; the
 * agent-side counterpart of {@link userText}.
 *
 * @param s - The agent's text.
 * @returns A message with role {@link Role.Agent}.
 */
export function agentText(s: string): Message {
  return { messageId: crypto.randomUUID(), role: Role.Agent, parts: [textPart(s)] };
}

/**
 * Joins the text parts of a message with newlines. Empty text parts and other
 * kinds are skipped.
 *
 * @param m - The message.
 * @returns The combined text, or `""`.
 */
export function messageText(m: Message): string {
  return partsText(m.parts);
}

/**
 * Joins the text parts of an artifact with newlines.
 *
 * @param a - The artifact.
 * @returns The combined text, or `""`.
 */
export function artifactText(a: Artifact): string {
  return partsText(a.parts);
}

function partsText(parts: Part[] | undefined): string {
  const texts: string[] = [];
  for (const p of parts ?? []) {
    if (partKind(p) === "text" && p.text !== undefined && p.text !== "") texts.push(p.text);
  }
  return texts.join("\n");
}

/**
 * Reports whether no further messages are accepted in a state: completed,
 * failed, canceled or rejected.
 *
 * @param state - The state to test.
 * @returns `true` for a terminal state.
 */
export function isTerminalState(state: TaskState): boolean {
  const s = normalizeState(state);
  return s === TaskState.Completed || s === TaskState.Failed || s === TaskState.Canceled || s === TaskState.Rejected;
}

/**
 * Reports whether the task waits on the client in a state: input required or
 * auth required.
 *
 * @param state - The state to test.
 * @returns `true` for an interrupted state.
 */
export function isInterruptedState(state: TaskState): boolean {
  const s = normalizeState(state);
  return s === TaskState.InputRequired || s === TaskState.AuthRequired;
}

/**
 * Publishes a change to the clients streaming a task while its handler runs.
 * The server registers one per running handler.
 *
 * @internal
 */
export const taskEmitters = new WeakMap<Task, (ev: StreamResponse) => void>();

/**
 * Adds a message to a task's history, filling its message, task and context
 * ids when unset.
 *
 * @param task - The task whose history to extend; mutated in place.
 * @param m - The message to append.
 */
export function appendMessage(task: Task, m: Message): void {
  const msg: Message = { ...m };
  if (!msg.messageId) msg.messageId = crypto.randomUUID();
  if (!msg.taskId) msg.taskId = task.id;
  if (!msg.contextId && task.contextId) msg.contextId = task.contextId;
  if (task.history === undefined) task.history = [];
  task.history.push(msg);
  if (!task.status.timestamp) task.status.timestamp = new Date().toISOString();
}

/**
 * Sets a task's state and status message, stamps the time, and, while a
 * handler runs, sends the change to the task's subscribers.
 *
 * @param task - The task; mutated in place.
 * @param state - The new state.
 * @param message - An optional status message, such as an input-required prompt.
 */
export function setStatus(task: Task, state: TaskState, message?: Message): void {
  const status: TaskStatus = { state, timestamp: new Date().toISOString() };
  if (message !== undefined) {
    if (!message.messageId) message.messageId = crypto.randomUUID();
    if (!message.taskId) message.taskId = task.id;
    if (!message.contextId && task.contextId) message.contextId = task.contextId;
    status.message = message;
  }
  task.status = status;
  taskEmitters.get(task)?.({ statusUpdate: { taskId: task.id, contextId: task.contextId, status } });
}

/**
 * Adds an artifact to a task, giving it an id when it has none, and, while a
 * handler runs, sends it to the task's subscribers.
 *
 * @param task - The task; mutated in place.
 * @param artifact - The artifact to add.
 * @returns The artifact's id.
 */
export function addArtifact(task: Task, artifact: Artifact): string {
  const id = artifact.artifactId || crypto.randomUUID();
  const a: Artifact = { ...artifact, artifactId: id };
  if (task.artifacts === undefined) task.artifacts = [];
  task.artifacts.push(a);
  taskEmitters.get(task)?.({ artifactUpdate: { taskId: task.id, contextId: task.contextId, artifact: a, lastChunk: true } });
  return id;
}

/**
 * Adds parts to the artifact with the given id, creating it when the task has
 * none with that id, and, while a handler runs, sends the chunk to the task's
 * subscribers.
 *
 * @param task - The task; mutated in place.
 * @param artifactId - The artifact to extend.
 * @param parts - The parts to add.
 * @param last - Marks the artifact's final chunk.
 */
export function appendArtifact(task: Task, artifactId: string, parts: Part[], last: boolean): void {
  if (task.artifacts === undefined) task.artifacts = [];
  const existing = task.artifacts.find((a) => a.artifactId === artifactId);
  if (existing !== undefined) existing.parts = [...existing.parts, ...parts];
  else task.artifacts.push({ artifactId, parts: [...parts] });
  taskEmitters.get(task)?.({
    artifactUpdate: {
      taskId: task.id,
      contextId: task.contextId,
      artifact: { artifactId, parts },
      ...(existing !== undefined ? { append: true } : {}),
      ...(last ? { lastChunk: true } : {}),
    },
  });
}

// ── Errors ───────────────────────────────────────────────────────────────────

/** Base error for transport and protocol failures raised by this library. */
export class A2AError extends Error {
  override name = "A2AError";
}

/**
 * Error carrying a JSON-RPC error returned by a remote agent.
 *
 * @example
 * try {
 *   await client.getTask("missing");
 * } catch (e) {
 *   if (e instanceof RPCError && e.code === ERR_TASK_NOT_FOUND) console.error(e.reason); // "TASK_NOT_FOUND"
 * }
 */
export class RPCError extends A2AError {
  override name = "RPCError";
  /** The JSON-RPC numeric error code. */
  readonly code: number;
  /** The error's structured detail, as the agent sent it. */
  readonly data?: unknown;
  /**
   * @param code - JSON-RPC error code.
   * @param message - Human-readable error message.
   * @param data - Optional structured error detail.
   */
  constructor(code: number, message: string, data?: unknown) {
    super(`a2a: JSON-RPC ${code}: ${message}`);
    this.code = code;
    if (data !== undefined) this.data = data;
  }

  /** The reason of the error's `google.rpc.ErrorInfo` detail, or `""`. */
  get reason(): string {
    if (!Array.isArray(this.data)) return "";
    for (const d of this.data) {
      if (isObject(d) && d["@type"] === ERROR_INFO_TYPE) return typeof d.reason === "string" ? d.reason : "";
    }
    return "";
  }
}

// ── JSON-RPC envelopes ───────────────────────────────────────────────────────

/** JSON-RPC id: a number, string, or null. */
export type RPCId = number | string | null;

/** RPCRequest is an inbound JSON-RPC request envelope. */
export interface RPCRequest {
  jsonrpc: "2.0";
  id?: RPCId;
  method?: string;
  params?: unknown;
}

/** RPCErrorObject is the `error` member of a JSON-RPC response. */
export interface RPCErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

/** RPCResponse is an outbound JSON-RPC response envelope. */
export interface RPCResponse {
  jsonrpc: "2.0";
  id: RPCId;
  result?: unknown;
  error?: RPCErrorObject;
}

/**
 * The params of the pre-1.0 `tasks/send`.
 *
 * @deprecated Use {@link SendMessageRequest}.
 */
export interface TasksSendParams {
  id?: string;
  sessionId?: string;
  message: { role: string; parts: Array<Record<string, unknown>>; metadata?: Record<string, unknown> };
  metadata?: Record<string, unknown>;
}

/**
 * The params of the pre-1.0 `tasks/get`.
 *
 * @deprecated Use {@link GetTaskRequest}.
 */
export interface TasksGetParams {
  id: string;
  historyLength?: number;
}

// ── Internal: wire shaping and validation ────────────────────────────────────

/** @internal */
export function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Reports whether two protocol versions match on Major.Minor; a patch number is ignored. @internal */
export function sameVersion(a: string, b: string): boolean {
  const ma = majorMinor(a);
  return ma !== "" && ma === majorMinor(b);
}

function majorMinor(v: string | undefined): string {
  const parts = (v ?? "").trim().split(".");
  if (parts.length < 2) return "";
  return `${parts[0]}.${parts[1]}`;
}

const LEGACY_STATES: Readonly<Record<string, TaskState>> = {
  submitted: TaskState.Submitted,
  working: TaskState.Working,
  "input-required": TaskState.InputRequired,
  "auth-required": TaskState.AuthRequired,
  completed: TaskState.Completed,
  failed: TaskState.Failed,
  canceled: TaskState.Canceled,
  rejected: TaskState.Rejected,
  unknown: TaskState.Unspecified,
};

/**
 * Maps a pre-1.0 state value (`"completed"`) to its 1.0 value
 * (`"TASK_STATE_COMPLETED"`), so handlers written for the earlier values keep
 * working. Other values pass through. @internal
 */
export function normalizeState(s: string): TaskState {
  return LEGACY_STATES[s] ?? (s as TaskState);
}

/** Maps a pre-1.0 role (`"user"`, `"agent"`) to its 1.0 value. @internal */
export function normalizeRole(r: string): Role {
  if (r === "user") return Role.User;
  if (r === "agent") return Role.Agent;
  return r as Role;
}

/** The 1.0 states, for validating filters. @internal */
export const KNOWN_STATES: ReadonlySet<string> = new Set<string>([
  TaskState.Submitted,
  TaskState.Working,
  TaskState.Completed,
  TaskState.Failed,
  TaskState.Canceled,
  TaskState.InputRequired,
  TaskState.Rejected,
  TaskState.AuthRequired,
]);

/** Encodes bytes as standard, padded Base64. @internal */
export function encodeBase64(bytes: Uint8Array): string {
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

/**
 * Decodes standard or URL-safe Base64, padded or not.
 *
 * @returns The bytes, or `undefined` when the input is not valid Base64. @internal
 */
export function decodeBase64(s: string): Uint8Array | undefined {
  let t = s.replace(/=+$/, "");
  if (/[-_]/.test(t)) {
    if (!/^[A-Za-z0-9_-]*$/.test(t)) return undefined;
    t = t.replace(/-/g, "+").replace(/_/g, "/");
  } else if (!/^[A-Za-z0-9+/]*$/.test(t)) {
    return undefined;
  }
  if (t.length % 4 === 1) return undefined;
  t += "=".repeat((4 - (t.length % 4)) % 4);
  try {
    const bin = atob(t);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return undefined;
  }
}

function legacyPartType(kind: PartKind): string {
  return kind === "raw" || kind === "url" ? "file" : kind;
}

/**
 * Reads a part from the wire. It must carry exactly one of text, raw, url or
 * data; the deprecated `type` is set from its kind.
 *
 * @throws {A2AError} On a malformed part. @internal
 */
export function readPart(v: unknown): Part {
  if (!isObject(v)) throw new A2AError("a2a: a part must be an object");
  const p: Part = {};
  let n = 0;
  if (v.text !== undefined) {
    if (typeof v.text !== "string") throw new A2AError("a2a: part text must be a string");
    p.text = v.text;
    n++;
  }
  if (v.raw !== undefined) {
    if (typeof v.raw !== "string" || decodeBase64(v.raw) === undefined) throw new A2AError("a2a: part raw: invalid Base64");
    p.raw = v.raw;
    n++;
  }
  if (v.url !== undefined) {
    if (typeof v.url !== "string") throw new A2AError("a2a: part url must be a string");
    p.url = v.url;
    n++;
  }
  if (v.data !== undefined) {
    p.data = v.data;
    n++;
  }
  if (n !== 1) throw new A2AError("a2a: a part must have exactly one of text, raw, url or data");
  if (v.metadata !== undefined && v.metadata !== null) {
    if (!isObject(v.metadata)) throw new A2AError("a2a: part metadata must be an object");
    p.metadata = v.metadata;
  }
  if (typeof v.filename === "string" && v.filename !== "") p.filename = v.filename;
  if (typeof v.mediaType === "string" && v.mediaType !== "") p.mediaType = v.mediaType;
  p.type = legacyPartType(partKind(p));
  return p;
}

function optString(v: Record<string, unknown>, key: string): string | undefined {
  const x = v[key];
  if (x === undefined || x === null) return undefined;
  if (typeof x !== "string") throw new A2AError(`a2a: ${key} must be a string`);
  return x;
}

function optObject(v: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  const x = v[key];
  if (x === undefined || x === null) return undefined;
  if (!isObject(x)) throw new A2AError(`a2a: ${key} must be an object`);
  return x;
}

function optStrings(v: Record<string, unknown>, key: string): string[] | undefined {
  const x = v[key];
  if (x === undefined || x === null) return undefined;
  if (!Array.isArray(x) || x.some((s) => typeof s !== "string")) throw new A2AError(`a2a: ${key} must be a list of strings`);
  return x as string[];
}

/** Reads a message from the wire, validating its parts. @internal */
export function readMessage(v: unknown): Message {
  if (!isObject(v)) throw new A2AError("a2a: a message must be an object");
  const role = optString(v, "role") ?? "";
  const parts = v.parts === undefined || v.parts === null ? [] : v.parts;
  if (!Array.isArray(parts)) throw new A2AError("a2a: message parts must be a list");
  const m: Message = { role: role as Role, parts: parts.map(readPart) };
  const messageId = optString(v, "messageId");
  if (messageId !== undefined) m.messageId = messageId;
  const contextId = optString(v, "contextId");
  if (contextId !== undefined && contextId !== "") m.contextId = contextId;
  const taskId = optString(v, "taskId");
  if (taskId !== undefined && taskId !== "") m.taskId = taskId;
  const metadata = optObject(v, "metadata");
  if (metadata !== undefined) m.metadata = metadata;
  const extensions = optStrings(v, "extensions");
  if (extensions !== undefined) m.extensions = extensions;
  const refs = optStrings(v, "referenceTaskIds");
  if (refs !== undefined) m.referenceTaskIds = refs;
  return m;
}

function readArtifact(v: unknown): Artifact {
  if (!isObject(v)) throw new A2AError("a2a: an artifact must be an object");
  const parts = v.parts ?? [];
  if (!Array.isArray(parts)) throw new A2AError("a2a: artifact parts must be a list");
  const a: Artifact = { artifactId: optString(v, "artifactId") ?? "", parts: parts.map(readPart) };
  const name = optString(v, "name");
  if (name !== undefined) a.name = name;
  const description = optString(v, "description");
  if (description !== undefined) a.description = description;
  const metadata = optObject(v, "metadata");
  if (metadata !== undefined) a.metadata = metadata;
  const extensions = optStrings(v, "extensions");
  if (extensions !== undefined) a.extensions = extensions;
  return a;
}

function readStatus(v: unknown): TaskStatus {
  if (!isObject(v)) throw new A2AError("a2a: a task status must be an object");
  const s: TaskStatus = { state: (optString(v, "state") ?? TaskState.Unspecified) as TaskState };
  if (v.message !== undefined && v.message !== null) s.message = readMessage(v.message);
  const ts = optString(v, "timestamp");
  if (ts !== undefined && ts !== "") s.timestamp = ts;
  return s;
}

/** Reads a task from the wire; `sessionId` mirrors `contextId`. @internal */
export function readTask(v: unknown): Task {
  if (!isObject(v)) throw new A2AError("a2a: a task must be an object");
  const contextId = optString(v, "contextId") ?? "";
  const t: Task = { id: optString(v, "id") ?? "", contextId, status: readStatus(v.status ?? {}) };
  if (Array.isArray(v.artifacts)) t.artifacts = v.artifacts.map(readArtifact);
  if (Array.isArray(v.history)) t.history = v.history.map(readMessage);
  const metadata = optObject(v, "metadata");
  if (metadata !== undefined) t.metadata = metadata;
  t.sessionId = contextId;
  return t;
}

/** Reads one stream event from the wire. @internal */
export function readStreamResponse(v: unknown): StreamResponse {
  if (!isObject(v)) throw new A2AError("a2a: a stream event must be an object");
  const ev: StreamResponse = {};
  if (v.task !== undefined && v.task !== null) ev.task = readTask(v.task);
  if (v.message !== undefined && v.message !== null) ev.message = readMessage(v.message);
  if (isObject(v.statusUpdate)) {
    const u = v.statusUpdate;
    ev.statusUpdate = {
      taskId: optString(u, "taskId") ?? "",
      contextId: optString(u, "contextId") ?? "",
      status: readStatus(u.status ?? {}),
      ...(isObject(u.metadata) ? { metadata: u.metadata } : {}),
    };
  }
  if (isObject(v.artifactUpdate)) {
    const u = v.artifactUpdate;
    ev.artifactUpdate = {
      taskId: optString(u, "taskId") ?? "",
      contextId: optString(u, "contextId") ?? "",
      artifact: readArtifact(u.artifact ?? {}),
      ...(u.append === true ? { append: true } : {}),
      ...(u.lastChunk === true ? { lastChunk: true } : {}),
      ...(isObject(u.metadata) ? { metadata: u.metadata } : {}),
    };
  }
  return ev;
}

/** Shapes a part for the wire: its one content field and its names; `type` is dropped. @internal */
export function wirePart(p: Part): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  switch (partKind(p)) {
    case "raw":
      out.raw = p.raw;
      break;
    case "url":
      out.url = p.url;
      break;
    case "data":
      out.data = p.data;
      break;
    default:
      out.text = p.text ?? "";
  }
  if (nonEmptyMap(p.metadata)) out.metadata = p.metadata;
  if (p.filename) out.filename = p.filename;
  if (p.mediaType) out.mediaType = p.mediaType;
  return out;
}

function nonEmpty<T>(xs: T[] | undefined): xs is T[] {
  return xs !== undefined && xs !== null && xs.length > 0;
}

function nonEmptyMap(m: Record<string, unknown> | undefined): m is Record<string, unknown> {
  return isObject(m) && Object.keys(m).length > 0;
}

/** Shapes a message for the wire. @internal */
export function wireMessage(m: Message): Record<string, unknown> {
  const out: Record<string, unknown> = { messageId: m.messageId ?? "" };
  if (m.contextId) out.contextId = m.contextId;
  if (m.taskId) out.taskId = m.taskId;
  out.role = normalizeRole(m.role);
  out.parts = (m.parts ?? []).map(wirePart);
  if (nonEmptyMap(m.metadata)) out.metadata = m.metadata;
  if (nonEmpty(m.extensions)) out.extensions = m.extensions;
  if (nonEmpty(m.referenceTaskIds)) out.referenceTaskIds = m.referenceTaskIds;
  return out;
}

/** Shapes a task status for the wire. @internal */
export function wireStatus(s: TaskStatus): Record<string, unknown> {
  const out: Record<string, unknown> = { state: normalizeState(s.state) };
  if (s.message !== undefined && s.message !== null) out.message = wireMessage(s.message);
  if (s.timestamp) out.timestamp = s.timestamp;
  return out;
}

/** Shapes an artifact for the wire. @internal */
export function wireArtifact(a: Artifact): Record<string, unknown> {
  const out: Record<string, unknown> = { artifactId: a.artifactId ?? "" };
  if (a.name) out.name = a.name;
  if (a.description) out.description = a.description;
  out.parts = (a.parts ?? []).map(wirePart);
  if (nonEmptyMap(a.metadata)) out.metadata = a.metadata;
  if (nonEmpty(a.extensions)) out.extensions = a.extensions;
  return out;
}

/** Shapes a task for the wire; the deprecated `sessionId` is dropped. @internal */
export function wireTask(t: Task): Record<string, unknown> {
  const out: Record<string, unknown> = { id: t.id };
  if (t.contextId) out.contextId = t.contextId;
  out.status = wireStatus(t.status);
  if (nonEmpty(t.artifacts)) out.artifacts = t.artifacts.map(wireArtifact);
  if (nonEmpty(t.history)) out.history = t.history.map(wireMessage);
  if (nonEmptyMap(t.metadata)) out.metadata = t.metadata;
  return out;
}

/** Shapes a stream event for the wire. @internal */
export function wireStreamResponse(ev: StreamResponse): Record<string, unknown> {
  if (ev.task !== undefined) return { task: wireTask(ev.task) };
  if (ev.message !== undefined) return { message: wireMessage(ev.message) };
  if (ev.statusUpdate !== undefined) {
    const u = ev.statusUpdate;
    return {
      statusUpdate: {
        taskId: u.taskId,
        contextId: u.contextId,
        status: wireStatus(u.status),
        ...(nonEmptyMap(u.metadata) ? { metadata: u.metadata } : {}),
      },
    };
  }
  if (ev.artifactUpdate !== undefined) {
    const u = ev.artifactUpdate;
    return {
      artifactUpdate: {
        taskId: u.taskId,
        contextId: u.contextId,
        artifact: wireArtifact(u.artifact),
        ...(u.append ? { append: true } : {}),
        ...(u.lastChunk ? { lastChunk: true } : {}),
        ...(nonEmptyMap(u.metadata) ? { metadata: u.metadata } : {}),
      },
    };
  }
  return {};
}

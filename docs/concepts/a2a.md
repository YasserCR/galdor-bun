# A2A

`@galdor/a2a` implements the Agent2Agent (A2A) protocol, version **1.0**: how independently built agents discover each other and hand work to one another over HTTP. The package has both sides: a **Server** that exposes a galdor agent to any A2A client, and a **Client** that calls any A2A agent. It speaks the JSON-RPC binding, and runs on Bun and on Node.

```bash
bun add @galdor/a2a
```

The model is task-centric. A client sends a message; the agent answers with a task that tracks the work, and the client reads the result from the task's artifacts. The client can wait for the task to finish, poll it, or stream its updates. An agent describes itself in an **Agent Card** served at `/.well-known/agent-card.json`.

What's in scope: the Agent Card, `SendMessage`, `SendStreamingMessage`, `GetTask`, `ListTasks`, `CancelTask`, `SubscribeToTask` and `GetExtendedAgentCard` on both sides, plus text, file, URL and data parts. The client also calls the push-notification methods. The server does not send push notifications: it answers those methods with `ERR_PUSH_NOTIFICATION_NOT_SUPPORTED`.

## Core types

```ts
interface Task {
  id: string;
  contextId: string;            // groups the tasks and messages of one conversation
  status: TaskStatus;           // state, an optional agent message, timestamp
  artifacts?: Artifact[];       // the task's outputs
  history?: Message[];
  metadata?: Record<string, unknown>;
}

interface Message {
  messageId?: string;           // filled by the client and the server when unset
  contextId?: string;
  taskId?: string;
  role: Role;                   // Role.User, Role.Agent
  parts: Part[];
  metadata?: Record<string, unknown>;
  extensions?: string[];
  referenceTaskIds?: string[];
}

interface Artifact {
  artifactId?: string;          // assigned by the server when unset
  name?: string;
  description?: string;
  parts: Part[];
  metadata?: Record<string, unknown>;
}

// A part holds exactly one of text, raw, url or data.
interface Part {
  text?: string;
  raw?: string;                 // file bytes, Base64
  url?: string;
  data?: unknown;               // any JSON value
  metadata?: Record<string, unknown>;
  filename?: string;
  mediaType?: string;
}

interface Handler {
  handle(task: Task, signal?: AbortSignal, ctx?: RunContext): Promise<void>;
}
```

Constructors: `textPart(s)`, `filePart(name, mediaType, bytes)`, `urlPart(url, name, mediaType)`, `dataPart(v)`, `userText(s)`, `agentText(s)`. `partKind(p)` reports which content a part holds: `"text"`, `"raw"`, `"url"` or `"data"`; `partBytes(p)` decodes a raw part. `messageText(m)` and `artifactText(a)` join the text parts.

Task states, in `TaskState`:

| State | Value | Meaning |
|---|---|---|
| `TaskState.Submitted` | `TASK_STATE_SUBMITTED` | Created, not started. |
| `TaskState.Working` | `TASK_STATE_WORKING` | The handler is running. |
| `TaskState.InputRequired` | `TASK_STATE_INPUT_REQUIRED` | The agent waits for the client's next message. |
| `TaskState.AuthRequired` | `TASK_STATE_AUTH_REQUIRED` | The agent waits for the client to authenticate. |
| `TaskState.Completed` | `TASK_STATE_COMPLETED` | Finished. |
| `TaskState.Failed` | `TASK_STATE_FAILED` | Finished with an error. |
| `TaskState.Canceled` | `TASK_STATE_CANCELED` | Canceled by a client. |
| `TaskState.Rejected` | `TASK_STATE_REJECTED` | The agent declined the task. |

`isTerminalState(s)` reports the last four. A task in a terminal state accepts no more messages. `isInterruptedState(s)` reports input required and auth required.

## Exposing a galdor agent

```ts
import { addArtifact, listen, messageText, newServer, setStatus, TaskState, textPart, type AgentCard } from "@galdor/a2a";

const card: AgentCard = {
  name: "galdor-helper",
  description: "Answers questions about the product catalog.",
  version: "1.0.0",
  supportedInterfaces: [{ url: "https://agents.example.com/a2a", protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
  capabilities: { streaming: true },
  skills: [{ id: "qa", name: "Q&A", description: "Answers catalog questions", tags: ["catalog"] }],
};

const server = newServer(card, async (task, signal, ctx) => {
  const question = messageText(task.history!.at(-1)!);
  const answer = await askAgent(question, ctx); // ctx carries the signal and, when traced, the span
  addArtifact(task, { name: "answer", parts: [textPart(answer)] });
  setStatus(task, TaskState.Completed);
});

Bun.serve({ port: 8080, fetch: server.fetch });
// or, on Bun or Node:
const listener = await listen(server, { port: 8080, hostname: "0.0.0.0" });
```

`server.fetch` is a fetch handler: hand it to `Bun.serve`, or to any framework that takes one. `listen` serves it with `Bun.serve` under Bun and `node:http` under Node, streaming event streams as they are written; `listener.close()` closes the server and stops listening.

Routes:

```
GET  /.well-known/agent-card.json   the Agent Card
POST <any other path>               JSON-RPC
```

`newServer` publishes the card with these defaults filled in, and `server.card` returns it:

- a JSON-RPC interface derived from the deprecated `url` when `supportedInterfaces` is empty;
- `text/plain` input and output modes when none are given;
- `""` and `[]` for the required fields left unset, such as a skill's `tags`;
- `pushNotifications` removed.

The card is served with `Cache-Control: public, max-age=300` and an `ETag`, and a matching `If-None-Match` gets 304.

Without a handler, `newServer(card)` completes every task.

### The handler

The client's message is appended to `task.history` and the state becomes working before the handler runs. Then:

- `setStatus`, `addArtifact` and `appendArtifact` change the task and send each change to the clients streaming it.
- Assigning `task.status` or `task.artifacts` directly also works; those changes are sent when the handler returns.
- Returning without a terminal or interrupted state completes the task.
- Throwing fails the task, with the error's message as the status message.
- The signal aborts when a client cancels the task or the server closes. A handler started by a blocking `SendMessage` is also aborted when its client disconnects.

The handler runs on a copy of the task. `GetTask` and `ListTasks` keep answering while it runs, and they see each change made through the functions above.

The third argument is a `RunContext` from `@galdor/core`: its `signal` is the handler's signal, and on a traced server its `values` carry the server span under `OTEL_CONTEXT_KEY`. Pass it to the agent, provider or tool calls the handler makes.

A turn that ends in `TaskState.InputRequired` pauses the task. The client continues it with a new message that carries the task's id, and the same handler runs again with the whole history:

```ts
if (needsConfirmation(last)) {
  setStatus(task, TaskState.InputRequired, agentText("Confirm the transfer (yes/no)."));
  return;
}
```

### Streaming and cancellation

With `capabilities.streaming` set, `SendStreamingMessage` and `SubscribeToTask` answer with Server-Sent Events. The first event is the task. Status and artifact updates follow, in the order they happened.

A `SendStreamingMessage` stream ends when the turn ends. A `SubscribeToTask` stream stays open until the task reaches a terminal state. A client that disconnects does not stop the task. Without `streaming`, both methods answer `ERR_UNSUPPORTED_OPERATION`.

`CancelTask` moves the task to canceled and aborts the handler's signal. A task already in a terminal state answers `ERR_TASK_NOT_CANCELABLE`.

`await server.close()` aborts every running handler, ends open streams and waits for the handlers to return. After `close`, requests that would start work fail with `ERR_INTERNAL_ERROR`.

### Extended card and extensions

Set `capabilities.extendedAgentCard` and `server.extendedCard` to serve `GetExtendedAgentCard`. The server returns that card to any caller, so authenticate the request in front of the server.

An extension marked `required` in `capabilities.extensions` must be declared by the client in the `A2A-Extensions` header. A request without it gets `ERR_EXTENSION_SUPPORT_REQUIRED`.

## Calling an A2A agent

```ts
import { artifactText, Client, userText } from "@galdor/a2a";

const card = await new Client("https://agents.example.com").fetchAgentCard();
const client = Client.fromCard(card); // the card's JSON-RPC interface and tenant

const task = await client.sendTask(userText("What does the Pro plan include?"));
for (const a of task.artifacts ?? []) console.log(artifactText(a));
```

`new Client(url)` takes the JSON-RPC endpoint itself; `fetchAgentCard` reads the card from that URL plus `/.well-known/agent-card.json`, or from `client.agentCardURL` when set. `Client.fromCard` throws when the card declares no JSON-RPC interface for A2A 1.0. Every request carries `A2A-Version: 1.0`.

`sendTask` waits until the task finishes or needs input, and returns it. Its options:

| Option | Effect |
|---|---|
| `taskId` | Continue an existing task, for instance one waiting for input. |
| `contextId` | Start the task in an existing conversation. |
| `metadata` | Attach metadata to the request. |
| `returnImmediately` | Return the task as soon as it starts. |
| `signal`, `ctx` | Abort the call; trace it under the caller's span. |

The other client methods:

| Method | Returns |
|---|---|
| `sendMessage(req, opts?)` | `{ task }`, or `{ message }` for agents that answer without a task. |
| `sendStreamingMessage(req, opts?)` | An async iterable of `StreamResponse`; each event holds one of `task`, `message`, `statusUpdate`, `artifactUpdate`. |
| `subscribeToTask(id, opts?)` | The same, for a task already running. |
| `getTask(id, n?, opts?)` | The task with its last `n` messages; `0` for the agent's default, negative for none. |
| `listTasks(req?, opts?)` | A page of tasks, newest first; filter by `contextId`, `status` and `statusTimestampAfter`; pass `nextPageToken` back as `pageToken` until it is empty. |
| `cancelTask(id, opts?)` | The canceled task. |
| `getExtendedAgentCard(opts?)` | The card for authenticated clients. |
| `createTaskPushNotificationConfig` and the other push methods | Webhook configuration, on agents that send push notifications. |

`opts` is `{ signal?, ctx? }`: an `AbortSignal`, and the caller's `RunContext`, whose signal is honored too and whose span parents the call's span.

Streaming:

```ts
for await (const ev of client.sendStreamingMessage({ message: userText("Write the report") })) {
  if (ev.artifactUpdate) process.stdout.write(artifactText(ev.artifactUpdate.artifact));
}
```

Breaking out of the loop closes the stream without canceling the task. An error, including one the agent answers before the stream starts, is thrown from the loop.

Client options, the second argument of `new Client` and `Client.fromCard`:

| Option | Effect |
|---|---|
| `fetch` | Replace the global `fetch`, for authentication, a proxy or retries. |
| `timeoutMs` | The per-request deadline, 60000 by default. It covers a stream for as long as it lasts, so give streaming clients `0` and bound each call with its signal. |
| `tenant` | The tenant sent in every request. |
| `extensions` | Extension URIs for the `A2A-Extensions` header. |
| `tracer` | Trace each call in a client span named after its method, and send its trace context in the W3C `traceparent` header. See [Tracing across agents](#tracing-across-agents). |

## Tracing across agents

A client with a `tracer` and a server with `tracer` set put both sides of a call in one trace. The client sends the trace context of the call's span in the `traceparent` header; the server continues it in a server span, and the handler's `ctx` carries that span, so the spans the agent starts are its children:

```ts
import { setupTracing } from "@galdor/core/observability";

// Caller's process
const client = new Client(url, { tracer: setupTracing("./caller.db").tracer });
await client.sendTask(userText("weather in Lima?"), { ctx }); // ctx: the caller's RunContext

// Remote agent's process
const server = newServer(card, handler);
server.tracer = setupTracing("./agent.db").tracer;
```

Any OpenTelemetry tracer works. Both spans are named after the JSON-RPC method (`SendMessage`, `SendStreamingMessage`, ...) and carry `rpc.system`, `rpc.method`, `server.address` and `server.port`. The client span's parent is the span the call's `ctx` carries under `OTEL_CONTEXT_KEY`, or the tracer's active context. A streaming call's client span lasts until the stream ends. A failed call marks the client span as an error.

Propagation reads and writes the W3C Trace Context format directly, so it needs no global OpenTelemetry propagator. Without a client `tracer` the client sends no trace headers, and without a server `tracer` the server ignores them. A caller can name any trace in `traceparent`, so set `tracer` where you are fine with callers placing your spans in their traces.

## Errors

An agent's JSON-RPC error is thrown as an `RPCError`, with `code` and the raw `data`. `reason` is the `google.rpc.ErrorInfo` reason:

```ts
try {
  await client.getTask(id);
} catch (e) {
  if (e instanceof RPCError && e.code === ERR_TASK_NOT_FOUND) {
    // e.reason === "TASK_NOT_FOUND"
  }
}
```

Transport failures, oversized replies, refused redirects and malformed replies throw `A2AError`, the base class of `RPCError`.

| Code | Constant | When |
|---|---|---|
| -32001 | `ERR_TASK_NOT_FOUND` | Unknown task id. |
| -32002 | `ERR_TASK_NOT_CANCELABLE` | Cancel of a task in a terminal state. |
| -32003 | `ERR_PUSH_NOTIFICATION_NOT_SUPPORTED` | Push-notification methods on this server. |
| -32004 | `ERR_UNSUPPORTED_OPERATION` | A message to a task in a terminal state; streaming or the extended card when the card does not declare them. |
| -32005 | `ERR_CONTENT_TYPE_NOT_SUPPORTED` | A media type the agent does not accept. |
| -32006 | `ERR_INVALID_AGENT_RESPONSE` | An agent's reply that breaks the protocol. |
| -32007 | `ERR_EXTENDED_AGENT_CARD_NOT_CONFIGURED` | `extendedAgentCard` declared, `server.extendedCard` unset. |
| -32008 | `ERR_EXTENSION_SUPPORT_REQUIRED` | A required extension missing from `A2A-Extensions`. |
| -32009 | `ERR_VERSION_NOT_SUPPORTED` | `A2A-Version` other than 1.0. |
| -32602 | `ERR_INVALID_PARAMS` | A malformed request. The detail is a `google.rpc.BadRequest` naming the field. |

The server checks `A2A-Version` on every 1.0 method, in the header or the `A2A-Version` query parameter. A missing version means 0.3, which this server answers with -32009.

## Clients of the earlier protocol

The server also answers `tasks/send` and `tasks/get` in the earlier wire format, and serves the card at `/.well-known/agent.json` with its `url` field. Clients built on `@galdor/a2a` 0.7 or earlier keep working against an upgraded server. The client speaks only 1.0, so upgrade servers before clients.

The earlier names still compile:

| Earlier name | Use instead |
|---|---|
| `TaskMessage` | `Message` |
| `Task.sessionId` | `contextId` |
| `sessionId` in `sendTask` options | `contextId` |
| `Part.type` | `partKind(p)` |
| `AgentCard.url` | `supportedInterfaces` |
| `ERR_INVALID_TASK_STATE` | `ERR_UNSUPPORTED_OPERATION`, `ERR_TASK_NOT_CANCELABLE` |
| `METHOD_TASKS_SEND`, `METHOD_TASKS_GET` | `METHOD_SEND_MESSAGE`, `METHOD_GET_TASK` |
| `TasksSendParams`, `TasksGetParams` | `SendMessageRequest`, `GetTaskRequest` |

What changed for code on the earlier API:

- States and roles hold the 1.0 values, such as `"TASK_STATE_COMPLETED"` and `"ROLE_USER"`. Compare against `TaskState` and `Role`; string literals such as `"completed"` no longer type-check. A handler that still sets an earlier value at runtime has it mapped to the 1.0 one.
- `AGENT_CARD_PATH` is `/.well-known/agent-card.json`, and `PROTOCOL_VERSION` is `"1.0"`.
- The `taskId` option only continues an existing task. An unknown id is answered with `ERR_TASK_NOT_FOUND`; the agent assigns the ids of new tasks.
- Continuing a task with a different context id is refused with `ERR_INVALID_PARAMS`.
- `-32002` now means `ERR_TASK_NOT_CANCELABLE`; a message to a finished task is answered with `ERR_UNSUPPORTED_OPERATION`.
- Parts carry their content in `text`, `raw`, `url` or `data`, without a `type` on the wire.

## Gotchas

- Tasks live in memory: a single process holds them, and they are lost on restart. At 4096 tasks (`server.maxTasks`) the oldest finished task is evicted. When every task is still active, new tasks are refused.
- Request bodies are capped at 4 MiB. The client refuses replies, cards and stream events over 4 MiB, and redirects to another host.
- The JSON-RPC binding answers HTTP 200 even for errors; the error lives in the envelope.
- Put results in artifacts. Messages are for the conversation: questions, progress, clarifications.
- `ListTasks` and `GetTask` return every task to every caller. Put authorization in front of the server when tasks belong to different users.
- The default client deadline of 60 seconds also ends streams. Use `timeoutMs: 0` and a signal for long tasks.

## See also

- [Agent](agent.md), [Council](council.md): in-process multi-agent.
- [Observability](observability.md): tracers, the span store and `OTEL_CONTEXT_KEY`.
- [Provider](provider.md): what a handler typically calls.

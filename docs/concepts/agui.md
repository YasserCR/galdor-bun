# AG-UI

`@galdor/agui` serves a galdor agent over [AG-UI](https://docs.ag-ui.com) 1.0, the protocol agent front ends such as CopilotKit use to talk to an agent backend. The client posts a `RunAgentInput` with the conversation; the handler runs the agent and streams the run back as server-sent events: text as it is generated, tool calls and their results, and how the run ended.

```bash
bun add @galdor/agui   # or: npm install @galdor/agui
```

## The shape

```ts
interface Config {
  agent: AgentConfig;      // the agent each run uses (from @galdor/core/agent)
  system?: string[];       // system prompts placed before the client's conversation
  exposeErrors?: boolean;  // send error text to the client in RUN_ERROR
  logger?: Logger;         // receives failed runs
}

function newHandler(cfg: Config): Handler;   // throws on an invalid agent config
class Handler {
  fetch: (req: Request) => Promise<Response>;
}

function nodeListener(fetch): (req: IncomingMessage, res: ServerResponse) => void;
function inputFromContext(ctx: RunContext | undefined): RunAgentInput | undefined;

const PROTOCOL_VERSION = "1.0";
const INTERRUPT_REASON_APPROVAL = "tool_approval";
```

## Things you do with it

### 1. Serve an agent

```ts
import { newHandler } from "@galdor/agui";
import { newAnthropic } from "@galdor/provider-anthropic";

const h = newHandler({
  agent: { provider: newAnthropic({ apiKey: process.env.ANTHROPIC_API_KEY! }), model: "claude-sonnet-4-5", tools },
  system: ["You help users plan trips."],
});

Bun.serve({ port: 8080, idleTimeout: 0, fetch: h.fetch });
```

Under Node, mount it on `node:http` with `nodeListener`:

```ts
import { createServer } from "node:http";
import { newHandler, nodeListener } from "@galdor/agui";

createServer(nodeListener(h.fetch)).listen(8080);
```

`h.fetch` is a plain fetch handler, so it also mounts in any framework that takes one; it answers every path, so route to it yourself.

Each POST is one run. The handler accepts only `POST` with a JSON body. It answers `400` for a malformed input, before the stream opens. Once the stream is open, a failure is reported in the stream as `RUN_ERROR`.

When the provider supports streaming, text and tool-call arguments go out as they are generated. Otherwise each reply goes out whole when the model call finishes, preceded by its reasoning when the provider returns any. `RUN_FINISHED` carries the run's token usage.

### 2. Frontend tools

Tools the client sends in `RunAgentInput.tools` are offered to the model next to the agent's own tools. When the model calls one, the handler streams the call, runs any of the model's other calls that are server tools, and finishes the run with `outcome.pendingToolCallIds`. The client runs the tool and starts the next run with the full history, including a `tool` message carrying the result.

The agent's own tools run on the server. Each result is streamed as `TOOL_CALL_RESULT`.

### 3. Approvals as interrupts

With `needsApproval` set on the agent and no `approve`, a run that reaches a call needing approval finishes with an `interrupt` outcome. It carries one interrupt per waiting call, with `reason` `"tool_approval"`, the call's ID as both `id` and `toolCallId`, and a response schema of `{"approved": boolean, "reason": string}`.

```ts
const h = newHandler({
  agent: { provider, model: "claude-sonnet-4-5", tools, needsApproval: (call) => call.name === "refund" },
});
```

The client answers in the next run's `resume` field and sends the history up to the assistant message with the calls:

```json
"resume": [{"interruptId": "call_1", "status": "resolved", "payload": {"approved": true}}]
```

`resolved` approves the call unless the payload says `"approved": false`. `cancelled` denies it. The approved calls then run without another model call. A resume that answers only some of the calls ends with a new interrupt for the rest.

### 4. Read client state from a tool

Tools receive the run's context. `inputFromContext` returns the run input, so a tool can read the client's `state` or `forwardedProps`:

```ts
const lookup = defineTool({
  name: "lookup",
  input: z.object({ query: z.string() }),
  handler: async ({ query }, ctx) => {
    const run = inputFromContext(ctx);
    const state = run?.state as AppState | undefined;
    // ...
  },
});
```

## Message mapping

| AG-UI role | Becomes |
|---|---|
| `system`, `developer` | a system message |
| `user` | a user message; text and image parts (data or URL) |
| `assistant` | an assistant message with its text and tool calls |
| `tool` | a tool result; an `error` field is prefixed with `error:` |
| `activity`, `reasoning` | dropped |

Entries in `context` become one system message that lists each description and value.

## Gotchas

- **No server-side history.** The client sends the whole conversation on every run, as the protocol intends. Keep the state the client needs on the client, or look it up by `threadId` in your own store.
- **Errors are hidden by default.** `RUN_ERROR` carries a generic message unless `exposeErrors` is set. The full error goes to `logger`.
- **Turn off `Bun.serve`'s idle timeout.** Bun closes a connection that sends nothing for 10 seconds by default, which cuts a run short while a slow tool or model call is working. Pass `idleTimeout: 0`, or a value longer than your slowest step.
- **A client that disconnects stops the run.** The run's abort signal fires, which cancels the model call and reaches tools through `ctx.signal`.
- **Audio, video and document parts are rejected** with `400`. Only text and image parts are supported in messages.
- **Output guards run after streaming.** Text has already reached the client when a guard blocks the reply; the run then ends with `RUN_ERROR`.
- **Events are SSE only.** The optional protobuf encoding is not offered; clients that ask for it get SSE, which the protocol allows.
- **Mount your own authentication.** The protocol leaves it to the transport; check the request before passing it to `h.fetch`.

## See also

- [Agent](agent.md) — `clientTools`, `needsApproval` and `onStream`, which the handler builds on.
- [Human in the loop](../patterns/human-in-the-loop.md) — approvals outside AG-UI.
- [Streaming](../patterns/streaming.md) — streaming a run to a browser without a protocol.

# Temporal agent

`@galdor/temporalagent` runs a galdor agent as a [Temporal](https://temporal.io) workflow, so a long run survives crashes, deploys and restarts. It is a separate package, so the core does not depend on the Temporal SDK.

The workflow holds the ReAct loop and the conversation. Each model call and each tool call is an activity that runs on a worker, where the provider, its credentials and the tools live. Only the conversation travels through workflow history.

```bash
bun add @galdor/temporalagent @temporalio/worker @temporalio/client   # or: npm install ...
```

**Runtime support.** Supported on **Node ≥ 22.5**. **Experimental on Bun ≥ 1.4**: Bun support in the Temporal TypeScript SDK is experimental, and its worker refuses to start on Bun older than 1.4.0, so Bun 1.3 is not supported. On Bun the SDK prints `v8.promiseHooks.createHook is not available; stack trace collection will be disabled.` when it creates a workflow sandbox; runs are not affected, but the SDK collects no workflow stack traces.

## The shape

```ts
// @galdor/temporalagent — worker and client side
interface ActivitiesConfig {
  provider: Provider;            // required
  tools?: Registry;
  compact?: Compactor;
  outputGuards?: OutputGuard[];
  heartbeatIntervalMs?: number;  // default 5000
}
function newActivities(cfg: ActivitiesConfig): Activities;   // throws without a provider
function workerOptions(acts: Activities, opts?: { workflowsPath?: string }): { workflowsPath: string; activities: Activities };
const workflowsPath: string;     // the module exporting the workflow with default options

interface Input {
  model: string;
  messages: Message[];
  maxIterations?: number;        // default 10
  tokenBudget?: number;
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  stopSequences?: string[];
  forceToolUse?: boolean;
  providerTools?: ProviderTool[]; // web search, fetch, code the provider runs
  approvalTools?: string[];      // tools whose calls wait for a decision
  compact?: boolean;             // run the compaction activity before each model call
}

interface Result {
  finalText: string;
  messages: Message[];
  usage: Usage;
  iterations: number;
  stoppedAtIterationCap: boolean;
  stoppedAtBudget: boolean;
}

interface Snapshot {
  messages: Message[];
  usage: Usage;
  iterations: number;
  awaitingApproval: ToolCall[];
}

const WorkflowName = "galdor.Agent";
const ApproveUpdate = "galdor.approve";   // args: callId, Approval
const StateQuery = "galdor.state";        // returns Snapshot
const ErrTypeModel = "galdor.ModelError";
const ErrTypeBlocked = "galdor.Blocked";

// @galdor/temporalagent/workflow — runs inside the workflow sandbox
interface WorkflowOptions {
  modelActivity?: ActivityOptions;  // default 2 minutes per attempt, 30-second heartbeat timeout
  toolActivity?: ActivityOptions;   // default 1 minute per attempt
  sequentialTools?: boolean;
}
function defineAgentWorkflow(opts?: WorkflowOptions): (input: Input) => Promise<Result>;
const agentWorkflow;              // exported as "galdor.Agent"
const stateQuery;                 // defineQuery<Snapshot>("galdor.state")
const approveUpdate;              // defineUpdate<void, [callId, Approval]>("galdor.approve")
```

## Things you do with it

### 1. Run a worker

```ts
import { newActivities, workerOptions } from "@galdor/temporalagent";
import { newAnthropic } from "@galdor/provider-anthropic";
import { NativeConnection, Worker } from "@temporalio/worker";

const connection = await NativeConnection.connect({ address: "localhost:7233" });
const acts = newActivities({ provider: newAnthropic({ apiKey: process.env.ANTHROPIC_API_KEY! }), tools });

const worker = await Worker.create({ connection, taskQueue: "agents", ...workerOptions(acts) });
await worker.run();
```

`workerOptions` registers the workflow under `galdor.Agent` and the activities under `galdor.Generate`, `galdor.RunTool` and `galdor.Compact`.

### 2. Start a run

```ts
import { WorkflowName, type Input, type Result } from "@galdor/temporalagent";
import { userMessage } from "@galdor/core/schema";
import { Client, Connection } from "@temporalio/client";

const client = new Client({ connection: await Connection.connect() });
const input: Input = { model: "claude-sonnet-5-5", messages: [userMessage("Reconcile last month's invoices.")] };

const res: Result = await client.workflow.execute(WorkflowName, { taskQueue: "agents", workflowId: "reconcile-2026-11", args: [input] });
```

### 3. Approve tool calls

Name the tools in `Input.approvalTools`. A turn that calls one of them waits until each such call has a decision. Read the waiting calls with the `galdor.state` query and answer each with the `galdor.approve` update:

```ts
import { approveUpdate, stateQuery } from "@galdor/temporalagent/workflow";

const handle = client.workflow.getHandle(workflowId);
const snap = await handle.query(stateQuery);
for (const call of snap.awaitingApproval) {
  await handle.executeUpdate(approveUpdate, { args: [call.id, { approved: true }] });
}
```

The update is rejected, with `WorkflowUpdateFailedError`, for a call ID that is not waiting, including one already decided. A denied call does not run; the model receives a tool result saying so, with the reason when you give one (`{ approved: false, reason: "duplicate" }`).

### 4. Change activity options

The workflow runs inside Temporal's sandbox, so its options are set in a workflows module of your own. Export your instance under the workflow name and point the worker at that module:

```ts
// agent-workflow.ts
import { defineAgentWorkflow } from "@galdor/temporalagent/workflow";

const agent = defineAgentWorkflow({
  modelActivity: { startToCloseTimeout: "5 minutes", heartbeatTimeout: "1 minute" },
  sequentialTools: true,
});
export { agent as "galdor.Agent" };
```

```ts
const worker = await Worker.create({
  connection,
  taskQueue: "agents",
  ...workerOptions(acts, { workflowsPath: new URL("./agent-workflow.ts", import.meta.url).pathname }),
});
```

To bundle the agent with your other workflows, add `export * from "@galdor/temporalagent/workflow";` to your workflows module.

Fields you leave out of `modelActivity` keep their defaults: a 2-minute `startToCloseTimeout` (unless you set `scheduleToCloseTimeout`), a 30-second `heartbeatTimeout`, and a retry policy that does not retry `galdor.ModelError` and `galdor.Blocked`. A `retry` you set replaces that policy; the activities still mark those failures non-retryable themselves.

### 5. Long runs

Every model call carries the whole conversation, and Temporal caps a payload at 2 MB by default. For long runs, set `ActivitiesConfig.compact` and `Input.compact` so the conversation is shortened before each model call, or configure a payload codec with external storage on the client and worker.

`providerTools` declares tools the provider runs on its own servers, such as web search, on every model call. When the provider pauses a long turn (`StopReason.PauseTurn`), the workflow sends the conversation back so the model continues; each continuation counts toward `maxIterations`. See [Provider tools](provider-tools.md).

When the server suggests it, the workflow continues as new after a tool turn, carrying the conversation, usage, iteration count and decisions, so its history stays short. `handle.result()` follows the new runs.

## Retries and errors

Model calls are retried by the model activity's retry policy. Failures a retry cannot fix are non-retryable application failures:

| Error type | Cause |
|---|---|
| `galdor.ModelError` (`ErrTypeModel`) | bad credentials, an invalid request, a full context window, an unsupported feature |
| `galdor.Blocked` (`ErrTypeBlocked`) | an output guard blocked the reply |
| `galdor.InvalidInput` (`ErrTypeInvalidInput`) | the run was started without `Input.model` |

Rate limits, server errors and network failures stay retryable. A failed run surfaces as `WorkflowFailedError`; for a model failure its `cause` is an `ActivityFailure` whose `cause` is the `ApplicationFailure` with the type above. A tool's own error is not an activity failure: it becomes the tool result, as in the in-process agent, so the model can react.

Model calls heartbeat every `heartbeatIntervalMs` while they wait for the provider, so a worker that dies mid-call is noticed after the heartbeat timeout rather than the whole `startToCloseTimeout`. The provider call receives the activity's cancellation signal.

## Gotchas

- **Don't wrap the provider with `withRetry`.** With Temporal retrying too, a failing call is attempted many times. galdor providers do not retry unless you wrap them.
- **Input guards do not run in the workflow.** Run them on the user's message before you start it. Output guards run in the model activity.
- **Inline image bytes don't survive the default converter.** Temporal's default payload converter is JSON, and a `Uint8Array` nested in a message does not round-trip through it. Send images by URL, or install a payload converter that encodes bytes, on the client and the worker.
- **Use the same converter everywhere.** The client, the workers and any replayer must share the data converter and codec settings.
- **Changing the loop is a workflow change.** Upgrading `@galdor/temporalagent` can change the workflow's commands; deploy with Temporal worker versioning so running workflows finish on the old code.
- **Bun is experimental.** Bun ≥ 1.4 works for the scenarios this package is tested with; for production workers, prefer Node.

## See also

- [Agent](agent.md) — the in-process loop with the same semantics.
- [Compact](compact.md) — keeping payloads small.
- [Human in the loop](../patterns/human-in-the-loop.md) — approvals without Temporal.

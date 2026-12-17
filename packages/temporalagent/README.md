# @galdor/temporalagent

Run a [galdor](https://github.com/YasserCR/galdor-bun) agent as a
[Temporal](https://temporal.io) workflow, so a long run survives crashes,
deploys and restarts.

The workflow holds the ReAct loop and the conversation. Each model call and
each tool call is an activity that runs on a worker, where the provider, its
credentials and the tools live. Tool approvals arrive as a workflow update, a
query exposes the run's state, model calls heartbeat, and the run continues as
new when the server suggests it.

**Runtime support:** supported on **Node ≥ 22.5**. On **Bun ≥ 1.4** it is
**experimental**, because Bun support in the Temporal TypeScript SDK is
experimental. Bun 1.3 is not supported: the SDK's worker refuses to start on
Bun older than 1.4.0.

**[Documentation](https://github.com/YasserCR/galdor-bun/blob/main/docs/concepts/temporal.md)** · [Quickstart](https://github.com/YasserCR/galdor-bun/blob/main/docs/quickstart.md)

## Install

```bash
bun add @galdor/temporalagent @temporalio/worker @temporalio/client   # or: npm install ...
```

## Run a worker

```ts
import { newActivities, workerOptions } from "@galdor/temporalagent";
import { newAnthropic } from "@galdor/provider-anthropic";
import { NativeConnection, Worker } from "@temporalio/worker";

const connection = await NativeConnection.connect({ address: "localhost:7233" });
const acts = newActivities({ provider: newAnthropic({ apiKey: process.env.ANTHROPIC_API_KEY! }), tools });
const worker = await Worker.create({ connection, taskQueue: "agents", ...workerOptions(acts) });
await worker.run();
```

## Start a run and approve a tool call

```ts
import { WorkflowName, type Input, type Result } from "@galdor/temporalagent";
import { approveUpdate, stateQuery } from "@galdor/temporalagent/workflow";
import { userMessage } from "@galdor/core/schema";
import { Client, Connection } from "@temporalio/client";

const client = new Client({ connection: await Connection.connect() });
const input: Input = {
  model: "claude-sonnet-5-5",
  messages: [userMessage("Refund order A-1001")],
  approvalTools: ["issue_refund"],
};
const handle = await client.workflow.start(WorkflowName, { taskQueue: "agents", workflowId: "refund-a-1001", args: [input] });

const snap = await handle.query(stateQuery);
for (const call of snap.awaitingApproval) {
  await handle.executeUpdate(approveUpdate, { args: [call.id, { approved: true }] });
}
const res: Result = await handle.result();
```

## License

Apache-2.0

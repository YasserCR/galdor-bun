/**
 * Run a galdor agent as a Temporal workflow, so a long run survives crashes,
 * deploys and restarts.
 *
 * The workflow holds the ReAct loop and the conversation. Each model call and
 * each tool call is an activity that runs on a worker, where the provider, its
 * credentials and the tools live:
 *
 * ```ts
 * const acts = newActivities({ provider: newAnthropic({ apiKey }), tools: registry });
 * const worker = await Worker.create({ connection, taskQueue: "agents", ...workerOptions(acts) });
 * await worker.run();
 * ```
 *
 * Start a run from any client:
 *
 * ```ts
 * const handle = await client.workflow.start(WorkflowName, {
 *   taskQueue: "agents",
 *   workflowId: "reconcile-2026-11",
 *   args: [{ model: "claude-sonnet-5-5", messages: [userMessage("Reconcile last month's invoices")], approvalTools: ["issue_refund"] }],
 * });
 * ```
 *
 * A call to a tool named in `approvalTools` waits for a decision. Read the
 * waiting calls with the {@link StateQuery} query and answer each with the
 * {@link ApproveUpdate} update; the update is rejected for a call ID that is
 * not waiting.
 *
 * Retries are Temporal's: a failed model call is retried by the activity's
 * retry policy, except failures a retry cannot fix (bad credentials, invalid
 * requests, a full context window, a reply an output guard blocked), which are
 * non-retryable application failures of type {@link ErrTypeModel} or
 * {@link ErrTypeBlocked}.
 *
 * Supported on Node; experimental on Bun ≥ 1.4, following the Temporal SDK.
 *
 * @module
 */

export { type Activities, type ActivitiesConfig, newActivities } from "./activities.ts";
export {
  ApproveUpdate,
  CompactActivity,
  ErrTypeBlocked,
  ErrTypeInvalidInput,
  ErrTypeModel,
  GenerateActivity,
  StateQuery,
  ToolActivity,
  WorkflowName,
} from "./names.ts";
export type { Approval, Input, ModelRequest, ModelResponse, Result, Snapshot, WorkflowOptions } from "./types.ts";
export { type WorkerWiring, workerOptions, workflowsPath } from "./worker.ts";

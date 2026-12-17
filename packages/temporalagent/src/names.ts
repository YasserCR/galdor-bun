/**
 * Names shared by the workflow, its activities and the clients that talk to
 * it. This module has no imports, so it is safe to load inside the workflow
 * sandbox.
 */

/** The type name the agent workflow is registered under. */
export const WorkflowName = "galdor.Agent" as const;

/**
 * The update that records a decision on a tool call waiting for approval. Its
 * arguments are the call ID and an `Approval` (`@galdor/core/agent`).
 */
export const ApproveUpdate = "galdor.approve" as const;

/** The query that returns a `Snapshot` of the run. */
export const StateQuery = "galdor.state" as const;

/** The activity that makes one model call. */
export const GenerateActivity = "galdor.Generate" as const;

/** The activity that runs one tool call. */
export const ToolActivity = "galdor.RunTool" as const;

/** The activity that shortens the conversation. */
export const CompactActivity = "galdor.Compact" as const;

/**
 * Error type of a model call that failing again will not fix: bad
 * credentials, an invalid request, a conversation longer than the context
 * window, an unsupported feature. Failures of this type are not retried.
 */
export const ErrTypeModel = "galdor.ModelError" as const;

/** Error type of a model reply an output guard blocked. Not retried. */
export const ErrTypeBlocked = "galdor.Blocked" as const;

/** Error type of a run started with an invalid `Input`. */
export const ErrTypeInvalidInput = "galdor.InvalidInput" as const;

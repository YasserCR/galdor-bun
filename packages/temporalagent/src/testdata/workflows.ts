// A workflows module for the heartbeat tests: the agent workflow with a
// one-second heartbeat timeout and a single attempt per model call.
import { defineAgentWorkflow } from "../workflow.ts";

const tight = defineAgentWorkflow({ modelActivity: { heartbeatTimeout: "1 second", retry: { maximumAttempts: 1 } } });

export { tight as "galdor.Agent" };

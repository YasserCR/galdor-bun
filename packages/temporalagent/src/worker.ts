/** Wires the agent workflow and its activities into a Temporal worker. */

import { existsSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Activities } from "./activities.ts";

/**
 * The absolute path of the module that exports the agent workflow with the
 * default options, for a worker's `workflowsPath`.
 */
export const workflowsPath: string = resolveWorkflowsPath();

function resolveWorkflowsPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  if (!import.meta.url.endsWith(".ts")) return join(here, "workflow.js");
  // Loaded from TypeScript source. Temporal's bundler compiles TypeScript
  // outside node_modules only, so an installed package points at its build.
  const built = join(here, "..", "dist", "workflow.js");
  if (here.includes(`${sep}node_modules${sep}`) && existsSync(built)) return built;
  return join(here, "workflow.ts");
}

/** Options for {@link workerOptions}. */
export interface WorkerWiring {
  /**
   * A workflows module of your own, for example one that exports
   * `defineAgentWorkflow(opts)` under `galdor.Agent`. Default
   * {@link workflowsPath}.
   */
  workflowsPath?: string;
}

/**
 * Returns the worker options that register the agent workflow, under
 * `galdor.Agent`, and its activities. Spread them into `Worker.create`:
 *
 * ```ts
 * const worker = await Worker.create({ connection, taskQueue: "agents", ...workerOptions(acts) });
 * ```
 */
export function workerOptions(acts: Activities, opts: WorkerWiring = {}): { workflowsPath: string; activities: Activities } {
  return { workflowsPath: opts.workflowsPath ?? workflowsPath, activities: acts };
}

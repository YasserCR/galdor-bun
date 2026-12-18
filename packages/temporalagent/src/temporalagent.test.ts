// These tests run the agent workflow on a real Temporal dev server, started
// by @temporalio/testing. The server binary (the Temporal CLI) is downloaded
// on first use and cached; set TEMPORAL_DOWNLOAD_DIR to choose where, or
// TEMPORAL_CLI_PATH to use a binary you already have.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { window } from "@galdor/core/compact";
import { defineOutputGuard } from "@galdor/core/guardrail";
import { AuthError, type Capabilities, type Provider, type Request, type Response, TransientError } from "@galdor/core/provider";
import {
  assistantMessage,
  type Message,
  messageText,
  ProviderToolKind,
  providerToolCallPart,
  providerToolResultPart,
  type ToolCall,
  userMessage,
} from "@galdor/core/schema";
import { defineTool, Registry } from "@galdor/core/tool";
import { WorkflowContinuedAsNewError, WorkflowFailedError, WorkflowUpdateFailedError } from "@temporalio/client";
import { ActivityFailure, ApplicationFailure, TimeoutFailure, TimeoutType } from "@temporalio/common";
import { TestWorkflowEnvironment } from "@temporalio/testing";
import {
  bundleWorkflowCode,
  DefaultLogger,
  makeTelemetryFilterString,
  Runtime,
  Worker,
  type WorkflowBundleWithSourceMap,
} from "@temporalio/worker";
import { z } from "zod";
import {
  type ActivitiesConfig,
  ErrTypeBlocked,
  ErrTypeInvalidInput,
  ErrTypeModel,
  type Input,
  newActivities,
  type Result,
  WorkflowName,
  workerOptions,
  workflowsPath,
} from "./index.ts";
import { approveUpdate, stateQuery } from "./workflow.ts";

const bun = (globalThis as { Bun?: { version: string; semver: { satisfies(v: string, r: string): boolean } } }).Bun;
const skipReason =
  bun && !bun.semver.satisfies(bun.version, ">=1.4.0")
    ? `Bun ${bun.version}: the Temporal TypeScript SDK supports Bun 1.4.0 or later, so the temporalagent workflow tests are skipped`
    : "";
if (skipReason) console.warn(`[temporalagent] skipped: ${skipReason}`);
else
  Runtime.install({
    logger: new DefaultLogger("ERROR"),
    telemetryOptions: { logging: { filter: makeTelemetryFilterString({ core: "ERROR" }) } },
  });

const TIMEOUT = 120_000;

/** Replays canned replies, or fails with `err`; counts calls. */
class Scripted implements Provider {
  calls = 0;
  reqs: Request[] = [];
  constructor(
    public plan: Message[],
    public err?: unknown,
    public delayMs = 0,
    public stops: string[] = [],
  ) {}
  name(): string {
    return "scripted";
  }
  capabilities(): Capabilities {
    return {
      streaming: false,
      toolCalling: true,
      structuredOutput: false,
      promptCaching: false,
      visionInput: false,
      reasoning: false,
      maxContextTokens: 8192,
      providerTools: true,
    };
  }
  async generate(req: Request): Promise<Response> {
    this.calls++;
    this.reqs.push(req);
    if (this.delayMs > 0) await Bun.sleep(this.delayMs);
    if (this.err !== undefined) throw this.err;
    const m = this.plan.shift();
    if (!m) throw new Error("plan exhausted");
    return {
      message: m,
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        ...(this.stops.length > 0 ? { webSearches: 1 } : {}),
      },
      stopReason: (this.stops[this.calls - 1] ?? "end_turn") as Response["stopReason"],
      model: "m",
    };
  }
  async *stream(): AsyncIterable<never> {
    throw new Error("not streaming");
  }
}

/** Fails once with a server error, then replays the plan. */
class Flaky extends Scripted {
  failed = false;
  override async generate(req: Request): Promise<Response> {
    if (!this.failed) {
      this.failed = true;
      this.calls++;
      throw new TransientError({ kind: "server", provider: "scripted", statusCode: 503, message: "unavailable" });
    }
    return super.generate(req);
  }
}

const calls = (...cs: ToolCall[]): Message => ({ role: "assistant", content: [], toolCalls: cs });
const refund = (id: string, amount: number): ToolCall => ({ id, name: "refund", arguments: { amount } });

function registry(): Registry {
  return new Registry(
    defineTool({
      name: "refund",
      description: "Refund an amount",
      input: z.object({ amount: z.number() }),
      handler: ({ amount }) => {
        if (amount > 1000) throw new Error("over the limit");
        return { refunded: amount };
      },
    }),
  );
}

const input = (text: string, extra: Partial<Input> = {}): Input => ({ model: "m", messages: [userMessage(text)], ...extra });

const serverOptions = (extraArgs: string[] = []) => {
  const path = process.env.TEMPORAL_CLI_PATH;
  const dir = process.env.TEMPORAL_DOWNLOAD_DIR;
  // The download fails when the directory is missing, as on a CI cache miss.
  if (!path && dir) mkdirSync(dir, { recursive: true });
  const executable = path
    ? { type: "existing-path" as const, path }
    : { type: "cached-download" as const, ...(dir ? { downloadDir: dir } : {}) };
  return { server: { executable, extraArgs, log: { format: "pretty", level: "error" } } };
};

describe.skipIf(skipReason !== "")("temporalagent", () => {
  let env: TestWorkflowEnvironment;
  let bundle: WorkflowBundleWithSourceMap;

  beforeAll(async () => {
    env = await TestWorkflowEnvironment.createLocal(serverOptions());
    bundle = await bundleWorkflowCode({ workflowsPath, logger: quietLogger });
  }, TIMEOUT);
  afterAll(async () => {
    await env?.teardown();
  }, TIMEOUT);

  /** Runs `fn` while a worker serves the agent with `p` on a fresh task queue. */
  async function withWorker<T>(p: Provider, fn: (taskQueue: string) => Promise<T>, cfg: Partial<ActivitiesConfig> = {}): Promise<T> {
    const taskQueue = randomUUID();
    const acts = newActivities({ tools: registry(), ...cfg, provider: p });
    const worker = await Worker.create({ connection: env.nativeConnection, taskQueue, workflowBundle: bundle, activities: acts });
    return worker.runUntil(fn(taskQueue));
  }

  const execute = (taskQueue: string, in_: Input): Promise<Result> =>
    env.client.workflow.execute(WorkflowName, { taskQueue, workflowId: randomUUID(), args: [in_] });

  test(
    "tool loop",
    async () => {
      const p = new Scripted([calls(refund("a", 30), refund("b", 5000)), assistantMessage("Refunded 30.")]);
      const r = await withWorker(p, (q) => execute(q, input("refund")));
      expect(r.finalText).toBe("Refunded 30.");
      expect(r.iterations).toBe(2);
      expect(r.usage.inputTokens + r.usage.outputTokens).toBe(30);
      expect(r.messages[2]?.toolCallId).toBe("a");
      expect(messageText(r.messages[2]!)).toContain('"refunded":30');
      expect(r.messages[3]?.toolCallId).toBe("b");
      expect(messageText(r.messages[3]!)).toContain("over the limit");
      expect(p.reqs[0]?.tools?.length).toBe(1);
      expect(p.reqs[0]?.toolChoice).toBe("auto");
    },
    TIMEOUT,
  );

  const searchReply = (text: string, id: string): Message => ({
    role: "assistant",
    content: [
      providerToolCallPart({
        id,
        kind: ProviderToolKind.WebSearch,
        name: "web_search",
        input: { query: "go" },
        raw: { type: "server_tool_use" },
      }),
      providerToolResultPart({ id, kind: ProviderToolKind.WebSearch, name: "web_search", sources: [{ url: "https://go.dev" }] }),
      { type: "text", text, grounding: { citations: [{ url: "https://go.dev", start: 0, end: 2 }] } },
    ],
  });

  test(
    "provider tools reach every call and a paused turn is resumed",
    async () => {
      const p = new Scripted([searchReply("Go 1.27 ", "s1"), searchReply("is out.", "s2")], undefined, 0, ["pause_turn", "end_turn"]);
      const r = await withWorker(p, (q) => execute(q, { ...input("latest go?"), providerTools: [{ kind: ProviderToolKind.WebSearch }] }));
      expect(r.finalText).toBe("Go 1.27 is out.");
      expect(r.iterations).toBe(2);
      expect(r.stoppedAtIterationCap).toBe(false);
      expect(r.usage.webSearches).toBe(2);
      expect(p.reqs.map((q) => q.providerTools?.length)).toEqual([1, 1]);
      expect(p.reqs[1]!.messages[1]).toEqual(searchReply("Go 1.27 ", "s1"));
    },
    TIMEOUT,
  );

  test(
    "a paused turn stops at the iteration cap",
    async () => {
      const p = new Scripted([searchReply("one ", "s1"), searchReply("two ", "s2")], undefined, 0, ["pause_turn", "pause_turn"]);
      const r = await withWorker(p, (q) =>
        execute(q, { ...input("q"), maxIterations: 2, providerTools: [{ kind: ProviderToolKind.WebSearch }] }),
      );
      expect(r.stoppedAtIterationCap).toBe(true);
      expect(r.finalText).toBe("one two ");
      expect(p.calls).toBe(2);
    },
    TIMEOUT,
  );

  test(
    "forceToolUse forces the first turn only",
    async () => {
      const p = new Scripted([calls(refund("a", 30)), assistantMessage("Refunded 30.")]);
      const r = await withWorker(p, (q) => execute(q, { ...input("refund"), forceToolUse: true }));
      expect(r.finalText).toBe("Refunded 30.");
      expect(p.reqs.map((q) => q.toolChoice)).toEqual(["required", "auto"]);
    },
    TIMEOUT,
  );

  test(
    "worker wiring with workerOptions",
    async () => {
      const taskQueue = randomUUID();
      const acts = newActivities({ provider: new Scripted([assistantMessage("hi")]) });
      const worker = await Worker.create({ connection: env.nativeConnection, taskQueue, ...workerOptions(acts) });
      const r = await worker.runUntil(execute(taskQueue, input("hello")));
      expect(r.finalText).toBe("hi");
    },
    TIMEOUT,
  );

  test(
    "approval update, validator and state query",
    async () => {
      const p = new Scripted([calls(refund("a", 30), refund("b", 40)), assistantMessage("done")]);
      await withWorker(p, async (taskQueue) => {
        const handle = await env.client.workflow.start(WorkflowName, {
          taskQueue,
          workflowId: randomUUID(),
          args: [input("refund", { approvalTools: ["refund"] })],
        });
        let snap = await handle.query(stateQuery);
        for (let i = 0; i < 100 && snap.awaitingApproval.length === 0; i++) {
          await Bun.sleep(100);
          snap = await handle.query(stateQuery);
        }
        expect(snap.awaitingApproval.map((c) => c.id)).toEqual(["a", "b"]);
        expect(snap.iterations).toBe(1);

        const rejected = await handle.executeUpdate(approveUpdate, { args: ["nope", { approved: true }] }).catch((e: unknown) => e);
        expect(rejected).toBeInstanceOf(WorkflowUpdateFailedError);
        expect(String((rejected as WorkflowUpdateFailedError).cause?.message)).toContain("waiting for approval");

        await handle.executeUpdate(approveUpdate, { args: ["a", { approved: true }] });
        await handle.executeUpdate(approveUpdate, { args: ["b", { approved: false, reason: "duplicate" }] });
        const again = await handle.executeUpdate(approveUpdate, { args: ["a", { approved: false }] }).catch((e: unknown) => e);
        expect(again).toBeInstanceOf(WorkflowUpdateFailedError);

        const r = await handle.result();
        expect(r.finalText).toBe("done");
        expect(messageText(r.messages[2]!)).toContain('"refunded":30');
        expect(messageText(r.messages[3]!)).toContain("denied");
        expect(messageText(r.messages[3]!)).toContain("duplicate");
      });
      expect(p.calls).toBe(2);
    },
    TIMEOUT,
  );

  test(
    "a model failure a retry cannot fix is not retried",
    async () => {
      const p = new Scripted([], new AuthError({ kind: "auth", provider: "scripted", statusCode: 401, message: "bad key" }));
      const err = await withWorker(p, (q) => execute(q, input("hi"))).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(WorkflowFailedError);
      const act = (err as WorkflowFailedError).cause;
      expect(act).toBeInstanceOf(ActivityFailure);
      const app = act?.cause;
      expect(app).toBeInstanceOf(ApplicationFailure);
      expect((app as ApplicationFailure).type).toBe(ErrTypeModel);
      expect((app as ApplicationFailure).nonRetryable).toBe(true);
      expect(p.calls).toBe(1);
    },
    TIMEOUT,
  );

  test(
    "a reply an output guard blocks fails the run without retries",
    async () => {
      const p = new Scripted([assistantMessage("the secret is 42")]);
      const guard = defineOutputGuard({
        name: "no-secrets",
        check: (m) => {
          if (messageText(m).includes("secret")) throw new Error("leaks a secret");
        },
      });
      const err = await withWorker(p, (q) => execute(q, input("hi")), { outputGuards: [guard] }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(WorkflowFailedError);
      const app = (err as WorkflowFailedError).cause?.cause as ApplicationFailure;
      expect(app.type).toBe(ErrTypeBlocked);
      expect(app.nonRetryable).toBe(true);
      expect(app.message).toContain("no-secrets");
      expect(p.calls).toBe(1);
    },
    TIMEOUT,
  );

  test(
    "a transient model failure is retried",
    async () => {
      const p = new Flaky([assistantMessage("ok")]);
      const r = await withWorker(p, (q) => execute(q, input("hi")));
      expect(r.finalText).toBe("ok");
      expect(p.calls).toBe(2);
    },
    TIMEOUT,
  );

  test(
    "token budget and iteration cap",
    async () => {
      let p = new Scripted([calls(refund("a", 1)), calls(refund("b", 1)), calls(refund("c", 1))]);
      let r = await withWorker(p, (q) => execute(q, input("go", { tokenBudget: 20 })));
      expect(r.stoppedAtBudget).toBe(true);
      expect(p.calls).toBe(2);

      p = new Scripted([calls(refund("a", 1)), calls(refund("b", 1))]);
      r = await withWorker(p, (q) => execute(q, input("go", { maxIterations: 2 })));
      expect(r.stoppedAtIterationCap).toBe(true);
      expect(r.iterations).toBe(2);
    },
    TIMEOUT,
  );

  test(
    "compaction runs before the model call",
    async () => {
      const p = new Scripted([assistantMessage("ok")]);
      const in_: Input = { model: "m", compact: true, messages: [userMessage("old"), assistantMessage("old answer"), userMessage("new")] };
      await withWorker(p, (q) => execute(q, in_), { compact: window(1) });
      expect(p.reqs[0]?.messages.map(messageText)).toEqual(["new"]);
    },
    TIMEOUT,
  );

  test(
    "a run without a model fails without retries",
    async () => {
      const err = await withWorker(new Scripted([]), (q) => execute(q, { model: "", messages: [userMessage("hi")] })).catch(
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(WorkflowFailedError);
      expect(((err as WorkflowFailedError).cause as ApplicationFailure).type).toBe(ErrTypeInvalidInput);
    },
    TIMEOUT,
  );

  describe("heartbeat", () => {
    let tight: WorkflowBundleWithSourceMap;
    beforeAll(async () => {
      tight = await bundleWorkflowCode({
        workflowsPath: new URL("./testdata/workflows.ts", import.meta.url).pathname,
        logger: quietLogger,
      });
    }, TIMEOUT);

    async function run(heartbeatIntervalMs: number): Promise<unknown> {
      const taskQueue = randomUUID();
      const acts = newActivities({ provider: new Scripted([assistantMessage("slow")], undefined, 2500), heartbeatIntervalMs });
      const worker = await Worker.create({ connection: env.nativeConnection, taskQueue, workflowBundle: tight, activities: acts });
      return worker.runUntil(execute(taskQueue, input("hi")).catch((e: unknown) => e));
    }

    test(
      "a slow model call heartbeats and outlives the heartbeat timeout",
      async () => {
        const r = (await run(200)) as Result;
        expect(r.finalText).toBe("slow");
      },
      TIMEOUT,
    );

    test(
      "without heartbeats the same call times out",
      async () => {
        const err = await run(10_000);
        expect(err).toBeInstanceOf(WorkflowFailedError);
        const timeout = (err as WorkflowFailedError).cause?.cause;
        expect(timeout).toBeInstanceOf(TimeoutFailure);
        expect((timeout as TimeoutFailure).timeoutType).toBe(TimeoutType.HEARTBEAT);
      },
      TIMEOUT,
    );
  });

  test(
    "newActivities requires a provider",
    () => {
      expect(() => newActivities({} as ActivitiesConfig)).toThrow("provider is required");
    },
    TIMEOUT,
  );
});

describe.skipIf(skipReason !== "")("temporalagent continue-as-new", () => {
  let env: TestWorkflowEnvironment;

  beforeAll(async () => {
    // The server suggests continue-as-new once a run's history has 10 events.
    env = await TestWorkflowEnvironment.createLocal(
      serverOptions(["--dynamic-config-value", "limit.historyCount.suggestContinueAsNew=10"]),
    );
  }, TIMEOUT);
  afterAll(async () => {
    await env?.teardown();
  }, TIMEOUT);

  test(
    "the run continues as new after a tool turn, carrying its state",
    async () => {
      const p = new Scripted([calls(refund("a", 1)), calls(refund("b", 2)), assistantMessage("done")]);
      const taskQueue = randomUUID();
      const worker = await Worker.create({
        connection: env.nativeConnection,
        taskQueue,
        ...workerOptions(newActivities({ provider: p, tools: registry() })),
      });
      const { first, r } = await worker.runUntil(async () => {
        const handle = await env.client.workflow.start(WorkflowName, { taskQueue, workflowId: randomUUID(), args: [input("go")] });
        const r = (await handle.result()) as Result;
        const first = await env.client.workflow
          .getHandle(handle.workflowId, handle.firstExecutionRunId, { followRuns: false })
          .result()
          .catch((e: unknown) => e);
        return { first, r };
      });
      expect(first).toBeInstanceOf(WorkflowContinuedAsNewError);
      expect(r.finalText).toBe("done");
      expect(r.iterations).toBe(3);
      expect(r.usage.inputTokens + r.usage.outputTokens).toBe(45);
      expect(r.messages.filter((m) => m.role === "tool").map(messageText)).toEqual(['{"refunded":1}', '{"refunded":2}']);
    },
    TIMEOUT,
  );
});

const quietLogger = {
  log() {},
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error(message: string, meta?: Record<string, unknown>) {
    console.error(message, meta ?? "");
  },
};

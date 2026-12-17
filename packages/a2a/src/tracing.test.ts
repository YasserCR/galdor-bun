import { afterEach, describe, expect, test } from "bun:test";
import type { RunContext } from "@galdor/core";
import { setupTracing, type Tracing, traceHooks } from "@galdor/core/observability";
import type { Span as StoredSpan } from "@galdor/core/store";
import { Client } from "./client.ts";
import { handlerFunc, newServer, type Server } from "./server.ts";
import type { Tracer } from "./tracing.ts";
import {
  type AgentCard,
  BINDING_JSONRPC,
  METHOD_SEND_MESSAGE,
  METHOD_SEND_STREAMING_MESSAGE,
  PROTOCOL_VERSION,
  TaskState,
  userText,
} from "./types.ts";

const SPAN_KIND_SERVER = 1;
const SPAN_KIND_CLIENT = 2;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function card(url: string): AgentCard {
  return {
    name: "traced",
    supportedInterfaces: [{ url, protocolBinding: BINDING_JSONRPC, protocolVersion: PROTOCOL_VERSION }],
    capabilities: { streaming: true },
    skills: [],
  };
}

/** A tracer that records the kind each span was started with, by span id. */
function recording(tracing: Tracing): { tracer: Tracer; kinds: Map<string, number> } {
  const kinds = new Map<string, number>();
  const inner = tracing.tracer;
  const tracer = {
    startSpan(name: string, opts?: Parameters<Tracer["startSpan"]>[1], ctx?: Parameters<Tracer["startSpan"]>[2]) {
      const span = inner.startSpan(name, opts, ctx);
      kinds.set(span.spanContext().spanId, opts?.kind ?? 0);
      return span;
    },
    startActiveSpan: inner.startActiveSpan.bind(inner),
  } as Tracer;
  return { tracer, kinds };
}

function open(): Tracing {
  const t = setupTracing(":memory:", { checkpointIntervalMs: 0 });
  cleanups.push(() => t.shutdown());
  return t;
}

function spans(t: Tracing): StoredSpan[] {
  return t.store.spansSince(0n, 1000).spans;
}

/**
 * Serves an agent whose handler starts a span of its own, with the server and
 * the client traced by separate pipelines, as two processes would be.
 */
function tracedPair(serverTraced: boolean): {
  client: Client;
  clientTracing: Tracing;
  serverTracing: Tracing;
  clientKinds: Map<string, number>;
  serverKinds: Map<string, number>;
} {
  const clientTracing = open();
  const serverTracing = open();
  const c = recording(clientTracing);
  const s = recording(serverTracing);
  const agentHooks = traceHooks(serverTracing.tracer);
  let server: Server | undefined;
  const http = Bun.serve({ port: 0, fetch: (req, b) => (server as Server).fetch(req, b) });
  const url = `http://localhost:${http.port}`;
  server = newServer(
    card(url),
    handlerFunc(async (task, _signal, ctx) => {
      const nodeCtx = agentHooks.beforeNode?.(ctx ?? {}, "agent-run", "agent work", 0, undefined) ?? {};
      agentHooks.afterNode?.(nodeCtx, "agent-run", "agent work", 0, undefined, undefined);
      task.status.state = TaskState.Completed;
    }),
  );
  if (serverTraced) server.tracer = s.tracer;
  const srv = server;
  cleanups.push(async () => {
    await srv.close();
    http.stop(true);
  });
  return { client: new Client(url, { tracer: c.tracer }), clientTracing, serverTracing, clientKinds: c.kinds, serverKinds: s.kinds };
}

/** Opens the caller's own span, as a graph run would, and returns the context that carries it. */
function callerRun(t: Tracing): { ctx: RunContext; end: () => void } {
  const hooks = traceHooks(t.tracer);
  const ctx = hooks.beforeRun?.({}, "plan", {}) ?? {};
  return { ctx, end: () => hooks.afterRun?.(ctx, "plan", {}, undefined) };
}

function only(list: StoredSpan[], pred: (s: StoredSpan) => boolean, what: string): StoredSpan {
  const found = list.filter(pred);
  if (found.length !== 1) throw new Error(`want one ${what}, got ${found.length} among ${list.map((s) => s.name).join(", ")}`);
  return found[0] as StoredSpan;
}

/** Checks that the caller's span, the client span, the server span and the agent's span form one chain in one trace. */
function checkOneTrace(p: ReturnType<typeof tracedPair>, method: string): void {
  const cs = spans(p.clientTracing);
  const ss = spans(p.serverTracing);
  const root = only(cs, (s) => s.name === "invoke_workflow", "caller span");
  const client = only(cs, (s) => s.name === method && p.clientKinds.get(s.spanId) === SPAN_KIND_CLIENT, "client span");
  const server = only(ss, (s) => s.name === method && p.serverKinds.get(s.spanId) === SPAN_KIND_SERVER, "server span");
  const work = only(ss, (s) => s.attributes["galdor.node.name"] === "agent work", "agent span");

  for (const s of [client, server, work]) expect(s.traceId).toBe(root.traceId);
  expect(client.parentSpanId).toBe(root.spanId);
  expect(server.parentSpanId).toBe(client.spanId);
  expect(work.parentSpanId).toBe(server.spanId);
  for (const s of [client, server]) {
    expect(s.attributes["rpc.system"]).toBe("jsonrpc");
    expect(s.attributes["rpc.method"]).toBe(method);
  }
  expect(client.attributes["server.address"]).toBe("localhost");
  expect(typeof client.attributes["server.port"]).toBe("number");
}

describe("a2a trace propagation", () => {
  test("SendMessage joins the caller's trace", async () => {
    const p = tracedPair(true);
    const run = callerRun(p.clientTracing);
    await p.client.sendMessage({ message: userText("go") }, { ctx: run.ctx });
    run.end();
    checkOneTrace(p, METHOD_SEND_MESSAGE);
  });

  test("a stream joins the caller's trace, and its client span lasts until it ends", async () => {
    const p = tracedPair(true);
    const run = callerRun(p.clientTracing);
    let events = 0;
    for await (const _ of p.client.sendStreamingMessage({ message: userText("go") }, { ctx: run.ctx })) events++;
    run.end();
    expect(events).toBeGreaterThan(0);
    await Bun.sleep(20); // the server span ends as its stream closes
    checkOneTrace(p, METHOD_SEND_STREAMING_MESSAGE);
  });

  test("a server without a tracer ignores the caller's traceparent", async () => {
    const p = tracedPair(false);
    const run = callerRun(p.clientTracing);
    await p.client.sendMessage({ message: userText("go") }, { ctx: run.ctx });
    run.end();
    const root = only(spans(p.clientTracing), (s) => s.name === "invoke_workflow", "caller span");
    const work = only(spans(p.serverTracing), (s) => s.attributes["galdor.node.name"] === "agent work", "agent span");
    expect(work.traceId).not.toBe(root.traceId);
  });

  test("a client without a tracer sends no trace headers", async () => {
    let got: string | null = "unset";
    const http = Bun.serve({
      port: 0,
      fetch: (req) => {
        got = req.headers.get("traceparent");
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: { task: { id: "t", contextId: "c", status: { state: "TASK_STATE_COMPLETED" } } },
        });
      },
    });
    cleanups.push(() => http.stop(true));
    const t = open();
    const run = callerRun(t);
    await new Client(`http://localhost:${http.port}`).sendMessage({ message: userText("go") }, { ctx: run.ctx });
    run.end();
    expect(got).toBeNull();
  });

  test("a server span is named only after a method the protocol defines", async () => {
    const t = open();
    const srv = newServer(card("http://agent.test"));
    srv.tracer = t.tracer;
    cleanups.push(() => srv.close());
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "Steal\nAll Secrets", params: {} });
    await srv.fetch(
      new Request("http://agent.test/", { method: "POST", headers: { "Content-Type": "application/json", "A2A-Version": "1.0" }, body }),
    );
    const all = spans(t);
    expect(all).toHaveLength(1);
    expect(all[0]?.name).toBe("unknown");
    expect(all[0]?.attributes["rpc.method"]).toBe("unknown");
  });

  test("a failed call marks the client span as an error", async () => {
    const http = Bun.serve({ port: 0, fetch: () => new Response("down", { status: 503 }) });
    cleanups.push(() => http.stop(true));
    const t = open();
    const client = new Client(`http://localhost:${http.port}`, { tracer: t.tracer });
    await expect(client.sendMessage({ message: userText("go") })).rejects.toThrow(/503/);
    let threw = false;
    try {
      for await (const _ of client.sendStreamingMessage({ message: userText("go") })) {
        // no events
      }
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    const all = spans(t);
    expect(all).toHaveLength(2);
    for (const s of all) {
      expect(s.statusCode).toBe("error");
      expect(s.statusMessage).toContain("503");
    }
  });

  test("traceparent and tracestate from another implementation are continued", async () => {
    const t = open();
    const srv = newServer(card("http://agent.test"));
    srv.tracer = t.tracer;
    cleanups.push(() => srv.close());
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const parent = "00f067aa0ba902b7";
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "SendMessage", params: { message: userText("hi") } });
    const resp = await srv.fetch(
      new Request("http://agent.test/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "A2A-Version": "1.0",
          traceparent: `00-${traceId}-${parent}-01`,
          tracestate: "vendor=probe",
        },
        body,
      }),
    );
    expect(((await resp.json()) as { result: { task: { status: { state: string } } } }).result.task.status.state).toBe(TaskState.Completed);
    const s = only(spans(t), (x) => x.name === "SendMessage", "server span");
    expect(s.traceId).toBe(traceId);
    expect(s.parentSpanId).toBe(parent);
  });
});

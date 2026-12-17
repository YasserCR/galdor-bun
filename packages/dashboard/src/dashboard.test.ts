import { afterEach, describe, expect, test } from "bun:test";
import { type Span, Store } from "@galdor/core/store";
import { createHandler, startDashboard } from "./index.ts";

// `createHandler` returns `Response | Promise<Response>` because one endpoint
// (POST /api/graph/svg) is async. Every endpoint exercised below returns a
// plain `Response` synchronously except that one, which each test `await`s at
// the call site — so a thin cast lets the sync sites read `.status`/`.json()`
// directly while the async sites still resolve correctly under `await`.
type SyncHandler = (req: Request) => Response;
const mk = (store: Store, opts?: Parameters<typeof createHandler>[1]): SyncHandler => createHandler(store, opts) as unknown as SyncHandler;

const span = (over: Partial<Span> = {}): Span => ({
  spanId: "s",
  traceId: "t",
  parentSpanId: "",
  name: "galdor.graph.run",
  startTimeUnixNano: 1_700_000_000_000_000_000n,
  endTimeUnixNano: 1_700_000_000_400_000_000n,
  statusCode: "ok",
  statusMessage: "",
  attributes: {},
  events: [],
  runId: "",
  ...over,
});

function seededStore(): Store {
  const st = Store.open(":memory:");
  st.insertSpans([
    span({ spanId: "root", traceId: "t1", runId: "run-1", name: "galdor.graph.run" }),
    span({ spanId: "node", traceId: "t1", parentSpanId: "root", name: "galdor.graph.node" }),
    span({ spanId: "gen", traceId: "t1", parentSpanId: "node", name: "galdor.provider.generate", statusCode: "error" }),
  ]);
  return st;
}

let server: ReturnType<typeof startDashboard> | undefined;
afterEach(() => {
  server?.stop(true);
  server = undefined;
});

describe("dashboard handler", () => {
  test("serves the run list HTML", () => {
    const h = mk(seededStore());
    const res = h(new Request("http://127.0.0.1/"));
    expect(res.headers.get("content-type")).toContain("text/html");
  });

  test("/api/runs returns run summaries with ms durations", async () => {
    const h = mk(seededStore());
    const runs = (await h(new Request("http://127.0.0.1/api/runs")).json()) as Array<Record<string, unknown>>;
    expect(runs).toHaveLength(1);
    expect(runs[0]?.runId).toBe("run-1");
    expect(runs[0]?.spanCount).toBe(3);
    expect(runs[0]?.status).toBe("error"); // a child span errored
    expect(runs[0]?.durationMs).toBe(400);
  });

  test("/api/runs/:id/spans returns the span tree", async () => {
    const h = mk(seededStore());
    const spans = (await h(new Request("http://127.0.0.1/api/runs/run-1/spans")).json()) as Array<Record<string, unknown>>;
    expect(spans.map((s) => s.name)).toContain("galdor.provider.generate");
  });

  test("/api/orphans reports spans with no run id", async () => {
    const st = Store.open(":memory:");
    st.insertSpans([span({ spanId: "x", traceId: "torph", runId: "" })]);
    const h = mk(st);
    const body = (await h(new Request("http://127.0.0.1/api/orphans")).json()) as { orphans: number };
    expect(body.orphans).toBe(1);
  });

  test("/api/runs/:id/graph returns the recorded topology", async () => {
    const st = seededStore();
    const spec = {
      entry: "first",
      nodes: ["first", "second"],
      edges: [{ from: "first", to: "second" }],
      conditional: [{ from: "second" }],
    };
    st.setGraphSpec("run-1", JSON.stringify(spec));
    const h = mk(st);
    const body = (await h(new Request("http://127.0.0.1/api/runs/run-1/graph")).json()) as {
      entry: string;
      nodes: Array<{ name: string; interrupt?: boolean }>;
      edges: Array<{ from: string; to: string }>;
    };
    expect(body.entry).toBe("first");
    // Legacy string-form nodes normalize to NodeSpec objects.
    expect(body.nodes).toEqual([{ name: "first" }, { name: "second" }]);
    expect(body.edges).toEqual([{ from: "first", to: "second" }]);
  });

  test("/api/runs/:id/graph 404s when no topology was recorded", () => {
    const h = mk(seededStore());
    const res = h(new Request("http://127.0.0.1/api/runs/run-1/graph"));
    expect(res.status).toBe(404);
  });

  test("/api/runs/:id/graph/model enriches nodes with measured duration and status", async () => {
    const st = seededStore();
    st.insertSpans([
      span({
        spanId: "nf",
        traceId: "t1",
        runId: "run-1",
        parentSpanId: "root",
        name: "galdor.graph.node",
        attributes: { "galdor.node.name": "first" },
      }),
    ]);
    st.setGraphSpec(
      "run-1",
      JSON.stringify({
        entry: "first",
        nodes: ["first", "second"],
        edges: [{ from: "first", to: "second" }],
        conditional: [{ from: "second", labels: { ok: "first" } }],
      }),
    );
    const model = (await mk(st)(new Request("http://127.0.0.1/api/runs/run-1/graph/model")).json()) as {
      entry: string;
      nodes: Array<{ name: string; entry: boolean; durationMs: number | null; status: string | null }>;
      edges: Array<{ from: string; to: string; conditional: boolean; label: string | null }>;
    };
    expect(model.entry).toBe("first");
    const first = model.nodes.find((n) => n.name === "first")!;
    expect(first.entry).toBe(true);
    expect(first.durationMs).toBeGreaterThan(0);
    expect(first.status).toBe("ok");
    expect(model.edges).toContainEqual({ from: "first", to: "second", conditional: false, label: null });
    expect(model.edges).toContainEqual({ from: "second", to: "first", conditional: true, label: "ok" });
  });

  test("/api/runs/:id/graph/svg returns a self-contained themed SVG", async () => {
    const st = seededStore();
    st.setGraphSpec("run-1", JSON.stringify({ entry: "a", nodes: ["a"], edges: [], conditional: [] }));
    const res = mk(st)(new Request("http://127.0.0.1/api/runs/run-1/graph/svg?theme=light"));
    expect(res.headers.get("content-type")).toContain("image/svg+xml");
    const body = await res.text();
    expect(body).toContain("<svg");
    expect(body).toContain("<style>"); // embedded styles → usable outside the dashboard
    expect(body).toContain("xmlns=");
  });

  test("/api/runs/:id/graph/svg 404s without a recorded spec", () => {
    const h = mk(seededStore());
    expect(h(new Request("http://127.0.0.1/api/runs/run-1/graph/svg")).status).toBe(404);
  });

  test("run detail page shows the topology when a spec exists", async () => {
    const st = seededStore();
    st.setGraphSpec(
      "run-1",
      JSON.stringify({ entry: "first", nodes: ["first", "second"], edges: [{ from: "first", to: "second" }], conditional: [] }),
    );
    const h = mk(st);
    const bodyHtml = await h(new Request("http://127.0.0.1/runs/run-1")).text();
    expect(bodyHtml).toContain("graph topology");
    expect(bodyHtml).toContain("first → second");
  });

  test("end-to-end over a real ephemeral server", async () => {
    server = startDashboard({ store: seededStore(), port: 0 });
    await server.ready;
    const res = await fetch(`http://127.0.0.1:${server.port}/api/runs`);
    const runs = (await res.json()) as unknown[];
    expect(runs).toHaveLength(1);
  });

  test("ready resolves and the ephemeral port is then bound", async () => {
    server = startDashboard({ store: seededStore(), port: 0 });
    await server.ready;
    expect(server.port).toBeGreaterThan(0);
  });

  test("run detail page renders the timeline and span tree", async () => {
    const h = mk(seededStore());
    const body = await h(new Request("http://127.0.0.1/runs/run-1")).text();
    expect(body).toContain('class="timeline"');
    expect(body).toContain("span tree");
    expect(body).toContain('href="/runs/run-1/steps"');
  });

  test("/api/runs/:id/spans/:spanId returns one span with attributes", async () => {
    const h = mk(seededStore());
    const s = (await h(new Request("http://127.0.0.1/api/runs/run-1/spans/gen")).json()) as Record<string, unknown>;
    expect(s.spanId).toBe("gen");
    expect(s.name).toBe("galdor.provider.generate");
    expect(s.statusCode).toBe("error");
  });

  test("/api/runs/:id/spans/:spanId 404s for an unknown span", () => {
    const h = mk(seededStore());
    expect(h(new Request("http://127.0.0.1/api/runs/run-1/spans/nope")).status).toBe(404);
  });

  test("span detail page shows captured prompt and completion", async () => {
    const st = Store.open(":memory:");
    st.insertSpans([
      span({ spanId: "root", traceId: "t1", runId: "run-1", name: "galdor.graph.run" }),
      span({
        spanId: "gen",
        traceId: "t1",
        runId: "run-1",
        parentSpanId: "root",
        name: "galdor.provider.generate",
        attributes: {
          "gen_ai.request.model": "demo-model",
          "gen_ai.prompt": JSON.stringify([{ role: "user", content: [{ type: "text", text: "ping" }] }]),
          "gen_ai.completion": JSON.stringify({ role: "assistant", content: [{ type: "text", text: "pong" }] }),
        },
      }),
    ]);
    const body = await mk(st)(new Request("http://127.0.0.1/runs/run-1/spans/gen")).text();
    expect(body).toContain("messages");
    expect(body).toContain("demo-model");
    expect(body).toContain("ping");
    expect(body).toContain("pong");
  });

  test("renders a peer-format trace: alternate graph spec, snake_case tool_calls, tokens", async () => {
    const st = Store.open(":memory:");
    st.insertSpans([
      span({ spanId: "root", traceId: "t1", runId: "run-1", name: "galdor.graph.run" }),
      span({
        spanId: "gen",
        traceId: "t1",
        runId: "run-1",
        parentSpanId: "root",
        name: "galdor.provider.generate",
        attributes: {
          "gen_ai.system": "anthropic",
          "galdor.provider.name": "anthropic",
          "gen_ai.request.model": "claude-3-5-sonnet",
          "gen_ai.response.model": "claude-3-5-sonnet",
          "gen_ai.usage.input_tokens": 250,
          "gen_ai.usage.output_tokens": 180,
          "gen_ai.response.finish_reasons": "end_turn",
          "gen_ai.prompt": JSON.stringify([
            { role: "assistant", content: [], tool_calls: [{ id: "c1", name: "search", arguments: { q: "x" } }] },
          ]),
        },
      }),
    ]);
    // A graph spec in the alternate encoding: object nodes, static_edges, conditional_edges/branches.
    st.setGraphSpec(
      "run-1",
      JSON.stringify({
        entry: "model",
        nodes: [{ name: "model", interrupt: false }, { name: "tools" }],
        static_edges: [
          { from: "__start__", to: "model" },
          { from: "model", to: "tools" },
        ],
        conditional_edges: [{ from: "tools", branches: [{ label: "again", to: "model" }] }],
      }),
    );
    const h = mk(st);

    const run = await h(new Request("http://127.0.0.1/runs/run-1")).text();
    expect(run).toContain("graph topology");
    expect(run).toContain("anthropic"); // provider chip in the tree
    expect(run).toContain("claude-3-5-sonnet"); // model chip
    expect(run).toContain("tokens"); // run-level token total
    expect(run).toContain("start → model"); // normalized static_edges

    const model = (await h(new Request("http://127.0.0.1/api/runs/run-1/graph/model")).json()) as {
      nodes: Array<{ name: string }>;
      edges: Array<{ from: string; to: string; conditional: boolean; label: string | null }>;
    };
    expect(model.nodes.map((n) => n.name).sort()).toEqual(["__start__", "model", "tools"]);
    expect(model.edges).toContainEqual({ from: "model", to: "tools", conditional: false, label: null });
    expect(model.edges).toContainEqual({ from: "tools", to: "model", conditional: true, label: "again" });

    const spanPage = await h(new Request("http://127.0.0.1/runs/run-1/spans/gen")).text();
    expect(spanPage).toContain("model call");
    expect(spanPage).toContain("end_turn"); // finish reason
    expect(spanPage).toContain("250"); // input tokens
    expect(spanPage).toContain("search"); // snake_case tool_calls rendered
  });

  test("every page ships the theme toggle and a flash-free theme bootstrap", async () => {
    const h = mk(seededStore());
    const body = await h(new Request("http://127.0.0.1/")).text();
    expect(body).toContain('id="theme-toggle"');
    expect(body).toContain("galdor-theme"); // localStorage key
    expect(body).toContain("prefers-color-scheme"); // system-preference fallback
    expect(body).toContain('data-theme="light"'); // the light palette is defined
  });

  test("steps page shows model calls (generate and stream) and tool calls in both recorded forms", async () => {
    const st = Store.open(":memory:");
    const t0 = 1_700_000_000_000_000_000n;
    const at = (ms: number): bigint => t0 + BigInt(ms) * 1_000_000n;
    st.insertSpans([
      span({
        spanId: "root",
        traceId: "t1",
        runId: "run-steps",
        name: "invoke_agent helper",
        attributes: { "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": "helper" },
      }),
      span({
        spanId: "node1",
        traceId: "t1",
        parentSpanId: "root",
        name: "galdor.graph.node",
        startTimeUnixNano: at(1),
        attributes: { "galdor.node.name": "model" },
      }),
      // A streamed model call, recorded with the semantic conventions.
      span({
        spanId: "gen1",
        traceId: "t1",
        parentSpanId: "node1",
        name: "chat claude-haiku-4-5",
        startTimeUnixNano: at(2),
        attributes: {
          "gen_ai.operation.name": "chat",
          "gen_ai.provider.name": "anthropic",
          "gen_ai.request.model": "claude-haiku-4-5",
          "galdor.provider.streaming": true,
          "gen_ai.response.finish_reasons": ["tool_call"],
          "galdor.response.stop_reason": "tool_use",
          "gen_ai.input.messages": `[{"role":"user","parts":[{"type":"text","content":"hello there"}]}]`,
          "gen_ai.output.messages":
            `[{"role":"assistant","parts":[{"type":"reasoning","content":"thinking it over"},` +
            `{"type":"tool_call","id":"c1","name":"calculator","arguments":{"a":2}}]}]`,
        },
      }),
      // A tool call nested one level deeper than the node.
      span({
        spanId: "wrap",
        traceId: "t1",
        parentSpanId: "node1",
        name: "custom.wrapper",
        startTimeUnixNano: at(3),
      }),
      span({
        spanId: "tool1",
        traceId: "t1",
        parentSpanId: "wrap",
        name: "execute_tool calculator",
        startTimeUnixNano: at(4),
        attributes: {
          "gen_ai.operation.name": "execute_tool",
          "gen_ai.tool.name": "calculator",
          "galdor.tool.input_size_bytes": 18,
          "galdor.tool.output_size_bytes": 5,
        },
      }),
      span({
        spanId: "node2",
        traceId: "t1",
        parentSpanId: "root",
        name: "galdor.graph.node",
        startTimeUnixNano: at(5),
        attributes: { "galdor.node.name": "tools" },
      }),
      // A streamed model call in the shape earlier versions recorded.
      span({
        spanId: "gen2",
        traceId: "t1",
        parentSpanId: "node2",
        name: "galdor.provider.stream",
        startTimeUnixNano: at(6),
        attributes: {
          "galdor.provider.name": "openai",
          "gen_ai.request.model": "gpt-legacy",
          "gen_ai.response.finish_reasons": "end_turn",
          "gen_ai.prompt": JSON.stringify([{ role: "user", content: [{ type: "text", text: "legacy prompt" }] }]),
          "gen_ai.completion": JSON.stringify({ role: "assistant", content: [{ type: "text", text: "legacy answer" }] }),
          "gen_ai.reasoning": JSON.stringify(["legacy thought"]),
        },
      }),
    ]);
    const body = await mk(st)(new Request("http://127.0.0.1/runs/run-steps/steps")).text();
    expect(body).not.toContain("captureContent"); // content was captured
    expect(body).toContain("claude-haiku-4-5");
    expect(body).toContain("hello there");
    expect(body).toContain("thinking it over");
    expect(body).toContain("calculator");
    expect(body).toContain("tool_use");
    expect(body).toContain("in 18B / out 5B");
    expect(body).toContain("gpt-legacy");
    expect(body).toContain("legacy prompt");
    expect(body).toContain("legacy answer");
    expect(body).toContain("legacy thought");
    expect(body).toContain("streamed");

    const run = await mk(st)(new Request("http://127.0.0.1/runs/run-steps")).text();
    expect(run).toContain("anthropic");
    expect(run).toContain("openai");
  });

  test("span detail page reads the semantic conventions' content and keeps undecodable content raw", async () => {
    const st = Store.open(":memory:");
    st.insertSpans([
      span({ spanId: "root", traceId: "t1", runId: "run-1", name: "invoke_workflow" }),
      span({
        spanId: "gen",
        traceId: "t1",
        parentSpanId: "root",
        name: "chat demo-model",
        attributes: {
          "gen_ai.operation.name": "chat",
          "gen_ai.provider.name": "gcp.gemini",
          "gen_ai.request.model": "demo-model",
          "gen_ai.response.id": "resp-42",
          "gen_ai.usage.cache_read.input_tokens": 7,
          "gen_ai.input.messages":
            `[{"role":"user","parts":[{"type":"text","content":"ping"}]},` +
            `{"role":"tool","parts":[{"type":"tool_call_response","id":"c9","response":"tool says hi"}]}]`,
          "gen_ai.output.messages": "not json",
        },
      }),
      span({
        spanId: "tool",
        traceId: "t1",
        parentSpanId: "root",
        name: "execute_tool add",
        attributes: {
          "gen_ai.operation.name": "execute_tool",
          "gen_ai.tool.name": "add",
          "gen_ai.tool.call.id": "call_7",
          "gen_ai.tool.call.arguments": `{"a":2,"b":3}`,
          "gen_ai.tool.call.result": `{"sum":5}`,
          "galdor.tool.input_size_bytes": 13,
        },
      }),
    ]);
    const h = mk(st);
    const page = await h(new Request("http://127.0.0.1/runs/run-1/spans/gen")).text();
    expect(page).toContain("gcp.gemini");
    expect(page).toContain("resp-42");
    expect(page).toContain("ping");
    expect(page).toContain("result for c9");
    expect(page).toContain("tool says hi");
    expect(page).toContain("not json"); // kept raw
    expect(page).not.toContain("gen_ai.input.messages"); // shown in its panel, not the attribute table

    const toolPage = await h(new Request("http://127.0.0.1/runs/run-1/spans/tool")).text();
    expect(toolPage).toContain("call_7");
    expect(toolPage).toContain("13 bytes");
    expect(toolPage).toContain("{&quot;sum&quot;:5}");
  });

  test("steps page lists graph nodes and hints when no content was captured", async () => {
    const h = mk(seededStore());
    const body = await h(new Request("http://127.0.0.1/runs/run-1/steps")).text();
    expect(body).toContain("Steps");
    expect(body).toContain("captureContent"); // replay hint, since the seed captures nothing
  });
});

describe("dashboard extra endpoints", () => {
  test("/healthz returns ok", async () => {
    const h = mk(seededStore());
    const res = await h(new Request("http://127.0.0.1/healthz"));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
  });

  test("/graph serves the explorer page", async () => {
    const h = mk(seededStore());
    const res = await h(new Request("http://127.0.0.1/graph"));
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain("graph explorer");
  });

  test("POST /api/graph/svg renders an arbitrary supplied spec", async () => {
    const h = mk(seededStore());
    const spec = { entry: "a", nodes: [{ name: "a" }, { name: "b" }], edges: [{ from: "a", to: "b" }], conditional: [] };
    const res = await h(
      new Request("http://127.0.0.1/api/graph/svg", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(spec),
      }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("image/svg+xml");
    const body = await res.text();
    expect(body).toContain("<svg");
    expect(body).toContain("a"); // node label
  });

  test("POST /api/graph/svg rejects an invalid body", async () => {
    const h = mk(seededStore());
    const res = await h(new Request("http://127.0.0.1/api/graph/svg", { method: "POST", body: "not json" }));
    expect(res.status).toBe(400);
  });

  test("POST /api/graph/svg rejects an oversized body", async () => {
    const h = mk(seededStore());
    const huge = `{"entry":"a","nodes":[{"name":"a"}],"padding":"${"x".repeat(1 << 21)}"}`;
    const res = await h(new Request("http://127.0.0.1/api/graph/svg", { method: "POST", body: huge }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("body exceeds limit");
  });

  test("POST /api/graph/svg rejects a spec over the node cap", async () => {
    const h = mk(seededStore());
    const nodes = Array.from({ length: 2001 }, (_, i) => ({ name: `n${i}` }));
    const spec = { entry: "n0", nodes, edges: [], conditional: [] };
    const res = await h(
      new Request("http://127.0.0.1/api/graph/svg", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(spec),
      }),
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("node count exceeds limit");
  });
});

describe("dashboard host-header guard", () => {
  test("rejects a domain-name Host (DNS-rebinding protection)", () => {
    const h = mk(seededStore());
    const res = h(new Request("http://evil.example.com/api/runs"));
    expect(res.status).toBe(403);
  });

  test("allows loopback and IP-literal hosts", () => {
    const h = mk(seededStore());
    expect(h(new Request("http://localhost/api/runs")).status).toBe(200);
    expect(h(new Request("http://127.0.0.1/api/runs")).status).toBe(200);
  });

  test("allows a Host on the configured allowlist", () => {
    const h = mk(seededStore(), { allowedHosts: ["dash.internal"] });
    expect(h(new Request("http://dash.internal/api/runs")).status).toBe(200);
  });
});

describe("dashboard API surface", () => {
  test("?limit caps the run list", async () => {
    const st = Store.open(":memory:");
    st.insertSpans([
      span({ spanId: "r1", traceId: "ta", runId: "run-a" }),
      span({ spanId: "r2", traceId: "tb", runId: "run-b" }),
      span({ spanId: "r3", traceId: "tc", runId: "run-c" }),
    ]);
    const h = mk(st);
    const runs = (await h(new Request("http://127.0.0.1/api/runs?limit=2")).json()) as unknown[];
    expect(runs).toHaveLength(2);
  });

  test("nonexistent run detail page returns 404", () => {
    const h = mk(seededStore());
    expect(h(new Request("http://127.0.0.1/runs/does-not-exist")).status).toBe(404);
  });

  test("existing run detail page returns 200", () => {
    const h = mk(seededStore());
    expect(h(new Request("http://127.0.0.1/runs/run-1")).status).toBe(200);
  });

  test("SSE stream emits a heartbeat and closes at _max-iterations", async () => {
    const h = mk(seededStore());
    const res = h(new Request("http://127.0.0.1/events?interval=10&_max-iterations=1"));
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const body = await res.text();
    expect(body).toContain("event: heartbeat");
  });
});

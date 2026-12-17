import { describe, expect, test } from "bun:test";
import { runDuration, runStatus, type Span, Store, spanDuration } from "./index.ts";

const span = (over: Partial<Span> = {}): Span => ({
  spanId: "s1",
  traceId: "t1",
  parentSpanId: "",
  name: "galdor.graph.run",
  startTimeUnixNano: 1_700_000_000_000_000_000n,
  endTimeUnixNano: 1_700_000_000_500_000_000n,
  statusCode: "ok",
  statusMessage: "",
  attributes: {},
  events: [],
  runId: "",
  ...over,
});

describe("Store", () => {
  test("insert + spansForRun round-trips, preserving nanosecond precision", () => {
    const st = Store.open(":memory:");
    const root = span({ spanId: "root", runId: "run-1" });
    const child = span({
      spanId: "child",
      parentSpanId: "root",
      name: "galdor.provider.generate",
      startTimeUnixNano: 1_700_000_000_100_000_000n,
      endTimeUnixNano: 1_700_000_000_200_000_000n,
      attributes: { "gen_ai.request.model": "m" },
    });
    st.insertSpans([root, child]);

    const spans = st.spansForRun("run-1");
    expect(spans).toHaveLength(2);
    expect(spans[0]?.spanId).toBe("root");
    // nanosecond field is exact (would lose precision as a JS number)
    expect(spans[0]?.startTimeUnixNano).toBe(1_700_000_000_000_000_000n);
    expect(spanDuration(spans[0]!)).toBe(500_000_000n);
    expect(spans[1]?.attributes["gen_ai.request.model"]).toBe("m");
    st.close();
  });

  test("listRuns aggregates by trace and reports status/error counts", () => {
    const st = Store.open(":memory:");
    st.insertSpans([
      span({ spanId: "a", traceId: "tA", runId: "rA", statusCode: "ok" }),
      span({ spanId: "b", traceId: "tA", parentSpanId: "a", statusCode: "error" }),
    ]);
    const runs = st.listRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0]?.runId).toBe("rA");
    expect(runs[0]?.spanCount).toBe(2);
    expect(runs[0]?.errorCount).toBe(1);
    expect(runStatus(runs[0]!)).toBe("error");
    expect(runDuration(runs[0]!)).toBe(500_000_000n);
    st.close();
  });

  test("statsBy rolls up counts, tokens and latency percentiles", () => {
    const st = Store.open(":memory:");
    st.insertSpans([
      span({
        spanId: "g1",
        traceId: "t1",
        runId: "r1",
        name: "galdor.provider.generate",
        startTimeUnixNano: 0n,
        endTimeUnixNano: 100n,
        attributes: {
          "galdor.provider.name": "openai",
          "gen_ai.request.model": "m1",
          "gen_ai.usage.input_tokens": 10,
          "gen_ai.usage.output_tokens": 20,
        },
      }),
      span({
        spanId: "g2",
        traceId: "t1",
        parentSpanId: "g1",
        name: "galdor.provider.generate",
        statusCode: "error",
        startTimeUnixNano: 0n,
        endTimeUnixNano: 300n,
        attributes: { "galdor.provider.name": "openai", "gen_ai.request.model": "m1", "gen_ai.usage.input_tokens": 5 },
      }),
    ]);
    const overall = st.statsBy("overall");
    expect(overall).toHaveLength(1);
    expect(overall[0]?.spanCount).toBe(2);
    expect(overall[0]?.errorCount).toBe(1);
    expect(overall[0]?.inputTokens).toBe(15);
    expect(overall[0]?.outputTokens).toBe(20);
    expect(overall[0]?.latencyMaxNs).toBe(300n);

    const byProvider = st.statsBy("provider");
    expect(byProvider).toHaveLength(1);
    expect(byProvider[0]?.key).toBe("openai");
    expect(byProvider[0]?.spanCount).toBe(2);

    const byModel = st.statsBy("model");
    expect(byModel[0]?.key).toBe("m1");
    st.close();
  });

  test("statsBy groups provider spans recorded in the current and the earlier form", () => {
    const st = Store.open(":memory:");
    st.insertSpans([
      span({
        spanId: "r1",
        traceId: "t1",
        runId: "run-A",
        name: "invoke_workflow",
        startTimeUnixNano: 0n,
        endTimeUnixNano: 1000n,
        attributes: { "galdor.run.id": "run-A", "gen_ai.operation.name": "invoke_workflow" },
      }),
      // The shape galdor recorded before it followed the GenAI semantic conventions.
      span({
        spanId: "a1",
        traceId: "t1",
        parentSpanId: "r1",
        name: "galdor.provider.generate",
        startTimeUnixNano: 10n,
        endTimeUnixNano: 110n,
        attributes: { "galdor.provider.name": "anthropic", "gen_ai.request.model": "claude-haiku-4-5" },
      }),
      span({
        spanId: "a2",
        traceId: "t1",
        parentSpanId: "r1",
        name: "chat claude-haiku-4-5",
        startTimeUnixNano: 120n,
        endTimeUnixNano: 220n,
        attributes: {
          "gen_ai.operation.name": "chat",
          "gen_ai.provider.name": "anthropic",
          "gen_ai.request.model": "claude-haiku-4-5",
        },
      }),
      span({
        spanId: "o1",
        traceId: "t1",
        parentSpanId: "r1",
        name: "chat gpt-4.1-mini",
        statusCode: "error",
        startTimeUnixNano: 250n,
        endTimeUnixNano: 1250n,
        attributes: {
          "gen_ai.operation.name": "chat",
          "gen_ai.provider.name": "openai",
          "gen_ai.request.model": "gpt-4.1-mini",
          "error.type": "rate_limited",
        },
      }),
      // A tool span, excluded from provider rollups.
      span({
        spanId: "tool1",
        traceId: "t1",
        parentSpanId: "r1",
        name: "execute_tool math",
        attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "math" },
      }),
    ]);
    const byProvider = st.statsBy("provider");
    expect(byProvider.map((r) => [r.key, r.spanCount])).toEqual([
      ["anthropic", 2],
      ["openai", 1],
    ]);
    const byModel = st.statsBy("model");
    expect(byModel.map((r) => r.key)).toEqual(["claude-haiku-4-5", "gpt-4.1-mini"]);
    st.close();
  });

  test("spansSince + maxSpanRowid advance a tail cursor", () => {
    const st = Store.open(":memory:");
    st.insertSpans([span({ spanId: "a", traceId: "t1", runId: "r1" })]);
    const cur = st.maxSpanRowid();
    const before = st.spansSince(cur);
    expect(before.spans).toHaveLength(0); // nothing newer than the cursor
    st.insertSpans([span({ spanId: "b", traceId: "t2", runId: "r2" })]);
    const after = st.spansSince(cur);
    expect(after.spans).toHaveLength(1);
    expect(after.spans[0]?.spanId).toBe("b");
    expect(after.cursor > cur).toBe(true);
    st.close();
  });

  test("duplicate span ids are ignored, not fatal", () => {
    const st = Store.open(":memory:");
    st.insertSpans([span({ spanId: "dup", runId: "r" })]);
    st.insertSpans([span({ spanId: "dup", runId: "r" })]);
    expect(st.spanCount()).toBe(1);
    st.close();
  });

  test("graph spec upsert + orphan span count", () => {
    const st = Store.open(":memory:");
    st.setGraphSpec("run-1", '{"entry":"a"}');
    st.setGraphSpec("run-1", '{"entry":"b"}'); // upsert
    expect(st.getGraphSpec("run-1")).toBe('{"entry":"b"}');
    expect(st.getGraphSpec("missing")).toBe("");

    // a span with no run id anywhere in its trace is an orphan
    st.insertSpans([span({ spanId: "orphan", traceId: "torphan", runId: "" })]);
    expect(st.orphanSpanCount()).toBe(1);
    st.close();
  });

  test("span events with bigint times survive the JSON round-trip", () => {
    const st = Store.open(":memory:");
    st.insertSpans([
      span({
        spanId: "e",
        runId: "r",
        events: [{ name: "exception", timeUnixNano: 1_700_000_000_123_456_789n, attributes: { msg: "boom" } }],
      }),
    ]);
    const got = st.spansForRun("r")[0];
    expect(got?.events[0]?.timeUnixNano).toBe(1_700_000_000_123_456_789n);
    expect(got?.events[0]?.attributes?.msg).toBe("boom");
    st.close();
  });

  test("reads events whose time field is the canonical snake_case time_unix_nano", () => {
    const st = Store.open(":memory:");
    // A row as written by a peer galdor span store: event time is `time_unix_nano`.
    const eventsJson = '[{"name":"exception","time_unix_nano":1700000000123000000,"attributes":{"exception.message":"boom"}}]';
    st.db
      .prepare(
        `INSERT INTO spans (span_id, trace_id, parent_span_id, name, start_time_unix_nano, end_time_unix_nano,
          status_code, status_message, attrs_json, events_json, run_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("g", "tg", "", "galdor.graph.run", 1n, 2n, "ok", "", "{}", eventsJson, "rg");
    const ev = st.spansForRun("rg")[0]!.events[0]!;
    expect(typeof ev.timeUnixNano).toBe("bigint");
    expect(ev.timeUnixNano / 1_000_000n).toBe(1_700_000_000_123n); // millisecond precision preserved
    expect(ev.attributes?.["exception.message"]).toBe("boom");
    st.close();
  });
});

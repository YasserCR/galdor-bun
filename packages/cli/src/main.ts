#!/usr/bin/env bun
/**
 * galdor — the command-line tool for building, orchestrating, and observing
 * AI agents.
 *
 * Single binary by design: `bun build --compile` (see `bun run build`) bundles
 * this entry point plus the embedded dashboard into one self-contained
 * executable.
 *
 * Commands: version · doctor · ui · scry (list|show|stats|tail|replay) · weave ·
 *           cast · council · trial · spellbook (list|show|render|diff) ·
 *           mcp (serve|ls|call).
 * Exit codes: 0 ok · 1 failed threshold/run · 2 setup error · 64 usage error ·
 *             70 internal error (e.g. a store that cannot be opened).
 */

import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { runDuration, runStatus, Store, spanDuration } from "@galdor/core/store";
import { parseYAML } from "./yaml.ts";

const VERSION = "0.7.0";

/** True when running under the Bun runtime; false under Node (and elsewhere). */
const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";

/**
 * Identifies the active JavaScript runtime for diagnostics, e.g. `bun 1.1.0`
 * under Bun or `node 24.0.0` under Node.
 */
function runtimeTag(): string {
  return isBun ? `bun ${Bun.version}` : `node ${process.versions.node}`;
}

function defaultDbPath(): string {
  return process.env.GALDOR_DB || join(homedir(), ".galdor", "traces.db");
}

/** Minimal flag parser: returns { flags, positionals }. */
/** Flags that never take a value, so they don't consume the following token. */
const BOOLEAN_FLAGS = new Set(["trace"]);

/** Single-dash flags that take a value (e.g. `scry replay <id> -o FILE`, `-c CONFIG`). */
const SHORT_VALUE_FLAGS = new Set(["o", "c"]);

function parseArgs(argv: string[]): { flags: Map<string, string>; pos: string[] } {
  const flags = new Map<string, string>();
  const pos: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq !== -1 ? a.slice(2, eq) : a.slice(2);
      if (eq !== -1) flags.set(name, a.slice(eq + 1));
      else if (BOOLEAN_FLAGS.has(name)) flags.set(name, "true");
      else if (i + 1 < argv.length && !argv[i + 1]!.startsWith("--")) flags.set(name, argv[++i]!);
      else flags.set(name, "true");
    } else if (a.startsWith("-") && a.length > 1 && SHORT_VALUE_FLAGS.has(a.slice(1))) {
      if (i + 1 < argv.length) flags.set(a.slice(1), argv[++i]!);
      else flags.set(a.slice(1), "true");
    } else {
      pos.push(a);
    }
  }
  return { flags, pos };
}

const _nanosToMs = (n: bigint): number => Number(n / 1_000_000n);

function fail(message: string, code: number): never {
  console.error(`galdor: ${message}`);
  process.exit(code);
}

/**
 * True when the user asked for help within a subcommand — either a bare `help`
 * positional, a `-h` token (the parser keeps it positional), or `--help`. Every
 * subcommand checks this before touching the database so `galdor <cmd> --help`
 * never fails on a missing store.
 */
function wantsHelp(pos: string[], flags: Map<string, string>): boolean {
  return flags.has("help") || pos.includes("-h") || pos.includes("--help") || pos.includes("help");
}

/**
 * Parse a duration string (e.g. "10ms", "1.5s", "2m", "1h30m") into
 * milliseconds. A bare number with no unit, or any unparsable input, returns
 * null so the caller can reject it as a usage error.
 */
function parseDurationMs(raw: string): number | null {
  const s = raw.trim();
  if (s === "") return null;
  const unitMs: Record<string, number> = {
    ns: 1e-6,
    us: 1e-3,
    µs: 1e-3,
    ms: 1,
    s: 1000,
    m: 60_000,
    h: 3_600_000,
  };
  const re = /(\d+(?:\.\d+)?)(ns|us|µs|ms|s|m|h)/g;
  let total = 0;
  let matched = false;
  let cursor = 0;
  let m: RegExpExecArray | null;
  // biome-ignore lint/suspicious/noAssignInExpressions: standard regex-exec loop.
  while ((m = re.exec(s)) !== null) {
    if (m.index !== cursor) return null; // gap = junk between tokens
    cursor = re.lastIndex;
    total += Number.parseFloat(m[1]!) * unitMs[m[2]!]!;
    matched = true;
  }
  if (!matched || cursor !== s.length) return null;
  return total;
}

/** Resolve the span-store path: explicit `--db`, then $GALDOR_DB, then default. */
function resolveDbPath(flags: Map<string, string>): string {
  return flags.get("db") ?? defaultDbPath();
}

/**
 * Open the span store for a live-watch command (ui, tail). Unlike the one-shot
 * inspect commands, which fail on a missing DB, a live watcher may legitimately
 * start before the writing process has created the database — so a missing file
 * is created (and its parent dir) rather than treated as an error, with a
 * one-line notice on stderr so a mistyped --db stays visible.
 */
function openLiveStore(dbPath: string): Store {
  if (dbPath && !dbPath.startsWith(":") && !existsSync(dbPath)) {
    const dir = dirname(dbPath);
    if (dir && dir !== ".") mkdirSync(dir, { recursive: true });
    console.error(`galdor: ${dbPath} does not exist yet — creating it and watching for spans`);
  }
  return Store.open(dbPath);
}

const HELP = `galdor — build, orchestrate and observe AI agents

Usage: galdor <command> [options]

Commands:
  version                       print the version
  doctor                        check the environment for setup problems
  ui        --db <path>         start the observability dashboard
                                (--port N, or --addr host:port to choose the
                                interface; non-loopback hosts print a warning)
  scry list  [--limit N] [--format text|json]    list recent runs
  scry show  <run-id> [--format tree|json]       show a run's span tree
  scry stats [--by overall|provider|model] [--format text|json]
                                rolled-up span/error/token/latency metrics
  scry tail  [--interval MS] [--format text|json]  live-tail new spans
  scry replay <run-id> [-o FILE] [--note TEXT]   export a replay fixture
  weave <run-id> [--format text|svg|json] [-o FILE] [--check] --db <path>
                                print / render / validate a run's graph topology
                                (svg reuses the dashboard renderer; --check exits
                                1 on a dangling/missing topology)
  cast --provider <p> --model <m> [--trace] "<prompt>"
  cast -c <agent.yaml> "<input>"
                                run a one-shot ReAct agent, from flags or a YAML
                                agent block (--trace records to the span store)
  council --config <path> [--provider <p>] [--model <m>] "<input>"
                                run a multi-agent topology (supervisor or swarm)
                                from a JSON topology or a YAML version:1 config
  trial --dataset <path.json> --provider <p> --model <m> [--min-pass <0..1>]
  trial -c <suite.yaml> [--json]
                                evaluate an agent over a dataset or a YAML suite
                                (scorers: contains/exact/regex/llm_judge); exit 1
                                below the pass threshold
  spellbook list|show|render|diff [--dir <d>]
                                manage prompt templates (--dir defaults to
                                $GALDOR_SPELLBOOK, then ./spells)
  mcp serve [--http ADDR] [--tools LIST] [--base-dir DIR] [--allow-host H]
  mcp ls|call <URL> | -- <command>
                                serve builtin tools (time/math/http_get/file_read)
                                over stdio or HTTP, or inspect any MCP server

Global: --db defaults to $GALDOR_DB or ~/.galdor/traces.db
        --trace (on cast) records the run; --run-id sets the recorded id`;

async function main(): Promise<void> {
  const [, , cmd, ...rest] = process.argv;
  const { flags, pos } = parseArgs(rest);

  switch (cmd) {
    case undefined:
    case "help":
    case "--help":
    case "-h":
      console.log(HELP);
      return;

    case "version":
    case "--version":
    case "-v":
      console.log(`galdor ${VERSION} (${runtimeTag()})`);
      return;

    case "doctor":
      return doctor(pos, flags);

    case "ui":
      return ui(pos, flags);

    case "scry":
      return scry(pos, flags);

    case "weave":
      return weave(pos, flags);

    case "cast":
      return cast(pos, flags);

    case "council":
      return council(pos, flags);

    case "trial":
      return trial(flags);

    case "spellbook":
      return spellbook(pos, flags);

    case "mcp":
      return mcp(rest);

    default:
      fail(`unknown command ${JSON.stringify(cmd)} (try 'galdor help')`, 64);
  }
}

const DOCTOR_HELP = "galdor doctor — check your environment for common setup problems.\n\nUsage:\n  galdor doctor";

const STATUS_OK = "✓";
const STATUS_WARN = "⚠";
const STATUS_FAIL = "✗";

interface CheckResult {
  status: string;
  title: string;
  details: string[];
}

/**
 * Run environment sanity checks and print a ✓/⚠/✗ checklist: the JS runtime,
 * which provider credentials are present (values are never printed), and whether
 * the trace store is reachable and writable. Exits 1 if any check is a hard
 * error (✗), 0 otherwise (✓/⚠ only).
 */
function doctor(pos: string[], flags: Map<string, string>): void {
  if (wantsHelp(pos, flags)) {
    console.log(DOCTOR_HELP);
    return;
  }

  const checks: CheckResult[] = [checkRuntime(), checkProviderCredentials(), checkTraceStore()];

  console.log("galdor doctor");
  let hardFail = false;
  for (const c of checks) {
    console.log(`  ${c.status} ${c.title}`);
    for (const d of c.details) console.log(`      ${d}`);
    if (c.status === STATUS_FAIL) hardFail = true;
  }
  if (hardFail) {
    console.error("\ndoctor: one or more checks failed (✗)");
    process.exit(1);
  }
}

function checkRuntime(): CheckResult {
  return { status: STATUS_OK, title: "runtime", details: [`running on ${runtimeTag()}`] };
}

/** Report which provider credentials are present in the environment. */
function checkProviderCredentials(): CheckResult {
  const r: CheckResult = { status: STATUS_WARN, title: "provider credentials", details: [] };
  const envByProvider: [string, string][] = [
    ["anthropic", "ANTHROPIC_API_KEY"],
    ["openai", "OPENAI_API_KEY"],
    ["google", "GOOGLE_API_KEY"],
    ["groq", "GROQ_API_KEY"],
    ["together", "TOGETHER_API_KEY"],
    ["mistral", "MISTRAL_API_KEY"],
    ["deepseek", "DEEPSEEK_API_KEY"],
    ["minimax", "MINIMAX_API_KEY"],
  ];
  const found: string[] = [];
  for (const [provider, env] of envByProvider) {
    if (process.env[env]) found.push(`${provider} (${env})`);
  }
  if (process.env.LLM_PROVIDER && process.env.LLM_API_KEY) {
    found.push("providerset (LLM_PROVIDER + LLM_API_KEY)");
  }
  if (process.env.AWS_ACCESS_KEY_ID || process.env.AWS_PROFILE) {
    found.push("bedrock (AWS credentials)");
  }
  if (found.length === 0) {
    r.details.push("none found — set one to run agents, e.g. export ANTHROPIC_API_KEY=…");
    return r;
  }
  r.status = STATUS_OK;
  for (const f of found) r.details.push(`set: ${f}`);
  return r;
}

/**
 * Report the trace-store path and whether it can be written: an existing DB is
 * opened to confirm it is reachable; a missing one is fine as long as its
 * directory (or nearest existing ancestor) is writable, since a command will
 * create it on first use. A non-writable location is a hard ✗.
 */
function checkTraceStore(): CheckResult {
  const r: CheckResult = { status: STATUS_OK, title: "trace store", details: [] };
  const path = defaultDbPath();
  r.details.push(`path: ${path} (override with --db or $GALDOR_DB)`);
  if (existsSync(path)) {
    try {
      Store.openExisting(path).close();
      r.details.push("database exists and is readable");
    } catch (e) {
      r.status = STATUS_FAIL;
      r.details.push(`cannot open database: ${(e as Error).message}`);
    }
    return r;
  }
  const dir = dirname(path);
  if (writableDir(dir)) {
    r.details.push(`not created yet; ${dir} is writable (a command will create it)`);
  } else {
    r.status = STATUS_FAIL;
    r.details.push(`${dir} is not writable`);
  }
  return r;
}

/**
 * Report whether `dir` — or, when it doesn't exist yet, its nearest existing
 * ancestor — is a writable directory (so the trace store could be created
 * there). Verifies by creating and immediately removing a temp file.
 */
function writableDir(dir: string): boolean {
  let d = dir;
  for (;;) {
    if (existsSync(d)) return tryWrite(d);
    const parent = dirname(d);
    if (parent === d) return false;
    d = parent;
  }
}

function tryWrite(dir: string): boolean {
  const probe = join(dir, `.galdor-doctor-${process.pid}-${Date.now()}`);
  try {
    writeFileSync(probe, "");
    rmSync(probe);
    return true;
  } catch {
    return false;
  }
}

const UI_HELP = `galdor ui — start the observability dashboard.

Usage:
  galdor ui [--db PATH] [--port N | --addr host:port]

The dashboard serves stored trace contents with no authentication; binding it
to a non-loopback host prints a warning. A missing database is created.`;

async function ui(pos: string[], flags: Map<string, string>): Promise<void> {
  if (wantsHelp(pos, flags)) {
    console.log(UI_HELP);
    return;
  }
  const dbPath = flags.get("db") ?? defaultDbPath();
  // --addr is "host:port" (binds a specific interface); --port is a shorthand
  // for the loopback host. --addr wins when both are given.
  let hostname = "127.0.0.1";
  let port = Number(flags.get("port") ?? 7777);
  const addr = flags.get("addr");
  if (addr) {
    const idx = addr.lastIndexOf(":");
    if (idx <= 0) fail(`ui: --addr must be host:port (got ${JSON.stringify(addr)})`, 64);
    hostname = addr.slice(0, idx);
    port = Number(addr.slice(idx + 1));
    if (!Number.isFinite(port)) fail(`ui: --addr port is not a number in ${JSON.stringify(addr)}`, 64);
  }
  // The dashboard serves trace contents with no authentication; warn loudly
  // when bound to anything other than loopback.
  if (hostname !== "127.0.0.1" && hostname !== "localhost" && hostname !== "::1") {
    console.error(`galdor: warning — binding the dashboard to ${hostname} exposes unauthenticated trace data on the network`);
  }
  // Import lazily so `galdor version` etc. don't pull the server in.
  const { startDashboard } = await import("@galdor/dashboard");
  let store: Store;
  try {
    store = openLiveStore(dbPath);
  } catch (e) {
    fail(`ui: open ${dbPath}: ${(e as Error).message}`, 70);
  }
  const server = startDashboard({ store, hostname, port });
  await server.ready; // ensures the OS-assigned port is known on Node before we print it
  const url = `http://${server.hostname}:${server.port}`;
  console.log(`galdor ui → ${url}  (db: ${dbPath})`);
  console.log("Ctrl-C to stop.");
}

async function scry(pos: string[], flags: Map<string, string>): Promise<void> {
  const sub = pos[0];
  switch (sub) {
    case "list":
      return scryList(flags);
    case "show":
      return scryShow(pos, flags);
    case "stats":
      return scryStats(flags);
    case "tail":
      return scryTail(flags);
    case "replay":
      return scryReplay(pos, flags);
    case "help":
    case "-h":
    case "--help":
      console.log(SCRY_HELP);
      return;
    case undefined:
      console.error(SCRY_HELP);
      process.exit(64);
      break;
    default:
      fail(`scry: unknown subcommand ${JSON.stringify(sub)} (try 'galdor scry help')`, 64);
  }
}

const SCRY_HELP = `galdor scry — explore stored traces.

Usage:
  galdor scry list  [--db PATH] [--limit N] [--format text|json]
  galdor scry show  <run-id> [--db PATH] [--format tree|json]
  galdor scry stats [--db PATH] [--by overall|provider|model] [--format text|json]
  galdor scry tail   [--db PATH] [--interval MS] [--format text|json]
  galdor scry replay <run-id> [--db PATH] [-o FILE] [--note TEXT]`;

/** Open the span store for a one-shot scry command, failing on a missing DB. */
function openScryStore(flags: Map<string, string>): Store {
  const dbPath = resolveDbPath(flags);
  try {
    return Store.openExisting(dbPath);
  } catch (e) {
    fail(`scry: open ${dbPath}: ${(e as Error).message}`, 70);
  }
}

/** Format a nanosecond duration into a compact human-readable string. */
function formatDuration(nanos: bigint): string {
  if (nanos <= 0n) return "—";
  const ns = Number(nanos);
  if (ns < 1_000) return `${ns}ns`;
  if (ns < 1_000_000) return `${(ns / 1_000).toFixed(1)}µs`;
  if (ns < 1_000_000_000) return `${(ns / 1_000_000).toFixed(1)}ms`;
  return `${(ns / 1_000_000_000).toFixed(2)}s`;
}

function scryList(flags: Map<string, string>): void {
  const store = openScryStore(flags);
  const runs = store.listRuns(Number(flags.get("limit") ?? 20));
  if (flags.get("format") === "json") {
    console.log(JSON.stringify(runs, bigintReplacer, 2));
    return;
  }
  if (runs.length === 0) {
    console.log("(no runs recorded)");
    return;
  }
  console.log("RUN ID".padEnd(32), "STATUS".padEnd(8), "DURATION".padStart(10), "SPANS".padStart(6), "ERRORS".padStart(6), "STARTED");
  for (const r of runs) {
    console.log(
      (r.runId || "(no id)").slice(0, 32).padEnd(32),
      runStatus(r).padEnd(8),
      formatDuration(runDuration(r)).padStart(10),
      String(r.spanCount).padStart(6),
      String(r.errorCount).padStart(6),
      new Date(Number(r.startTimeUnixNano / 1_000_000n)).toISOString(),
    );
  }
}

function scryShow(pos: string[], flags: Map<string, string>): void {
  const runId = pos[1];
  if (!runId) fail("scry show requires a <run-id>", 64);
  const store = openScryStore(flags);
  const spans = store.spansForRun(runId);
  if (spans.length === 0) {
    console.error(`scry: no spans for run ${JSON.stringify(runId)}`);
    process.exit(1);
  }
  if (flags.get("format") === "json") {
    console.log(JSON.stringify(spans, bigintReplacer, 2));
    return;
  }
  renderSpanTree(runId, spans);
}

/** Render spans as an indented ├──/└── tree, roots first, by start time. */
function renderSpanTree(runId: string, spans: ReturnType<Store["spansForRun"]>): void {
  const byId = new Map(spans.map((s) => [s.spanId, s]));
  const children = new Map<string, string[]>();
  const roots: string[] = [];
  for (const s of spans) {
    if (s.parentSpanId && byId.has(s.parentSpanId)) {
      (children.get(s.parentSpanId) ?? children.set(s.parentSpanId, []).get(s.parentSpanId)!).push(s.spanId);
    } else {
      roots.push(s.spanId);
    }
  }
  const byStart = (a: string, b: string) => (byId.get(a)!.startTimeUnixNano < byId.get(b)!.startTimeUnixNano ? -1 : 1);
  for (const ids of children.values()) ids.sort(byStart);
  roots.sort(byStart);

  console.log(`run ${runId} — ${spans.length} spans`);
  const walk = (id: string, prefix: string, last: boolean): void => {
    const s = byId.get(id)!;
    const connector = last ? "└── " : "├── ";
    const childPrefix = prefix + (last ? "    " : "│   ");
    const status = s.statusCode === "unset" ? "·" : s.statusCode;
    console.log(`${prefix}${connector}${s.name}  ${formatDuration(spanDuration(s))}  ${status}${spanExtras(s)}`);
    const kids = children.get(id) ?? [];
    kids.forEach((k, i) => {
      walk(k, childPrefix, i === kids.length - 1);
    });
  };
  roots.forEach((root, i) => {
    walk(root, "", i === roots.length - 1);
  });
}

/** Compact " (k=v …)" suffix of the most useful span attributes. */
function spanExtras(s: ReturnType<Store["spansForRun"]>[number]): string {
  const a = s.attributes as Record<string, unknown>;
  const parts: string[] = [];
  const str = (k: string, label: string) => {
    const v = a[k];
    if (typeof v === "string" && v !== "") parts.push(`${label}=${v}`);
  };
  const num = (k: string, label: string) => {
    const v = a[k];
    if (typeof v === "number" && v > 0) parts.push(`${label}=${Math.trunc(v)}`);
  };
  str("galdor.span.label", "label");
  str("galdor.node.name", "node");
  // gen_ai.provider.name; runs recorded by earlier galdor versions carry
  // galdor.provider.name instead.
  if (typeof a["gen_ai.provider.name"] === "string" && a["gen_ai.provider.name"] !== "") str("gen_ai.provider.name", "provider");
  else str("galdor.provider.name", "provider");
  str("gen_ai.tool.name", "tool");
  num("gen_ai.usage.input_tokens", "in");
  num("gen_ai.usage.output_tokens", "out");
  return parts.length === 0 ? "" : `  (${parts.join(" ")})`;
}

function scryStats(flags: Map<string, string>): void {
  const by = (flags.get("by") ?? "overall") as "overall" | "provider" | "model";
  if (by !== "overall" && by !== "provider" && by !== "model") {
    fail(`scry: unknown --by value ${JSON.stringify(by)} (want overall|provider|model)`, 64);
  }
  const store = openScryStore(flags);
  const rows = store.statsBy(by);
  if (flags.get("format") === "json") {
    console.log(JSON.stringify(rows, bigintReplacer, 2));
    return;
  }
  if (rows.length === 0) {
    console.log("(no spans recorded — run an agent with the SQLite exporter first)");
    return;
  }
  const header = by === "provider" ? "PROVIDER" : by === "model" ? "MODEL" : "GROUP";
  console.log(
    header.padEnd(28),
    "SPANS".padStart(6),
    "ERRS".padStart(6),
    "P50".padStart(10),
    "P95".padStart(10),
    "P99".padStart(10),
    "TOK IN".padStart(8),
    "TOK OUT".padStart(8),
  );
  for (const r of rows) {
    console.log(
      (r.key || "ALL").slice(0, 28).padEnd(28),
      String(r.spanCount).padStart(6),
      String(r.errorCount).padStart(6),
      formatDuration(r.latencyP50Ns).padStart(10),
      formatDuration(r.latencyP95Ns).padStart(10),
      formatDuration(r.latencyP99Ns).padStart(10),
      String(r.inputTokens).padStart(8),
      String(r.outputTokens).padStart(8),
    );
  }
}

/** Live-tail newly ingested spans, polling the store on an interval. */
async function scryTail(flags: Map<string, string>): Promise<void> {
  // --interval is a duration string (e.g. "1s", "500ms"); reject <10ms.
  let intervalMs = 1000;
  const intervalRaw = flags.get("interval");
  if (intervalRaw !== undefined) {
    const parsed = parseDurationMs(intervalRaw);
    if (parsed === null) fail(`scry tail: invalid --interval ${JSON.stringify(intervalRaw)} (want a duration, e.g. 1s)`, 64);
    intervalMs = parsed;
  }
  if (intervalMs < 10) fail(`scry tail: interval too small (${intervalRaw}); minimum 10ms`, 64);

  const dbPath = resolveDbPath(flags);
  let store: Store;
  try {
    store = openLiveStore(dbPath);
  } catch (e) {
    fail(`scry: open ${dbPath}: ${(e as Error).message}`, 70);
  }
  const asJSON = flags.get("format") === "json";
  let cursor = store.maxSpanRowid();
  console.error(`galdor scry tail — watching for new spans every ${intervalMs}ms (Ctrl-C to stop)`);
  let running = true;
  process.on("SIGINT", () => {
    running = false;
  });
  while (running) {
    const { spans, cursor: next } = store.spansSince(cursor);
    cursor = next;
    for (const s of spans) {
      if (asJSON) {
        console.log(JSON.stringify(s, bigintReplacer));
      } else {
        const status = s.statusCode === "unset" ? "·" : s.statusCode;
        const at = new Date().toISOString().slice(11, 23); // HH:MM:SS.mmm
        const run = s.runId ? `run=${s.runId} ` : "";
        console.log(`${at} ${run}${s.name}  ${formatDuration(spanDuration(s))}  ${status}${spanExtras(s)}`);
      }
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

/**
 * Load a run's captured provider calls into a portable replay fixture, printing
 * a summary and optionally writing it to a JSON file (`-o`).
 */
async function scryReplay(pos: string[], flags: Map<string, string>): Promise<void> {
  const runId = pos[1];
  if (!runId) fail("scry replay requires a <run-id>", 64);
  const dbPath = resolveDbPath(flags);
  let store: Store;
  try {
    store = Store.openExisting(dbPath);
  } catch (e) {
    fail(`scry: open ${dbPath}: ${(e as Error).message}`, 70);
  }
  const replay = await import("@galdor/core/replay");
  const { messageText } = await import("@galdor/core/schema");
  const note = flags.get("note");
  let rec: import("@galdor/core/replay").Recording;
  try {
    rec = replay.loadFromStore(store, runId, note ? { note } : {});
  } catch (e) {
    if (e instanceof replay.NoContentError) {
      console.error(
        `scry replay: ${(e as Error).message}\n\n` +
          "This run was recorded without prompt/completion capture, so it cannot be replayed.\n" +
          "Re-run with captureContent enabled (instrumentProvider(p, tracer, { captureContent: true })).",
      );
      process.exit(65);
    }
    fail(`scry replay: ${(e as Error).message}`, 70);
  }

  const out = flags.get("o");
  if (out) {
    await replay.saveToFile(out, rec);
    console.log(`Saved ${rec.calls.length} recorded calls to ${out}.`);
  }
  console.log(`Recording for run ${JSON.stringify(rec.runId)}`);
  console.log(`  fixture version: ${rec.version}`);
  if (rec.note) console.log(`  note: ${rec.note}`);
  console.log(`  calls: ${rec.calls.length}\n`);
  rec.calls.forEach((c, i) => {
    const preview = c.response ? messageText(c.response.message) : "";
    const fp = replay.fingerprint(c) || "(unavailable)";
    console.log(`  ${String(i + 1).padStart(2)}. model=${(c.model ?? "").padEnd(24)} fp=${fp.slice(0, 12)}`);
    console.log(`      reply: ${preview.slice(0, 72)}`);
  });
}

/** JSON.stringify replacer that renders bigints as decimal strings. */
function bigintReplacer(_k: string, v: unknown): unknown {
  return typeof v === "bigint" ? v.toString() : v;
}

/**
 * Print the graph topology recorded for a run. The spec is captured at run time
 * (the same one the dashboard renders), so `weave <run-id>` works on any traced
 * run without re-executing the graph. Runs not driven through a graph runnable
 * carry no topology; that is reported plainly and exits 0.
 */
const WEAVE_HELP = `galdor weave — validate or visualize a run's graph topology.

Usage:
  galdor weave <run-id> [--db PATH] [-o FILE] [--format text|svg|json]
  galdor weave <run-id> --check [--db PATH]

  --db      Path to the SQLite span store. Falls back to $GALDOR_DB and
            then to ~/.galdor/traces.db.
  -o FILE   Write the output to FILE instead of stdout.
  --format  text (default), svg, or json (the raw topology).
  --check   Validate edges/entry instead of rendering; exits 1 on problems.`;

/**
 * Print, render or validate the graph topology recorded for a run. The spec is
 * captured at run time (the same one the dashboard renders), so `weave <run-id>`
 * works on any traced run without re-executing the graph. A run with no recorded
 * topology exits 1; a DB that cannot be opened exits 70.
 */
async function weave(pos: string[], flags: Map<string, string>): Promise<void> {
  if (wantsHelp(pos, flags)) {
    console.log(WEAVE_HELP);
    return;
  }
  const runId = pos[0];
  if (!runId) {
    console.error(`galdor: weave requires a <run-id>\n\n${WEAVE_HELP}`);
    process.exit(64);
  }
  const format = flags.get("format") ?? "text";
  if (format !== "text" && format !== "svg" && format !== "json") {
    fail(`weave: unknown format ${JSON.stringify(format)} (want text, svg or json)`, 64);
  }

  const dbPath = resolveDbPath(flags);
  let store: Store;
  try {
    store = Store.openExisting(dbPath);
  } catch (e) {
    fail(`weave: open ${dbPath}: ${(e as Error).message}`, 70);
  }

  const raw = store.getGraphSpec(runId);
  if (raw === "") {
    console.error(`weave: no graph topology recorded for run ${JSON.stringify(runId)}`);
    console.error("  (only runs executed through a graph runnable capture a topology)");
    process.exit(1);
  }

  let spec: import("@galdor/core/graph").GraphSpec;
  try {
    spec = JSON.parse(raw);
  } catch (e) {
    fail(`weave: decode topology: ${(e as Error).message}`, 70);
  }

  if (flags.has("check")) {
    return weaveCheck(spec, runId);
  }

  const outFile = flags.get("o");
  if (format === "json") {
    const out = `${JSON.stringify(spec, null, 2)}\n`;
    await weaveWrite(out, outFile, "weave");
    return;
  }
  if (format === "svg") {
    const { createHandler } = await import("@galdor/dashboard");
    const handler = createHandler(store);
    const req = new Request("http://127.0.0.1/api/graph/svg", { method: "POST", body: raw });
    const resp = await handler(req);
    const body = await resp.text();
    if (resp.status !== 200) fail(`weave: render: ${body}`, 70);
    await weaveWrite(body, outFile, "weave");
    return;
  }
  // Default: the plain-text topology.
  weaveText(spec, runId);
}

/** Write `content` to `outFile` (with a stderr notice) or to stdout. */
async function weaveWrite(content: string, outFile: string | undefined, verb: string): Promise<void> {
  if (outFile) {
    const { writeFile } = await import("node:fs/promises");
    try {
      await writeFile(outFile, content);
    } catch (e) {
      fail(`${verb}: create ${outFile}: ${(e as Error).message}`, 70);
    }
    console.error(`${verb}: wrote ${outFile}`);
    return;
  }
  process.stdout.write(content);
}

/** Print the human-readable topology (entry, nodes, static + router edges). */
function weaveText(spec: import("@galdor/core/graph").GraphSpec, runId: string): void {
  console.log(`run ${runId} topology`);
  console.log(`  entry: ${spec.entry}`);
  // Nodes may be plain names (legacy specs) or {name, interrupt} objects.
  const nodeNames = (spec.nodes as Array<string | { name: string; interrupt?: boolean }>).map((n) =>
    typeof n === "string" ? n : n.interrupt ? `${n.name} (interrupt)` : n.name,
  );
  console.log(`  nodes: ${nodeNames.join(", ") || "(none)"}`);
  console.log("  edges:");
  if (spec.edges.length === 0 && spec.conditional.length === 0) {
    console.log("    (none)");
  }
  for (const e of spec.edges) console.log(`    ${e.from} -> ${e.to}`);
  for (const c of spec.conditional) {
    if (c.labels) {
      const labels = Object.entries(c.labels)
        .map(([label, target]) => `${label}:${target}`)
        .join(", ");
      console.log(`    ${c.from} -> {${labels}}  (router)`);
    } else {
      console.log(`    ${c.from} -> (router)`);
    }
  }
}

/**
 * Validate the topology and report problems: edges to unknown nodes, a
 * missing/unknown entry, and (as a warning) unreachable nodes. A well-formed
 * topology prints an OK line and exits 0; any hard problem exits 1.
 */
async function weaveCheck(spec: import("@galdor/core/graph").GraphSpec, runId: string): Promise<void> {
  const { START, END } = await import("@galdor/core/graph");
  const nodes = (spec.nodes as Array<string | { name: string }>).map((n) => (typeof n === "string" ? n : n.name));
  const known = new Set<string>([START, END, ...nodes]);

  const problems: string[] = [];
  if (!spec.entry) {
    problems.push("entry node is empty");
  } else if (!known.has(spec.entry)) {
    problems.push(`entry node ${JSON.stringify(spec.entry)} is not a registered node`);
  }
  for (const e of spec.edges) {
    if (!known.has(e.from)) problems.push(`static edge from unknown node ${JSON.stringify(e.from)}`);
    if (e.to && !known.has(e.to)) {
      problems.push(`static edge ${JSON.stringify(e.from)} → unknown node ${JSON.stringify(e.to)}`);
    }
  }
  for (const c of spec.conditional) {
    if (!known.has(c.from)) problems.push(`conditional edge from unknown node ${JSON.stringify(c.from)}`);
    for (const [label, target] of Object.entries(c.labels ?? {})) {
      if (!known.has(target)) {
        problems.push(`conditional branch ${JSON.stringify(c.from)}:${JSON.stringify(label)} → unknown node ${JSON.stringify(target)}`);
      }
    }
  }

  // Reachability: a node with no inbound edge (and not the entry) can never run.
  const hasInbound = new Set<string>();
  for (const e of spec.edges) if (e.to) hasInbound.add(e.to);
  for (const c of spec.conditional) for (const target of Object.values(c.labels ?? {})) hasInbound.add(target);
  const orphans = nodes.filter((n) => n !== spec.entry && !hasInbound.has(n)).sort();

  if (problems.length === 0) {
    console.log(
      `run ${runId} — topology OK: ${nodes.length} node(s), ${spec.edges.length} static + ${spec.conditional.length} conditional edge(s)`,
    );
    if (orphans.length > 0) {
      console.log(`  note: node(s) with no inbound edge (unreachable unless a router targets them dynamically): ${orphans.join(", ")}`);
    }
    return;
  }
  console.error(`run ${runId} — ${problems.length} problem(s):`);
  for (const p of problems) console.error(`  ✗ ${p}`);
  process.exit(1);
}

/**
 * Resolve a Provider from a `--provider` name, reading the matching API key from
 * the environment. Shared by `cast` and `trial` so both verbs select providers
 * identically; `verb` only colors the usage-error text. Exits with code 2 when
 * the required key is unset, or 64 for an unsupported provider name.
 */
async function selectProvider(
  verb: string,
  providerName: string,
  flags: Map<string, string>,
): Promise<import("@galdor/core/provider").Provider> {
  const name = providerName.trim().toLowerCase();
  const baseURL = flags.get("base-url");
  const region = flags.get("region");
  // Resolve an API key from the conventional per-provider env var, falling back
  // to LLM_API_KEY. bedrock uses the AWS chain; vllm/ollama need no key.
  const envName = name === "google" ? "GOOGLE_API_KEY" : `${name.toUpperCase()}_API_KEY`;
  const key = process.env[envName] ?? (name === "google" ? process.env.GEMINI_API_KEY : undefined) ?? process.env.LLM_API_KEY;
  const needsKey = name !== "bedrock" && name !== "vllm" && name !== "ollama";
  if (needsKey && !key) fail(`${verb}: no API key for ${JSON.stringify(name)} (set ${envName} or LLM_API_KEY)`, 2);
  // Delegate to providerset so any native adapter or OpenAI-compatible alias works.
  const { newProvider } = await import("@galdor/providerset");
  try {
    return newProvider({
      provider: name,
      ...(key ? { apiKey: key } : {}),
      ...(baseURL ? { baseURL } : {}),
      ...(region ? { region } : {}),
    });
  } catch (e) {
    fail(`${verb}: ${(e as Error).message}`, 64);
  }
}

/**
 * A trace session created when `--trace` is passed. It opens (or creates) the
 * span store at `--db`, instruments a provider, and supplies the graph hooks
 * that record per-node spans and the graph topology; `shutdown` flushes.
 */
interface TraceSession {
  runId: string;
  dbPath: string;
  instrument(provider: import("@galdor/core/provider").Provider): import("@galdor/core/provider").Provider;
  hooks(runnable: unknown): Promise<unknown>;
  shutdown(): Promise<void>;
}

/**
 * Build a {@link TraceSession} when `--trace` is set, else `undefined`. The run
 * id comes from `--run-id` or a generated default; the store from `--db`.
 */
async function traceSession(flags: Map<string, string>, kind: string): Promise<TraceSession | undefined> {
  if (!flags.has("trace")) return undefined;
  const dbPath = flags.get("db") ?? defaultDbPath();
  const runId = flags.get("run-id") ?? `${kind}-${Date.now()}`;
  const obs = await import("@galdor/core/observability");
  const t = obs.setupTracing(dbPath, { checkpointIntervalMs: 0 });
  return {
    runId,
    dbPath,
    instrument: (provider) => obs.instrumentProvider(provider, t.tracer, { captureContent: true }),
    hooks: async (runnable) => {
      const { mergeHooks } = await import("@galdor/core/graph");
      // biome-ignore lint/suspicious/noExplicitAny: runnable type is generic over the agent's state.
      return mergeHooks(obs.traceHooks(t.tracer), obs.recordGraphSpec(t.store, runnable as any));
    },
    shutdown: () => t.shutdown(),
  };
}

// ── config-driven verbs (YAML `version: 1`) ─────────────────────────────────
//
// cast/council/trial accept a declarative YAML config (flag: --config/-c) as an
// alternative to their flag surface. The schema is built around
// an AgentBlock (provider + model + optional system/system_spell + tools) reused
// across the three verbs. Provider resolution is limited to anthropic/openai
// (the only provider packages this CLI depends on).

/** Coerce a YAML value to a non-empty string, or undefined. */
function yStr(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}
/** Coerce a YAML value to a number, or undefined. */
function yNum(v: unknown): number | undefined {
  return typeof v === "number" ? v : undefined;
}
/** Coerce a YAML value to a boolean (defaults false). */
function yBool(v: unknown): boolean {
  return v === true;
}
/** Coerce a YAML value to a string array, or undefined. */
function yStrArr(v: unknown): string[] | undefined {
  return Array.isArray(v) ? v.map(String) : undefined;
}
/** Coerce a YAML value to a plain object, or undefined. */
function yObj(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

/**
 * Read a YAML config file and enforce `version: 1`. Throws on a parse error,
 * non-mapping root, or wrong/missing version — the caller maps that to exit 2.
 */
async function loadYamlConfig(path: string): Promise<Record<string, unknown>> {
  const { readFile } = await import("node:fs/promises");
  const raw = await readFile(path, "utf8");
  let parsed: unknown;
  try {
    parsed = parseYAML(raw);
  } catch (e) {
    throw new Error(`parse ${path}: ${(e as Error).message}`);
  }
  const obj = yObj(parsed);
  if (!obj) throw new Error(`${path}: expected a mapping at the top level`);
  const v = obj.version;
  if (v !== 1) {
    if (v === undefined || v === null) throw new Error(`${path}: missing required \`version: 1\``);
    throw new Error(`${path}: unsupported version ${v} (this binary understands version 1)`);
  }
  return obj;
}

/** Resolve an AgentBlock's API key: api_key_env, then <PROVIDER>_API_KEY, then LLM_API_KEY. */
function resolveBlockApiKey(block: Record<string, unknown>): string | undefined {
  const env = yStr(block.api_key_env);
  if (env) return process.env[env];
  const prov = yStr(block.provider)?.toUpperCase();
  if (prov && process.env[`${prov}_API_KEY`]) return process.env[`${prov}_API_KEY`];
  return process.env.LLM_API_KEY;
}

/** Construct a provider for an AgentBlock (anthropic or openai only). */
async function resolveBlockProvider(block: Record<string, unknown>): Promise<import("@galdor/core/provider").Provider> {
  const name = yStr(block.provider);
  if (!name) throw new Error("agent: provider is required");
  if (!yStr(block.model)) throw new Error("agent: model is required");
  const key = resolveBlockApiKey(block);
  const baseURL = yStr(block.base_url);
  const region = yStr(block.region);
  // Delegate construction to providerset so agent blocks can name any native
  // adapter (anthropic/openai/google/bedrock/deepseek) or an OpenAI-compatible alias.
  const { newProvider } = await import("@galdor/providerset");
  try {
    return newProvider({
      provider: name,
      ...(key ? { apiKey: key } : {}),
      ...(baseURL ? { baseURL } : {}),
      ...(region ? { region } : {}),
    });
  } catch (e) {
    throw new Error(`agent: ${(e as Error).message}`);
  }
}

/** The agent's system prompt: inline `system`, or the referenced `system_spell`. */
async function effectiveSystemBlock(block: Record<string, unknown>): Promise<string> {
  const spell = yObj(block.system_spell);
  const system = yStr(block.system);
  if (!spell) return system ?? "";
  if (system) throw new Error("agent: set either system or system_spell, not both");
  const name = yStr(spell.name);
  if (!name) throw new Error("system_spell: name is required");
  const dir = yStr(spell.dir) ?? process.env.GALDOR_SPELLBOOK ?? "spells";
  const { openBook } = await import("@galdor/core/spellbook");
  const book = openBook(dir);
  const version = yStr(spell.version);
  const sp = version ? book.get(name, version) : book.latest(name);
  return sp.template;
}

/** Build the tool registry for an AgentBlock: guarded builtins + adopted MCP tools. */
async function resolveToolsBlock(toolsRaw: unknown): Promise<{ registry?: import("@galdor/core/tool").Registry; cleanup: () => void }> {
  const tb = yObj(toolsRaw);
  const closers: Array<() => void> = [];
  const cleanup = (): void => {
    for (const c of closers) c();
  };
  if (!tb) return { cleanup };

  const { Registry } = await import("@galdor/core/tool");
  const tools: import("@galdor/core/tool").AnyTool[] = [];
  const baseDir = yStr(tb.base_dir);
  const opts: BuiltinToolOptions = {
    ...(baseDir ? { baseDir } : {}),
    allowedHosts: yStrArr(tb.allowed_hosts) ?? [],
    allowAnyHost: yBool(tb.allow_any_host),
    allowHTTP: yBool(tb.allow_http),
  };
  for (const name of yStrArr(tb.builtins) ?? []) {
    try {
      tools.push(await buildBuiltinTool(name.trim(), opts));
    } catch (e) {
      cleanup();
      throw e;
    }
  }

  const mcpRefs = tb.mcp;
  if (Array.isArray(mcpRefs)) {
    for (let i = 0; i < mcpRefs.length; i++) {
      const ref = yObj(mcpRefs[i]) ?? {};
      const url = yStr(ref.url);
      const command = yStrArr(ref.command);
      let dial: DialResult;
      try {
        if (url && command && command.length > 0) throw new Error("set either url or command, not both");
        if (url) dial = await dialTarget([url], []);
        else if (command && command.length > 0) dial = await dialTarget([], command);
        else throw new Error("empty mcp reference: set url or command");
      } catch (e) {
        cleanup();
        throw new Error(`tools.mcp[${i}]: ${(e as Error).message}`);
      }
      closers.push(dial.cleanup);
      const reg = await dial.client.asRegistry();
      for (const t of reg.tools()) tools.push(t);
    }
  }

  if (tools.length === 0) return { cleanup };
  const registry = new Registry();
  for (const t of tools) registry.add(t);
  return { registry, cleanup };
}

/** A resolved AgentBlock: a runnable agent config, its system prompt, cleanup. */
interface ResolvedAgent {
  config: import("@galdor/core/agent").Config;
  system: string;
  cleanup: () => void;
}

/** Turn an AgentBlock into a runnable {@link ResolvedAgent}. Throws on error. */
async function resolveAgentBlock(block: Record<string, unknown>): Promise<ResolvedAgent> {
  const provider = await resolveBlockProvider(block);
  const model = yStr(block.model)!;
  const { registry, cleanup } = await resolveToolsBlock(block.tools);
  let system: string;
  try {
    system = await effectiveSystemBlock(block);
  } catch (e) {
    cleanup();
    throw e;
  }
  const maxIterations = yNum(block.max_iterations);
  const temperature = yNum(block.temperature);
  const topP = yNum(block.top_p);
  const maxTokens = yNum(block.max_tokens);
  const config: import("@galdor/core/agent").Config = {
    provider,
    model,
    ...(registry ? { tools: registry } : {}),
    ...(maxIterations !== undefined ? { maxIterations } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(topP !== undefined ? { topP } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
  };
  return { config, system, cleanup };
}

/** Read the run input: joined positionals, else piped stdin (capped at 1 MiB). */
async function readCommandInput(inputArgs: string[]): Promise<string> {
  if (inputArgs.length > 0) return inputArgs.join(" ");
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  let total = 0;
  const MAX = 1 << 20;
  for await (const chunk of process.stdin) {
    const b = chunk as Buffer;
    total += b.length;
    if (total >= MAX) throw new Error(`stdin input exceeds the ${MAX}-byte limit`);
    chunks.push(b);
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

/**
 * Run a ReAct agent from a YAML config (`cast -c agent.yaml "<input>"`). Input
 * comes from the positional args or piped stdin. Setup errors exit 2; a run
 * error exits 1.
 */
async function castConfig(configPath: string, pos: string[], _flags: Map<string, string>): Promise<void> {
  let input: string;
  try {
    input = await readCommandInput(pos);
  } catch (e) {
    fail(`cast: ${(e as Error).message}`, 64);
  }
  if (input === "") fail("cast: no input — pass it as an argument or pipe it on stdin", 64);

  let cfg: Record<string, unknown>;
  try {
    cfg = await loadYamlConfig(configPath);
  } catch (e) {
    fail(`cast: ${(e as Error).message}`, 2);
  }
  const block = yObj(cfg.agent);
  if (!block) fail("cast: config must contain an `agent:` block", 2);

  let resolved: ResolvedAgent;
  try {
    resolved = await resolveAgentBlock(block);
  } catch (e) {
    fail(`cast: ${(e as Error).message}`, 2);
  }

  try {
    const { run: runAgent } = await import("@galdor/core/agent");
    const answer = await runAgent(resolved.config, input, resolved.system ? { system: [resolved.system] } : {});
    console.log(answer);
  } catch (e) {
    fail(`cast: ${(e as Error).message}`, 1);
  } finally {
    resolved.cleanup();
  }
}

async function cast(pos: string[], flags: Map<string, string>): Promise<void> {
  const configPath = flags.get("config") ?? flags.get("c");
  if (configPath) return castConfig(configPath, pos, flags);

  const prompt = pos[0];
  if (!prompt) fail('cast requires a prompt, e.g. galdor cast --model claude-haiku-4-5 "hello"', 64);
  const providerName = flags.get("provider") ?? "anthropic";
  const model = flags.get("model");
  if (!model) fail("cast requires --model", 64);

  let provider = await selectProvider("cast", providerName, flags);
  const trace = await traceSession(flags, "cast");

  try {
    if (trace) {
      // Traced path: drive the ReAct runnable directly so per-node spans and the
      // graph topology are recorded alongside the provider spans.
      const { newReAct, seedState } = await import("@galdor/core/agent");
      provider = trace.instrument(provider);
      const runnable = newReAct({ provider, model });
      const opts = { runId: trace.runId, hooks: await trace.hooks(runnable) } as Parameters<typeof runnable.invoke>[1];
      const final = await runnable.invoke(seedState(prompt), opts);
      console.log(final.finalText);
      await trace.shutdown();
      console.error(`trace recorded: run "${trace.runId}" → ${trace.dbPath} (galdor scry show ${trace.runId} --db ${trace.dbPath})`);
    } else {
      const { run } = await import("@galdor/core/agent");
      console.log(await run({ provider, model }, prompt));
    }
  } catch (e) {
    fail((e as Error).message, 1);
  }
}

/** One worker in a supervisor council: a named agent the router may delegate to. */
interface WorkerConfig {
  name: string;
  description: string;
  /** Prepended as the worker's system prompt when it runs its ReAct agent. */
  systemPrompt?: string;
}

/** One peer in a swarm council, plus the names of peers it may hand off to. */
interface SwarmAgentConfig {
  name: string;
  description: string;
  /** Prepended as the agent's system prompt for its inner ReAct loop. */
  systemPrompt?: string;
  handoffs?: string[];
}

/** The JSON topology a `galdor council` run is built from. */
interface CouncilConfig {
  type: "supervisor" | "swarm";
  /** Routing model for a supervisor; falls back to `--model` when omitted. */
  model?: string;
  /** Supervisor workers (supervisor type). */
  workers?: WorkerConfig[];
  /** Swarm peers (swarm type). */
  agents?: SwarmAgentConfig[];
  /** Name of the swarm peer that handles the first message; defaults to the first agent. */
  start?: string;
}

/**
 * Run a multi-agent topology declared in a JSON config. A `supervisor` config
 * dispatches a routing LLM over named workers, each a one-shot ReAct agent; a
 * `swarm` config runs peer agents that hand control to one another. The provider
 * is chosen exactly like `cast`/`trial` (the shared {@link selectProvider}
 * helper); the model comes from the config or `--model`.
 *
 * Exit codes: 64 for a missing/invalid config or usage; 1 for an orchestration
 * error; the provider helper's own codes (e.g. 2 for a missing API key).
 */
async function council(pos: string[], flags: Map<string, string>): Promise<void> {
  const configPath = flags.get("config") ?? flags.get("c");
  if (!configPath) fail("council requires --config <path>", 64);

  const { readFile } = await import("node:fs/promises");
  let text: string;
  try {
    text = await readFile(configPath, "utf8");
  } catch (e) {
    fail(`council: ${(e as Error).message}`, 2);
  }
  // A `{`-leading file is the legacy JSON topology; anything else is the YAML
  // `version: 1` schema (mode + workers, each an agent block).
  if (text.trimStart().startsWith("{")) {
    return councilJSON(text, pos, flags);
  }
  return councilYAML(text, configPath, pos, flags);
}

/**
 * Run a council from the YAML `version: 1` schema: `mode` (supervisor, default,
 * or swarm) plus `workers`, each a named agent block. Setup errors exit 2.
 */
async function councilYAML(text: string, configPath: string, pos: string[], _flags: Map<string, string>): Promise<void> {
  let cfg: Record<string, unknown>;
  try {
    const parsed = parseYAML(text);
    const obj = yObj(parsed);
    if (!obj) throw new Error(`${configPath}: expected a mapping at the top level`);
    if (obj.version !== 1) {
      throw new Error(
        obj.version === undefined || obj.version === null
          ? `${configPath}: missing required \`version: 1\``
          : `${configPath}: unsupported version ${obj.version} (this binary understands version 1)`,
      );
    }
    cfg = obj;
  } catch (e) {
    fail(`council: ${(e as Error).message}`, 2);
  }

  let input: string;
  try {
    input = await readCommandInput(pos);
  } catch (e) {
    fail(`council: ${(e as Error).message}`, 64);
  }
  if (input === "") fail("council: no input — pass it as an argument or pipe it on stdin", 64);

  const workersRaw = Array.isArray(cfg.workers) ? cfg.workers : [];
  if (workersRaw.length === 0) fail("council: at least one worker is required", 2);
  const mode = yStr(cfg.mode) ?? "supervisor";

  const cleanups: Array<() => void> = [];
  const cleanupAll = (): void => {
    for (const c of cleanups) c();
  };

  try {
    if (mode === "supervisor") {
      const supBlock = yObj(cfg.supervisor);
      if (!supBlock) fail("council: supervisor mode requires a `supervisor:` agent block", 2);
      const provider = await resolveBlockProvider(supBlock);
      const model = yStr(supBlock.model)!;
      const { run: runAgent } = await import("@galdor/core/agent");
      const workers = [];
      for (const wr of workersRaw) {
        const wb = yObj(wr) ?? {};
        const agentBlock = yObj(wb.agent);
        if (!agentBlock) fail(`council: worker ${JSON.stringify(yStr(wb.name))} needs an \`agent:\` block`, 2);
        const resolved = await resolveAgentBlock(agentBlock);
        cleanups.push(resolved.cleanup);
        workers.push({
          name: yStr(wb.name) ?? "",
          description: yStr(wb.description) ?? "",
          run: (task: string, signal?: AbortSignal): Promise<string> =>
            runAgent(resolved.config, task, {
              ...(resolved.system ? { system: [resolved.system] } : {}),
              ...(signal ? { signal } : {}),
            }),
        });
      }
      const { runSupervisor } = await import("@galdor/core/council");
      const maxHops = yNum(cfg.max_hops);
      const systemPrompt = yStr(cfg.system_prompt);
      const answer = await runSupervisor(
        {
          provider,
          model,
          workers,
          ...(maxHops !== undefined ? { maxHops } : {}),
          ...(systemPrompt ? { systemPrompt } : {}),
        },
        input,
      );
      console.log(answer);
      return;
    }

    if (mode === "swarm") {
      const { runSwarm } = await import("@galdor/core/council");
      const agents = [];
      for (const wr of workersRaw) {
        const wb = yObj(wr) ?? {};
        const agentBlock = yObj(wb.agent);
        if (!agentBlock) fail(`council: agent ${JSON.stringify(yStr(wb.name))} needs an \`agent:\` block`, 2);
        const provider = await resolveBlockProvider(agentBlock);
        const { registry, cleanup } = await resolveToolsBlock(agentBlock.tools);
        cleanups.push(cleanup);
        const system = await effectiveSystemBlock(agentBlock);
        const maxIterations = yNum(agentBlock.max_iterations);
        agents.push({
          name: yStr(wb.name) ?? "",
          description: yStr(wb.description) ?? "",
          provider,
          model: yStr(agentBlock.model)!,
          handoffs: yStrArr(wb.handoffs) ?? [],
          ...(registry ? { tools: registry } : {}),
          ...(system ? { systemPrompt: system } : {}),
          ...(maxIterations !== undefined ? { maxIterations } : {}),
        });
      }
      const start = yStr(cfg.start) ?? agents[0]!.name;
      const maxHops = yNum(cfg.max_hops);
      const answer = await runSwarm({ agents, start, ...(maxHops !== undefined ? { maxHops } : {}) }, input);
      console.log(answer);
      return;
    }

    fail(`council: unknown mode ${JSON.stringify(mode)} (want supervisor or swarm)`, 64);
  } catch (e) {
    cleanupAll();
    fail(`council: ${(e as Error).message}`, 1);
  } finally {
    cleanupAll();
  }
}

/** Run a council from the legacy JSON topology (`{type, workers|agents}`). */
async function councilJSON(text: string, pos: string[], flags: Map<string, string>): Promise<void> {
  const input = pos[0];
  if (!input) fail('council requires an input, e.g. galdor council --config team.json "<input>"', 64);

  let cfg: CouncilConfig;
  try {
    cfg = JSON.parse(text) as CouncilConfig;
  } catch (e) {
    fail(`council: ${(e as Error).message}`, 64);
  }

  const providerName = flags.get("provider") ?? "anthropic";

  if (cfg.type === "supervisor") {
    const model = cfg.model ?? flags.get("model");
    if (!model) fail("council: supervisor requires a model (config.model or --model)", 64);
    const workersRaw = cfg.workers;
    if (!Array.isArray(workersRaw) || workersRaw.length === 0) {
      fail("council: supervisor requires a non-empty workers array", 64);
    }

    const provider = await selectProvider("council", providerName, flags);
    const { runSupervisor } = await import("@galdor/core/council");
    const { run: runAgent } = await import("@galdor/core/agent");

    // Each worker drives its own one-shot ReAct agent over the selected
    // provider/model, with its configured system prompt threaded in.
    const workers = workersRaw.map((w) => ({
      name: w.name,
      description: w.description,
      run: (task: string, signal?: AbortSignal): Promise<string> =>
        runAgent({ provider, model }, task, {
          ...(w.systemPrompt ? { system: [w.systemPrompt] } : {}),
          ...(signal ? { signal } : {}),
        }),
    }));

    try {
      const answer = await runSupervisor({ provider, model, workers }, input);
      console.log(answer);
    } catch (e) {
      fail((e as Error).message, 1);
    }
    return;
  }

  if (cfg.type === "swarm") {
    const model = cfg.model ?? flags.get("model");
    if (!model) fail("council: swarm requires --model", 64);
    const agentsRaw = cfg.agents;
    if (!Array.isArray(agentsRaw) || agentsRaw.length === 0) {
      fail("council: swarm requires a non-empty agents array", 64);
    }

    const provider = await selectProvider("council", providerName, flags);
    const { runSwarm } = await import("@galdor/core/council");

    // Every peer shares the selected provider/model and runs its own inner
    // ReAct loop; handoffs surface to the LLM as synthetic tools.
    const agents = agentsRaw.map((a) => ({
      name: a.name,
      description: a.description,
      provider,
      model,
      handoffs: a.handoffs ?? [],
      ...(a.systemPrompt ? { systemPrompt: a.systemPrompt } : {}),
    }));
    const start = cfg.start ?? agents[0]!.name;

    try {
      const answer = await runSwarm({ agents, start }, input);
      console.log(answer);
    } catch (e) {
      fail((e as Error).message, 1);
    }
    return;
  }

  fail(`council: unknown type ${JSON.stringify(cfg.type)} (want "supervisor" or "swarm")`, 64);
}

/**
 * Evaluate a ReAct agent over a JSON dataset. Loads the dataset, wraps the agent
 * as an eval Subject, scores each case with the built-in `contains` scorer
 * (case-insensitive substring of the case's `expected`), and prints the report.
 * When `--min-pass` is set, exits 1 if the pass rate falls below it.
 */
/**
 * Run a declarative evaluation suite from a YAML config (`trial -c suite.yaml`):
 * a dataset of cases, a subject agent block, and one or more scorers
 * (contains/exact/regex/llm_judge). Prints the summary (or `--json`) and exits 1
 * when the pass rate is below `min_pass`; setup errors exit 2.
 */
async function trialConfig(configPath: string, flags: Map<string, string>): Promise<void> {
  let cfg: Record<string, unknown>;
  try {
    cfg = await loadYamlConfig(configPath);
  } catch (e) {
    fail(`trial: ${(e as Error).message}`, 2);
  }

  const evalMod = await import("@galdor/core/eval");
  const { run: runAgent } = await import("@galdor/core/agent");

  const datasetRaw = yObj(cfg.dataset);
  const casesRaw = datasetRaw && Array.isArray(datasetRaw.cases) ? datasetRaw.cases : [];
  if (casesRaw.length === 0) fail("trial: dataset has no cases", 2);
  const scorersRaw = Array.isArray(cfg.scorers) ? cfg.scorers : [];
  if (scorersRaw.length === 0) fail("trial: at least one scorer is required", 2);

  const subjectBlock = yObj(cfg.subject);
  if (!subjectBlock) fail("trial: config must contain a `subject:` agent block", 2);

  let resolved: ResolvedAgent;
  try {
    resolved = await resolveAgentBlock(subjectBlock);
  } catch (e) {
    fail(`trial: subject: ${(e as Error).message}`, 2);
  }

  // Resolve scorers up front so a bad scorer block is a setup error.
  let scorers: import("@galdor/core/eval").Scorer[];
  try {
    scorers = await resolveScorers(scorersRaw, evalMod);
  } catch (e) {
    resolved.cleanup();
    fail(`trial: ${(e as Error).message}`, 2);
  }

  const dataset: import("@galdor/core/eval").Dataset = {
    name: yStr(datasetRaw?.name) ?? "dataset",
    version: yStr(datasetRaw?.version) ?? "",
    cases: casesRaw.map((cr) => {
      const c = yObj(cr) ?? {};
      const expected = yStr(c.expected);
      return {
        id: yStr(c.id) ?? "",
        input: yStr(c.input) ?? "",
        ...(expected !== undefined ? { expected } : {}),
      };
    }),
  };

  const minPassRaw = yNum(cfg.min_pass);
  if (minPassRaw !== undefined && (minPassRaw < 0 || minPassRaw > 1)) {
    resolved.cleanup();
    fail(`trial: min_pass ${minPassRaw} out of range [0,1]`, 2);
  }

  let timeoutPerCaseMs: number | undefined;
  const timeoutRaw = yStr(cfg.timeout_per_case);
  if (timeoutRaw) {
    const ms = parseDurationMs(timeoutRaw);
    if (ms === null || ms <= 0) {
      resolved.cleanup();
      fail(`trial: timeout_per_case must be a positive duration, got ${JSON.stringify(timeoutRaw)}`, 2);
    }
    timeoutPerCaseMs = ms;
  }

  const subject: import("@galdor/core/eval").Subject = (input, signal) =>
    runAgent(resolved.config, input, {
      ...(resolved.system ? { system: [resolved.system] } : {}),
      ...(signal ? { signal } : {}),
    });

  let report: import("@galdor/core/eval").Report;
  try {
    const parallel = yNum(cfg.parallel);
    report = await evalMod.run({
      dataset,
      subject,
      scorers,
      ...(parallel !== undefined ? { parallel } : {}),
      ...(minPassRaw !== undefined ? { minPass: minPassRaw } : {}),
      ...(timeoutPerCaseMs !== undefined ? { timeoutPerCaseMs } : {}),
    });
  } catch (e) {
    resolved.cleanup();
    fail(`trial: ${(e as Error).message}`, 2);
  }
  resolved.cleanup();

  if (flags.has("json")) evalMod.writeJSON(report);
  else evalMod.printSummary(report);

  const threshold = minPassRaw ?? 1.0;
  if (!report.meets(threshold)) {
    console.error(`trial: pass rate ${(report.passRate() * 100).toFixed(1)}% < threshold ${(threshold * 100).toFixed(1)}%`);
    process.exit(1);
  }
}

/** Map YAML scorer blocks to eval Scorer implementations. */
async function resolveScorers(
  blocks: unknown[],
  evalMod: typeof import("@galdor/core/eval"),
): Promise<import("@galdor/core/eval").Scorer[]> {
  const out: import("@galdor/core/eval").Scorer[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = yObj(blocks[i]) ?? {};
    const type = yStr(b.type);
    let scorer: import("@galdor/core/eval").Scorer;
    switch (type) {
      case "contains":
        scorer = evalMod.contains({ caseSensitive: yBool(b.case_sensitive) });
        break;
      case "exact":
      case "exact_match":
        scorer = evalMod.exactMatch({ caseSensitive: yBool(b.case_sensitive) });
        break;
      case "regex": {
        const pattern = yStr(b.pattern);
        if (!pattern) throw new Error(`scorers[${i}]: regex scorer requires a pattern`);
        scorer = evalMod.regex(pattern);
        break;
      }
      case "llm_judge": {
        const judge = yObj(b.judge);
        if (!judge) throw new Error(`scorers[${i}]: llm_judge requires a judge block (provider + model)`);
        const provider = await resolveBlockProvider(judge);
        const rubric = yStr(b.rubric);
        const passThreshold = yNum(b.pass_threshold);
        scorer = evalMod.llmJudge({
          provider,
          model: yStr(judge.model)!,
          ...(rubric ? { rubric } : {}),
          ...(passThreshold !== undefined ? { passThreshold } : {}),
        });
        break;
      }
      case undefined:
        throw new Error(`scorers[${i}]: scorer type is required`);
      default:
        throw new Error(`scorers[${i}]: unknown scorer type ${JSON.stringify(type)} (have: contains, exact, regex, llm_judge)`);
    }
    const name = yStr(b.name);
    out.push(name ? evalMod.named(name, scorer) : scorer);
  }
  return out;
}

async function trial(flags: Map<string, string>): Promise<void> {
  const configPath = flags.get("config") ?? flags.get("c");
  if (configPath) return trialConfig(configPath, flags);

  const datasetPath = flags.get("dataset");
  if (!datasetPath) fail("trial requires --dataset <path.json> or --config <suite.yaml>", 64);
  const providerName = flags.get("provider") ?? "anthropic";
  const model = flags.get("model");
  if (!model) fail("trial requires --model", 64);

  // Parse the optional CI gate up front so a bad value fails as a usage error.
  let minPass: number | undefined;
  const minPassRaw = flags.get("min-pass");
  if (minPassRaw !== undefined) {
    minPass = Number(minPassRaw);
    if (!Number.isFinite(minPass) || minPass < 0 || minPass > 1) {
      fail("trial: --min-pass must be a number in [0, 1]", 64);
    }
  }

  const provider = await selectProvider("trial", providerName, flags);

  const { loadDataset, run: runEval, contains } = await import("@galdor/core/eval");
  const { run: runAgent } = await import("@galdor/core/agent");

  let dataset: import("@galdor/core/eval").Dataset;
  try {
    dataset = await loadDataset(datasetPath);
  } catch (e) {
    fail((e as Error).message, 2);
  }

  // Subject: drive the ReAct agent once per case and return its final text,
  // threading the eval runner's per-case cancellation signal through.
  const subject = (input: string, signal?: AbortSignal): Promise<string> => runAgent({ provider, model }, input, signal ? { signal } : {});

  let report: import("@galdor/core/eval").Report;
  try {
    report = await runEval({
      dataset,
      subject,
      scorers: [contains()],
      ...(minPass !== undefined ? { minPass } : {}),
    });
  } catch (e) {
    fail((e as Error).message, 2);
  }

  const { printSummary, writeJSON } = await import("@galdor/core/eval");
  if (flags.has("json")) writeJSON(report);
  else printSummary(report);

  if (minPass !== undefined && !report.meets(minPass)) process.exit(1);
}

/**
 * Browse a file-backed prompt registry. `list` prints every spell's name and
 * version; `get <name>` prints one spell's template, defaulting to the latest
 * version when `--version` is omitted. Both require `--dir`.
 */
const SPELLBOOK_HELP = `galdor spellbook — manage versioned prompt templates.

Usage:
  galdor spellbook list  [--dir DIR]
  galdor spellbook show  <name> [version] [--dir DIR]
  galdor spellbook diff  <name> <v1> <v2> [--dir DIR]
  galdor spellbook render <name> [version] [--dir DIR] [--data JSON]

The store is a directory of dir/<name>/<version>.md files (each file's content
is the raw template). --dir defaults to $GALDOR_SPELLBOOK, then ./spells. With
no version, show/render use the lexically-greatest one.`;

/** Default spellbook location: $GALDOR_SPELLBOOK, else ./spells. */
function spellbookDir(flags: Map<string, string>): string {
  return flags.get("dir") ?? process.env.GALDOR_SPELLBOOK ?? "spells";
}

/** "spellbook: <msg>", collapsing a redundant prefix the library already adds. */
function spellbookMsg(e: unknown): string {
  const msg = (e as Error).message;
  return msg.startsWith("spellbook:") ? msg : `spellbook: ${msg}`;
}

/**
 * Browse a file-backed prompt registry. `list` prints every spell's name and
 * version; `show`/`get` prints one spell's template; `diff` compares two
 * versions; `render` interpolates a spell with `--data` JSON. `--dir` defaults
 * to $GALDOR_SPELLBOOK then ./spells.
 */
async function spellbook(pos: string[], flags: Map<string, string>): Promise<void> {
  const sub = pos[0];
  if (sub === undefined) {
    console.error(SPELLBOOK_HELP);
    process.exit(64);
  }
  if (wantsHelp(pos, flags)) {
    console.log(SPELLBOOK_HELP);
    return;
  }

  const dir = spellbookDir(flags);
  const { openBook, render } = await import("@galdor/core/spellbook");
  const open = (): import("@galdor/core/spellbook").Book => {
    try {
      return openBook(dir);
    } catch (e) {
      fail(spellbookMsg(e), 70);
    }
  };
  /** Fetch a spell by name + optional version, failing (exit 1) on a miss. */
  const lookup = (
    book: import("@galdor/core/spellbook").Book,
    name: string,
    version: string | undefined,
  ): import("@galdor/core/spellbook").Spell => {
    try {
      return version ? book.get(name, version) : book.latest(name);
    } catch (e) {
      fail(spellbookMsg(e), 1);
    }
  };

  switch (sub) {
    case "list":
    case "ls": {
      const spells = open().list();
      if (spells.length === 0) {
        console.log(`(no spells in ${dir})`);
        return;
      }
      for (const s of spells) console.log(`${s.name.padEnd(24)} ${s.version}`);
      return;
    }

    case "get":
    case "show":
    case "cat": {
      const name = pos[1];
      if (!name) fail("spellbook show: <name> is required", 64);
      const spell = lookup(open(), name, pos[2] ?? flags.get("version"));
      process.stdout.write(spell.template);
      if (!spell.template.endsWith("\n")) process.stdout.write("\n");
      return;
    }

    case "render": {
      const name = pos[1];
      if (!name) fail("spellbook render: <name> is required", 64);
      const spell = lookup(open(), name, pos[2] ?? flags.get("version"));
      let data: Record<string, unknown> = {};
      const rawData = flags.get("data");
      if (rawData && rawData.trim() !== "") {
        try {
          data = JSON.parse(rawData);
        } catch (e) {
          fail(`spellbook render: --data is not valid JSON: ${(e as Error).message}`, 64);
        }
      }
      try {
        console.log(render(spell, data));
      } catch (e) {
        fail(`spellbook render: ${(e as Error).message}`, 1);
      }
      return;
    }

    case "diff": {
      const name = pos[1];
      const v1 = pos[2];
      const v2 = pos[3];
      if (!name || !v1 || !v2) fail("spellbook diff: usage: diff <name> <v1> <v2>", 64);
      const book = open();
      const a = lookup(book, name, v1);
      const b = lookup(book, name, v2);
      console.log(`--- ${name}@${v1}`);
      console.log(`+++ ${name}@${v2}`);
      for (const line of lineDiff(a.template, b.template)) console.log(line);
      return;
    }

    default:
      fail(`spellbook: unknown subcommand ${JSON.stringify(sub)} (try 'galdor spellbook help')`, 64);
  }
}

/**
 * Unified-style line diff of `a` vs `b` via an LCS backtrace. Lines only in `a`
 * are prefixed "- ", lines only in `b` "+ ", common lines "  ".
 */
function lineDiff(a: string, b: string): string[] {
  const al = a.split("\n");
  const bl = b.split("\n");
  // LCS length table.
  const lcs: number[][] = Array.from({ length: al.length + 1 }, () => new Array(bl.length + 1).fill(0));
  for (let i = al.length - 1; i >= 0; i--) {
    for (let j = bl.length - 1; j >= 0; j--) {
      if (al[i] === bl[j]) lcs[i]![j] = lcs[i + 1]![j + 1]! + 1;
      else lcs[i]![j] = Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < al.length && j < bl.length) {
    if (al[i] === bl[j]) {
      out.push(`  ${al[i]}`);
      i++;
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
      out.push(`- ${al[i]}`);
      i++;
    } else {
      out.push(`+ ${bl[j]}`);
      j++;
    }
  }
  for (; i < al.length; i++) out.push(`- ${al[i]}`);
  for (; j < bl.length; j++) out.push(`+ ${bl[j]}`);
  return out;
}

const MCP_USAGE = `galdor mcp — serve galdor's builtin tools over MCP, or inspect any MCP server.

Usage:
  galdor mcp serve [--http ADDR] [--tools LIST] [--base-dir DIR]
                   [--allow-host HOST]... [--allow-any-host] [--allow-http]
  galdor mcp ls    <URL> | -- <command> [args...]
  galdor mcp call  <URL> <tool> [JSON] | <tool> [JSON] -- <command> [args...]

Serve exposes builtin tools (time, math, http_get, file_read) as an MCP
server. By default it speaks stdio; pass --http to bind a Streamable HTTP
listener instead.

  --http ADDR       Serve Streamable HTTP on ADDR (e.g. 127.0.0.1:4000).
  --tools LIST      Comma-separated allowlist (default: every configured tool).
  --base-dir DIR    Confine file_read to DIR (enables file_read).
  --allow-host H    Restrict http_get to host H (repeatable; enables http_get).
  --allow-any-host  Let http_get reach any host (enables http_get; unsafe).
  --allow-http      Permit plain http:// URLs in http_get (default https).

ls and call connect to a server. The target is an http(s):// URL or a
subprocess after "--":

  galdor mcp ls   http://127.0.0.1:4000
  galdor mcp ls   -- galdor mcp serve
  galdor mcp call http://127.0.0.1:4000 math '{"op":"add","a":2,"b":3}'`;

/**
 * The `galdor mcp` verb: serve galdor's builtin tools as an MCP server, or act
 * as a debugging client (`ls`/`call`) against any MCP server. Receives the raw
 * post-verb argv because the client subcommands split on a `--` separator that
 * the global flag parser would mangle.
 */
async function mcp(args: string[]): Promise<void> {
  const sub = args[0];
  const rest = args.slice(1);
  switch (sub) {
    case "serve":
      return mcpServe(rest);
    case "ls":
    case "list":
    case "tools":
      return mcpClient("ls", rest);
    case "call":
      return mcpClient("call", rest);
    case "-h":
    case "--help":
    case "help":
      console.log(MCP_USAGE);
      return;
    case undefined:
      console.error(MCP_USAGE);
      process.exit(64);
      break;
    default:
      console.error(`galdor mcp: unknown subcommand ${JSON.stringify(sub)}\n\n${MCP_USAGE}`);
      process.exit(64);
  }
}

/** Options that gate the guarded builtin tools (file_read, http_get). */
interface BuiltinToolOptions {
  baseDir?: string;
  allowedHosts?: string[];
  allowAnyHost?: boolean;
  allowHTTP?: boolean;
}

/** Normalize a host or allowlist entry to a lowercase, portless hostname. */
function hostKey(host: string): string {
  let h = host.toLowerCase().trim();
  const i = h.indexOf(":");
  if (i >= 0) h = h.slice(0, i);
  return h;
}

/**
 * Build one builtin tool by name, applying the same guards as the reference
 * server: file_read needs base_dir; http_get needs an allowlist or
 * allow-any-host. Throws (caller maps to exit 64) on a misconfiguration.
 */
async function buildBuiltinTool(name: string, opts: BuiltinToolOptions): Promise<import("@galdor/core/tool").AnyTool> {
  const { z } = await import("zod");
  const { defineTool } = await import("@galdor/core/tool");
  const MAX_BYTES = 1 << 20; // 1 MiB

  switch (name) {
    case "time":
      return defineTool({
        name: "time",
        description: "Look up or transform timestamps. Use operation=now/parse/format.",
        input: z.object({
          operation: z.string().optional(),
          value: z.string().optional(),
          tz: z.string().optional(),
        }),
        handler: ({ operation, value, tz }) => {
          const zone = tz && tz !== "" ? tz : "UTC";
          const fmt = (d: Date): string => (zone === "UTC" ? d.toISOString() : d.toLocaleString("sv-SE", { timeZone: zone }));
          switch ((operation ?? "now").toLowerCase().trim()) {
            case "":
            case "now": {
              const now = new Date();
              return { formatted: fmt(now), unix: Math.floor(now.getTime() / 1000), tz: zone };
            }
            case "parse": {
              if (!value) throw new Error("time: parse needs value");
              const d = new Date(value);
              if (Number.isNaN(d.getTime())) throw new Error(`time: parse: cannot parse ${JSON.stringify(value)}`);
              return { formatted: d.toISOString(), unix: Math.floor(d.getTime() / 1000), tz: zone };
            }
            case "format": {
              if (!value) throw new Error("time: format needs value (unix seconds)");
              const unix = Number.parseInt(value, 10);
              if (Number.isNaN(unix)) throw new Error(`time: format value must be integer unix seconds, got ${JSON.stringify(value)}`);
              return { formatted: fmt(new Date(unix * 1000)), unix, tz: zone };
            }
            default:
              throw new Error(`time: unknown operation ${JSON.stringify(operation)} (want now/parse/format)`);
          }
        },
      });

    case "math":
      return defineTool({
        name: "math",
        description: "Evaluate a basic math operation: add/sub/mul/div/mod/pow/sqrt/abs/ln/log10/exp.",
        input: z.object({ op: z.string(), a: z.number(), b: z.number().optional() }),
        handler: ({ op, a, b = 0 }) => {
          switch (op.toLowerCase().trim()) {
            case "add":
              return { result: a + b };
            case "sub":
              return { result: a - b };
            case "mul":
              return { result: a * b };
            case "div":
              if (b === 0) throw new Error("math: division by zero");
              return { result: a / b };
            case "mod":
              if (b === 0) throw new Error("math: mod by zero");
              return { result: a % b };
            case "pow":
              return { result: a ** b };
            case "sqrt":
              if (a < 0) throw new Error("math: sqrt of negative number");
              return { result: Math.sqrt(a) };
            case "abs":
              return { result: Math.abs(a) };
            case "ln":
              if (a <= 0) throw new Error("math: ln domain error (a must be > 0)");
              return { result: Math.log(a) };
            case "log10":
              if (a <= 0) throw new Error("math: log10 domain error (a must be > 0)");
              return { result: Math.log10(a) };
            case "exp":
              return { result: Math.exp(a) };
            default:
              throw new Error(`math: unknown op ${JSON.stringify(op)}`);
          }
        },
      });

    case "file_read": {
      if (!opts.baseDir) throw new Error("tool file_read requires tools.base_dir");
      const base = resolve(opts.baseDir);
      return defineTool({
        name: "file_read",
        description: "Read a UTF-8 file. Bound to BaseDir; capped at MaxBytes; symlinks rejected by default.",
        input: z.object({ path: z.string() }),
        handler: ({ path }) => {
          if (!path) throw new Error("file_read: path is required");
          const joined = resolve(base, path);
          if (joined !== base && !joined.startsWith(base + sep)) {
            throw new Error(`file_read: path resolves outside BaseDir: ${JSON.stringify(path)}`);
          }
          // Symlink escapes: resolve the real path and re-check containment.
          try {
            const realBase = realpathSync(base);
            const realPath = realpathSync(joined);
            if (realPath !== realBase && !realPath.startsWith(realBase + sep)) {
              throw new Error(`file_read: path resolves outside BaseDir (symlink escapes base): ${JSON.stringify(path)}`);
            }
          } catch (e) {
            // An unresolvable path (missing component) can't escape; let the read fail normally.
            if ((e as Error).message.startsWith("file_read:")) throw e;
          }
          const info = lstatSync(joined);
          if (info.isSymbolicLink()) throw new Error(`file_read: refusing to follow symlink ${JSON.stringify(joined)}`);
          if (info.isDirectory()) throw new Error(`file_read: ${JSON.stringify(joined)} is a directory`);
          const buf = readFileSync(joined);
          const truncated = buf.length > MAX_BYTES;
          const content = (truncated ? buf.subarray(0, MAX_BYTES) : buf).toString("utf8");
          return { path: joined, size: info.size, content, truncated };
        },
      });
    }

    case "http_get": {
      if ((opts.allowedHosts?.length ?? 0) === 0 && !opts.allowAnyHost) {
        throw new Error("tool http_get requires tools.allowed_hosts or tools.allow_any_host");
      }
      const allowed = new Set((opts.allowedHosts ?? []).map(hostKey));
      const allowHTTP = opts.allowHTTP ?? false;
      const validate = (u: URL): void => {
        const scheme = u.protocol.replace(":", "").toLowerCase();
        if (scheme === "https") {
          // always allowed
        } else if (scheme === "http") {
          if (!allowHTTP) throw new Error("http_get: refusing plain http; pass --allow-http to opt in");
        } else {
          throw new Error(`http_get: unsupported scheme ${JSON.stringify(scheme)}`);
        }
        if (allowed.size > 0 && !allowed.has(u.hostname.toLowerCase())) {
          throw new Error(`http_get: host not in allowlist: ${JSON.stringify(u.hostname)}`);
        }
      };
      return defineTool({
        name: "http_get",
        description: "Fetch the body of an https URL (capped, allowlist-gated). Returns status, content-type, body.",
        input: z.object({ url: z.string() }),
        handler: async ({ url }) => {
          let u: URL;
          try {
            u = new URL(url);
          } catch (e) {
            throw new Error(`http_get: invalid URL: ${(e as Error).message}`);
          }
          validate(u);
          const resp = await fetch(u, { method: "GET", signal: AbortSignal.timeout(10_000) });
          const raw = new Uint8Array(await resp.arrayBuffer());
          const truncated = raw.length > MAX_BYTES;
          const body = new TextDecoder().decode(truncated ? raw.subarray(0, MAX_BYTES) : raw);
          return {
            status: resp.status,
            content_type: resp.headers.get("content-type") ?? "",
            body,
            truncated,
            url: resp.url || u.toString(),
          };
        },
      });
    }

    default:
      throw new Error(`unknown builtin tool ${JSON.stringify(name)} (have: time, math, file_read, http_get)`);
  }
}

/**
 * Assemble the tool registry for `mcp serve`. time and math are always
 * available; http_get and file_read are added only when their guard flags are
 * set. `toolsCSV`, when non-empty, narrows the set and errors on an unavailable
 * name. Returns the registry and the sorted list of served tool names.
 */
async function buildServeRegistry(
  opts: BuiltinToolOptions,
  toolsCSV: string | undefined,
): Promise<{ registry: import("@galdor/core/tool").Registry; served: string[] }> {
  const { Registry } = await import("@galdor/core/tool");
  const availableNames = new Set(["time", "math"]);
  if (opts.baseDir) availableNames.add("file_read");
  if ((opts.allowedHosts?.length ?? 0) > 0 || opts.allowAnyHost) availableNames.add("http_get");

  let wantNames: string[];
  if (toolsCSV && toolsCSV.trim() !== "") {
    wantNames = [];
    for (const n of toolsCSV
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s !== "")) {
      if (!availableNames.has(n)) {
        fail(
          `mcp serve: tool ${JSON.stringify(n)} is not available — configure it (--base-dir for file_read, --allow-host/--allow-any-host for http_get) or remove it from --tools`,
          64,
        );
      }
      wantNames.push(n);
    }
  } else {
    wantNames = [...availableNames];
  }
  wantNames.sort();

  const registry = new Registry();
  for (const n of wantNames) {
    try {
      registry.add(await buildBuiltinTool(n, opts));
    } catch (e) {
      fail(`mcp serve: ${(e as Error).message}`, 64);
    }
  }
  return { registry, served: wantNames };
}

/** Small flag scanner for `mcp serve` that supports the repeatable --allow-host. */
function parseServeFlags(args: string[]): {
  http?: string;
  tools?: string;
  baseDir?: string;
  allowHosts: string[];
  allowAnyHost: boolean;
  allowHTTP: boolean;
  help: boolean;
} {
  const out = { allowHosts: [] as string[], allowAnyHost: false, allowHTTP: false, help: false } as ReturnType<typeof parseServeFlags>;
  const valueOf = (a: string, i: number): [string, number] => {
    const eq = a.indexOf("=");
    if (eq !== -1) return [a.slice(eq + 1), i];
    return [args[i + 1] ?? "", i + 1];
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const name = a.startsWith("--") ? a.slice(2).split("=")[0]! : a;
    switch (name) {
      case "http": {
        const [v, ni] = valueOf(a, i);
        out.http = v;
        i = ni;
        break;
      }
      case "tools": {
        const [v, ni] = valueOf(a, i);
        out.tools = v;
        i = ni;
        break;
      }
      case "base-dir": {
        const [v, ni] = valueOf(a, i);
        out.baseDir = v;
        i = ni;
        break;
      }
      case "allow-host": {
        const [v, ni] = valueOf(a, i);
        out.allowHosts.push(v);
        i = ni;
        break;
      }
      case "allow-any-host":
        out.allowAnyHost = true;
        break;
      case "allow-http":
        out.allowHTTP = true;
        break;
      case "-h":
      case "--help":
      case "help":
        out.help = true;
        break;
      default:
        fail(`mcp serve: unknown flag ${JSON.stringify(a)}`, 64);
    }
  }
  return out;
}

async function mcpServe(args: string[]): Promise<void> {
  const f = parseServeFlags(args);
  if (f.help) {
    console.log(MCP_USAGE);
    return;
  }
  const opts: BuiltinToolOptions = {
    ...(f.baseDir ? { baseDir: f.baseDir } : {}),
    allowedHosts: f.allowHosts,
    allowAnyHost: f.allowAnyHost,
    allowHTTP: f.allowHTTP,
  };
  const { registry, served } = await buildServeRegistry(opts, f.tools);
  if (served.length === 0) fail("mcp serve: no tools selected to serve", 64);

  const { Server, StdioTransport, StreamableHTTPTransport } = await import("@galdor/mcp");
  const server = new Server(registry, { name: "galdor-builtins", version: VERSION });

  if (f.http && f.http !== "") {
    const port = portOfAddr(f.http);
    const transport = new StreamableHTTPTransport(port);
    await transport.ready;
    console.error(`galdor mcp serve: Streamable HTTP on ${transport.url} — tools: ${served.join(", ")}`);
    console.error("  (Ctrl-C to stop)");
    await server.serve(transport);
    return;
  }

  console.error(`galdor mcp serve: stdio — tools: ${served.join(", ")}`);
  const transport = new StdioTransport(process.stdin, process.stdout);
  await server.serve(transport);
}

/** Extract the port from an ADDR like "127.0.0.1:4000", ":4000", or "4000". */
function portOfAddr(addr: string): number {
  const idx = addr.lastIndexOf(":");
  const portStr = idx >= 0 ? addr.slice(idx + 1) : addr;
  const port = Number.parseInt(portStr, 10);
  if (Number.isNaN(port)) fail(`mcp serve: --http address has no valid port: ${JSON.stringify(addr)}`, 64);
  return port;
}

/**
 * A live MCP client connection plus its cleanup and the operation positionals
 * (tool name + JSON for call; empty for ls).
 */
interface DialResult {
  client: import("@galdor/mcp").Client;
  cleanup: () => void;
  op: string[];
}

/**
 * Connect to the MCP server described by front+command. Exactly one transport is
 * used: a subprocess (command non-empty → stdio) or an http(s):// URL
 * (front[0]).
 */
async function dialTarget(front: string[], command: string[]): Promise<DialResult> {
  const { Client, StdioTransport, StreamableHTTPClientTransport } = await import("@galdor/mcp");
  const info = { name: "galdor-cli", version: VERSION };

  if (command.length > 0) {
    const { spawn } = await import("node:child_process");
    const child = spawn(command[0]!, command.slice(1), { stdio: ["pipe", "pipe", "inherit"] });
    const transport = new StdioTransport(child.stdout, child.stdin);
    const client = new Client(transport, { info });
    await client.initialize();
    return {
      client,
      cleanup: () => {
        client.close();
        child.kill();
      },
      op: front,
    };
  }

  if (front.length > 0) {
    const target = front[0]!;
    if (!target.startsWith("http://") && !target.startsWith("https://")) {
      fail(`mcp: target ${JSON.stringify(target)} is not an http(s):// URL — use "-- <command>" for a stdio server`, 64);
    }
    const transport = StreamableHTTPClientTransport.create(target);
    const client = new Client(transport, { info });
    await client.initialize();
    return { client, cleanup: () => client.close(), op: front.slice(1) };
  }

  fail('mcp: no target: pass an http(s):// URL or "-- <command>"', 64);
}

/** Split a client subcommand's args at "--" and pull out --json/--timeout. */
function parseClientArgs(args: string[]): { front: string[]; command: string[]; json: boolean; help: boolean } {
  let pre = args;
  let command: string[] = [];
  const sepIdx = args.indexOf("--");
  if (sepIdx !== -1) {
    pre = args.slice(0, sepIdx);
    command = args.slice(sepIdx + 1);
  }
  const front: string[] = [];
  let json = false;
  let help = false;
  for (let i = 0; i < pre.length; i++) {
    const a = pre[i]!;
    if (a === "--json") json = true;
    else if (a === "-h" || a === "--help" || a === "help") help = true;
    else if (a === "--timeout")
      i++; // consume the value; the client's own default timeout applies
    else if (a.startsWith("--timeout=")) {
      /* self-contained */
    } else front.push(a);
  }
  return { front, command, json, help };
}

async function mcpClient(verb: "ls" | "call", args: string[]): Promise<void> {
  const { front, command, json, help } = parseClientArgs(args);
  if (help) {
    console.log(MCP_USAGE);
    return;
  }

  let dial: DialResult;
  try {
    dial = await dialTarget(front, command);
  } catch (e) {
    fail(`mcp ${verb}: ${(e as Error).message}`, 70);
  }
  const { client, cleanup, op } = dial;

  try {
    if (verb === "ls") {
      if (op.length > 0) fail(`mcp ls: unexpected extra arguments: ${op.join(" ")}`, 64);
      const tools = await client.listTools();
      if (json) {
        console.log(JSON.stringify(tools, null, 2));
        return;
      }
      const info = client.serverInfo();
      console.log(`${info.name} ${info.version} — ${tools.length} tool(s)`);
      for (const t of tools) console.log(`  ${t.name.padEnd(16)} ${t.description ?? "(no description)"}`);
      return;
    }

    // call
    if (op.length === 0) fail(`mcp call: missing <tool> name\n\n${MCP_USAGE}`, 64);
    const toolName = op[0]!;
    let rawArgs: unknown = {};
    if (op.length === 2) {
      try {
        rawArgs = JSON.parse(op[1]!);
      } catch {
        fail(`mcp call: arguments are not valid JSON: ${op[1]}`, 64);
      }
    } else if (op.length > 2) {
      fail(`mcp call: too many arguments after tool name: ${op.slice(2).join(" ")}`, 64);
    }
    let out: string;
    try {
      out = await client.call(toolName, rawArgs as Parameters<typeof client.call>[1]);
    } catch (e) {
      fail(`mcp call: ${(e as Error).message}`, 1);
    }
    console.log(out);
  } finally {
    cleanup();
  }
}

await main();

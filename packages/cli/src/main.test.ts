/**
 * End-to-end tests for the themed CLI verbs that need a real process boundary:
 * `weave` reads a persisted graph topology from a store, and `council` runs a
 * multi-agent topology against a mock OpenAI-compatible endpoint. Each case
 * spawns the actual entry point so process exit codes are observed exactly as a
 * shell would see them. The compiled binary is built once and run against a
 * real span store, since bundling decides which modules the binary carries.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { END, Graph, START } from "@galdor/core/graph";
import { Store } from "@galdor/core/store";

const MAIN = join(import.meta.dir, "main.ts");

let workDir: string;
beforeAll(() => {
  workDir = mkdtempSync(join(tmpdir(), "galdor-cli-"));
});
afterAll(() => {
  rmSync(workDir, { recursive: true, force: true });
});

interface CLIResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Spawn the CLI entry point and capture its exit code and streams. */
async function runCLI(args: string[], env: Record<string, string> = {}): Promise<CLIResult> {
  const proc = Bun.spawn([process.execPath, MAIN, ...args], {
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, stdout, stderr };
}

/**
 * A mock OpenAI-compatible `/chat/completions` server that replays a fixed
 * script of assistant message contents, one per request (the last entry repeats
 * once the script is exhausted).
 */
function mockOpenAI(script: string[]): { baseURL: string; stop: () => void } {
  let i = 0;
  const server = Bun.serve({
    port: 0,
    fetch() {
      const content = script[Math.min(i, script.length - 1)] ?? "";
      i++;
      return Response.json({
        model: "mock",
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
    },
  });
  return { baseURL: `http://127.0.0.1:${server.port}/v1`, stop: () => server.stop(true) };
}

describe("weave", () => {
  test("prints the recorded topology (entry, nodes, edges) and exits 0", async () => {
    const db = join(workDir, "weave.db");
    const st = Store.open(db);
    const g = new Graph<{ n: number }>()
      .addNode("check", (s) => s)
      .addNode("approve", (s) => s)
      .addEdge(START, "check")
      .addConditionalEdges("check", () => "ok", { ok: "approve", deny: END })
      .addEdge("approve", END)
      .compile();
    st.setGraphSpec("run-1", JSON.stringify(g.inspect()));
    st.checkpoint("TRUNCATE");
    st.close();

    const r = await runCLI(["weave", "run-1", "--db", db]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("entry: check");
    expect(r.stdout).toContain("nodes: approve, check");
    expect(r.stdout).toContain("__start__ -> check");
    expect(r.stdout).toContain("check -> {deny:__end__, ok:approve}");
  });

  test("reports no topology and exits 1 when none was recorded", async () => {
    const db = join(workDir, "weave-empty.db");
    Store.open(db).close();
    const r = await runCLI(["weave", "ghost", "--db", db]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('no graph topology recorded for run "ghost"');
  });

  test("missing run-id is a usage error (exit 64)", async () => {
    const db = join(workDir, "weave.db");
    const r = await runCLI(["weave", "--db", db]);
    expect(r.code).toBe(64);
  });
});

describe("council", () => {
  test("supervisor delegates to a worker then prints the final answer (exit 0)", async () => {
    const cfg = join(workDir, "supervisor.json");
    await writeFile(
      cfg,
      JSON.stringify({
        type: "supervisor",
        workers: [{ name: "echo", description: "repeats text", systemPrompt: "You echo." }],
      }),
    );
    // Call 1: supervisor delegates. Call 2: the worker's ReAct agent answers.
    // Call 3: supervisor finalizes.
    const srv = mockOpenAI([
      JSON.stringify({ worker: "echo", task: "say hi" }),
      "hi from echo",
      JSON.stringify({ final: "done: hi from echo" }),
    ]);
    try {
      const r = await runCLI(
        ["council", "--config", cfg, "--provider", "openai", "--model", "mock", "--base-url", srv.baseURL, "please greet"],
        { OPENAI_API_KEY: "dummy" },
      );
      expect(r.code).toBe(0);
      expect(r.stdout.trim()).toBe("done: hi from echo");
    } finally {
      srv.stop();
    }
  });

  test("swarm runs a single peer to a final answer (exit 0)", async () => {
    const cfg = join(workDir, "swarm.json");
    await writeFile(
      cfg,
      JSON.stringify({
        type: "swarm",
        start: "solo",
        agents: [{ name: "solo", description: "handles everything", handoffs: [] }],
      }),
    );
    const srv = mockOpenAI(["swarm says hello"]);
    try {
      const r = await runCLI(["council", "--config", cfg, "--provider", "openai", "--model", "mock", "--base-url", srv.baseURL, "hello"], {
        OPENAI_API_KEY: "dummy",
      });
      expect(r.code).toBe(0);
      expect(r.stdout.trim()).toBe("swarm says hello");
    } finally {
      srv.stop();
    }
  });

  test("an unknown topology type is a config error (exit 64)", async () => {
    const cfg = join(workDir, "bad.json");
    await writeFile(cfg, JSON.stringify({ type: "mystery" }));
    const r = await runCLI(["council", "--config", cfg, "--model", "mock", "hi"]);
    expect(r.code).toBe(64);
    expect(r.stderr).toContain("unknown type");
  });

  test("a missing --config is a usage error (exit 64)", async () => {
    const r = await runCLI(["council", "--model", "mock", "hi"]);
    expect(r.code).toBe(64);
  });
});

describe("doctor", () => {
  test("passes and exits 0 when the trace store dir is writable", async () => {
    const r = await runCLI(["doctor"], { GALDOR_DB: join(workDir, "doc/traces.db") });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("galdor doctor");
    expect(r.stdout).toContain("✓ trace store");
    expect(r.stdout).toContain("is writable");
  });

  test("fails (exit 1) when the trace store location is not writable", async () => {
    const r = await runCLI(["doctor"], { GALDOR_DB: "/nonexistent-root-xyz/sub/traces.db" });
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("✗ trace store");
    expect(r.stderr).toContain("one or more checks failed");
  });

  test("--help prints usage and exits 0 without touching the DB", async () => {
    const r = await runCLI(["doctor", "--help"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("galdor doctor");
  });
});

describe("version", () => {
  test("-v prints the version", async () => {
    const r = await runCLI(["-v"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("galdor ");
  });
});

describe("weave (svg/json/check)", () => {
  async function seedWeaveDB(name: string): Promise<string> {
    const db = join(workDir, name);
    const st = Store.open(db);
    const g = new Graph<{ n: number }>()
      .addNode("check", (s) => s)
      .addNode("approve", (s) => s)
      .addEdge(START, "check")
      .addConditionalEdges("check", () => "ok", { ok: "approve", deny: END })
      .addEdge("approve", END)
      .compile();
    st.setGraphSpec("run-1", JSON.stringify(g.inspect()));
    st.checkpoint("TRUNCATE");
    st.close();
    return db;
  }

  test("--check validates a well-formed topology (exit 0)", async () => {
    const db = await seedWeaveDB("weave-check.db");
    const r = await runCLI(["weave", "run-1", "--db", db, "--check"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("topology OK: 2 node(s), 2 static + 1 conditional edge(s)");
  });

  test("--format json emits the raw spec", async () => {
    const db = await seedWeaveDB("weave-json.db");
    const r = await runCLI(["weave", "run-1", "--db", db, "--format", "json"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).entry).toBe("check");
  });

  test("--format svg writes an SVG to -o FILE", async () => {
    const db = await seedWeaveDB("weave-svg.db");
    const out = join(workDir, "topo.svg");
    const r = await runCLI(["weave", "run-1", "--db", db, "--format", "svg", "-o", out]);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain(`wrote ${out}`);
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(out, "utf8")).toContain("<svg");
  });

  test("open failure exits 70", async () => {
    const r = await runCLI(["weave", "run-1", "--db", "/no/such/dir/x.db"]);
    expect(r.code).toBe(70);
  });
});

describe("spellbook", () => {
  let spellsDir: string;
  beforeAll(async () => {
    const { mkdirSync } = await import("node:fs");
    spellsDir = join(workDir, "spells");
    mkdirSync(join(spellsDir, "greet"), { recursive: true });
    await writeFile(join(spellsDir, "greet", "v1.md"), "Hello {{.name}} v1");
    await writeFile(join(spellsDir, "greet", "v2.md"), "Hi {{.name}}!! v2");
  });

  test("list uses $GALDOR_SPELLBOOK by default", async () => {
    const r = await runCLI(["spellbook", "list"], { GALDOR_SPELLBOOK: spellsDir });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("greet");
    expect(r.stdout).toContain("v2");
  });

  test("render interpolates --data", async () => {
    const r = await runCLI(["spellbook", "render", "greet", "v1", "--dir", spellsDir, "--data", '{"name":"Ada"}']);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe("Hello Ada v1");
  });

  test("diff compares two versions", async () => {
    const r = await runCLI(["spellbook", "diff", "greet", "v1", "v2", "--dir", spellsDir]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("--- greet@v1");
    expect(r.stdout).toContain("+++ greet@v2");
    expect(r.stdout).toContain("- Hello {{.name}} v1");
    expect(r.stdout).toContain("+ Hi {{.name}}!! v2");
  });

  test("a missing spell exits 1", async () => {
    const r = await runCLI(["spellbook", "show", "nope", "--dir", spellsDir]);
    expect(r.code).toBe(1);
  });
});

describe("mcp", () => {
  test("ls lists the builtin tools of a stdio server", async () => {
    const r = await runCLI([
      "mcp",
      "ls",
      "--",
      process.execPath,
      MAIN,
      "mcp",
      "serve",
      "--base-dir",
      "/tmp",
      "--allow-host",
      "example.com",
    ]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("galdor-builtins");
    for (const t of ["time", "math", "http_get", "file_read"]) expect(r.stdout).toContain(t);
  });

  test("call invokes a builtin over stdio", async () => {
    const r = await runCLI(["mcp", "call", "math", '{"op":"add","a":2,"b":3}', "--", process.execPath, MAIN, "mcp", "serve"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('"result":5');
  });

  test("an unknown subcommand is a usage error (exit 64)", async () => {
    const r = await runCLI(["mcp", "bogus"]);
    expect(r.code).toBe(64);
  });
});

describe("scry tail interval", () => {
  test("rejects a sub-10ms interval (exit 64)", async () => {
    const db = join(workDir, "tail.db");
    Store.open(db).close();
    const r = await runCLI(["scry", "tail", "--db", db, "--interval", "5ms"]);
    expect(r.code).toBe(64);
    expect(r.stderr).toContain("interval too small");
  });

  test("rejects a non-duration interval (exit 64)", async () => {
    const db = join(workDir, "tail.db");
    Store.open(db).close();
    const r = await runCLI(["scry", "tail", "--db", db, "--interval", "abc"]);
    expect(r.code).toBe(64);
    expect(r.stderr).toContain("invalid --interval");
  });
});

describe("scry show", () => {
  test("names the provider of spans recorded in the current and the earlier form", async () => {
    const db = join(workDir, "show.db");
    const st = Store.open(db);
    const base = {
      traceId: "t1",
      statusCode: "ok" as const,
      statusMessage: "",
      events: [],
      runId: "",
      endTimeUnixNano: 1_700_000_000_900_000_000n,
    };
    st.insertSpans([
      {
        ...base,
        spanId: "root",
        parentSpanId: "",
        name: "invoke_workflow",
        runId: "run-show",
        startTimeUnixNano: 1_700_000_000_000_000_000n,
        attributes: { "gen_ai.operation.name": "invoke_workflow" },
      },
      {
        ...base,
        spanId: "a",
        parentSpanId: "root",
        name: "chat claude-haiku-5-5",
        startTimeUnixNano: 1_700_000_000_100_000_000n,
        attributes: { "gen_ai.operation.name": "chat", "gen_ai.provider.name": "anthropic", "gen_ai.usage.input_tokens": 12 },
      },
      {
        ...base,
        spanId: "b",
        parentSpanId: "root",
        name: "galdor.provider.generate",
        startTimeUnixNano: 1_700_000_000_200_000_000n,
        attributes: { "galdor.provider.name": "openai" },
      },
    ]);
    st.close();
    const r = await runCLI(["scry", "show", "run-show", "--db", db]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("chat claude-haiku-5-5");
    expect(r.stdout).toContain("provider=anthropic");
    expect(r.stdout).toContain("in=12");
    expect(r.stdout).toContain("provider=openai");
  });
});

describe("config-driven verbs (YAML version: 1)", () => {
  test("cast runs a ReAct agent from a YAML agent block", async () => {
    const srv = mockOpenAI(["done from cast"]);
    const cfg = join(workDir, "agent.yaml");
    await writeFile(
      cfg,
      ["version: 1", "agent:", "  provider: openai", "  model: mock", `  base_url: ${srv.baseURL}`, "  system: be terse"].join("\n"),
    );
    try {
      const r = await runCLI(["cast", "-c", cfg, "hi"], { OPENAI_API_KEY: "dummy" });
      expect(r.code).toBe(0);
      expect(r.stdout.trim()).toBe("done from cast");
    } finally {
      srv.stop();
    }
  });

  test("cast runs an OpenAI-compatible alias (groq) via providerset", async () => {
    // Aliases (and the native google/bedrock adapters) are reachable now that
    // the CLI resolves providers through @galdor/providerset, not just
    // anthropic/openai. The alias routes to the OpenAI adapter with our base_url.
    const srv = mockOpenAI(["done via groq"]);
    const cfg = join(workDir, "alias.yaml");
    await writeFile(cfg, ["version: 1", "agent:", "  provider: groq", "  model: mock", `  base_url: ${srv.baseURL}`].join("\n"));
    try {
      const r = await runCLI(["cast", "-c", cfg, "hi"], { GROQ_API_KEY: "dummy" });
      expect(r.code).toBe(0);
      expect(r.stdout.trim()).toBe("done via groq");
    } finally {
      srv.stop();
    }
  });

  test("cast runs deepseek through its native adapter via providerset", async () => {
    // deepseek is a native adapter, not an OpenAI-compatible alias: the
    // request carries DeepSeek's own thinking switch.
    let body: { thinking?: unknown } = {};
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        body = (await req.json()) as typeof body;
        return Response.json({
          model: "mock",
          choices: [{ index: 0, message: { role: "assistant", content: "done via deepseek" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        });
      },
    });
    const cfg = join(workDir, "deepseek.yaml");
    await writeFile(
      cfg,
      ["version: 1", "agent:", "  provider: deepseek", "  model: mock", `  base_url: http://127.0.0.1:${server.port}`].join("\n"),
    );
    try {
      const r = await runCLI(["cast", "-c", cfg, "hi"], { DEEPSEEK_API_KEY: "dummy" });
      expect(r.code).toBe(0);
      expect(r.stdout.trim()).toBe("done via deepseek");
      expect(body.thinking).toEqual({ type: "disabled" });
    } finally {
      server.stop(true);
    }
  });

  test("trial runs a suite and honors min_pass (exit 0)", async () => {
    const srv = mockOpenAI(["hello world"]);
    const cfg = join(workDir, "suite.yaml");
    await writeFile(
      cfg,
      [
        "version: 1",
        "dataset:",
        "  name: smoke",
        "  version: v1",
        "  cases:",
        "    - id: a",
        "      input: say hi",
        "      expected: hello",
        "scorers:",
        "  - type: contains",
        "  - type: regex",
        "    pattern: ^hello",
        "subject:",
        "  provider: openai",
        "  model: mock",
        `  base_url: ${srv.baseURL}`,
        "min_pass: 0.5",
      ].join("\n"),
    );
    try {
      const r = await runCLI(["trial", "-c", cfg], { OPENAI_API_KEY: "dummy" });
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("Pass rate: 100.0%");
    } finally {
      srv.stop();
    }
  });

  test("trial --json emits the report as JSON", async () => {
    const srv = mockOpenAI(["nope"]);
    const cfg = join(workDir, "suite2.yaml");
    await writeFile(
      cfg,
      [
        "version: 1",
        "dataset:",
        "  name: smoke",
        "  cases:",
        "    - id: a",
        "      input: say hi",
        "      expected: hello",
        "scorers:",
        "  - type: exact",
        "subject:",
        "  provider: openai",
        "  model: mock",
        `  base_url: ${srv.baseURL}`,
        "min_pass: 1.0",
      ].join("\n"),
    );
    try {
      const r = await runCLI(["trial", "-c", cfg, "--json"], { OPENAI_API_KEY: "dummy" });
      expect(r.code).toBe(1); // below threshold
      expect(JSON.parse(r.stdout).dataset).toBe("smoke");
    } finally {
      srv.stop();
    }
  });

  test("a config missing version: 1 is a setup error (exit 2)", async () => {
    const cfg = join(workDir, "nover.yaml");
    await writeFile(cfg, ["agent:", "  provider: openai", "  model: mock"].join("\n"));
    const r = await runCLI(["cast", "-c", cfg, "hi"], { OPENAI_API_KEY: "dummy" });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("missing required `version: 1`");
  });
});

describe("compiled binary", () => {
  test("opens a span store and reports the package version", async () => {
    const bin = join(workDir, "galdor-bin");
    const build = Bun.spawnSync([process.execPath, "build", "--compile", MAIN, "--outfile", bin], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(build.exitCode).toBe(0);

    const db = join(workDir, "binary.db");
    Store.open(db).close();
    const list = Bun.spawnSync([bin, "scry", "list", "--db", db], { stdout: "pipe", stderr: "pipe" });
    expect(list.stderr.toString()).toBe("");
    expect(list.exitCode).toBe(0);

    const { version } = (await Bun.file(join(import.meta.dir, "..", "package.json")).json()) as { version: string };
    const ver = Bun.spawnSync([bin, "version"], { stdout: "pipe" });
    expect(ver.stdout.toString()).toStartWith(`galdor ${version} `);
  }, 60_000);
});

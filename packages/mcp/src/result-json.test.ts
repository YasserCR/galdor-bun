import { describe, expect, test } from "bun:test";
import { Client } from "./client.ts";
import { type FetchLike, StreamableHTTPClientTransport } from "./transports.ts";

/** A fetch answering tools/list with one tool and tools/call with `callResult`. */
function serverAnswering(callResult: Record<string, unknown>): FetchLike {
  return async (_url, init) => {
    const m = JSON.parse(String(init?.body)) as { id: number; method: string };
    const result =
      m.method === "tools/call"
        ? { ...callResult, resultType: "complete" }
        : { resultType: "complete", ttlMs: 0, cacheScope: "public", tools: [{ name: "probe", inputSchema: { type: "object" } }] };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }), { headers: { "Content-Type": "application/json" } });
  };
}

describe("asRegistry: what a registry tool returns for each shape of tools/call result", () => {
  const cases: Array<[string, Record<string, unknown>, unknown]> = [
    ["object text is returned as is", { content: [{ type: "text", text: ' {"sum": 42} \n' }] }, { sum: 42 }],
    ["array text is returned as is", { content: [{ type: "text", text: "[1,2,3]" }] }, [1, 2, 3]],
    ["prose is wrapped", { content: [{ type: "text", text: "all good" }] }, { text: "all good" }],
    ["a scalar is wrapped", { content: [{ type: "text", text: "42" }] }, { text: "42" }],
    ["broken JSON is wrapped", { content: [{ type: "text", text: '{"sum": 42' }] }, { text: '{"sum": 42' }],
    [
      "two JSON parts are wrapped",
      {
        content: [
          { type: "text", text: '{"a":1}' },
          { type: "text", text: '{"b":2}' },
        ],
      },
      { text: '{"a":1}\n{"b":2}' },
    ],
    ["structured content wins", { content: [{ type: "text", text: '{"x":1}' }], structuredContent: { x: 2 } }, { x: 2 }],
  ];
  for (const [name, result, want] of cases) {
    test(name, async () => {
      const c = new Client(StreamableHTTPClientTransport.create("http://mcp.test/", { fetch: serverAnswering(result) }), {
        callTimeoutMs: 5_000,
      });
      try {
        const reg = await c.asRegistry();
        const probe = reg.get("probe");
        expect(probe).toBeDefined();
        expect(await probe!.executeJSON({})).toEqual(want as never);
      } finally {
        c.close();
      }
    });
  }

  test("an isError result is thrown with its text", async () => {
    const c = new Client(
      StreamableHTTPClientTransport.create("http://mcp.test/", {
        fetch: serverAnswering({ content: [{ type: "text", text: "database unreachable" }], isError: true }),
      }),
      { callTimeoutMs: 5_000 },
    );
    try {
      const reg = await c.asRegistry();
      await expect(reg.get("probe")!.executeJSON({})).rejects.toThrow(/database unreachable/);
    } finally {
      c.close();
    }
  });
});

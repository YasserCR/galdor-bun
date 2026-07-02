/**
 * Tests for the Google (Gemini) embedder against an ephemeral local server
 * impersonating the `:batchEmbedContents` endpoint.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { newEmbedder } from "./embed.ts";

let server: { stop(): void; url: string } | undefined;

afterEach(() => {
  server?.stop();
  server = undefined;
});

function serve(handler: (req: Request) => Response | Promise<Response>): string {
  const s = Bun.serve({ port: 0, fetch: handler });
  server = { stop: () => s.stop(true), url: `http://localhost:${s.port}` };
  return server.url;
}

describe("GoogleEmbedder", () => {
  test("batches requests, sends x-goog-api-key, returns vectors in order", async () => {
    let received: any;
    let key = "";
    let path = "";
    const url = serve(async (req) => {
      received = await req.json();
      key = req.headers.get("x-goog-api-key") ?? "";
      path = new URL(req.url).pathname;
      return Response.json({ embeddings: [{ values: [0.1, 0.2] }, { values: [0.3, 0.4] }] });
    });
    const embedder = newEmbedder({ apiKey: "AIza-test", baseURL: url });
    const vecs = await embedder.embed(["first", "second"]);

    expect(key).toBe("AIza-test");
    expect(path).toContain("/models/text-embedding-004:batchEmbedContents");
    expect(received.requests).toHaveLength(2);
    expect(received.requests[0].content.parts[0].text).toBe("first");
    expect(received.requests[0].outputDimensionality).toBeUndefined(); // not sent by default
    expect(vecs).toEqual([
      [0.1, 0.2],
      [0.3, 0.4],
    ]);
  });

  test("dimensions(): default 768; explicit dim is sent as outputDimensionality", async () => {
    expect(newEmbedder({ apiKey: "k" }).dimensions()).toBe(768);
    let received: any;
    const url = serve(async (req) => {
      received = await req.json();
      return Response.json({ embeddings: [{ values: [1, 2, 3, 4] }] });
    });
    const embedder = newEmbedder({ apiKey: "k", dimensions: 4, baseURL: url });
    expect(embedder.dimensions()).toBe(4);
    await embedder.embed(["x"]);
    expect(received.requests[0].outputDimensionality).toBe(4);
  });

  test("empty input is a no-op", async () => {
    let called = false;
    const url = serve(() => {
      called = true;
      return Response.json({ embeddings: [] });
    });
    expect(await newEmbedder({ apiKey: "k", baseURL: url }).embed([])).toEqual([]);
    expect(called).toBe(false);
  });

  test("throws on non-2xx and on a wrong vector count", async () => {
    const bad = serve(() => new Response("nope", { status: 403 }));
    await expect(newEmbedder({ apiKey: "k", baseURL: bad }).embed(["x"])).rejects.toThrow();
    server?.stop();
    const wrong = serve(() => Response.json({ embeddings: [{ values: [1] }] }));
    await expect(newEmbedder({ apiKey: "k", baseURL: wrong }).embed(["a", "b"])).rejects.toThrow(/1 vectors for 2/);
  });

  test("requires an apiKey", () => {
    expect(() => newEmbedder({ apiKey: "" })).toThrow(/apiKey/);
  });
});

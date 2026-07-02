/**
 * Tests for the OpenAI embedder, each pointing the embedder at an ephemeral
 * local server that impersonates the `/embeddings` endpoint.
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

describe("OpenAIEmbedder", () => {
  test("posts model + input and returns vectors in input order", async () => {
    let received: any;
    let auth = "";
    const url = serve(async (req) => {
      received = await req.json();
      auth = req.headers.get("authorization") ?? "";
      // Return out of order to prove the embedder reorders by `index`.
      return Response.json({
        model: "text-embedding-3-small",
        data: [
          { index: 1, embedding: [0.3, 0.4] },
          { index: 0, embedding: [0.1, 0.2] },
        ],
      });
    });

    const embedder = newEmbedder({ apiKey: "sk-test", baseURL: url });
    const vecs = await embedder.embed(["first", "second"]);

    expect(auth).toBe("Bearer sk-test");
    expect(received.model).toBe("text-embedding-3-small");
    expect(received.input).toEqual(["first", "second"]);
    expect(received.dimensions).toBeUndefined(); // not sent unless explicitly configured
    expect(vecs).toEqual([
      [0.1, 0.2],
      [0.3, 0.4],
    ]);
  });

  test("dimensions(): default is 1536; explicit dim is sent and reported", async () => {
    expect(newEmbedder({ apiKey: "k" }).dimensions()).toBe(1536);

    let received: any;
    const url = serve(async (req) => {
      received = await req.json();
      return Response.json({ data: [{ index: 0, embedding: [1, 2, 3, 4] }] });
    });
    const embedder = newEmbedder({ apiKey: "k", dimensions: 4, baseURL: url });
    expect(embedder.dimensions()).toBe(4);
    await embedder.embed(["x"]);
    expect(received.dimensions).toBe(4);
  });

  test("empty input is a no-op (no request)", async () => {
    let called = false;
    const url = serve(() => {
      called = true;
      return Response.json({ data: [] });
    });
    const out = await newEmbedder({ apiKey: "k", baseURL: url }).embed([]);
    expect(out).toEqual([]);
    expect(called).toBe(false);
  });

  test("throws on a non-2xx response", async () => {
    const url = serve(() => new Response(JSON.stringify({ error: { message: "bad" } }), { status: 401 }));
    await expect(newEmbedder({ apiKey: "k", baseURL: url }).embed(["x"])).rejects.toThrow();
  });

  test("throws when the count of returned vectors is wrong", async () => {
    const url = serve(() => Response.json({ data: [{ index: 0, embedding: [1] }] }));
    await expect(newEmbedder({ apiKey: "k", baseURL: url }).embed(["a", "b"])).rejects.toThrow(/1 vectors for 2/);
  });

  test("requires an apiKey", () => {
    expect(() => newEmbedder({ apiKey: "" })).toThrow(/apiKey/);
  });
});

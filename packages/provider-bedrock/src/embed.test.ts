/**
 * Tests for the Bedrock embedder. Each points the embedder at an ephemeral
 * local server impersonating the Bedrock Runtime InvokeModel endpoint, using
 * static credentials so requests sign deterministically.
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

const CREDS = { region: "us-east-1", accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret" };

describe("BedrockEmbedder (Titan)", () => {
  test("invokes once per text, sends dimensions+normalize, returns vectors in order", async () => {
    const seen: any[] = [];
    let signed = false;
    const url = serve(async (req) => {
      signed = (req.headers.get("authorization") ?? "").startsWith("AWS4-HMAC-SHA256");
      const body = (await req.json()) as { inputText: string };
      seen.push(body);
      // Echo a 4-dim vector derived from the input length.
      return Response.json({ embedding: [body.inputText.length, 0, 0, 0] });
    });
    const embedder = newEmbedder({ ...CREDS, model: "amazon.titan-embed-text-v2:0", dim: 4, baseURL: url });
    const vecs = await embedder.embed(["ab", "abcd"]);

    expect(signed).toBe(true);
    expect(seen).toHaveLength(2); // one InvokeModel per text
    expect(seen[0]).toEqual({ inputText: "ab", dimensions: 4, normalize: true });
    expect(vecs).toEqual([
      [2, 0, 0, 0],
      [4, 0, 0, 0],
    ]);
    expect(embedder.dimensions()).toBe(4);
  });

  test("titan v1 omits dimensions/normalize", async () => {
    let body: any;
    const url = serve(async (req) => {
      body = await req.json();
      return Response.json({ embedding: [1] });
    });
    await newEmbedder({ ...CREDS, model: "amazon.titan-embed-text-v1", baseURL: url }).embed(["x"]);
    expect(body).toEqual({ inputText: "x" });
  });

  test("throws when Titan returns the wrong dimension", async () => {
    const url = serve(() => Response.json({ embedding: [1, 2] }));
    await expect(newEmbedder({ ...CREDS, dim: 4, baseURL: url }).embed(["x"])).rejects.toThrow(/2 dims, want 4/);
  });
});

describe("BedrockEmbedder (Cohere)", () => {
  test("batches texts and sends input_type", async () => {
    let body: any;
    const url = serve(async (req) => {
      body = await req.json();
      return Response.json({ embeddings: body.texts.map((_: string, i: number) => [i, i]) });
    });
    const embedder = newEmbedder({ ...CREDS, model: "cohere.embed-multilingual-v3", baseURL: url });
    const vecs = await embedder.embed(["a", "b", "c"]);
    expect(body.input_type).toBe("search_document");
    expect(body.texts).toEqual(["a", "b", "c"]);
    expect(vecs).toEqual([
      [0, 0],
      [1, 1],
      [2, 2],
    ]);
  });
});

describe("BedrockEmbedder config", () => {
  test("empty input is a no-op", async () => {
    let called = false;
    const url = serve(() => {
      called = true;
      return Response.json({ embedding: [] });
    });
    expect(await newEmbedder({ ...CREDS, baseURL: url }).embed([])).toEqual([]);
    expect(called).toBe(false);
  });

  test("requires a region", () => {
    expect(() => newEmbedder({ region: "" })).toThrow(/region/);
  });

  test("constructs with only a region (default AWS chain)", () => {
    expect(() => newEmbedder({ region: "us-east-1" })).not.toThrow();
  });

  test("rejects an unsupported model family at construction instead of defaulting to Titan", () => {
    expect(() => newEmbedder({ ...CREDS, model: "meta.llama-embed-v1" })).toThrow(/unsupported embedding model/);
  });

  test("Titan v1 omits the v2-only dimensions/normalize fields", async () => {
    const seen: any[] = [];
    const url = serve(async (req) => {
      seen.push(await req.json());
      return Response.json({ embedding: [1, 2, 3] });
    });
    await newEmbedder({ ...CREDS, model: "amazon.titan-embed-text-v1", baseURL: url }).embed(["x"]);
    expect(seen[0]).toEqual({ inputText: "x" }); // no dimensions/normalize
  });

  test("retries a throttling (429) response and then succeeds", async () => {
    let calls = 0;
    const url = serve(async (req) => {
      calls++;
      if (calls === 1) {
        return new Response(JSON.stringify({ __type: "ThrottlingException", message: "slow down" }), {
          status: 429,
          headers: { "x-amzn-errortype": "ThrottlingException" },
        });
      }
      const body = (await req.json()) as { inputText: string };
      return Response.json({ embedding: [body.inputText.length, 0, 0, 0] });
    });
    const vecs = await newEmbedder({ ...CREDS, model: "amazon.titan-embed-text-v2:0", dim: 4, baseURL: url }).embed(["ab"]);
    expect(calls).toBe(2); // first throttled, retried once
    expect(vecs).toEqual([[2, 0, 0, 0]]);
  });
});

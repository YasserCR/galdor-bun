import { afterEach, describe, expect, test } from "bun:test";
import { APIError, collectStream, RateLimitError } from "@galdor/core/provider";
import { userMessage } from "@galdor/core/schema";
import { buildRequest } from "./convert.ts";
import { errorCodeText, formatErrorMetadata, MAX_ERROR_BODY_LEN, truncateBody } from "./errors.ts";
import { newOpenAI } from "./index.ts";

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

async function generateError(url: string, name?: string): Promise<APIError> {
  const p = newOpenAI({ apiKey: "sk-test", baseURL: url, ...(name ? { name } : {}) });
  try {
    await p.generate({ model: "glm-4", messages: [userMessage("hi")] });
  } catch (e) {
    expect(e).toBeInstanceOf(APIError);
    return e as APIError;
  }
  throw new Error("generate succeeded against a failing server");
}

describe("error envelope", () => {
  // OpenRouter answers a rate limit with a numeric error.code where the API
  // documents a string; the message and the classification must survive it.
  test("keeps the message when error.code is a number", async () => {
    const url = serve(() => Response.json({ error: { code: 429, message: "rate limited upstream" } }, { status: 429 }));
    const err = await generateError(url);
    expect(err.message).toBe("rate limited upstream");
    expect(err).toBeInstanceOf(RateLimitError);
  });

  // A gateway routing to a third-party upstream puts a generic top-level
  // message next to error.metadata carrying the actual cause.
  test("appends the upstream cause from error.metadata", async () => {
    const url = serve(() =>
      Response.json(
        {
          error: {
            code: 502,
            message: "Provider returned error",
            metadata: { raw: '{"error":{"message":"model overloaded"}}', provider_name: "Zhipu" },
          },
        },
        { status: 502 },
      ),
    );
    const err = await generateError(url);
    for (const want of ["Provider returned error", "upstream Zhipu", "model overloaded"]) {
      expect(err.message).toContain(want);
    }
  });

  // A body that is not the expected envelope is still the only account of the
  // failure; it must reach the caller instead of a bare status.
  test("keeps a body that is not an error envelope", async () => {
    const url = serve(() => new Response("<html>gateway exploded</html>", { status: 502 }));
    const err = await generateError(url);
    expect(err.message).toContain("gateway exploded");
  });

  test("falls back to the status for an empty body", async () => {
    const url = serve(() => new Response("", { status: 502 }));
    const err = await generateError(url, "openrouter");
    expect(err.message).toBe("openrouter: HTTP 502");
  });
});

describe("Config.name", () => {
  test("is reported by name() and carried on every error", async () => {
    const url = serve(() => Response.json({ error: { message: "Provider returned error" } }, { status: 502 }));
    const p = newOpenAI({ apiKey: "sk-test", baseURL: url, name: "openrouter" });
    expect(p.name()).toBe("openrouter");
    const err = await generateError(url, "openrouter");
    expect(err.provider).toBe("openrouter");
  });

  test("defaults to openai, and a blank name counts as unset", () => {
    expect(newOpenAI({ apiKey: "sk-test" }).name()).toBe("openai");
    expect(newOpenAI({ apiKey: "sk-test", name: "  " }).name()).toBe("openai");
  });

  test("names in-stream error frames too", async () => {
    const url = serve(
      () =>
        new Response(`data: {"error":{"type":"server_error","code":500,"message":"upstream died"}}\n\n`, {
          headers: { "content-type": "text/event-stream" },
        }),
    );
    const p = newOpenAI({ apiKey: "sk-test", baseURL: url, name: "openrouter" });
    const err = await collectStream(p.stream({ model: "glm-4", messages: [userMessage("hi")] })).catch((e) => e);
    expect(err).toBeInstanceOf(APIError);
    expect((err as APIError).provider).toBe("openrouter");
    expect((err as APIError).message).toBe("upstream died");
  });
});

describe("formatErrorMetadata", () => {
  // The metadata shapes gateways send: the documented {provider_name, raw}
  // pair, partial variants, and junk.
  const cases: Array<[string, unknown, string]> = [
    ["absent", undefined, ""],
    ["null", null, ""],
    ["empty object", {}, ""],
    ["name and raw string", { provider_name: "Zhipu", raw: "model overloaded" }, "upstream Zhipu: model overloaded"],
    ["name only", { provider_name: "Zhipu" }, "upstream Zhipu"],
    ["raw object only", { raw: { code: 500 } }, 'upstream: {"code":500}'],
    ["unexpected shape", [1, 2], "metadata: [1,2]"],
    ["non-string name", { provider_name: 7, raw: "x" }, 'metadata: {"provider_name":7,"raw":"x"}'],
  ];
  for (const [name, input, want] of cases) {
    test(name, () => expect(formatErrorMetadata(input)).toBe(want));
  }
});

describe("truncateBody", () => {
  test("caps a long body and says so", () => {
    const got = truncateBody("x".repeat(MAX_ERROR_BODY_LEN + 100));
    expect(got.length).toBeLessThanOrEqual(MAX_ERROR_BODY_LEN + "... (truncated)".length);
    expect(got.endsWith("... (truncated)")).toBe(true);
  });

  test("leaves a short body alone", () => expect(truncateBody("ok")).toBe("ok"));
});

describe("errorCodeText", () => {
  test("accepts the shapes gateways send", () => {
    expect(errorCodeText("context_length_exceeded")).toBe("context_length_exceeded");
    expect(errorCodeText(429)).toBe("429");
    expect(errorCodeText(null)).toBeUndefined();
    expect(errorCodeText("")).toBe("");
  });
});

describe("token cap", () => {
  // OpenAI retired max_tokens and its newer models reject it; the gateways that
  // speak this API mostly know only max_tokens. The field follows the endpoint.
  const req = { model: "gpt-5", maxTokens: 300, messages: [userMessage("hola")] };

  test("buildRequest picks the field", () => {
    const toOpenAI = buildRequest(req, false, true);
    expect(toOpenAI.max_tokens).toBeUndefined();
    expect(toOpenAI.max_completion_tokens).toBe(300);
    const toGateway = buildRequest(req, false, false);
    expect(toGateway.max_completion_tokens).toBeUndefined();
    expect(toGateway.max_tokens).toBe(300);
  });

  test("reasoning mode sends max_completion_tokens to either endpoint", () => {
    const reasoning = { ...req, reasoning: { enabled: true } };
    for (const completionTokens of [true, false]) {
      const out = buildRequest(reasoning, false, completionTokens);
      expect(out.max_tokens).toBeUndefined();
      expect(out.max_completion_tokens).toBe(300);
    }
  });

  test("a gateway endpoint is sent max_tokens", async () => {
    let received: Record<string, unknown> = {};
    const url = serve(async (r) => {
      received = (await r.json()) as Record<string, unknown>;
      return Response.json({ model: "m", choices: [{ index: 0, message: { role: "assistant", content: "ok" } }] });
    });
    const p = newOpenAI({ apiKey: "sk-test", baseURL: url });
    await p.generate(req);
    expect(received.max_tokens).toBe(300);
    expect(received.max_completion_tokens).toBeUndefined();
  });

  test("OpenAI's own endpoint is sent max_completion_tokens", async () => {
    const realFetch = globalThis.fetch;
    let received: Record<string, unknown> = {};
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      received = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({ model: "m", choices: [{ index: 0, message: { role: "assistant", content: "ok" } }] });
    }) as typeof fetch;
    try {
      await newOpenAI({ apiKey: "sk-test" }).generate(req);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(received.max_completion_tokens).toBe(300);
    expect(received.max_tokens).toBeUndefined();
  });
});

describe("a 2xx that is not a stream", () => {
  // A plain JSON reply from an endpoint that ignored stream:true, an error
  // envelope or an HTML page used to read as an empty stream, which the
  // consumer took for an empty answer.
  test("fails with the body in the message", async () => {
    const url = serve(() => Response.json({ error: { message: "stream not supported here" } }));
    const p = newOpenAI({ apiKey: "sk-test", baseURL: url, name: "minimax" });
    const err = await collectStream(p.stream({ model: "gpt-5", messages: [userMessage("hola")] })).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("stream not supported here");
    expect((err as Error).message.startsWith("minimax:")).toBe(true);
  });

  test("an empty body says so", async () => {
    const url = serve(() => new Response(""));
    const p = newOpenAI({ apiKey: "sk-test", baseURL: url });
    const err = await collectStream(p.stream({ model: "gpt-5", messages: [userMessage("hola")] })).catch((e) => e);
    expect((err as Error).message).toBe("openai: the endpoint answered without a stream and with an empty body");
  });

  test("a stream with frames still ends cleanly", async () => {
    const url = serve(
      () =>
        new Response(
          `id: 1\nretry: 100\n: keep-alive\n\ndata: {"model":"m","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const p = newOpenAI({ apiKey: "sk-test", baseURL: url });
    const resp = await collectStream(p.stream({ model: "m", messages: [userMessage("hola")] }));
    expect(resp.stopReason).toBe("end_turn");
  });
});

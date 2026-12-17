/**
 * Tests for the provider factory: native adapters, OpenAI-compatible aliases
 * (base URL + no-auth placeholder), bedrock region resolution, and fromEnv.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { fromEnv, newProvider, openAICompatBaseURLs, parseTimeoutMs } from "./index.ts";

describe("newProvider — native adapters", () => {
  test("constructs anthropic / openai / google by name", () => {
    expect(newProvider({ provider: "anthropic", apiKey: "k" }).name()).toBe("anthropic");
    expect(newProvider({ provider: "OpenAI", apiKey: "k" }).name()).toBe("openai"); // case-insensitive
    expect(newProvider({ provider: " google ", apiKey: "k" }).name()).toBe("google"); // trimmed
  });

  test("openai-responses is the openai adapter over the Responses API", async () => {
    let path = "";
    const s = Bun.serve({
      port: 0,
      fetch: (req) => {
        path = new URL(req.url).pathname;
        return Response.json({ id: "resp_1", model: "m", status: "completed", output: [] });
      },
    });
    try {
      const p = newProvider({ provider: "openai-responses", apiKey: "k", baseURL: `http://localhost:${s.port}` });
      expect(p.name()).toBe("openai");
      await p.generate({ model: "m", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] });
      expect(path).toBe("/responses");
    } finally {
      s.stop(true);
    }
  });

  test("bedrock uses region from config or $AWS_REGION; errors without one", () => {
    expect(newProvider({ provider: "bedrock", region: "us-east-1" }).name()).toBe("bedrock");
    const prev = process.env.AWS_REGION;
    delete process.env.AWS_REGION;
    delete process.env.AWS_DEFAULT_REGION;
    expect(() => newProvider({ provider: "bedrock" })).toThrow(/region/);
    if (prev) process.env.AWS_REGION = prev;
  });
});

describe("newProvider — OpenAI-compatible aliases", () => {
  test("every alias resolves to the openai adapter under its own name", () => {
    for (const alias of Object.keys(openAICompatBaseURLs)) {
      expect(newProvider({ provider: alias, apiKey: "k" }).name()).toBe(alias);
    }
  });

  test("a baseURL override keeps the alias as the name", () => {
    expect(newProvider({ provider: "groq", apiKey: "k", baseURL: "https://internal.example.com/v1" }).name()).toBe("groq");
  });

  test("self-hosted aliases (vllm, ollama) construct without a key", () => {
    expect(() => newProvider({ provider: "vllm" })).not.toThrow();
    expect(() => newProvider({ provider: "ollama" })).not.toThrow();
  });

  test("the alias base-url table matches the documented endpoints", () => {
    expect(openAICompatBaseURLs.groq).toBe("https://api.groq.com/openai/v1");
    expect(openAICompatBaseURLs.deepseek).toBe("https://api.deepseek.com/v1");
    expect(openAICompatBaseURLs.ollama).toBe("http://localhost:11434/v1");
  });
});

describe("newProvider — errors", () => {
  test("empty and unknown provider names throw", () => {
    expect(() => newProvider({ provider: "" })).toThrow(/provider is required/);
    expect(() => newProvider({ provider: "nope" })).toThrow(/unknown provider/);
  });
});

describe("fromEnv", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env.LLM_PROVIDER = saved.LLM_PROVIDER;
    process.env.LLM_API_KEY = saved.LLM_API_KEY;
    process.env.LLM_BASE_URL = saved.LLM_BASE_URL;
  });

  test("reads LLM_PROVIDER / LLM_API_KEY and builds the provider", () => {
    process.env.LLM_PROVIDER = "openai";
    process.env.LLM_API_KEY = "sk-x";
    expect(fromEnv().name()).toBe("openai");
  });

  test("throws when LLM_PROVIDER is unset", () => {
    delete process.env.LLM_PROVIDER;
    expect(() => fromEnv()).toThrow(/LLM_PROVIDER/);
  });
});

describe("parseTimeoutMs (LLM_HTTP_TIMEOUT)", () => {
  test("parses ms, s, and bare-seconds forms", () => {
    expect(parseTimeoutMs("500ms")).toBe(500);
    expect(parseTimeoutMs("30s")).toBe(30_000);
    expect(parseTimeoutMs("1.5s")).toBe(1500);
    expect(parseTimeoutMs("30")).toBe(30_000); // bare number is interpreted as seconds
  });

  test("parses minute/hour units and compounds", () => {
    expect(parseTimeoutMs("2m")).toBe(120_000);
    expect(parseTimeoutMs("1h")).toBe(3_600_000);
    expect(parseTimeoutMs("1h30m")).toBe(5_400_000);
    expect(parseTimeoutMs("2h45m")).toBe(9_900_000);
    expect(parseTimeoutMs("90s")).toBe(90_000);
    expect(parseTimeoutMs("1m30s")).toBe(90_000);
  });

  test("returns 0 only for an empty (unset) value", () => {
    expect(parseTimeoutMs("")).toBe(0);
    expect(parseTimeoutMs("   ")).toBe(0);
  });

  test("throws on a genuinely invalid value instead of silently defaulting", () => {
    expect(() => parseTimeoutMs("soon")).toThrow(/expected a duration/);
    expect(() => parseTimeoutMs("30x")).toThrow(/expected a duration/);
    expect(() => parseTimeoutMs("1.5")).toThrow(/expected a duration/); // bare must be integer seconds
  });

  test("rejects non-positive durations", () => {
    expect(() => parseTimeoutMs("0")).toThrow(/must be positive/);
    expect(() => parseTimeoutMs("0s")).toThrow(/must be positive/);
    expect(() => parseTimeoutMs("-5s")).toThrow(/must be positive/);
  });
});

describe("fromEnv — LLM_HTTP_TIMEOUT", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env.LLM_PROVIDER = saved.LLM_PROVIDER;
    process.env.LLM_API_KEY = saved.LLM_API_KEY;
    process.env.LLM_HTTP_TIMEOUT = saved.LLM_HTTP_TIMEOUT;
  });

  test("accepts a duration string and builds the provider", () => {
    process.env.LLM_PROVIDER = "openai";
    process.env.LLM_API_KEY = "sk-x";
    process.env.LLM_HTTP_TIMEOUT = "2m";
    expect(fromEnv().name()).toBe("openai");
  });

  test("errors on a malformed timeout, naming the var and not leaking the key", () => {
    process.env.LLM_PROVIDER = "openai";
    process.env.LLM_API_KEY = "sk-secret";
    process.env.LLM_HTTP_TIMEOUT = "not-a-duration";
    expect(() => fromEnv()).toThrow(/LLM_HTTP_TIMEOUT/);
    try {
      fromEnv();
    } catch (err) {
      expect((err as Error).message).not.toContain("sk-secret");
    }
  });

  test("errors on a negative timeout", () => {
    process.env.LLM_PROVIDER = "openai";
    process.env.LLM_API_KEY = "sk-x";
    process.env.LLM_HTTP_TIMEOUT = "-5s";
    expect(() => fromEnv()).toThrow(/LLM_HTTP_TIMEOUT/);
  });
});

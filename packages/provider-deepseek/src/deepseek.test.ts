import { describe, expect, test } from "bun:test";
import {
  APIError,
  AuthError,
  ContextLengthError,
  InvalidRequestError,
  RateLimitError,
  type Request,
  TransientError,
  UnsupportedError,
} from "@galdor/core/provider";
import {
  type ContentPart,
  ContentType,
  imagePartData,
  type Message,
  type ProviderTool,
  ProviderToolKind,
  providerToolCallPart,
  systemMessage,
  textPart,
  userMessage,
} from "@galdor/core/schema";
import { buildRequest, messageToWire } from "./convert.ts";
import { DeepSeekProvider, newDeepSeek } from "./index.ts";
import { codePointOffset } from "./providertools.ts";
import { server, type Wire } from "./testutil.test.ts";

const fn = [{ name: "f", description: "", schema: { type: "object" } }];
const search: ProviderTool[] = [{ kind: ProviderToolKind.WebSearch }];

describe("newDeepSeek", () => {
  test("requires a key", () => {
    expect(() => newDeepSeek({ apiKey: "" })).toThrow(/apiKey is required/);
    expect(() => newDeepSeek({ apiKey: "  " })).toThrow(/apiKey is required/);
  });

  test("reports its name and capabilities, and keeps the key out of toString", () => {
    const p = newDeepSeek({ apiKey: "sk-secret" });
    expect(p.name()).toBe("deepseek");
    expect(p.capabilities()).toEqual({
      streaming: true,
      toolCalling: true,
      structuredOutput: true,
      promptCaching: false,
      visionInput: true,
      reasoning: true,
      providerTools: true,
      maxContextTokens: 1_000_000,
    });
    expect(String(p)).toBe('DeepSeekProvider{baseURL="https://api.deepseek.com"}');
  });
});

describe("buildRequest", () => {
  const cases: [string, Partial<Request>, string, string | undefined][] = [
    ["off by default", {}, "disabled", undefined],
    ["zero config is off", { reasoning: { enabled: false } }, "disabled", undefined],
    ["on", { reasoning: { enabled: true } }, "enabled", undefined],
    ["on with effort", { reasoning: { enabled: true, effort: "max" } }, "enabled", "max"],
    ["web search alone keeps it off", { providerTools: search }, "disabled", undefined],
    ["functions alone keep it off", { tools: fn }, "disabled", undefined],
    ["functions with web search keep it off", { tools: fn, providerTools: search }, "disabled", undefined],
    ["functions with URL reading keep it off", { tools: fn, providerTools: [{ kind: ProviderToolKind.WebFetch }] }, "disabled", undefined],
  ];
  for (const [name, req, want, effort] of cases) {
    test(`thinking: ${name}`, () => {
      const w = buildRequest({ model: "deepseek-flash", messages: [], ...req }, false);
      expect(w.thinking).toEqual({ type: want as "enabled" | "disabled" });
      expect(w.reasoning_effort).toBe(effort);
    });
  }

  test("a required tool choice goes as auto in thinking mode", () => {
    const req: Request = { model: "m", messages: [], tools: fn, toolChoice: "required" };
    expect(buildRequest(req, false).tool_choice).toBe("required");
    expect(buildRequest({ ...req, reasoning: { enabled: true } }, false).tool_choice).toBe("auto");
  });

  test("web tools go as DeepSeek's declarations", () => {
    const w = buildRequest(
      { model: "m", messages: [], providerTools: [{ kind: ProviderToolKind.WebSearch }, { kind: ProviderToolKind.WebFetch }] },
      false,
    );
    expect(JSON.stringify(w.tools)).toBe('[{"type":"deepseek_web_search"},{"type":"deepseek_read_url"}]');
  });

  test("a native declaration goes as is", () => {
    const w = buildRequest(
      { model: "m", messages: [], providerTools: [{ kind: ProviderToolKind.WebSearch, native: { type: "deepseek_web_search", x: 1 } }] },
      false,
    );
    expect(w.tools).toEqual([{ type: "deepseek_web_search", x: 1 }]);
  });

  test("rejects web tools it cannot send", () => {
    const build = (pt: ProviderTool) => () => buildRequest({ model: "m", messages: [], providerTools: [pt] }, false);
    expect(build({ kind: ProviderToolKind.CodeExecution })).toThrow(UnsupportedError);
    expect(build({} as ProviderTool)).toThrow(InvalidRequestError);
    expect(build({ kind: ProviderToolKind.WebSearch, native: { x: 1 } })).toThrow(InvalidRequestError);
  });

  test("rejects a request without a model", () => {
    expect(() => buildRequest({ model: "", messages: [] }, false)).toThrow(InvalidRequestError);
  });
});

describe("DeepSeekProvider.generate", () => {
  test("shapes the request: user_id, max_tokens, JSON schema as a system message, inline image", async () => {
    let got: Wire;
    const p = server(
      200,
      '{"id":"r1","model":"deepseek-flash","choices":[{"message":{"role":"assistant","content":"{}"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2,"prompt_cache_hit_tokens":8}}',
      (b) => {
        got = b;
      },
    );
    const resp = await p.generate({
      model: "deepseek-flash",
      maxTokens: 50,
      messages: [
        systemMessage("be brief"),
        { role: "user", content: [textPart("what is this?"), imagePartData(new Uint8Array([1, 2]), "image/png")] },
      ],
      responseFormat: { type: "json_schema", schema: { type: "object" } },
      metadata: { user_id: "u_1" },
    });
    expect(got.user_id).toBe("u_1");
    expect(got.max_tokens).toBe(50);
    expect(got.response_format).toEqual({ type: "json_object" });
    expect(got.messages[0].role).toBe("system");
    expect(got.messages[0].content).toContain('{"type":"object"}');
    expect(got.messages[1]).toEqual({ role: "system", content: "be brief" });
    expect(got.messages[2].content[1].image_url.url).toBe("data:image/png;base64,AQI=");
    expect(resp.usage.inputTokens).toBe(10);
    expect(resp.usage.cacheReadTokens).toBe(8);
    expect(resp.stopReason).toBe("end_turn");
    expect(resp.id).toBe("r1");
    expect(resp.model).toBe("deepseek-flash");
    expect(new TextDecoder().decode(resp.providerRaw)).toContain('"id":"r1"');
  });

  test("a JSON object format goes without a system message", async () => {
    let got: Wire;
    const p = server(200, '{"choices":[{"message":{"role":"assistant","content":"{}"},"finish_reason":"stop"}]}', (b) => {
      got = b;
    });
    await p.generate({ model: "m", messages: [userMessage("q")], responseFormat: { type: "json_object" } });
    expect(got.response_format).toEqual({ type: "json_object" });
    expect(got.messages).toEqual([{ role: "user", content: "q" }]);
  });
});

/**
 * A reply in the shape DeepSeek returns: two steps of web tool calls, the first
 * with two calls and thinking, and an answer in Spanish whose citation indices
 * count code points.
 */
const replyWithSteps = `{"id":"r2","model":"deepseek-flash","choices":[{"finish_reason":"tool_calls","message":{
 "role":"assistant",
 "content":"Según go.dev, la versión más reciente es go1.27.5.",
 "reasoning_content":"Now I answer.",
 "server_tool_calls":[
  {"index":0,"reasoning_content":"Search first.","calls":[
   {"index":0,"id":"srvtoolu_ds_00_a","type":"deepseek_web_search","kind":"deep_search","action":{"type":"search","queries":["go release"]},"status":"completed","sources":[{"type":"url","url":"https://go.dev/doc/devel/release","title":"Release History","snippet":"go1.27.5"}]},
   {"index":1,"id":"srvtoolu_ds_00_b","type":"deepseek_web_search","kind":"deep_search","action":{"type":"open_page","url":"https://go.dev/dl"},"status":"failed","error":"unavailable"}]},
  {"index":1,"reasoning_content":"Read it.","calls":[
   {"index":0,"id":"srvtoolu_rl_01_a","type":"deepseek_read_url","kind":"read_link","action":{"type":"read_link","url":"https://go.dev/dl"},"status":"completed","page":{"url":"https://go.dev/dl","title":"Downloads"},"signature":"sig=="}]}],
 "annotations":[{"type":"url_citation","url_citation":{"url":"https://go.dev/doc/devel/release","title":"Release History","start_index":0,"end_index":12}},
                {"type":"url_citation","url_citation":{"url":"https://go.dev/dl","title":"https://go.dev/dl","start_index":14,"end_index":49}}],
 "tool_calls":[{"id":"call_1","type":"function","function":{"name":"local_time","arguments":"{\\"city\\":\\"Lima\\"}"}}]}}],
 "usage":{"prompt_tokens":100,"completion_tokens":20,"completion_tokens_details":{"reasoning_tokens":7},"server_tool_use":{"tool_search":1,"tool_fetch":1,"tool_image_search":0}}}`;

describe("web tool steps", () => {
  test("come back as provider tool parts with sources and citations, and go back unchanged", async () => {
    const p = server(200, replyWithSteps);
    const resp = await p.generate({ model: "deepseek-flash", messages: [userMessage("q")] });
    expect(resp.stopReason).toBe("tool_use");
    expect(resp.usage.webSearches).toBe(1);
    expect(resp.usage.reasoningTokens).toBe(7);

    const c = resp.message.content;
    expect(c).toHaveLength(5); // 3 calls, thinking and text
    const [search, failed, read] = [c[0]!.providerTool!, c[1]!.providerTool!, c[2]!.providerTool!];
    expect(c[0]!.type).toBe(ContentType.ProviderToolCall);
    expect(search.kind).toBe(ProviderToolKind.WebSearch);
    expect(search.id).toBe("srvtoolu_ds_00_a");
    expect(search.name).toBe("deepseek_web_search");
    expect(search.provider).toBe("deepseek");
    expect(search.sources).toEqual([{ url: "https://go.dev/doc/devel/release", title: "Release History" }]);
    expect(search.input).toEqual({ type: "search", queries: ["go release"] });
    expect(failed.error).toBe("unavailable");
    expect(failed.sources).toBeUndefined();
    expect(read.kind).toBe(ProviderToolKind.WebFetch);
    expect(read.sources).toEqual([{ url: "https://go.dev/dl", title: "Downloads" }]);
    expect(c[3]).toEqual({ type: ContentType.Thinking, text: "Now I answer." });

    const text = c[4]!;
    const g = text.grounding!;
    expect(g.citations).toHaveLength(2);
    expect(g.provider).toBe("deepseek");
    const [c0, c1] = [g.citations[0]!, g.citations[1]!];
    expect(text.text!.slice(c0.start, c0.end)).toBe("Según go.dev");
    expect(text.text!.slice(c1.start, c1.end)).toBe("la versión más reciente es go1.27.5");
    expect(c1.title).toBeUndefined(); // a title that repeats the URL is dropped
    expect(resp.message.toolCalls).toEqual([{ id: "call_1", name: "local_time", arguments: { city: "Lima" } }]);

    // The reply goes back with its steps exactly as DeepSeek sent them, its
    // thinking and its function call.
    const wms = messageToWire(resp.message);
    expect(wms).toHaveLength(1);
    const wm = wms[0]!;
    const orig = JSON.parse(replyWithSteps).choices[0].message;
    expect(wm.server_tool_calls).toEqual(orig.server_tool_calls);
    expect(wm.reasoning_content).toBe("Now I answer.");
    expect(wm.tool_calls).toEqual([{ id: "call_1", type: "function", function: { name: "local_time", arguments: '{"city":"Lima"}' } }]);
    expect(wm.annotations).toBeUndefined();
    expect(wm.content).toBe(text.text);
  });

  test("citation indices in code points become string indices past characters outside the BMP", async () => {
    // "🦫" is one code point and two UTF-16 code units: DeepSeek's index 2,
    // the "G", is string index 3.
    const content = "🦫 Go 1.27 ya salió 🚀 hoy.";
    const body = {
      choices: [
        {
          finish_reason: "stop",
          message: {
            role: "assistant",
            content,
            annotations: [
              { type: "url_citation", url_citation: { url: "https://go.dev", title: "Go", start_index: 2, end_index: 18 } },
              { type: "url_citation", url_citation: { url: "https://go.dev/dl", title: "", start_index: 20, end_index: 99 } },
            ],
          },
        },
      ],
    };
    const p = server(200, JSON.stringify(body));
    const resp = await p.generate({ model: "deepseek-flash", messages: [userMessage("q")] });
    const part = resp.message.content[0]!;
    const [a, b] = part.grounding!.citations;
    expect(a!.start).toBe(3);
    expect(part.text!.slice(a!.start, a!.end)).toBe("Go 1.27 ya salió");
    expect(part.text!.slice(b!.start, b!.end)).toBe(" hoy."); // past "🚀", and clamped to the end
    expect(b!.end).toBe(content.length);
    expect(codePointOffset(content, 0)).toBe(0);
    expect(codePointOffset(content, -1)).toBe(0);
  });

  test("parts from another provider, or without raw, are left out", () => {
    const m: Message = {
      role: "assistant",
      content: [
        providerToolCallPart({ id: "x", kind: ProviderToolKind.WebSearch, provider: "anthropic", raw: { type: "server_tool_use" } }),
        providerToolCallPart({ id: "y", kind: ProviderToolKind.WebSearch, provider: "deepseek" }),
        textPart("hi"),
      ],
    };
    const wms = messageToWire(m);
    expect(wms).toHaveLength(1);
    expect(wms[0]!.server_tool_calls).toBeUndefined();
    expect(wms[0]!.content).toBe("hi");
  });
});

describe("errors", () => {
  const cases: [number, string, new (...args: never[]) => APIError, string][] = [
    [401, '{"error":{"message":"Authentication Fails","type":"authentication_error"}}', AuthError, "auth"],
    [402, '{"error":{"message":"Insufficient Balance"}}', InvalidRequestError, "invalid_request"],
    [429, '{"error":{"message":"Rate Limit Reached"}}', RateLimitError, "rate_limited"],
    [400, `{"error":{"message":"This model's maximum context length is 1000000 tokens"}}`, ContextLengthError, "context_window"],
    [503, "<html>overloaded</html>", TransientError, "server"],
  ];
  for (const [status, body, cls, kind] of cases) {
    test(`${status} is ${kind}`, async () => {
      const p = server(status, body);
      const err = await p.generate({ model: "m", messages: [userMessage("q")] }).catch((e) => e);
      expect(err).toBeInstanceOf(cls);
      expect(err.kind).toBe(kind);
      expect(err.message).not.toBe("");
      expect(err.provider).toBe("deepseek");
      expect(err.statusCode).toBe(status);
    });
  }

  test("a Retry-After header is carried", async () => {
    const url = (await import("./testutil.test.ts")).serve(
      () => new Response('{"error":{"message":"slow down"}}', { status: 429, headers: { "retry-after": "7" } }),
    );
    const err = await new DeepSeekProvider({ apiKey: "k", baseURL: url })
      .generate({ model: "m", messages: [userMessage("q")] })
      .catch((e) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect(err.retryAfter).toBe(7);
  });

  test("a reply that is not JSON, or has no choices, is a server error", async () => {
    for (const body of ["not json", '{"choices":[]}']) {
      const err = await server(200, body)
        .generate({ model: "m", messages: [userMessage("q")] })
        .catch((e) => e);
      expect(err).toBeInstanceOf(APIError);
      expect(err.kind).toBe("server");
    }
  });

  test("a request with a cache-control hint is rejected as unsupported", () => {
    const p = newDeepSeek({ apiKey: "k" });
    expect(() => p.stream({ model: "m", messages: [{ ...userMessage("q"), cacheControl: { type: "ephemeral" } }] })).toThrow(
      UnsupportedError,
    );
  });
});

describe("blank text beside an image", () => {
  const img = imagePartData(new Uint8Array([1, 2]), "image/png");
  const image = { type: "image_url", image_url: { url: "data:image/png;base64,AQI=" } };
  const cases: [string, ContentPart[], unknown[]][] = [
    ["empty text before the image", [textPart(""), img], [image]],
    ["white space beside the image", [textPart(" \n\t"), img, textPart(" ")], [image]],
    [
      "text kept verbatim and in order",
      [textPart(" look "), img, textPart("and this")],
      [{ type: "text", text: " look " }, image, { type: "text", text: "and this" }],
    ],
  ];
  for (const [name, content, want] of cases) {
    test(name, () => {
      expect(messageToWire({ role: "user", content })[0]?.content as unknown).toEqual(want);
    });
  }
});

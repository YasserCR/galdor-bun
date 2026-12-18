import { afterEach, describe, expect, test } from "bun:test";
import { collectStream, type Event, EventType, InvalidRequestError, UnsupportedError } from "@galdor/core/provider";
import {
  type ContentPart,
  ContentType,
  type Message,
  ProviderToolKind,
  providerToolCallPart,
  type ToolCall,
  type ToolDef,
  toolResultMessage,
  userMessage,
} from "@galdor/core/schema";
import { buildRequest, type GenerateResponse, responseFromWire, type WirePart } from "./convert.ts";
import { newGoogle } from "./index.ts";
import { byteSpanToIndices, interleaveCalls, synthToolID } from "./providertools.ts";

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

const sse = (frames: string[]): string => frames.map((f) => `data: ${f.replaceAll("\n", "")}\n\n`).join("");

async function events(stream: AsyncIterable<Event>): Promise<Event[]> {
  const out: Event[] = [];
  for await (const ev of stream) out.push(ev);
  return out;
}

const timeTool: ToolDef[] = [{ name: "local_time", description: "", schema: { type: "object" } }];

const byteLength = (s: string): number => Buffer.byteLength(s, "utf8");

describe("provider tool declarations", () => {
  const all = [{ kind: ProviderToolKind.WebSearch }, { kind: ProviderToolKind.WebFetch }, { kind: ProviderToolKind.CodeExecution }];

  test("each kind is sent as its built-in tool, without a tool config", () => {
    const out = buildRequest({ model: "m", messages: [userMessage("q")], providerTools: all });
    expect(JSON.stringify(out.tools)).toBe('[{"googleSearch":{}},{"urlContext":{}},{"codeExecution":{}}]');
    expect(out.toolConfig).toBeUndefined();
  });

  test("with function tools the request asks for server-side tool invocations", () => {
    const out = buildRequest({
      model: "m",
      messages: [userMessage("q")],
      tools: timeTool,
      toolChoice: "auto",
      providerTools: all.slice(0, 1),
    });
    expect(JSON.stringify(out.toolConfig)).toBe('{"functionCallingConfig":{"mode":"AUTO"},"includeServerSideToolInvocations":true}');
    expect(out.tools).toHaveLength(2);
    expect(out.tools?.[1]).toEqual({ googleSearch: {} });
  });

  test("without a tool choice the flag still goes alone", () => {
    const out = buildRequest({ model: "m", messages: [userMessage("q")], tools: timeTool, providerTools: all });
    expect(out.toolConfig).toEqual({ includeServerSideToolInvocations: true });
  });

  test("native replaces the default declaration", () => {
    const native = { googleSearch: { timeRangeFilter: { startTime: "2026-01-01T00:00:00Z" } } };
    const out = buildRequest({
      model: "m",
      messages: [userMessage("q")],
      providerTools: [{ kind: ProviderToolKind.WebSearch, native }],
    });
    expect(out.tools).toEqual([native]);
  });

  test("an unknown kind is unsupported", () => {
    expect(() => buildRequest({ model: "m", messages: [], providerTools: [{ kind: "image_generation" as ProviderToolKind }] })).toThrow(
      UnsupportedError,
    );
  });

  test("a tool without a kind, or a native that names no tool, is invalid", () => {
    expect(() => buildRequest({ model: "m", messages: [], providerTools: [{ kind: "" as ProviderToolKind }] })).toThrow(
      InvalidRequestError,
    );
    expect(() => buildRequest({ model: "m", messages: [], providerTools: [{ kind: ProviderToolKind.WebSearch, native: {} }] })).toThrow(
      InvalidRequestError,
    );
  });

  test("the adapter reports that it runs provider tools", () => {
    expect(newGoogle({ apiKey: "AIza-test" }).capabilities().providerTools).toBe(true);
  });
});

// mixedReply is a reply in the shape Gemini returns with
// includeServerSideToolInvocations: a function call, then URL context's call
// and response, each with a thought signature, then code execution.
const mixedReply = `{"candidates":[{"content":{"role":"model","parts":[
  {"functionCall":{"name":"local_time","args":{"city":"Lima"},"id":"call_1"},"thoughtSignature":"SIG_FC"},
  {"toolCall":{"toolType":"URL_CONTEXT","args":{"urls":["https://go.dev/doc/devel/release"]},"id":"call_2"},"thoughtSignature":"SIG_TC"},
  {"toolResponse":{"toolType":"URL_CONTEXT","response":{"url_metadata":[{"retrieved_url":"https://go.dev/doc/devel/release","url_retrieval_status":"URL_RETRIEVAL_STATUS_SUCCESS"}]},"id":"call_2"},"thoughtSignature":"SIG_TR"},
  {"executableCode":{"language":"PYTHON","code":"print(1)","id":"call_3"}},
  {"codeExecutionResult":{"outcome":"OUTCOME_OK","output":"1\\n","id":"call_3"}}
]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":5}}`;

describe("a turn mixing function calls and built-in tool parts", () => {
  // Built-in tool parts decode into provider tool parts, and the turn goes back
  // with its function call where the reply had it: Gemini rejects any other
  // order.
  test("decodes the parts and goes back in its order", async () => {
    const bodies: string[] = [];
    const url = serve(async (req) => {
      bodies.push(await req.text());
      return new Response(mixedReply, { headers: { "content-type": "application/json" } });
    });
    const p = newGoogle({ apiKey: "AIza-test", baseURL: url });
    const req = {
      model: "m",
      messages: [userMessage("q")] as Message[],
      tools: timeTool,
      providerTools: [{ kind: ProviderToolKind.WebFetch }, { kind: ProviderToolKind.CodeExecution }],
    };
    const resp = await p.generate(req);
    const c = resp.message.content;
    expect(c).toHaveLength(4);
    expect(resp.message.toolCalls).toHaveLength(1);
    expect(resp.stopReason).toBe("tool_use");
    expect(resp.usage.webSearches).toBeUndefined();

    expect(c[0]!.type).toBe(ContentType.ProviderToolCall);
    expect(c[0]!.providerTool).toMatchObject({
      kind: ProviderToolKind.WebFetch,
      name: "url_context",
      id: "call_2",
      input: { urls: ["https://go.dev/doc/devel/release"] },
      provider: "google",
    });
    expect(c[1]!.type).toBe(ContentType.ProviderToolResult);
    expect(c[1]!.providerTool?.sources).toEqual([{ url: "https://go.dev/doc/devel/release" }]);
    expect(c[2]!.providerTool?.kind).toBe(ProviderToolKind.CodeExecution);
    expect(c[2]!.providerTool?.input).toEqual({ language: "PYTHON", code: "print(1)" });
    expect(c[3]!.providerTool?.output).toBe("1\n");
    expect(c[3]!.providerTool?.error).toBeUndefined();

    const call = resp.message.toolCalls![0]!;
    expect(call.id).toBe("gfc_0_local_time");
    req.messages.push(resp.message, toolResultMessage(call.id, "14:05"));
    await p.generate(req);

    const sent = JSON.parse(bodies[1]!) as { contents: Array<{ parts: unknown[] }> };
    const orig = (JSON.parse(mixedReply) as { candidates: Array<{ content: { parts: unknown[] } }> }).candidates[0]!.content.parts;
    const got = sent.contents[1]!.parts;
    expect(got).toHaveLength(orig.length);
    expect(got[0]).toEqual({ functionCall: { name: "local_time", args: { city: "Lima" } }, thoughtSignature: "SIG_FC" });
    for (let i = 1; i < orig.length; i++) expect(got[i]).toEqual(orig[i]);
  });

  test("another API's provider tool parts are left out", () => {
    const foreign = providerToolCallPart({
      kind: ProviderToolKind.WebSearch,
      name: "web_search",
      provider: "anthropic",
      raw: { type: "server_tool_use", id: "srvtoolu_1" },
    });
    const out = buildRequest({
      model: "m",
      messages: [userMessage("q"), { role: "assistant", content: [foreign, { type: "text", text: "ok" }] }],
    });
    expect(out.contents[1]).toEqual({ role: "model", parts: [{ text: "ok" }] });
  });
});

describe("interleaveCalls", () => {
  const text = (s: string): WirePart[] => [{ text: s }];
  const callPart = (tc: ToolCall): WirePart => ({ functionCall: { name: tc.name } });
  const order = (parts: WirePart[]): string => parts.map((p) => (p.functionCall ? `call:${p.functionCall.name}` : p.text)).join(" ");
  const content = [text("a"), [], text("b")];
  const call = (id: string, name: string): ToolCall => ({ id, name, arguments: {} });

  const cases: Array<[string, ToolCall[], string]> = [
    ["first", [call(synthToolID("x", 0), "x")], "call:x a b"],
    ["between", [call(synthToolID("x", 2), "x")], "a call:x b"],
    ["last", [call(synthToolID("x", 3), "x")], "a b call:x"],
    ["two in a row", [call(synthToolID("x", 1), "x"), call(synthToolID("y", 2), "y")], "a call:x call:y b"],
    ["no position", [call("call_9", "x")], "a b call:x"],
    ["out of range", [call(synthToolID("x", 40), "x")], "a b call:x"],
    ["unsorted pair", [call(synthToolID("y", 4), "y"), call(synthToolID("x", 0), "x")], "call:x a b call:y"],
  ];
  for (const [name, calls, want] of cases) {
    test(name, () => {
      expect(order(interleaveCalls(content, calls, callPart))).toBe(want);
    });
  }
});

describe("grounding", () => {
  // A reply that reports its tools in metadata only: the searches and reads
  // become provider tool parts that are not sent back, and the cited text gets
  // citations at string indices.
  test("without invocation parts", () => {
    const text = "Según go.dev, Go 1.27.5 salió.";
    const cited = "Go 1.27.5 salió";
    const start = byteLength(text.slice(0, text.indexOf(cited)));
    const body: GenerateResponse = {
      candidates: [
        {
          content: { role: "model", parts: [{ text }] },
          finishReason: "STOP",
          groundingMetadata: {
            webSearchQueries: ["go release"],
            groundingChunks: [{ web: { uri: "https://go.dev/dl/", title: "go.dev" } }],
            groundingSupports: [
              {
                segment: { startIndex: start, endIndex: start + byteLength(cited), text: cited },
                groundingChunkIndices: [0],
              },
            ],
          },
          urlContextMetadata: {
            urlMetadata: [{ retrievedUrl: "https://go.dev/x", urlRetrievalStatus: "URL_RETRIEVAL_STATUS_PAYWALL" }],
          },
        },
      ],
    };
    const c = responseFromWire(body).message.content;
    expect(c).toHaveLength(4);
    expect(c[0]!.providerTool).toEqual({
      kind: ProviderToolKind.WebSearch,
      name: "google_search",
      input: { queries: ["go release"] },
      provider: "google",
    });
    expect(c[1]!.providerTool?.sources).toEqual([{ url: "https://go.dev/dl/", title: "go.dev" }]);
    expect(c[2]!.providerTool).toMatchObject({ kind: ProviderToolKind.WebFetch, error: "URL_RETRIEVAL_STATUS_PAYWALL" });
    const g = c[3]!.grounding;
    expect(g?.provider).toBe("google");
    expect(g?.citations).toHaveLength(1);
    const cit = g!.citations[0]!;
    expect(cit).toMatchObject({ url: "https://go.dev/dl/", title: "go.dev" });
    expect(c[3]!.text!.slice(cit.start, cit.end)).toBe(cited);

    // Parts recorded from metadata carry no raw form and are not sent.
    const out = buildRequest({
      model: "m",
      messages: [userMessage("q"), { role: "assistant", content: c }, userMessage("more")],
    });
    expect(JSON.stringify(out.contents[1])).toBe('{"role":"model","parts":[{"text":"Según go.dev, Go 1.27.5 salió."}]}');
  });

  // The offsets alone place the span: no segment text to search for, with
  // multi-byte characters (accents and an emoji, a surrogate pair) before and
  // inside it.
  test("byte offsets become string indices on non-ASCII text", () => {
    const text = "Café ☕ y 🚀: la versión es 1.27, según go.dev.";
    const cited = "la versión es 1.27";
    const start = byteLength(text.slice(0, text.indexOf(cited)));
    const body: GenerateResponse = {
      candidates: [
        {
          content: { role: "model", parts: [{ text }] },
          finishReason: "STOP",
          groundingMetadata: {
            groundingChunks: [{ web: { uri: "https://go.dev/dl/" } }, {}],
            groundingSupports: [{ segment: { startIndex: start, endIndex: start + byteLength(cited) }, groundingChunkIndices: [0, 1, 7] }],
          },
        },
      ],
    };
    const part = responseFromWire(body).message.content.find((p: ContentPart) => p.type === ContentType.Text)!;
    expect(part.grounding?.citations).toEqual([
      { url: "https://go.dev/dl/", start: text.indexOf(cited), end: text.indexOf(cited) + cited.length },
    ]);
    const cit = part.grounding!.citations[0]!;
    expect(part.text!.slice(cit.start, cit.end)).toBe(cited);
  });

  test("an offset inside a character places nothing without the segment text", () => {
    const body: GenerateResponse = {
      candidates: [
        {
          content: { role: "model", parts: [{ text: "🚀 go" }] },
          groundingMetadata: {
            groundingChunks: [{ web: { uri: "https://go.dev" } }],
            groundingSupports: [{ segment: { startIndex: 2, endIndex: 7 }, groundingChunkIndices: [0] }],
          },
        },
      ],
    };
    const part = responseFromWire(body).message.content.find((p: ContentPart) => p.type === ContentType.Text)!;
    expect(part.grounding).toBeUndefined();
  });

  // Code execution parts come back with or without other tools: a search
  // the reply names only in its metadata still gets its parts.
  for (const [name, withSearch, want] of [
    ["metadata only", false, "call:code_execution,result:code_execution,call:web_search,result:web_search,text"],
    ["search as parts", true, "call:web_search,result:web_search,call:code_execution,result:code_execution,text"],
  ] as const) {
    test(`metadata is kept with code execution: ${name}`, () => {
      const search = withSearch
        ? [
            { toolCall: { toolType: "GOOGLE_SEARCH_WEB", args: { queries: ["latest go release"] }, id: "s1" } },
            { toolResponse: { toolType: "GOOGLE_SEARCH_WEB", response: { search_suggestions: "x" }, id: "s1" } },
          ]
        : [];
      const text = "Go 1.27.5 is the latest release; Go is 18 years old.";
      const parts = [
        ...search,
        { executableCode: { language: "PYTHON", code: "print(2027-2009)" } },
        { codeExecutionResult: { outcome: "OUTCOME_OK", output: "18\n" } },
        { text },
      ];
      const body = {
        candidates: [
          {
            content: { role: "model", parts },
            finishReason: "STOP",
            groundingMetadata: {
              webSearchQueries: ["latest go release"],
              groundingChunks: [{ web: { uri: "https://go.dev/doc/devel/release", title: "go.dev" } }],
              groundingSupports: [
                {
                  segment: { partIndex: parts.length - 1, startIndex: 0, endIndex: 31, text: "Go 1.27.5 is the latest release" },
                  groundingChunkIndices: [0],
                },
              ],
            },
          },
        ],
      } as unknown as GenerateResponse;
      const got = responseFromWire(body).message.content.map((p: ContentPart) => {
        if (p.type === ContentType.ProviderToolCall) return `call:${p.providerTool!.kind}`;
        if (p.type === ContentType.ProviderToolResult) return `result:${p.providerTool!.kind}`;
        expect(p.grounding?.citations).toHaveLength(1);
        return p.type;
      });
      expect(got.join(",")).toBe(want);
    });
  }

  test("byteSpanToIndices", () => {
    const t = "aé🚀b";
    // a=1 byte, é=2, 🚀=4, b=1; string indices a=0, é=1, 🚀=2..3, b=4.
    expect(byteSpanToIndices(t, 0, 1)).toEqual([0, 1]);
    expect(byteSpanToIndices(t, 1, 3)).toEqual([1, 2]);
    expect(byteSpanToIndices(t, 3, 7)).toEqual([2, 4]);
    expect(byteSpanToIndices(t, 0, 8)).toEqual([0, 5]);
    expect(byteSpanToIndices(t, 8, 8)).toEqual([5, 5]);
    expect(byteSpanToIndices(t, 2, 3)).toBeUndefined(); // inside é
    expect(byteSpanToIndices(t, 0, 9)).toBeUndefined(); // past the end
    expect(byteSpanToIndices(t, 3, 1)).toBeUndefined();
  });
});

describe("streaming", () => {
  // A streamed reply whose text arrives in pieces: the citations are placed by
  // the cited text, and the code execution parts are kept, on the terminal
  // event's message.
  test("locates split citations and keeps code execution parts", async () => {
    const frames = [
      `{"candidates":[{"content":{"role":"model","parts":[{"executableCode":{"language":"PYTHON","code":"print(1)","id":"c1"},"thoughtSignature":"S"}]}}]}`,
      `{"candidates":[{"content":{"role":"model","parts":[{"codeExecutionResult":{"outcome":"OUTCOME_OK","output":"1\\n","id":"c1"}}]}}]}`,
      `{"candidates":[{"content":{"role":"model","parts":[{"text":"The answer is "}]}}]}`,
      `{"candidates":[{"content":{"role":"model","parts":[{"text":"one, per go.dev."}]}}]}`,
      `{"candidates":[{"content":{"role":"model","parts":[{"text":"","thoughtSignature":"S2"}]},"finishReason":"STOP",
        "groundingMetadata":{"groundingChunks":[{"web":{"uri":"https://go.dev","title":"go.dev"}}],
        "groundingSupports":[{"segment":{"endIndex":30,"text":"The answer is one, per go.dev"},"groundingChunkIndices":[0]}]}}],
        "usageMetadata":{"promptTokenCount":3,"candidatesTokenCount":4}}`,
    ];
    const url = serve(() => new Response(sse(frames), { headers: { "content-type": "text/event-stream" } }));
    const p = newGoogle({ apiKey: "AIza-test", baseURL: url });
    const evs = await events(
      p.stream({
        model: "m",
        messages: [userMessage("q")],
        providerTools: [{ kind: ProviderToolKind.CodeExecution }],
      }),
    );
    const stop = evs.at(-1)!;
    expect(stop.type).toBe(EventType.MessageStop);
    expect(stop.stopReason).toBe("end_turn");
    const c = stop.message!.content;
    expect(c).toHaveLength(3);
    expect(c[0]!.providerTool?.raw).toEqual({
      executableCode: { language: "PYTHON", code: "print(1)", id: "c1" },
      thoughtSignature: "S",
    });
    expect(c[1]!.providerTool?.output).toBe("1\n");
    expect(c[2]!.text).toBe("The answer is one, per go.dev.");
    const cit = c[2]!.grounding!.citations[0]!;
    expect(c[2]!.text!.slice(cit.start, cit.end)).toBe("The answer is one, per go.dev");
    expect(stop.message!.toolCalls).toBeUndefined();

    // collectStream keeps that content as the adapter ordered it.
    const collected = await collectStream(
      p.stream({ model: "m", messages: [userMessage("q")], providerTools: [{ kind: ProviderToolKind.CodeExecution }] }),
    );
    expect(collected.message.content).toEqual(c);
  });

  test("a reply without tool parts or metadata keeps the plain terminal event", async () => {
    const frames = [`{"candidates":[{"content":{"role":"model","parts":[{"text":"hi"}]},"finishReason":"STOP"}]}`];
    const url = serve(() => new Response(sse(frames), { headers: { "content-type": "text/event-stream" } }));
    const evs = await events(newGoogle({ apiKey: "AIza-test", baseURL: url }).stream({ model: "m", messages: [userMessage("q")] }));
    expect(evs.at(-1)!.message).toBeUndefined();
  });

  // Generate and stream give the same function call IDs, and the same content
  // order, for the same reply.
  test("gives the same call IDs and content as generate", async () => {
    const parts = [
      { toolCall: { toolType: "GOOGLE_SEARCH_WEB", args: { queries: ["weather Lima"] }, id: "s1" }, thoughtSignature: "T1" },
      { toolResponse: { toolType: "GOOGLE_SEARCH_WEB", response: {}, id: "s1" }, thoughtSignature: "T2" },
      { text: "Checking the time." },
      { functionCall: { name: "local_time", args: { city: "Lima" } }, thoughtSignature: "F1" },
      { functionCall: { name: "local_time", args: { city: "Cusco" } } },
    ];
    const whole = { candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }] };
    const split = [
      { candidates: [{ content: { role: "model", parts: parts.slice(0, 2) } }] },
      { candidates: [{ content: { role: "model", parts: [{ text: "Checking " }] } }] },
      { candidates: [{ content: { role: "model", parts: [{ text: "the time." }] } }] },
      { candidates: [{ content: { role: "model", parts: parts.slice(3) } }] },
      { candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP" }] },
    ];
    const url = serve((req) =>
      new URL(req.url).pathname.endsWith(":streamGenerateContent")
        ? new Response(sse(split.map((f) => JSON.stringify(f))), { headers: { "content-type": "text/event-stream" } })
        : Response.json(whole),
    );
    const p = newGoogle({ apiKey: "AIza-test", baseURL: url });
    const req = {
      model: "m",
      messages: [userMessage("q")],
      tools: timeTool,
      providerTools: [{ kind: ProviderToolKind.WebSearch }],
    };
    const gen = await p.generate(req);
    const evs = await events(p.stream(req));

    expect(gen.message.toolCalls?.map((tc) => tc.id)).toEqual(["gfc_3_local_time", "gfc_4_local_time"]);
    const streamedIDs = evs.filter((e) => e.type === EventType.ToolCallDelta).map((e) => e.toolCallDelta!.id);
    expect(streamedIDs).toEqual(["gfc_3_local_time", "gfc_4_local_time"]);
    const stop = evs.at(-1)!;
    expect(stop.stopReason).toBe("tool_use");
    expect(stop.message!.content).toEqual(gen.message.content);
    expect(gen.message.content.map((c) => c.type)).toEqual([
      ContentType.ProviderToolCall,
      ContentType.ProviderToolResult,
      ContentType.Text,
    ]);

    // The turn goes back in Gemini's order with every part as it came.
    const collected = await collectStream(p.stream(req));
    expect(collected.message).toEqual(gen.message);

    const out = buildRequest({ ...req, messages: [userMessage("q"), gen.message] });
    expect(out.contents[1]!.parts).toEqual([...parts.slice(0, 2), { text: "Checking the time." }, ...parts.slice(3)] as WirePart[]);
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import { collectStream, type Event, EventType, InvalidRequestError, type Request, UnsupportedError } from "@galdor/core/provider";
import { ContentType, type Message, messageText, ProviderToolKind, providerToolCallPart, Role, textPart } from "@galdor/core/schema";
import { API, newOpenAI } from "./index.ts";
import { annotationsGrounding, codePointToIndex, RESPONSES_TOOLS_PROVIDER } from "./providertools.ts";
import { buildResponsesRequest, type RespItem, type RespResponse, responseFromResponses } from "./responses.ts";

let server: { stop(): void } | undefined;

afterEach(() => {
  server?.stop();
  server = undefined;
});

function serve(handler: (req: globalThis.Request) => Response | Promise<Response>): string {
  const s = Bun.serve({ port: 0, fetch: handler });
  server = { stop: () => s.stop(true) };
  return `http://localhost:${s.port}`;
}

function responsesProvider(url: string) {
  return newOpenAI({ apiKey: "test-key", baseURL: url, api: API.Responses });
}

const user = (text: string): Message => ({ role: Role.User, content: [textPart(text)] });

/**
 * A Responses web search reply in the documented shape. The citation's indices
 * count characters: "Según " has one character outside ASCII.
 */
const searchOutput = `{
  "id": "resp_1", "model": "gpt-x", "status": "completed",
  "output": [
    {"type": "web_search_call", "id": "ws_1", "status": "completed",
     "action": {"type": "search", "query": "go release", "sources": [{"type": "url", "url": "https://go.dev/dl/"}]}},
    {"type": "reasoning", "id": "rs_1", "summary": [], "encrypted_content": "ENC"},
    {"type": "message", "id": "msg_1", "role": "assistant", "status": "completed", "content": [
      {"type": "output_text", "text": "Según go.dev, Go 1.27.5. ([go.dev](https://go.dev/dl/))",
       "annotations": [{"type": "url_citation", "start_index": 25, "end_index": 55, "url": "https://go.dev/dl/", "title": "Downloads"}]}
    ]},
    {"type": "code_interpreter_call", "id": "ci_1", "status": "completed", "code": "print(1)",
     "container_id": "cntr_1", "outputs": [{"type": "logs", "logs": "1\\n"}]}
  ],
  "usage": {"input_tokens": 10, "output_tokens": 5}
}`;

describe("provider tool declarations", () => {
  test("default declarations and the output they need", () => {
    const out = buildResponsesRequest(
      {
        model: "m",
        messages: [user("q")],
        providerTools: [{ kind: ProviderToolKind.WebSearch }, { kind: ProviderToolKind.CodeExecution }],
      },
      false,
    );
    expect(JSON.stringify(out.tools)).toBe('[{"type":"web_search"},{"type":"code_interpreter","container":{"type":"auto"}}]');
    expect(out.include).toEqual(["reasoning.encrypted_content", "web_search_call.action.sources", "code_interpreter_call.outputs"]);
  });

  test("web fetch has no Responses tool", () => {
    expect(() => buildResponsesRequest({ model: "m", messages: [], providerTools: [{ kind: ProviderToolKind.WebFetch }] }, false)).toThrow(
      UnsupportedError,
    );
  });

  test("native replaces the default and follows the function tools", () => {
    const native = { type: "web_search", search_context_size: "low", filters: { allowed_domains: ["go.dev"] } };
    const out = buildResponsesRequest(
      {
        model: "gpt-4.1-mini",
        messages: [user("q")],
        tools: [{ name: "f", description: "", schema: { type: "object" } }],
        providerTools: [{ kind: ProviderToolKind.WebSearch, native }],
      },
      false,
    );
    expect(out.tools).toEqual([{ type: "function", name: "f", parameters: { type: "object" } }, native]);
    // A model that does not reason is asked only for what the tool needs.
    expect(out.include).toEqual(["web_search_call.action.sources"]);
  });

  test("a native declaration without a type, or a tool without a kind, is invalid", () => {
    expect(() =>
      buildResponsesRequest(
        { model: "m", messages: [], providerTools: [{ kind: ProviderToolKind.WebSearch, native: { search: true } }] },
        false,
      ),
    ).toThrow(InvalidRequestError);
    expect(() => buildResponsesRequest({ model: "m", messages: [], providerTools: [{ kind: "" as ProviderToolKind }] }, false)).toThrow(
      InvalidRequestError,
    );
  });

  test("capabilities report provider tools over the Responses API only", () => {
    expect(newOpenAI({ apiKey: "k", api: API.Responses }).capabilities().providerTools).toBe(true);
    expect(newOpenAI({ apiKey: "k" }).capabilities().providerTools).toBe(false);
  });

  test("Chat Completions rejects provider tools before sending", async () => {
    let called = false;
    const url = serve(() => {
      called = true;
      return Response.json({});
    });
    const p = newOpenAI({ apiKey: "k", baseURL: url });
    const req: Request = { model: "m", messages: [user("q")], providerTools: [{ kind: ProviderToolKind.WebSearch }] };
    await expect(p.generate(req)).rejects.toBeInstanceOf(UnsupportedError);
    expect(() => p.stream(req)).toThrow(UnsupportedError);
    expect(called).toBe(false);
  });
});

describe("provider tool round trip", () => {
  test("built-in items decode into provider tool parts, citations into string indices, and go back unchanged in order", async () => {
    const bodies: { input: object[] }[] = [];
    const url = serve(async (req) => {
      bodies.push((await req.json()) as { input: object[] });
      return new Response(searchOutput, { headers: { "content-type": "application/json" } });
    });
    const p = responsesProvider(url);
    const providerTools = [{ kind: ProviderToolKind.WebSearch }];
    const resp = await p.generate({ model: "m", messages: [user("q")], providerTools });

    const c = resp.message.content;
    expect(c).toHaveLength(4);
    const ws = c[0]?.providerTool;
    expect(c[0]?.type).toBe(ContentType.ProviderToolCall);
    expect(ws?.kind).toBe(ProviderToolKind.WebSearch);
    expect(ws?.id).toBe("ws_1");
    expect(ws?.name).toBe("web_search_call");
    expect(ws?.provider).toBe(RESPONSES_TOOLS_PROVIDER);
    expect(ws?.sources).toEqual([{ url: "https://go.dev/dl/" }]);
    expect(ws?.input).toEqual({ type: "search", query: "go release" });
    expect(c[1]).toEqual({ type: ContentType.Thinking, text: "", signature: "ENC" });
    const g = c[2]?.grounding;
    expect(g?.citations).toHaveLength(1);
    const cit = g?.citations[0];
    expect(cit?.url).toBe("https://go.dev/dl/");
    expect(cit?.title).toBe("Downloads");
    expect(c[2]?.text?.slice(cit?.start, cit?.end)).toBe("([go.dev](https://go.dev/dl/))");
    expect(g?.provider).toBe(RESPONSES_TOOLS_PROVIDER);
    const ci = c[3]?.providerTool;
    expect(ci?.kind).toBe(ProviderToolKind.CodeExecution);
    expect(ci?.output).toBe("1\n");
    expect(ci?.container).toBe("cntr_1");
    expect(ci?.input).toEqual({ code: "print(1)" });
    expect(ci?.error).toBeUndefined();
    expect(resp.stopReason).toBe("end_turn");
    expect(resp.usage.webSearches).toBeUndefined();
    expect(messageText(resp.message)).toBe("Según go.dev, Go 1.27.5. ([go.dev](https://go.dev/dl/))");

    await p.generate({ model: "m", messages: [user("q"), resp.message, user("more")], providerTools });
    const input = bodies[1]?.input ?? [];
    const want = (JSON.parse(searchOutput) as { output: object[] }).output;
    expect(input).toHaveLength(6);
    expect(input[1]).toEqual(want[0] as object);
    expect(input[4]).toEqual(want[3] as object);
    const types = input.map((it) => {
      const h = it as { type?: string; role?: string };
      return `${h.type ?? ""}/${h.role ?? ""}`;
    });
    expect(types.join(" ")).toBe("/user web_search_call/ reasoning/ /assistant code_interpreter_call/ /user");
  });

  test("another API's provider tool parts are left out", () => {
    const out = buildResponsesRequest(
      {
        model: "m",
        messages: [
          {
            role: Role.Assistant,
            content: [
              providerToolCallPart({ id: "s", provider: "anthropic", name: "web_search", raw: { type: "server_tool_use" } }),
              textPart("answer"),
            ],
          },
        ],
      },
      false,
    );
    expect(out.input).toEqual([{ role: "assistant", content: "answer" }]);
  });

  test("function calls next to built-in items stay tool calls", () => {
    const r: RespResponse = {
      model: "m",
      status: "completed",
      output: [
        { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", query: "q" } },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "Checking.", annotations: [] }] },
        { type: "function_call", call_id: "call_1", name: "f", arguments: '{"a":1}' },
      ],
    };
    const resp = responseFromResponses(r);
    expect(resp.message.content.map((p) => p.type)).toEqual([ContentType.ProviderToolCall, ContentType.Text]);
    expect(resp.message.content[1]?.grounding).toBeUndefined();
    expect(resp.message.toolCalls).toEqual([{ id: "call_1", name: "f", arguments: { a: 1 } }]);
    expect(resp.stopReason).toBe("tool_use");
  });

  test("a failed call reports its error and a search without results has no sources", () => {
    const resp = responseFromResponses({
      model: "m",
      output: [
        { type: "web_search_call", id: "ws_1", status: "failed", action: { type: "search", queries: ["a", "b"] } },
        { type: "code_interpreter_call", id: "ci_1", status: "failed", code: "1/0", outputs: null },
      ],
    });
    const [ws, ci] = resp.message.content.map((p) => p.providerTool);
    expect(ws?.error).toBe("failed");
    expect(ws?.input).toEqual({ type: "search", queries: ["a", "b"] });
    expect(ws?.sources).toBeUndefined();
    expect(ci?.error).toBe("failed");
    expect(ci?.output).toBeUndefined();
    expect(ci?.container).toBeUndefined();
  });

  test("an open_page action records the URL", () => {
    const resp = responseFromResponses({
      model: "m",
      output: [{ type: "web_search_call", id: "ws_1", status: "completed", action: { type: "open_page", url: "https://go.dev/" } }],
    });
    expect(resp.message.content[0]?.providerTool?.input).toEqual({ type: "open_page", url: "https://go.dev/" });
  });
});

describe("citations", () => {
  test("code point indices become string indices", () => {
    // "🔎" is one code point and two UTF-16 code units; "é" is one of each.
    const text = "🔎 Café: Go 1.27 shipped. (go.dev)";
    const start = [...text].indexOf("G"); // code point index
    const end = [...text].length;
    const g = annotationsGrounding(text, [
      { type: "url_citation", start_index: start, end_index: end, url: "https://go.dev/", title: "Go" },
      { type: "file_citation", file_id: "f", index: 3 },
    ]);
    expect(g?.citations).toHaveLength(1);
    const cit = g?.citations[0];
    expect(cit?.start).toBe(start + 1);
    expect(text.slice(cit?.start, cit?.end)).toBe("Go 1.27 shipped. (go.dev)");
  });

  test("indices are clamped to the text", () => {
    expect(codePointToIndex("a🔎b", -1)).toBe(0);
    expect(codePointToIndex("a🔎b", 2)).toBe(3);
    expect(codePointToIndex("a🔎b", 3)).toBe(4);
    expect(codePointToIndex("a🔎b", 99)).toBe(4);
  });

  test("annotations that are not URL citations give no grounding", () => {
    expect(annotationsGrounding("x", [{ type: "file_citation" }])).toBeUndefined();
    expect(annotationsGrounding("x", null)).toBeUndefined();
  });
});

function sseEvents(...events: object[]): string {
  return events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
}

describe("provider tool stream", () => {
  const completed = { type: "response.completed", response: JSON.parse(searchOutput) as RespResponse };
  const events = sseEvents(
    { type: "response.created", response: { id: "resp_1", model: "gpt-x" } },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "web_search_call", id: "ws_1", status: "in_progress" },
    },
    {
      type: "response.output_text.delta",
      output_index: 2,
      delta: "Según go.dev, Go 1.27.5. ([go.dev](https://go.dev/dl/))",
    },
    completed,
  );
  const req: Request = { model: "m", messages: [user("q")], providerTools: [{ kind: ProviderToolKind.WebSearch }] };

  test("the terminal event carries the finished output in order", async () => {
    const url = serve(() => new Response(events, { headers: { "content-type": "text/event-stream" } }));
    const evs: Event[] = [];
    for await (const ev of responsesProvider(url).stream(req)) evs.push(ev);
    const stop = evs.at(-1);
    expect(stop?.type).toBe(EventType.MessageStop);
    expect(stop?.stopReason).toBe("end_turn");
    const generated = responseFromResponses(JSON.parse(searchOutput) as RespResponse);
    expect(stop?.message?.content).toEqual(generated.message.content);
  });

  test("collectStream keeps the terminal event's content", async () => {
    const url = serve(() => new Response(events, { headers: { "content-type": "text/event-stream" } }));
    const out = await collectStream(responsesProvider(url).stream(req));
    expect(out.message.content).toHaveLength(4);
    expect(out.message.content[0]?.providerTool).toBeDefined();
    expect(out.message.content[2]?.grounding).toBeDefined();
    expect(out.message.toolCalls).toBeUndefined();
  });

  test("a refusal next to a built-in item is reported", async () => {
    const output: RespItem[] = [
      { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", query: "q" } },
      { type: "message", role: "assistant", content: [{ type: "refusal", refusal: "No." }] },
    ];
    const url = serve(
      () =>
        new Response(
          sseEvents(
            { type: "response.created", response: { id: "r", model: "m" } },
            { type: "response.completed", response: { id: "r", model: "m", status: "completed", output } },
          ),
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const evs: Event[] = [];
    for await (const ev of responsesProvider(url).stream(req)) evs.push(ev);
    const stop = evs.at(-1);
    expect(stop?.stopReason).toBe("refusal");
    expect(stop?.message?.content.map((p) => p.type)).toEqual([ContentType.ProviderToolCall, ContentType.Text]);
    expect(responseFromResponses({ model: "m", output }).stopReason).toBe("refusal");
  });
});

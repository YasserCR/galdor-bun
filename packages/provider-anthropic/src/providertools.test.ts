/**
 * Tests for server tools (web search, web fetch, code execution): their
 * declarations, how their blocks decode into provider tool parts and cited
 * text, and how those parts go back to the API unchanged.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { collectStream, type Event, EventType, InvalidRequestError, type Request, UnsupportedError } from "@galdor/core/provider";
import {
  ContentType,
  type JSONValue,
  type Message,
  messageText,
  type ProviderTool,
  ProviderToolKind,
  providerToolCallPart,
  providerToolResultPart,
  StopReason,
  textPart,
  userMessage,
} from "@galdor/core/schema";
import { buildRequest, normalizeStopReason } from "./convert.ts";
import { newAnthropic } from "./index.ts";

let server: { stop(): void; url: string } | undefined;

afterEach(() => {
  server?.stop();
  server = undefined;
});

function serve(handler: (req: globalThis.Request) => globalThis.Response | Promise<globalThis.Response>): string {
  const s = Bun.serve({ port: 0, fetch: handler });
  server = { stop: () => s.stop(true), url: `http://localhost:${s.port}` };
  return server.url;
}

/** Serve `body` as JSON to every request, recording the request bodies. */
function captureServer(body: string, got: Array<Record<string, unknown>>): string {
  return serve(async (req) => {
    got.push((await req.json()) as Record<string, unknown>);
    return new Response(body, { headers: { "content-type": "application/json" } });
  });
}

/** A web search reply in the documented shape: a search, its results with encrypted content, and cited text. */
const searchResponse = `{
  "id": "msg_1", "type": "message", "role": "assistant", "model": "claude-x",
  "content": [
    {"type": "text", "text": "I'll search."},
    {"type": "server_tool_use", "id": "srvtoolu_1", "name": "web_search", "input": {"query": "go release"}},
    {"type": "web_search_tool_result", "tool_use_id": "srvtoolu_1", "content": [
      {"type": "web_search_result", "url": "https://go.dev/doc/go1.27", "title": "Go 1.27", "encrypted_content": "ENC1", "page_age": "Aug 2026"}
    ]},
    {"type": "text", "text": "Go 1.27 is out.", "citations": [
      {"type": "web_search_result_location", "url": "https://go.dev/doc/go1.27", "title": "Go 1.27", "encrypted_index": "IDX1", "cited_text": "Go 1.27 is released"}
    ]}
  ],
  "stop_reason": "end_turn",
  "usage": {"input_tokens": 100, "output_tokens": 20, "server_tool_use": {"web_search_requests": 1}}
}`;

function request(messages: Message[], providerTools: ProviderTool[], extra: Partial<Request> = {}): Request {
  return { model: "m", messages, providerTools, ...extra };
}

describe("server tool declarations", () => {
  test("each kind sends its default declaration, after the client tools", () => {
    const out = buildRequest(
      request(
        [userMessage("hi")],
        [{ kind: ProviderToolKind.WebSearch }, { kind: ProviderToolKind.WebFetch }, { kind: ProviderToolKind.CodeExecution }],
        { tools: [{ name: "add", description: "Add numbers.", schema: { type: "object" } }] },
      ),
      false,
    );
    expect(JSON.stringify(out.tools)).toBe(
      '[{"name":"add","description":"Add numbers.","input_schema":{"type":"object"}},' +
        '{"type":"web_search_20250305","name":"web_search"},' +
        '{"type":"web_fetch_20250910","name":"web_fetch"},' +
        '{"type":"code_execution_20250825","name":"code_execution"}]',
    );
  });

  test("a native declaration is sent as is", () => {
    const native = { type: "web_search_20260318", name: "web_search", max_uses: 3, allowed_domains: ["go.dev"] };
    const out = buildRequest(request([userMessage("hi")], [{ kind: ProviderToolKind.WebSearch, native }]), false);
    expect(JSON.stringify(out.tools)).toBe(`[${JSON.stringify(native)}]`);
  });

  test("bad declarations are rejected", () => {
    const bad: Record<string, ProviderTool> = {
      "no kind": {} as ProviderTool,
      "unknown kind": { kind: "image_generation" } as unknown as ProviderTool,
      "native no obj": { kind: ProviderToolKind.WebSearch, native: "web_search" as never },
    };
    for (const [name, pt] of Object.entries(bad)) {
      expect(() => buildRequest(request([userMessage("hi")], [pt]), false), name).toThrow();
    }
    expect(() => buildRequest(request([userMessage("hi")], [bad["no kind"]!]), false)).toThrow(InvalidRequestError);
    expect(() => buildRequest(request([userMessage("hi")], [bad["native no obj"]!]), false)).toThrow(InvalidRequestError);
    expect(() => buildRequest(request([userMessage("hi")], [bad["unknown kind"]!]), false)).toThrow(UnsupportedError);
  });

  test("the adapter advertises provider tools", () => {
    expect(newAnthropic({ apiKey: "sk-test" }).capabilities().providerTools).toBe(true);
  });
});

describe("server tool replies", () => {
  // A search reply decodes into provider tool parts and cited text, and the
  // next request sends those blocks back exactly as the API returned them.
  test("a search round-trips", async () => {
    const reqs: Array<Record<string, unknown>> = [];
    const p = newAnthropic({ apiKey: "sk-test", baseURL: captureServer(searchResponse, reqs) });
    const tools = [{ kind: ProviderToolKind.WebSearch }];
    const msgs: Message[] = [userMessage("latest Go?")];
    const resp = await p.generate(request(msgs, tools));

    const c = resp.message.content;
    expect(c).toHaveLength(4);
    const call = c[1]!.providerTool!;
    expect(c[1]!.type).toBe(ContentType.ProviderToolCall);
    expect(call.id).toBe("srvtoolu_1");
    expect(call.kind).toBe(ProviderToolKind.WebSearch);
    expect(call.name).toBe("web_search");
    expect(call.provider).toBe("anthropic");
    expect(call.input).toEqual({ query: "go release" });
    const result = c[2]!.providerTool!;
    expect(c[2]!.type).toBe(ContentType.ProviderToolResult);
    expect(result.id).toBe("srvtoolu_1");
    expect(result.kind).toBe(ProviderToolKind.WebSearch);
    expect(result.sources).toEqual([{ url: "https://go.dev/doc/go1.27", title: "Go 1.27" }]);
    const g = c[3]!.grounding;
    expect(g?.citations).toHaveLength(1);
    expect(g?.citations[0]?.url).toBe("https://go.dev/doc/go1.27");
    expect(g?.citations[0]?.citedText).toBe("Go 1.27 is released");
    expect(messageText(resp.message)).toBe("I'll search.Go 1.27 is out.");
    expect(resp.usage.webSearches).toBe(1);

    msgs.push(resp.message, userMessage("and before it?"));
    await p.generate(request(msgs, tools));
    const sent = reqs[1]!.messages as Array<{ role: string; content: JSONValue[] }>;
    const want = (JSON.parse(searchResponse) as { content: JSONValue[] }).content;
    expect(sent).toHaveLength(3);
    expect(sent[1]!.content).toEqual(want);
  });

  test("results of each kind, errors and document citations decode", async () => {
    const body = `{"id":"m","type":"message","role":"assistant","model":"x","stop_reason":"end_turn",
     "container":{"id":"container_1","expires_at":"2026-12-14T00:00:00Z"},
     "usage":{"input_tokens":1,"output_tokens":1},
     "content":[
      {"type":"server_tool_use","id":"s1","name":"web_search","input":{"query":"x"}},
      {"type":"web_search_tool_result","tool_use_id":"s1","content":{"type":"web_search_tool_result_error","error_code":"max_uses_exceeded"}},
      {"type":"server_tool_use","id":"s2","name":"web_fetch","input":{"url":"https://go.dev"}},
      {"type":"web_fetch_tool_result","tool_use_id":"s2","content":{"type":"web_fetch_result","url":"https://go.dev",
        "content":{"type":"document","source":{"type":"text","media_type":"text/plain","data":"Go"},"title":"The Go Programming Language"},
        "retrieved_at":"2026-12-14T00:00:00Z"}},
      {"type":"server_tool_use","id":"s3","name":"bash_code_execution","input":{"command":"echo hi"}},
      {"type":"bash_code_execution_tool_result","tool_use_id":"s3","content":{"type":"bash_code_execution_result","stdout":"hi\\n","stderr":"","return_code":0,"content":[]}},
      {"type":"text","text":"Per the page, it is Go.","citations":[{"type":"char_location","document_index":0,"document_title":"The Go Programming Language","start_char_index":0,"end_char_index":2,"cited_text":"Go"}]}
     ]}`;
    const reqs: Array<Record<string, unknown>> = [];
    const p = newAnthropic({ apiKey: "sk-test", baseURL: captureServer(body, reqs) });
    const resp = await p.generate(request([userMessage("q")], [{ kind: ProviderToolKind.WebSearch }]));

    const c = resp.message.content;
    expect(c).toHaveLength(7);
    expect(c[1]!.providerTool!.error).toBe("max_uses_exceeded");
    expect(c[1]!.providerTool!.kind).toBe(ProviderToolKind.WebSearch);
    const fetch = c[3]!.providerTool!;
    expect(fetch.kind).toBe(ProviderToolKind.WebFetch);
    expect(fetch.sources).toEqual([{ url: "https://go.dev", title: "The Go Programming Language" }]);
    const code = c[5]!.providerTool!;
    expect(code.kind).toBe(ProviderToolKind.CodeExecution);
    expect(code.name).toBe("bash_code_execution");
    expect(code.output).toBe("hi\n");
    expect(code.container).toBe("container_1");
    expect(c[6]!.grounding?.citations).toHaveLength(1);
    expect(c[6]!.grounding?.citations[0]?.title).toBe("The Go Programming Language");

    // The next request names the container the conversation used.
    const msgs = [userMessage("q"), resp.message, userMessage("more")];
    await p.generate(request(msgs, [{ kind: ProviderToolKind.CodeExecution }]));
    expect(reqs[1]!.container).toBe("container_1");
  });

  test("a result whose call came in an earlier response is named after its block", async () => {
    const body = `{"id":"m","type":"message","role":"assistant","model":"x","stop_reason":"end_turn",
     "usage":{"input_tokens":1,"output_tokens":1},
     "content":[{"type":"web_fetch_tool_result","tool_use_id":"s9","content":{"type":"web_fetch_tool_error","error_code":"url_not_accessible"}}]}`;
    const p = newAnthropic({ apiKey: "sk-test", baseURL: captureServer(body, []) });
    const resp = await p.generate(request([userMessage("q")], [{ kind: ProviderToolKind.WebFetch }]));
    const r = resp.message.content[0]!.providerTool!;
    expect(r.name).toBe("web_fetch");
    expect(r.kind).toBe(ProviderToolKind.WebFetch);
    expect(r.error).toBe("url_not_accessible");
  });

  test("pause_turn maps to StopReason.PauseTurn", async () => {
    expect(normalizeStopReason("pause_turn")).toBe(StopReason.PauseTurn);
    const body = JSON.stringify({ ...JSON.parse(searchResponse), stop_reason: "pause_turn" });
    const p = newAnthropic({ apiKey: "sk-test", baseURL: captureServer(body, []) });
    const resp = await p.generate(request([userMessage("q")], [{ kind: ProviderToolKind.WebSearch }]));
    expect(resp.stopReason).toBe(StopReason.PauseTurn);
  });

  // A turn paused while code runs ends on the call: the continuation must
  // still name the container the code runs in.
  test("a paused code execution keeps its container", async () => {
    const body = `{"id":"m","type":"message","role":"assistant","model":"x","stop_reason":"pause_turn",
     "container":{"id":"container_9","expires_at":"2026-12-14T00:00:00Z"},
     "usage":{"input_tokens":1,"output_tokens":1},
     "content":[
      {"type":"text","text":"Running it."},
      {"type":"server_tool_use","id":"s1","name":"bash_code_execution","input":{"command":"python3 big.py"}}
     ]}`;
    const reqs: Array<Record<string, unknown>> = [];
    const p = newAnthropic({ apiKey: "sk-test", baseURL: captureServer(body, reqs) });
    const tools = [{ kind: ProviderToolKind.CodeExecution }];
    const q = userMessage("q");
    const resp = await p.generate(request([q], tools));
    expect(resp.stopReason).toBe(StopReason.PauseTurn);
    await p.generate(request([q, resp.message], tools));
    expect(reqs[1]!.container).toBe("container_9");
  });

  // A history that used server tools is accepted only with them declared, so
  // structured output keeps them next to its forced tool.
  test("structured output keeps the provider tools declared", () => {
    const out = buildRequest(
      request([userMessage("hi")], [{ kind: ProviderToolKind.WebSearch }], {
        model: "claude-haiku-4-5",
        responseFormat: { type: "json_schema", name: "answer", schema: { type: "object" } },
      }),
      false,
    );
    expect(out.tools?.map((t) => t.name)).toEqual(["answer", "web_search"]);
    expect(out.tool_choice).toEqual({ type: "tool", name: "answer" });
  });

  // Provider tool parts and citations another adapter produced are not sent
  // to Anthropic, and the text of a cited part still is.
  test("another API's parts and citations are left out", () => {
    const cited = { ...textPart("Go 1.27 is out."), grounding: { provider: "google", citations: [{ url: "https://go.dev" }], raw: {} } };
    const out = buildRequest(
      {
        model: "m",
        messages: [
          userMessage("q"),
          {
            role: "assistant",
            content: [providerToolCallPart({ id: "x", kind: ProviderToolKind.WebSearch, provider: "google", raw: { type: "x" } }), cited],
          },
          userMessage("more"),
        ],
      },
      false,
    );
    expect(JSON.stringify(out.messages[1])).toBe('{"role":"assistant","content":[{"type":"text","text":"Go 1.27 is out."}]}');
  });

  // A cache breakpoint on an assistant turn ending in a server tool block is kept.
  test("a cache breakpoint lands on a raw block without touching the part", () => {
    const raw = { type: "web_search_tool_result", tool_use_id: "s1", content: [] };
    const out = buildRequest(
      {
        model: "m",
        messages: [
          userMessage("q"),
          {
            role: "assistant",
            cacheControl: { type: "ephemeral" },
            content: [providerToolResultPart({ id: "s1", provider: "anthropic", raw })],
          },
        ],
      },
      false,
    );
    expect(out.messages[1]!.content[0]).toEqual({
      type: "web_search_tool_result",
      tool_use_id: "s1",
      content: [],
      cache_control: { type: "ephemeral" },
    });
    expect(raw).toEqual({ type: "web_search_tool_result", tool_use_id: "s1", content: [] });
  });
});

/** The SSE frames of the search reply in {@link searchResponse}, plus a leading text block. */
const searchFrames = [
  'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"claude-x","usage":{"input_tokens":10,"output_tokens":1}}}',
  'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"I\'ll search."}}',
  'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}',
  'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"server_tool_use","id":"srvtoolu_1","name":"web_search","input":{}}}',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"query\\":"}}',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"\\"go release\\"}"}}',
  'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}',
  'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"web_search_tool_result","tool_use_id":"srvtoolu_1","content":[{"type":"web_search_result","url":"https://go.dev/doc/go1.27","title":"Go 1.27","encrypted_content":"ENC1","page_age":"Aug 2026"}]}}',
  'event: content_block_stop\ndata: {"type":"content_block_stop","index":2}',
  'event: content_block_start\ndata: {"type":"content_block_start","index":3,"content_block":{"type":"text","text":"","citations":[]}}',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":3,"delta":{"type":"citations_delta","citation":{"type":"web_search_result_location","url":"https://go.dev/doc/go1.27","title":"Go 1.27","encrypted_index":"IDX1","cited_text":"Go 1.27 is released"}}}',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":3,"delta":{"type":"text_delta","text":"Go 1.27 is out."}}',
  'event: content_block_stop\ndata: {"type":"content_block_stop","index":3}',
  'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":20,"server_tool_use":{"web_search_requests":1}}}',
  'event: message_stop\ndata: {"type":"message_stop"}',
];

function serveFrames(frames: string[]): string {
  return serve(() => new Response(`${frames.join("\n\n")}\n\n`, { headers: { "content-type": "text/event-stream" } }));
}

async function drain(stream: AsyncIterable<Event>): Promise<Event[]> {
  const out: Event[] = [];
  for await (const ev of stream) out.push(ev);
  return out;
}

describe("streamed server tool replies", () => {
  // A fetched PDF comes back whole inside one SSE frame.
  test("a multi-megabyte tool result streams", async () => {
    const data = "A".repeat(6 << 20);
    const result = `{"type":"web_fetch_tool_result","tool_use_id":"srvtoolu_2","content":{"type":"web_fetch_result","url":"https://example.com/paper.pdf","content":{"type":"document","source":{"type":"base64","media_type":"application/pdf","data":"${data}"}},"retrieved_at":"2025-08-25T10:30:02Z"}}`;
    const frames = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_f","type":"message","role":"assistant","model":"m","content":[],"usage":{"input_tokens":1,"output_tokens":0}}}',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"server_tool_use","id":"srvtoolu_2","name":"web_fetch","input":{}}}',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"url\\":\\"https://example.com/paper.pdf\\"}"}}',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}',
      `event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":${result}}`,
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}',
      'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"text","text":""}}',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"text_delta","text":"The paper says X."}}',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":2}',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}',
      'event: message_stop\ndata: {"type":"message_stop"}',
    ];
    const p = newAnthropic({ apiKey: "sk-test", baseURL: serveFrames(frames) });
    const t0 = performance.now();
    const resp = await collectStream(p.stream(request([userMessage("q")], [{ kind: ProviderToolKind.WebFetch }])));
    const ms = performance.now() - t0;
    const c = resp.message.content;
    expect(c).toHaveLength(3);
    expect(JSON.stringify(c[1]!.providerTool!.raw).length).toBeGreaterThan(6 << 20);
    expect(c[2]!.text).toBe("The paper says X.");
    expect(ms).toBeLessThan(5000);
  });

  // The server tool's input does not surface as a client tool call, and the
  // terminal event carries the whole reply, ordered as the API sent it.
  test("the terminal event carries the reply as a non-streamed one decodes", async () => {
    const p = newAnthropic({ apiKey: "sk-test", baseURL: serveFrames(searchFrames) });
    const events = await drain(p.stream(request([userMessage("q")], [{ kind: ProviderToolKind.WebSearch }])));
    expect(events.filter((e) => e.type === EventType.ToolCallDelta)).toHaveLength(0);
    const stop = events.at(-1)!;
    expect(stop.type).toBe(EventType.MessageStop);
    expect(stop.usage?.webSearches).toBe(1);

    const c = stop.message!.content;
    expect(c.map((part) => part.type)).toEqual(["text", "provider_tool_call", "provider_tool_result", "text"]);
    expect(c[1]!.providerTool!.input).toEqual({ query: "go release" });
    expect(c[1]!.providerTool!.raw).toEqual({
      type: "server_tool_use",
      id: "srvtoolu_1",
      name: "web_search",
      input: { query: "go release" },
    });
    expect(c[2]!.providerTool!.sources).toHaveLength(1);
    expect(JSON.stringify(c[2]!.providerTool!.raw)).toContain("ENC1");
    expect(c[3]!.text).toBe("Go 1.27 is out.");
    expect(c[3]!.grounding?.citations).toHaveLength(1);
    expect(JSON.stringify(c[3]!.grounding?.raw)).toContain("IDX1");

    // Stream and generate give the same content for the same reply.
    const gp = newAnthropic({ apiKey: "sk-test", baseURL: captureServer(searchResponse, []) });
    const generated = await gp.generate(request([userMessage("q")], [{ kind: ProviderToolKind.WebSearch }]));
    expect(c).toEqual(generated.message.content);
  });

  test("collectStream keeps the parts as the API ordered them", async () => {
    const p = newAnthropic({ apiKey: "sk-test", baseURL: serveFrames(searchFrames) });
    const resp = await collectStream(p.stream(request([userMessage("q")], [{ kind: ProviderToolKind.WebSearch }])));
    expect(resp.message.toolCalls).toBeUndefined();
    const c = resp.message.content;
    expect(c).toHaveLength(4);
    expect(c[1]!.providerTool!.input).toEqual({ query: "go release" });
    expect(c[3]!.grounding?.citations).toHaveLength(1);
    expect(resp.usage.webSearches).toBe(1);
    expect(messageText(resp.message)).toBe("I'll search.Go 1.27 is out.");
  });

  test("the container and pause_turn come through the stream", async () => {
    const frames = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"claude-x","usage":{"input_tokens":10,"output_tokens":1}}}',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"server_tool_use","id":"s3","name":"bash_code_execution","input":{}}}',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"command\\":\\"echo hi\\"}"}}',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"bash_code_execution_tool_result","tool_use_id":"s3","content":{"type":"bash_code_execution_result","stdout":"hi\\n","stderr":"","return_code":0,"content":[]}}}',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"pause_turn","container":{"id":"container_1","expires_at":"2026-12-14T00:00:00Z"}},"usage":{"output_tokens":20}}',
      'event: message_stop\ndata: {"type":"message_stop"}',
    ];
    const p = newAnthropic({ apiKey: "sk-test", baseURL: serveFrames(frames) });
    const events = await drain(p.stream(request([userMessage("q")], [{ kind: ProviderToolKind.CodeExecution }])));
    const stop = events.at(-1)!;
    expect(stop.stopReason).toBe(StopReason.PauseTurn);
    const result = stop.message!.content[1]!.providerTool!;
    expect(result.output).toBe("hi\n");
    expect(result.container).toBe("container_1");
    expect(stop.message!.content[0]!.providerTool!.input).toEqual({ command: "echo hi" });
  });

  test("a reply without server tools streams as before", async () => {
    const frames = [
      'event: message_start\ndata: {"type":"message_start","message":{"model":"m","usage":{"input_tokens":1}}}',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t1","name":"add","input":{}}}',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"a\\":1}"}}',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":3}}',
    ];
    const p = newAnthropic({ apiKey: "sk-test", baseURL: serveFrames(frames) });
    const events = await drain(p.stream({ model: "m", messages: [userMessage("q")] }));
    expect(events.at(-1)!.message).toBeUndefined();
    const resp = await collectStream(p.stream({ model: "m", messages: [userMessage("q")] }));
    expect(resp.message.toolCalls).toEqual([{ id: "t1", name: "add", arguments: { a: 1 } }]);
  });
});

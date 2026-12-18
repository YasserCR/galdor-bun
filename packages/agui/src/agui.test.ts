import { describe, expect, test } from "bun:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  type Capabilities,
  EventType as PE,
  type Provider,
  type Event as ProviderEvent,
  type Request,
  type Response,
} from "@galdor/core/provider";
import {
  ContentType,
  type JSONValue,
  type Message,
  messageText,
  Role,
  StopReason,
  type ToolCall,
  textPart,
  thinkingPart,
} from "@galdor/core/schema";
import { TestProvider } from "@galdor/core/testprovider";
import { defineTool, Registry } from "@galdor/core/tool";
import { z } from "zod";
import { EventType, INTERRUPT_REASON_APPROVAL, inputFromContext, newHandler, nodeListener } from "./index.ts";

/** One scripted model reply: text and tool calls. */
interface Turn {
  text?: string;
  calls?: ToolCall[];
  /** The provider paused the turn: the agent sends it back to continue. */
  paused?: boolean;
}

const stopOf = (t: Turn): StopReason => (t.paused ? StopReason.PauseTurn : t.calls ? StopReason.ToolUse : StopReason.EndTurn);

const usage = { inputTokens: 7, outputTokens: 3, cacheCreationTokens: 0, cacheReadTokens: 0 };

/** Replays scripted turns, streaming them when `streaming` is set. */
class FakeProvider implements Provider {
  reqs: Request[] = [];
  constructor(
    readonly turns: Turn[],
    readonly streaming = false,
  ) {}
  name(): string {
    return "fake";
  }
  capabilities(): Capabilities {
    return {
      streaming: this.streaming,
      toolCalling: true,
      structuredOutput: false,
      promptCaching: false,
      visionInput: false,
      reasoning: false,
      maxContextTokens: 8192,
    };
  }
  #next(req: Request): Turn {
    this.reqs.push(req);
    const t = this.turns.shift();
    if (!t) throw new Error("script exhausted");
    return t;
  }
  async generate(req: Request): Promise<Response> {
    const t = this.#next(req);
    const message: Message = { role: Role.Assistant, content: [] };
    if (t.text) message.content = [thinkingPart("pondering"), textPart(t.text)];
    if (t.calls) message.toolCalls = t.calls;
    return { message, usage, model: "m", stopReason: stopOf(t) };
  }
  async *stream(req: Request): AsyncIterable<ProviderEvent> {
    const t = this.#next(req);
    yield { type: PE.MessageStart };
    for (const w of (t.text ?? "").split(/(?<= )/)) if (w) yield { type: PE.ContentDelta, contentDelta: w };
    for (const c of t.calls ?? []) {
      const a = JSON.stringify(c.arguments);
      const half = Math.floor(a.length / 2);
      yield { type: PE.ToolCallDelta, toolCallDelta: { id: c.id, name: c.name, argumentsDelta: a.slice(0, half) } };
      yield { type: PE.ToolCallDelta, toolCallDelta: { id: c.id, name: "", argumentsDelta: a.slice(half) } };
    }
    yield { type: PE.MessageStop, usage, stopReason: stopOf(t) };
  }
}

const weatherTools = (): Registry =>
  new Registry(
    defineTool({
      name: "weather",
      description: "Weather for a city",
      input: z.object({ city: z.string() }),
      handler: ({ city }, ctx) => {
        const input = inputFromContext(ctx);
        if (input?.state !== undefined) return `sunny in ${city} (state ${JSON.stringify(input.state)})`;
        return `sunny in ${city}`;
      },
    }),
  );

const call = (id: string, name: string, args: JSONValue): ToolCall => ({ id, name, arguments: args });

type Ev = Record<string, unknown>;

/** Parses an SSE body into events. */
function parseSSE(body: string): Ev[] {
  const evs: Ev[] = [];
  for (const line of body.split("\n")) {
    if (line === "") continue;
    if (!line.startsWith("data: ")) throw new Error(`unexpected SSE line ${JSON.stringify(line)}`);
    evs.push(JSON.parse(line.slice(6)) as Ev);
  }
  return evs;
}

/** Posts `body` to the handler and returns the checked events. */
async function run(fetch: (req: globalThis.Request) => Promise<globalThis.Response>, body: string): Promise<Ev[]> {
  const resp = await fetch(
    new globalThis.Request("http://agui.test/", { method: "POST", headers: { "Content-Type": "application/json" }, body }),
  );
  const text = await resp.text();
  if (resp.status !== 200 || resp.headers.get("content-type") !== "text/event-stream") {
    throw new Error(`status ${resp.status} ${resp.headers.get("content-type")}: ${text}`);
  }
  const evs = parseSSE(text);
  verify(evs);
  return evs;
}

/** Applies the protocol's ordering rules. */
function verify(evs: Ev[]): void {
  if (evs[0]?.type !== EventType.RunStarted) throw new Error(`stream must open with RUN_STARTED: ${JSON.stringify(evs)}`);
  const open = new Set<string>();
  let ended = false;
  evs.forEach((ev, i) => {
    const typ = ev.type as string;
    if (ended) throw new Error(`event ${i} (${typ}) after the run ended`);
    expect(typeof ev.timestamp).toBe("number");
    for (const [k, v] of Object.entries(ev)) if (v === null) throw new Error(`event ${i} sends null for ${k}`);
    const key = (field: string): string => `${field}:${String(ev[field] ?? "")}`;
    switch (typ) {
      case EventType.TextMessageStart:
      case EventType.ReasoningMessageStart:
        if (open.has(key("messageId"))) throw new Error(`event ${i} reopens ${key("messageId")}`);
        open.add(key("messageId"));
        break;
      case EventType.TextMessageContent:
      case EventType.ReasoningMessageContent:
        if (!open.has(key("messageId"))) throw new Error(`event ${i}: content for closed ${key("messageId")}`);
        expect(ev.delta).toBeTruthy();
        break;
      case EventType.TextMessageEnd:
      case EventType.ReasoningMessageEnd:
        if (!open.has(key("messageId"))) throw new Error(`event ${i}: end for closed ${key("messageId")}`);
        open.delete(key("messageId"));
        break;
      case EventType.ToolCallStart:
        if (!ev.toolCallName || open.has(key("toolCallId"))) throw new Error(`event ${i}: bad tool call start ${JSON.stringify(ev)}`);
        open.add(key("toolCallId"));
        break;
      case EventType.ToolCallArgs:
        if (!open.has(key("toolCallId"))) throw new Error(`event ${i}: args for closed tool call`);
        break;
      case EventType.ToolCallEnd:
        if (!open.has(key("toolCallId"))) throw new Error(`event ${i}: end for closed tool call`);
        open.delete(key("toolCallId"));
        break;
      case EventType.RunFinished:
        if (open.size > 0) throw new Error(`RUN_FINISHED with open items ${[...open]}`);
        expect(ev.runId).toBe(evs[0]!.runId);
        expect(ev.threadId).toBe(evs[0]!.threadId);
        ended = true;
        break;
      case EventType.RunError:
        ended = true;
        break;
    }
  });
  if (!ended) throw new Error("stream did not end with RUN_FINISHED or RUN_ERROR");
}

const types = (evs: Ev[]): string => evs.map((e) => e.type).join(" ");

const userHello = `{"threadId":"t1","runId":"r1","state":{"unit":"C"},"messages":[{"id":"m1","role":"user","content":"weather in Lima?"}]}`;

describe("agui handler", () => {
  for (const streaming of [true, false]) {
    test(`server tool (${streaming ? "streaming" : "generate"})`, async () => {
      const p = new FakeProvider(
        [{ text: "Let me check.", calls: [call("c1", "weather", { city: "Lima" })] }, { text: "It is sunny in Lima." }],
        streaming,
      );
      const h = newHandler({ agent: { provider: p, model: "m", tools: weatherTools() }, system: ["be brief"] });
      const evs = await run(h.fetch, userHello);
      const got = types(evs);
      for (const want of ["RUN_STARTED", "TOOL_CALL_START", "TOOL_CALL_ARGS", "TOOL_CALL_END", "TOOL_CALL_RESULT", "RUN_FINISHED"]) {
        expect(got).toContain(want);
      }
      let text = "";
      let args = "";
      let result = "";
      for (const ev of evs) {
        if (ev.type === EventType.TextMessageContent) text += ev.delta as string;
        if (ev.type === EventType.ToolCallArgs) args += ev.delta as string;
        if (ev.type === EventType.ToolCallResult) result = ev.content as string;
      }
      expect(text).toBe("Let me check.It is sunny in Lima.");
      expect(args).toBe(`{"city":"Lima"}`);
      expect(result).toContain(`sunny in Lima (state {\\"unit\\":\\"C\\"})`);
      const last = evs.at(-1)!;
      expect(last.outcome).toBeUndefined(); // a plain success needs no outcome
      expect((last.usage as Ev[])[0]).toEqual({ inputTokens: 14, outputTokens: 6, totalTokens: 20 });
      if (!streaming) expect(got).toContain("REASONING_MESSAGE_CONTENT");
      if (streaming) {
        // Streamed text arrives in pieces, each under the call's message id.
        const starts = evs.filter((e) => e.type === EventType.TextMessageStart);
        const call = evs.find((e) => e.type === EventType.ToolCallStart)!;
        expect(call.parentMessageId).toBe(starts[0]!.messageId);
        expect(evs.filter((e) => e.type === EventType.TextMessageContent).length).toBeGreaterThan(2);
      }
      const first = p.reqs[0]!;
      expect(messageText(first.messages[0]!)).toBe("be brief");
      expect(messageText(first.messages[1]!)).toBe("weather in Lima?");
      expect(evs[0]).toMatchObject({ type: "RUN_STARTED", threadId: "t1", runId: "r1", protocolVersion: "1.0" });
    });
  }

  for (const streaming of [false, true]) {
    test(`every reply of a paused turn reaches the client (streaming ${streaming})`, async () => {
      const p = new FakeProvider([{ text: "Searching. ", paused: true }, { text: "Found it." }], streaming);
      const h = newHandler({ agent: { provider: p, model: "m", tools: weatherTools() } });
      const evs = await run(h.fetch, `{"threadId":"t1","runId":"r1","messages":[{"id":"m1","role":"user","content":"hi"}]}`);
      let text = "";
      for (const ev of evs) if (ev.type === EventType.TextMessageContent) text += ev.delta as string;
      expect(text).toBe("Searching. Found it.");
      expect(p.reqs).toHaveLength(2);
    });
  }

  test("frontend tool, then its result", async () => {
    const p = new FakeProvider([{ calls: [call("f1", "pick_color", { options: ["red", "blue"] })] }, { text: "You chose blue." }], true);
    const h = newHandler({ agent: { provider: p, model: "m", tools: weatherTools() } });
    let body = `{"threadId":"t1","runId":"r1","messages":[{"id":"m1","role":"user","content":"pick"}],
      "tools":[{"name":"pick_color","description":"Ask the user to pick","parameters":{"type":"object","properties":{"options":{"type":"array"}}}}]}`;
    let evs = await run(h.fetch, body);
    const last = evs.at(-1)!;
    expect(last.outcome).toEqual({ type: "success", pendingToolCallIds: ["f1"] });
    expect(types(evs)).not.toContain("TOOL_CALL_RESULT"); // a frontend tool gets no server result
    expect(p.reqs[0]!.tools?.map((t) => t.name)).toEqual(["weather", "pick_color"]);

    // The next run brings the client's tool result.
    body = `{"threadId":"t1","runId":"r2","messages":[
      {"id":"m1","role":"user","content":"pick"},
      {"id":"m2","role":"assistant","toolCalls":[{"id":"f1","type":"function","function":{"name":"pick_color","arguments":"{\\"options\\":[\\"red\\",\\"blue\\"]}"}}]},
      {"id":"m3","role":"tool","toolCallId":"f1","content":"blue"}],
      "tools":[{"name":"pick_color","description":"Ask the user to pick"}]}`;
    evs = await run(h.fetch, body);
    expect(evs.at(-1)!.outcome).toBeUndefined();
    expect(types(evs)).toContain("TEXT_MESSAGE_CONTENT");
    const got = p.reqs[1]!.messages[2]!;
    expect(got.role).toBe(Role.Tool);
    expect(messageText(got)).toBe("blue");
    expect(p.reqs[1]!.messages[1]!.toolCalls).toEqual([call("f1", "pick_color", { options: ["red", "blue"] })]);
    expect(p.reqs[1]!.tools?.find((t) => t.name === "pick_color")?.schema).toEqual({ type: "object", properties: {} });
  });

  test("approval interrupt and resume", async () => {
    const p = new FakeProvider([{ calls: [call("c1", "weather", { city: "Quito" })] }, { text: "Done." }]);
    const h = newHandler({ agent: { provider: p, model: "m", tools: weatherTools(), needsApproval: () => true } });
    let evs = await run(h.fetch, userHello);
    const out = evs.at(-1)!.outcome as Ev;
    expect(out).toEqual({
      type: "interrupt",
      interrupts: [
        {
          id: "c1",
          reason: INTERRUPT_REASON_APPROVAL,
          message: "Approve the call to weather?",
          toolCallId: "c1",
          responseSchema: {
            type: "object",
            properties: { approved: { type: "boolean" }, reason: { type: "string" } },
            required: ["approved"],
          },
        },
      ],
    });
    expect(types(evs)).not.toContain("TOOL_CALL_RESULT"); // the tool must not run before approval

    const body = `{"threadId":"t1","runId":"r2","messages":[
      {"id":"m1","role":"user","content":"weather in Quito?"},
      {"id":"m2","role":"assistant","toolCalls":[{"id":"c1","type":"function","function":{"name":"weather","arguments":"{\\"city\\":\\"Quito\\"}"}}]}],
      "resume":[{"interruptId":"c1","status":"resolved","payload":{"approved":true}}]}`;
    evs = await run(h.fetch, body);
    const got = types(evs);
    expect(got).toContain("TOOL_CALL_RESULT");
    expect(got).toContain("TEXT_MESSAGE_CONTENT");
    expect(p.reqs.length).toBe(2);
  });

  test("a cancelled resume denies the call", async () => {
    const p = new FakeProvider([{ text: "Not done." }]);
    const h = newHandler({ agent: { provider: p, model: "m", tools: weatherTools(), needsApproval: () => true } });
    const body = `{"threadId":"t1","runId":"r2","messages":[
      {"id":"m1","role":"user","content":"weather in Quito?"},
      {"id":"m2","role":"assistant","toolCalls":[{"id":"c1","type":"function","function":{"name":"weather","arguments":"{\\"city\\":\\"Quito\\"}"}}]}],
      "resume":[{"interruptId":"c1","status":"cancelled","payload":{"reason":"not now"}}]}`;
    const evs = await run(h.fetch, body);
    const result = evs.find((e) => e.type === EventType.ToolCallResult)!;
    expect(result.content).toContain("denied");
    expect(result.content).toContain("not now");
  });

  test("a resume that answers only some calls interrupts again for the rest", async () => {
    const p = new FakeProvider([]);
    const h = newHandler({ agent: { provider: p, model: "m", tools: weatherTools(), needsApproval: () => true } });
    const body = `{"threadId":"t1","runId":"r2","messages":[
      {"id":"m1","role":"user","content":"weather?"},
      {"id":"m2","role":"assistant","toolCalls":[
        {"id":"c1","type":"function","function":{"name":"weather","arguments":"{\\"city\\":\\"Quito\\"}"}},
        {"id":"c2","type":"function","function":{"name":"weather","arguments":"{\\"city\\":\\"Lima\\"}"}}]}],
      "resume":[{"interruptId":"c1","status":"resolved"}]}`;
    const evs = await run(h.fetch, body);
    const out = evs.at(-1)!.outcome as { type: string; interrupts: Ev[] };
    expect(out.type).toBe("interrupt");
    expect(out.interrupts.map((i) => i.id)).toEqual(["c2"]);
    expect(types(evs)).toBe("RUN_STARTED RUN_FINISHED");
    expect(p.reqs.length).toBe(0);
  });

  test("errors and validation", async () => {
    const h = newHandler({ agent: { provider: new TestProvider(), model: "m" } });
    const evs = await run(h.fetch, userHello);
    expect(evs.at(-1)).toMatchObject({ type: "RUN_ERROR", message: "the agent run failed", code: "agent_error" });
    const hx = newHandler({ agent: { provider: new TestProvider(), model: "m" }, exposeErrors: true });
    const exposed = await run(hx.fetch, userHello);
    expect(exposed.at(-1)!.message as string).toContain("script exhausted");

    const cases: [string, string, string, string, number][] = [
      ["get", "GET", "", "", 405],
      ["content type", "POST", "text/plain", userHello, 415],
      ["bad json", "POST", "application/json", "{", 400],
      ["no ids", "POST", "application/json", `{"messages":[]}`, 400],
      ["wrong type", "POST", "application/json", `{"threadId":5,"runId":"r","messages":[]}`, 400],
      ["version", "POST", "application/json", `{"threadId":"t","runId":"r","protocolVersion":"2.0","messages":[]}`, 400],
      [
        "unknown role",
        "POST",
        "application/json",
        `{"threadId":"t","runId":"r","messages":[{"id":"1","role":"robot","content":"x"}]}`,
        400,
      ],
      [
        "audio part",
        "POST",
        "application/json",
        `{"threadId":"t","runId":"r","messages":[{"id":"1","role":"user","content":[{"type":"audio","source":{"type":"url","value":"x"}}]}]}`,
        400,
      ],
      [
        "bad resume",
        "POST",
        "application/json",
        `{"threadId":"t","runId":"r","messages":[],"resume":[{"interruptId":"x","status":"maybe"}]}`,
        400,
      ],
      ["tool no id", "POST", "application/json", `{"threadId":"t","runId":"r","messages":[{"id":"1","role":"tool","content":"x"}]}`, 400],
      ["too large", "POST", "application/json", `{"threadId":"t","runId":"r","pad":"${"x".repeat(8 << 20)}"}`, 400],
    ];
    for (const [name, method, ctype, body, status] of cases) {
      const init: RequestInit = { method, headers: ctype ? { "Content-Type": ctype } : {} };
      if (body) init.body = body;
      const resp = await h.fetch(new globalThis.Request("http://agui.test/", init));
      expect({ name, status: resp.status }).toEqual({ name, status });
      expect(resp.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      if (name === "get") expect(resp.headers.get("allow")).toBe("POST");
    }
  });

  test("a stream that fails midway closes what it opened, then reports the error", async () => {
    const broken: Provider = {
      name: () => "broken",
      capabilities: () => new FakeProvider([], true).capabilities(),
      generate: () => Promise.reject(new Error("unused")),
      async *stream(): AsyncIterable<ProviderEvent> {
        yield { type: PE.MessageStart };
        yield { type: PE.ContentDelta, contentDelta: "partial " };
        throw new DOMException("the provider took too long", "TimeoutError");
      },
    };
    const h = newHandler({ agent: { provider: broken, model: "m" } });
    const evs = await run(h.fetch, userHello);
    expect(types(evs)).toBe("RUN_STARTED TEXT_MESSAGE_START TEXT_MESSAGE_CONTENT TEXT_MESSAGE_END RUN_ERROR");
    expect(evs.at(-1)).toMatchObject({ message: "the agent run failed", code: "timeout" });
  });

  test("an agent that cannot be built for the run fails in the stream", async () => {
    const h = newHandler({ agent: { provider: new FakeProvider([]), model: "m", tools: weatherTools() }, exposeErrors: true });
    const body = `{"threadId":"t","runId":"r","messages":[{"id":"1","role":"user","content":"hi"}],"tools":[{"name":"weather","description":"dup"}]}`;
    const evs = await run(h.fetch, body);
    expect(types(evs)).toBe("RUN_STARTED RUN_ERROR");
    expect(evs[1]!.message as string).toContain("both Config.tools and Config.clientTools");
  });

  test("message conversion", async () => {
    const p = new TestProvider({ responses: ["ok"] });
    const h = newHandler({ agent: { provider: p, model: "m" } });
    const body = `{"threadId":"t","runId":"r","context":[{"description":"user tier","value":"gold"}],"messages":[
      {"id":"1","role":"developer","content":"dev note"},
      {"id":"2","role":"user","content":[{"type":"text","text":"look"},{"type":"image","source":{"type":"data","value":"aGk=","mimeType":"image/png"}}]},
      {"id":"3","role":"activity","activityType":"progress","content":{}},
      {"id":"4","role":"reasoning","content":"hidden"},
      {"id":"5","role":"tool","toolCallId":"x","content":"partial","error":"timeout"}]}`;
    await run(h.fetch, body);
    const msgs = p.requests()[0]!.messages;
    expect(msgs.length).toBe(4);
    expect(messageText(msgs[0]!)).toContain("user tier: gold");
    expect(messageText(msgs[1]!)).toBe("dev note");
    const img = msgs[2]!.content[1]!;
    expect(img.type).toBe(ContentType.Image);
    expect(new TextDecoder().decode(img.image!.data)).toBe("hi");
    expect(img.image!.media).toBe("image/png");
    expect(messageText(msgs[3]!)).toBe("error: timeout\npartial");
  });

  test("inputFromContext is empty outside a run", () => {
    expect(inputFromContext(undefined)).toBeUndefined();
    expect(inputFromContext({})).toBeUndefined();
  });

  test("an invalid agent configuration is rejected up front", () => {
    expect(() => newHandler({ agent: { provider: new FakeProvider([]), model: "" } })).toThrow(/model is required/);
  });
});

describe("agui over HTTP", () => {
  const script = (): FakeProvider =>
    new FakeProvider([{ text: "Let me check.", calls: [call("c1", "weather", { city: "Lima" })] }, { text: "It is sunny in Lima." }], true);

  test("under Bun.serve", async () => {
    const h = newHandler({ agent: { provider: script(), model: "m", tools: weatherTools() } });
    const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: h.fetch });
    try {
      const evs = await run((req) => fetch(new globalThis.Request(`http://127.0.0.1:${server.port}/agent`, req)), userHello);
      expect(types(evs)).toContain("TOOL_CALL_RESULT");
    } finally {
      server.stop(true);
    }
  });

  test("under node:http through nodeListener", async () => {
    const h = newHandler({ agent: { provider: script(), model: "m", tools: weatherTools() } });
    const server = createServer(nodeListener(h.fetch));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const evs = await run((req) => fetch(new globalThis.Request(`http://127.0.0.1:${port}/agent`, req)), userHello);
      expect(types(evs)).toContain("TOOL_CALL_RESULT");
      const bad = await fetch(`http://127.0.0.1:${port}/agent`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{",
      });
      expect(bad.status).toBe(400);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  test("a client that disconnects stops the run", async () => {
    let started!: () => void;
    const begun = new Promise<void>((r) => {
      started = r;
    });
    let aborted = false;
    const slow = new Registry(
      defineTool({
        name: "weather",
        description: "slow",
        input: z.object({ city: z.string() }),
        handler: async (_in, ctx) => {
          started();
          await new Promise<void>((resolve) => {
            ctx?.signal?.addEventListener("abort", () => {
              aborted = true;
              resolve();
            });
            setTimeout(resolve, 3000);
          });
          return "late";
        },
      }),
    );
    const p = new FakeProvider([{ calls: [call("c1", "weather", { city: "Lima" })] }, { text: "never" }], true);
    const h = newHandler({ agent: { provider: p, model: "m", tools: slow } });
    const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: h.fetch });
    try {
      const ctrl = new AbortController();
      const resp = await fetch(`http://127.0.0.1:${server.port}/`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: userHello,
        signal: ctrl.signal,
      });
      const reader = resp.body!.getReader();
      await reader.read();
      await begun;
      ctrl.abort();
      await new Promise((r) => setTimeout(r, 200));
      expect(aborted).toBe(true);
      expect(p.reqs.length).toBe(1);
    } finally {
      server.stop(true);
    }
  });
});

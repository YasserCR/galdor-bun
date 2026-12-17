import { afterEach, describe, expect, test } from "bun:test";
import { Client } from "./client.ts";
import { listen } from "./listen.ts";
import { type Handler, handlerFunc, newServer, type Server } from "./server.ts";
import {
  AGENT_CARD_PATH,
  type AgentCard,
  addArtifact,
  agentText,
  appendArtifact,
  appendMessage,
  BINDING_GRPC,
  BINDING_JSONRPC,
  cardInterface,
  dataPart,
  ERR_EXTENDED_AGENT_CARD_NOT_CONFIGURED,
  ERR_EXTENSION_SUPPORT_REQUIRED,
  ERR_INTERNAL_ERROR,
  ERR_INVALID_PARAMS,
  ERR_INVALID_TASK_STATE,
  ERR_METHOD_NOT_FOUND,
  ERR_PUSH_NOTIFICATION_NOT_SUPPORTED,
  ERR_TASK_NOT_CANCELABLE,
  ERR_TASK_NOT_FOUND,
  ERR_UNSUPPORTED_OPERATION,
  ERR_VERSION_NOT_SUPPORTED,
  filePart,
  messageText,
  PROTOCOL_VERSION,
  partBytes,
  partKind,
  Role,
  RPCError,
  readPart,
  type StreamResponse,
  setStatus,
  type Task,
  TaskState,
  textPart,
  urlPart,
  userText,
  wirePart,
} from "./types.ts";

type Bun = ReturnType<typeof Bun.serve>;
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function v1Card(url: string): AgentCard {
  return {
    name: "v1-agent",
    description: "fixture",
    version: "2.0.0",
    supportedInterfaces: [{ url, protocolBinding: BINDING_JSONRPC, protocolVersion: PROTOCOL_VERSION }],
    capabilities: { streaming: true },
    skills: [{ id: "s", name: "S", description: "d", tags: ["t"] }],
  };
}

/** Serves `handler` behind a card built by `mod`, and returns the URL, a client and the server. */
function startV1(handler?: Handler, mod?: (c: AgentCard) => void): { url: string; client: Client; server: Server } {
  let server: Server | undefined;
  const http: Bun = Bun.serve({ port: 0, fetch: (req, s) => (server as Server).fetch(req, s) });
  const url = `http://localhost:${http.port}`;
  const card = v1Card(url);
  mod?.(card);
  server = newServer(card, handler);
  const srv = server;
  cleanups.push(async () => {
    await srv.close();
    http.stop(true);
  });
  return { url, client: new Client(url), server };
}

/** A decoded JSON value, inspected ad hoc. */
// biome-ignore lint/suspicious/noExplicitAny: the tests walk raw JSON-RPC envelopes.
type JSONValue = any;

/** Posts a JSON-RPC request and returns the decoded envelope. */
async function rawCall(
  url: string,
  method: string,
  params: string,
  headers: Record<string, string> = {},
): Promise<Record<string, JSONValue>> {
  const body = `{"jsonrpc":"2.0","id":7,"method":"${method}","params":${params}}`;
  const resp = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body });
  return (await resp.json()) as Record<string, JSONValue>;
}

const v1Header = { "A2A-Version": "1.0" };

function completing(text: string): Handler {
  return handlerFunc(async (t) => {
    addArtifact(t, { name: "answer", parts: [textPart(text)] });
    setStatus(t, TaskState.Completed);
  });
}

async function wantCode(p: Promise<unknown>, code: number, reason = ""): Promise<RPCError> {
  let err: unknown;
  try {
    await p;
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(RPCError);
  const e = err as RPCError;
  expect(e.code).toBe(code);
  if (reason !== "") expect(e.reason).toBe(reason);
  return e;
}

async function collect(it: AsyncIterable<StreamResponse>): Promise<StreamResponse[]> {
  const out: StreamResponse[] = [];
  for await (const ev of it) out.push(ev);
  return out;
}

describe("a2a 1.0", () => {
  test("agent card: interfaces, defaults, caching and the legacy path", async () => {
    const { url, client } = startV1();
    const card = await client.fetchAgentCard();
    const i = cardInterface(card, BINDING_JSONRPC);
    expect(i?.url).toBe(url);
    expect(i?.protocolVersion).toBe("1.0");
    expect(card.defaultInputModes?.length).toBeGreaterThan(0);
    expect(card.defaultOutputModes?.length).toBeGreaterThan(0);
    expect(card.capabilities.streaming).toBe(true);

    const resp = await fetch(url + AGENT_CARD_PATH);
    const raw = await resp.text();
    for (const key of ['"supportedInterfaces"', '"protocolBinding":"JSONRPC"', '"capabilities"', '"skills"', '"tags":["t"]']) {
      expect(raw).toContain(key);
    }
    const etag = resp.headers.get("etag") ?? "";
    expect(etag).not.toBe("");
    expect(resp.headers.get("cache-control")).toContain("max-age");
    const conditional = await fetch(url + AGENT_CARD_PATH, { headers: { "If-None-Match": etag } });
    expect(conditional.status).toBe(304);

    // Pre-1.0 clients find the card at the old path, with its url.
    const legacy = (await (await fetch(`${url}/.well-known/agent.json`)).json()) as Record<string, unknown>;
    expect(legacy.url).toBe(url);
  });

  test("a card with only the deprecated url gets a JSON-RPC interface", async () => {
    const srv = newServer({ name: "n", url: "https://agent.example/rpc", capabilities: {}, skills: [] });
    expect(cardInterface(srv.card, BINDING_JSONRPC)?.url).toBe("https://agent.example/rpc");
    expect(srv.card.description).toBe("");
    expect(srv.card.version).toBe("");
    await srv.close();
  });

  test("the A2A-Version header is required", async () => {
    const { url } = startV1();
    for (const h of [{}, { "A2A-Version": "0.3" }, { "A2A-Version": "2.0" }]) {
      const out = await rawCall(url, "GetTask", '{"id":"x"}', h);
      expect(out.error?.code).toBe(ERR_VERSION_NOT_SUPPORTED);
      const detail = out.error.data[0];
      expect(detail["@type"]).toBe("type.googleapis.com/google.rpc.ErrorInfo");
      expect(detail.reason).toBe("VERSION_NOT_SUPPORTED");
      expect(detail.domain).toBe("a2a-protocol.org");
    }
    // A patch number is ignored, and the query parameter is accepted.
    expect((await rawCall(url, "GetTask", '{"id":"x"}', { "A2A-Version": "1.0.1" })).error.code).toBe(ERR_TASK_NOT_FOUND);
    expect((await rawCall(`${url}?A2A-Version=1.0`, "GetTask", '{"id":"x"}')).error.code).toBe(ERR_TASK_NOT_FOUND);
  });

  test("wire shape: 1.0 enums, millisecond UTC timestamps, ids, parts without a kind", async () => {
    const { url } = startV1(
      handlerFunc(async (t) => {
        appendMessage(t, agentText("hi"));
        addArtifact(t, { parts: [textPart("out")] });
      }),
    );
    const out = await rawCall(url, "SendMessage", '{"message":{"messageId":"m1","role":"ROLE_USER","parts":[{"text":"hello"}]}}', v1Header);
    const task = out.result.task;
    expect(task.status.state).toBe("TASK_STATE_COMPLETED");
    expect(task.status.timestamp).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    expect(task.contextId).not.toBe("");
    expect(task.id).not.toBe("");
    expect(task.sessionId).toBeUndefined();
    const agent = task.history[1];
    expect(agent.role).toBe("ROLE_AGENT");
    expect(agent.messageId).not.toBe("");
    expect(agent.taskId).toBe(task.id);
    expect(agent.parts[0]).toEqual({ text: "hi" });
    expect(task.artifacts[0].artifactId).not.toBe("");
  });

  test("SendMessage errors", async () => {
    const { url, client } = startV1(completing("ok"));
    await wantCode(client.sendTask(userText("x"), { taskId: "ghost" }), ERR_TASK_NOT_FOUND, "TASK_NOT_FOUND");

    const done = await client.sendTask(userText("x"));
    await wantCode(client.sendTask(userText("again"), { taskId: done.id }), ERR_UNSUPPORTED_OPERATION, "UNSUPPORTED_OPERATION");

    let out = await rawCall(url, "SendMessage", '{"message":{"role":"ROLE_USER","parts":[{"text":"x"}]}}', v1Header);
    expect(out.error.code).toBe(ERR_INVALID_PARAMS);
    expect(out.error.data[0]["@type"]).toBe("type.googleapis.com/google.rpc.BadRequest");
    expect(out.error.data[0].fieldViolations[0].field).toBe("message.messageId");
    out = await rawCall(url, "SendMessage", '{"message":{"messageId":"m","role":"ROLE_USER","parts":[{"text":"x","url":"y"}]}}', v1Header);
    expect(out.error).toBeDefined();
    out = await rawCall(url, "SendMessage", '{"message":{"messageId":"m","role":"ROLE_AGENT","parts":[{"text":"x"}]}}', v1Header);
    expect(out.error.data[0].fieldViolations[0].field).toBe("message.role");
    out = await rawCall(url, "NoSuchMethod", "{}", v1Header);
    expect(out.error.code).toBe(ERR_METHOD_NOT_FOUND);
  });

  test("a continuing message merges metadata and keeps the task's context", async () => {
    const { client } = startV1(
      handlerFunc(async (t) => {
        if ((t.history ?? []).length < 2) setStatus(t, TaskState.InputRequired, agentText("more?"));
      }),
    );
    const first = await client.sendTask(userText("turn one"), { sessionId: "sess-42", metadata: { a: "1" } });
    expect(first.status.state).toBe(TaskState.InputRequired);
    // A different context for the same task is refused.
    await wantCode(client.sendTask(userText("elsewhere"), { taskId: first.id, contextId: "other" }), ERR_INVALID_PARAMS);
    const second = await client.sendTask(userText("turn two"), { taskId: first.id, metadata: { b: "2" } });
    expect(second.contextId).toBe("sess-42");
    expect(second.sessionId).toBe("sess-42");
    expect(second.metadata).toEqual({ a: "1", b: "2" });
  });

  test("streaming sends status and artifact updates as they happen", async () => {
    const { client } = startV1(
      handlerFunc(async (t) => {
        setStatus(t, TaskState.Working, { role: Role.Agent, parts: [textPart("thinking")] });
        const id = addArtifact(t, { name: "report", parts: [textPart("part 1")] });
        appendArtifact(t, id, [textPart("part 2")], true);
        setStatus(t, TaskState.Completed);
      }),
    );
    const kinds: string[] = [];
    const events = await collect(client.sendStreamingMessage({ message: userText("go") }));
    for (const ev of events) {
      if (ev.task) kinds.push(`task:${ev.task.status.state}`);
      else if (ev.statusUpdate) kinds.push(`status:${ev.statusUpdate.status.state}`);
      else if (ev.artifactUpdate) {
        const u = ev.artifactUpdate;
        const text = u.artifact.parts[0]?.text;
        kinds.push(`artifact:${text}`);
        expect(u.append === true).toBe(text === "part 2");
      }
    }
    expect(kinds).toEqual([
      "task:TASK_STATE_WORKING",
      "status:TASK_STATE_WORKING",
      "artifact:part 1",
      "artifact:part 2",
      "status:TASK_STATE_COMPLETED",
    ]);
    const last = events[events.length - 1];
    expect(last?.statusUpdate?.taskId).not.toBe("");
    expect(last?.statusUpdate?.contextId).not.toBe("");
  });

  test("a handler that assigns fields directly still streams them when it returns", async () => {
    const { client } = startV1(
      handlerFunc(async (t) => {
        t.artifacts = [...(t.artifacts ?? []), { parts: [textPart("done")] }];
        t.status.state = TaskState.Completed;
      }),
    );
    let artifactId = "";
    let final = "";
    for await (const ev of client.sendStreamingMessage({ message: userText("go") })) {
      if (ev.artifactUpdate) artifactId = ev.artifactUpdate.artifact.artifactId ?? "";
      if (ev.statusUpdate) final = ev.statusUpdate.status.state;
    }
    expect(artifactId).not.toBe("");
    expect(final).toBe(TaskState.Completed);
  });

  test("streaming is refused when the card does not declare it", async () => {
    const { client } = startV1(undefined, (c) => {
      c.capabilities.streaming = false;
    });
    await wantCode(collect(client.sendStreamingMessage({ message: userText("go") })), ERR_UNSUPPORTED_OPERATION, "UNSUPPORTED_OPERATION");
  });

  test("returnImmediately, SubscribeToTask and CancelTask, which aborts the handler", async () => {
    let stopped: (reason: unknown) => void = () => {};
    const stoppedP = new Promise<unknown>((res) => {
      stopped = res;
    });
    const { client } = startV1(
      handlerFunc(async (_t, signal) => {
        await new Promise<void>((_, reject) => {
          signal?.addEventListener("abort", () => {
            stopped(signal.reason);
            reject(signal.reason);
          });
        });
      }),
    );
    const task = await client.sendTask(userText("long job"), { returnImmediately: true });
    expect(task.status.state).toBe(TaskState.Working);

    const events: StreamResponse[] = [];
    let firstSeen: () => void = () => {};
    const first = new Promise<void>((res) => {
      firstSeen = res;
    });
    const sub = (async () => {
      for await (const ev of client.subscribeToTask(task.id)) {
        events.push(ev);
        firstSeen();
      }
    })();
    await first;
    expect(events[0]?.task?.id).toBe(task.id);

    const canceled = await client.cancelTask(task.id);
    expect(canceled.status.state).toBe(TaskState.Canceled);
    expect(await stoppedP).toBeDefined();
    await sub;
    const states = events.filter((e) => e.statusUpdate).map((e) => e.statusUpdate?.status.state);
    expect(states).toEqual([TaskState.Canceled]);

    const after = await client.getTask(task.id);
    expect(after.status.state).toBe(TaskState.Canceled);
    await wantCode(client.cancelTask(task.id), ERR_TASK_NOT_CANCELABLE, "TASK_NOT_CANCELABLE");
    await wantCode(collect(client.subscribeToTask(task.id)), ERR_UNSUPPORTED_OPERATION);
  });

  test("ListTasks filters, orders newest first and pages", async () => {
    const { url, client } = startV1(completing("artifact"));
    for (let i = 0; i < 5; i++) {
      await client.sendTask(userText("t"), { contextId: i % 2 === 1 ? "ctx-b" : "ctx-a" });
      await Bun.sleep(3);
    }
    const seen: number[] = [];
    let pageToken = "";
    for (;;) {
      const resp = await client.listTasks({ contextId: "ctx-a", pageSize: 2, ...(pageToken ? { pageToken } : {}) });
      expect(resp.totalSize).toBe(3);
      expect(resp.pageSize).toBe(2);
      for (const t of resp.tasks) {
        expect(t.contextId).toBe("ctx-a");
        expect(t.artifacts).toBeUndefined();
        seen.push(Date.parse(t.status.timestamp ?? ""));
      }
      if (resp.nextPageToken === "") break;
      pageToken = resp.nextPageToken;
    }
    expect(seen).toHaveLength(3);
    expect(seen[0]! >= seen[1]! && seen[1]! >= seen[2]!).toBe(true);

    const all = await client.listTasks({ includeArtifacts: true, status: TaskState.Completed });
    expect(all.totalSize).toBe(5);
    expect(all.tasks[0]?.artifacts).toHaveLength(1);
    expect(all.nextPageToken).toBe("");

    const after = await client.listTasks({ statusTimestampAfter: new Date(seen[1]!) });
    expect(after.tasks.every((t) => Date.parse(t.status.timestamp ?? "") > seen[1]!)).toBe(true);

    const out = await rawCall(url, "ListTasks", "{}", v1Header);
    expect("nextPageToken" in out.result).toBe(true);
    for (const t of out.result.tasks) expect("artifacts" in t).toBe(false);

    await wantCode(client.listTasks({ pageSize: 0 }), ERR_INVALID_PARAMS);
    await wantCode(client.listTasks({ pageToken: "!!" }), ERR_INVALID_PARAMS);
  });

  test("optional features: push notifications and the extended card", async () => {
    const { client, server } = startV1(undefined, (c) => {
      c.capabilities.extendedAgentCard = true;
      c.capabilities.pushNotifications = true;
    });
    expect(server.card.capabilities.pushNotifications).toBeUndefined();
    await wantCode(
      client.createTaskPushNotificationConfig({ taskId: "t", url: "https://hook" }),
      ERR_PUSH_NOTIFICATION_NOT_SUPPORTED,
      "PUSH_NOTIFICATION_NOT_SUPPORTED",
    );
    await wantCode(client.getExtendedAgentCard(), ERR_EXTENDED_AGENT_CARD_NOT_CONFIGURED, "EXTENDED_AGENT_CARD_NOT_CONFIGURED");
    server.extendedCard = { name: "extended", capabilities: {}, skills: [] };
    expect((await client.getExtendedAgentCard()).name).toBe("extended");

    const plain = startV1();
    await wantCode(plain.client.getExtendedAgentCard(), ERR_UNSUPPORTED_OPERATION);
  });

  test("a required extension must be declared", async () => {
    const ext = "https://example.com/ext/geo/v1";
    const { url, client } = startV1(undefined, (c) => {
      c.capabilities.extensions = [{ uri: ext, required: true }];
    });
    await wantCode(client.sendTask(userText("x")), ERR_EXTENSION_SUPPORT_REQUIRED, "EXTENSION_SUPPORT_REQUIRED");
    const ok = new Client(url, { extensions: ["https://other", ext] });
    expect((await ok.sendTask(userText("x"))).status.state).toBe(TaskState.Completed);
  });

  test("a throwing handler fails its task", async () => {
    const { client } = startV1(
      handlerFunc(async () => {
        throw new Error("boom");
      }),
    );
    const task = await client.sendTask(userText("x"));
    expect(task.status.state).toBe(TaskState.Failed);
    expect(messageText(task.status.message!)).toContain("boom");
  });

  test("close stops background work and refuses new work", async () => {
    const { client, server } = startV1(
      handlerFunc(async (_t, signal) => {
        await new Promise<void>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason)));
      }),
    );
    await client.sendTask(userText("x"), { returnImmediately: true });
    const closed = await Promise.race([server.close().then(() => true), Bun.sleep(3000).then(() => false)]);
    expect(closed).toBe(true);
    await wantCode(client.sendTask(userText("y")), ERR_INTERNAL_ERROR);
  });

  test("Client.fromCard picks the JSON-RPC 1.0 interface and its tenant", async () => {
    let tenant = "";
    const http = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const body = (await req.json()) as { params: { tenant?: string } };
        tenant = body.params.tenant ?? "";
        return Response.json({ jsonrpc: "2.0", id: 1, result: { id: "t", status: { state: "TASK_STATE_COMPLETED" } } });
      },
    });
    cleanups.push(() => http.stop(true));
    const card: AgentCard = {
      name: "x",
      capabilities: {},
      skills: [],
      supportedInterfaces: [
        { url: "grpc://nope", protocolBinding: BINDING_GRPC, protocolVersion: "1.0" },
        { url: "http://old", protocolBinding: BINDING_JSONRPC, protocolVersion: "0.3" },
        { url: `http://localhost:${http.port}`, protocolBinding: BINDING_JSONRPC, protocolVersion: "1.0", tenant: "acme" },
      ],
    };
    await Client.fromCard(card).getTask("t");
    expect(tenant).toBe("acme");
    expect(() => Client.fromCard({ name: "x", capabilities: {}, skills: [] })).toThrow();
  });

  test("parts: four kinds, Base64 in both alphabets, one content each", () => {
    const parts = [
      textPart(""),
      filePart("a.bin", "application/octet-stream", new Uint8Array([0, 1, 2])),
      urlPart("https://x/y.pdf", "y.pdf", "application/pdf"),
      dataPart({ n: 1 }),
    ];
    const raw = JSON.stringify(parts.map(wirePart));
    expect(raw).toContain('{"text":""}');
    expect(raw).toContain('"raw":"AAEC"');
    expect(raw).not.toContain('"type"');
    const back = (JSON.parse(raw) as unknown[]).map(readPart);
    expect(back.map(partKind)).toEqual(["text", "raw", "url", "data"]);
    expect(back.map((p) => p.type)).toEqual(["text", "file", "file", "data"]);
    expect([...(partBytes(back[1]!) ?? [])]).toEqual([0, 1, 2]);
    expect(back[2]?.url).toBe("https://x/y.pdf");
    expect(back[3]?.data).toEqual({ n: 1 });
    for (const bad of [{}, { text: "a", data: 1 }, { raw: "***" }]) {
      expect(() => readPart(bad)).toThrow();
    }
    // URL-safe Base64 without padding is read too.
    expect([...(partBytes(readPart({ raw: "-_8" })) ?? [])]).toEqual([0xfb, 0xff]);
  });

  test("clients of the pre-1.0 protocol keep working", async () => {
    const { url } = startV1(
      handlerFunc(async (t) => {
        if ((t.history ?? []).length === 1) {
          appendMessage(t, agentText("more?"));
          // A pre-1.0 state value still works.
          (t.status as { state: string }).state = "input-required";
          return;
        }
        appendMessage(t, agentText("done"));
      }),
    );
    let out = await rawCall(
      url,
      "tasks/send",
      '{"id":"mine","sessionId":"s1","message":{"role":"user","parts":[{"type":"text","text":"hi"}]}}',
    );
    expect(out.result.id).toBe("mine");
    expect(out.result.sessionId).toBe("s1");
    expect(out.result.status.state).toBe("input-required");
    const msg = out.result.history[1];
    expect(msg.role).toBe("agent");
    expect(msg.parts[0]).toEqual({ type: "text", text: "more?" });

    out = await rawCall(url, "tasks/send", '{"id":"mine","message":{"role":"user","parts":[{"type":"text","text":"yes"}]}}');
    expect(out.result.status.state).toBe("completed");
    out = await rawCall(url, "tasks/send", '{"id":"mine","message":{"role":"user","parts":[{"type":"text","text":"again"}]}}');
    expect(out.error.code).toBe(ERR_INVALID_TASK_STATE);
    out = await rawCall(url, "tasks/get", '{"id":"mine","historyLength":1}');
    expect(out.result.history).toHaveLength(1);

    // The task is the same one the 1.0 methods see.
    out = await rawCall(url, "GetTask", '{"id":"mine"}', v1Header);
    expect(out.result.status.state).toBe("TASK_STATE_COMPLETED");
  });

  test("GetTask is not blocked by a running handler", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((res) => {
      release = res;
    });
    let entered: (id: string) => void = () => {};
    const enteredP = new Promise<string>((res) => {
      entered = res;
    });
    const { client } = startV1(
      handlerFunc(async (t) => {
        entered(t.id);
        await gate;
        t.status.state = TaskState.Completed;
      }),
    );
    const send = client.sendTask(userText("hi"));
    const id = await enteredP;
    const got = await client.getTask(id);
    expect(got.status.state).toBe(TaskState.Working);
    release();
    expect((await send).status.state).toBe(TaskState.Completed);
  });

  test("concurrent sends to one task are serialized", async () => {
    const { client } = startV1(
      handlerFunc(async (t: Task) => {
        await Bun.sleep(1);
        appendMessage(t, agentText("ack"));
        t.status.state = TaskState.InputRequired;
      }),
    );
    const created = await client.sendTask(userText("start"));
    const n = 16;
    await Promise.all(
      Array.from({ length: n }, (_, i) =>
        i % 2 === 0 ? client.sendTask(userText("hi"), { taskId: created.id }) : client.getTask(created.id),
      ),
    );
    const got = await client.getTask(created.id);
    expect(got.history).toHaveLength(2 * (n / 2 + 1));
  });

  test("the task store is bounded and rejects over-long ids", async () => {
    const { url, server } = startV1();
    server.maxTasks = 3;
    for (let i = 0; i < 10; i++) {
      const out = await rawCall(url, "tasks/send", `{"id":"task-${i}","message":{"role":"user","parts":[{"type":"text","text":"hi"}]}}`);
      expect(out.error).toBeUndefined();
    }
    const listed = await rawCall(url, "ListTasks", "{}", v1Header);
    expect(listed.result.totalSize).toBeLessThanOrEqual(3);
    const long = "z".repeat(513);
    const out = await rawCall(url, "tasks/send", `{"id":"${long}","message":{"role":"user","parts":[{"type":"text","text":"hi"}]}}`);
    expect(out.error?.code).toBe(ERR_INVALID_PARAMS);
  });

  test("a handler's legacy roles and states reach the wire as 1.0 values", async () => {
    const { client } = startV1(
      handlerFunc(async (t) => {
        appendMessage(t, { role: "agent" as Role, parts: [{ type: "text", text: "old style" }] });
        (t.status as { state: string }).state = "completed";
      }),
    );
    const task = await client.sendTask(userText("x"));
    expect(task.status.state).toBe(TaskState.Completed);
    expect(task.history?.[1]?.role).toBe(Role.Agent);
  });
  test("listen serves the agent and close stops it", async () => {
    const l = await listen(newServer(v1Card("http://unused")), { port: 0 });
    const card = await new Client(l.url).fetchAgentCard();
    expect(card.name).toBe("v1-agent");
    expect((await new Client(l.url).sendTask(userText("x"))).status.state).toBe(TaskState.Completed);
    await l.close();
    await expect(fetch(l.url + AGENT_CARD_PATH)).rejects.toThrow();
  });

  test("an event stream outlives Bun.serve's idle timeout", async () => {
    let server: Server | undefined;
    const http = Bun.serve({ port: 0, idleTimeout: 1, fetch: (req, s) => (server as Server).fetch(req, s) });
    const url = `http://localhost:${http.port}`;
    server = newServer(
      v1Card(url),
      handlerFunc(async (t) => {
        await Bun.sleep(2500);
        setStatus(t, TaskState.Completed);
      }),
    );
    const srv = server;
    cleanups.push(async () => {
      await srv.close();
      http.stop(true);
    });
    const events = await collect(new Client(url).sendStreamingMessage({ message: userText("slow") }));
    expect(events[events.length - 1]?.statusUpdate?.status.state).toBe(TaskState.Completed);
  });
});

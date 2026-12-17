import { describe, expect, test } from "bun:test";
import {
  assistantMessage,
  imagePartURL,
  type JSONValue,
  type Message,
  messageText,
  Role,
  systemMessage,
  toolResultMessage,
  type Usage,
  userMessage,
} from "../schema/index.ts";
import { TestProvider } from "../testprovider/index.ts";
import { estimate, SUMMARY_PREFIX, summarize, window } from "./index.ts";

function call(id: string, name: string, args: JSONValue): Message {
  return { role: Role.Assistant, content: [], toolCalls: [{ id, name, arguments: args }] };
}

function conversation(): Message[] {
  return [
    systemMessage("be useful"),
    userMessage(`find the invoice for ACME ${"x".repeat(400)}`),
    call("c1", "activate_skill", { name: "billing" }),
    toolResultMessage("c1", '"<skill_content name=\\"billing\\">Always quote the invoice id.</skill_content>"'),
    call("c2", "search", { q: "ACME" }),
    toolResultMessage("c2", `"INV-42 "${"y".repeat(400)}`),
    assistantMessage("Found INV-42."),
    userMessage("now email it"),
    call("c3", "email", { to: "acme" }),
    toolResultMessage("c3", '"sent"'),
  ];
}

const roles = (msgs: Message[]): string => msgs.map((m) => m.role).join(",");

describe("window", () => {
  test("keeps the latest messages without splitting a call from its results", async () => {
    const msgs = conversation();
    // The last three are user, assistant(call), tool: no cut inside the pair.
    expect(roles(await window(3).compact(msgs))).toBe("system,user,assistant,tool");
    // A cut that would land on a tool result moves back to its call.
    expect(roles(await window(1).compact(msgs))).toBe("system,assistant,tool");
    expect(await window(0).compact(msgs)).toHaveLength(msgs.length);
    expect(msgs).toHaveLength(10);
    expect(msgs[1]?.role).toBe(Role.User);
  });
});

describe("summarize", () => {
  test("summarizes older turns, keeps chosen tool results and reports usage", async () => {
    const p = new TestProvider({ responses: ["User wants ACME's invoice; it is INV-42."] });
    let used: Usage | undefined;
    const c = summarize({
      provider: p,
      model: "small",
      threshold: 50,
      keepRecent: 3,
      keepTools: ["activate_skill"],
      onUsage: (u) => {
        used = u;
      },
    });
    const msgs = conversation();
    const out = await c.compact(msgs);
    // Kept tail starts with a user message, so the summary joins it.
    expect(roles(out)).toBe("system,user,assistant,tool");
    const first = messageText(out[1]!);
    for (const want of [SUMMARY_PREFIX, "INV-42", "Always quote the invoice id.", "now email it"]) {
      expect(first).toContain(want);
    }
    expect(used?.outputTokens).toBeGreaterThan(0);
    const req = p.requests()[0]!;
    expect(req.model).toBe("small");
    const sent = messageText(req.messages[1]!);
    expect(sent).toContain("[assistant calls tool search (c2)]");
    expect(sent).not.toContain("now email it");
    expect(messageText(msgs[7]!)).toBe("now email it");
    expect(msgs[7]?.content).toHaveLength(1);
  });

  test("a tail that starts with an assistant message gets its own summary message", async () => {
    const p = new TestProvider({ responses: ["summary"] });
    const c = summarize({ provider: p, model: "m", threshold: 10, keepRecent: 4 });
    const msgs = conversation().slice(0, 7); // ends with the assistant's text answer
    const out = await c.compact(msgs);
    expect(roles(out)).toBe("system,user,assistant,tool,assistant,tool,assistant");
    expect(messageText(out[1]!).startsWith(SUMMARY_PREFIX)).toBe(true);
  });

  test("below the threshold nothing is called", async () => {
    const p = new TestProvider();
    const c = summarize({ provider: p, model: "m", threshold: 1 << 20 });
    const msgs = conversation();
    expect(await c.compact(msgs)).toBe(msgs);
    expect(p.requests()).toHaveLength(0);
  });

  test("provider errors and empty summaries fail", async () => {
    const boom = new Error("boom");
    const msgs = conversation();
    const failing = summarize({ provider: new TestProvider({ errors: [boom] }), model: "m", threshold: 1 });
    const err = await failing.compact(msgs).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).cause).toBe(boom);
    const empty = summarize({ provider: new TestProvider({ responses: ["  "] }), model: "m", threshold: 1 });
    await expect(empty.compact(msgs)).rejects.toThrow(/empty summary/);
  });

  test("config is validated", () => {
    const p = new TestProvider();
    // @ts-expect-error provider is required
    expect(() => summarize({ model: "m", threshold: 1 })).toThrow(/provider/);
    expect(() => summarize({ provider: p, model: "", threshold: 1 })).toThrow(/model/);
    expect(() => summarize({ provider: p, model: "m", threshold: 0 })).toThrow(/threshold/);
  });
});

describe("estimate", () => {
  test("counts about four characters per token and 1,000 per image", () => {
    const n = estimate([userMessage("a".repeat(400))]);
    expect(n).toBeGreaterThanOrEqual(100);
    expect(n).toBeLessThanOrEqual(110);
    const img: Message = { role: Role.User, content: [imagePartURL("https://x/y.png")] };
    expect(estimate([img])).toBeGreaterThanOrEqual(1000);
  });
});

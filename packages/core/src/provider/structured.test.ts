/**
 * Tests for generateStructured: the native (responseFormat) path, the
 * prompt-guided fallback (lenient prose/fence parsing — but NO malformed-JSON
 * repair), and the retry-then-fail behavior — all driven by the scripted
 * TestProvider.
 */
import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { userMessage } from "../schema/index.ts";
import type { Capabilities } from "./index.ts";
import { generateStructured } from "./index.ts";
import { TestProvider } from "../testprovider/index.ts";

const Recipe = z.object({ title: z.string(), minutes: z.number() });
const caps = (structuredOutput: boolean): Capabilities => ({
  streaming: true,
  toolCalling: false,
  structuredOutput,
  promptCaching: false,
  visionInput: false,
  reasoning: false,
  maxContextTokens: 8192,
});
const req = { model: "m", messages: [userMessage("a quick pasta")] };

describe("generateStructured — native path", () => {
  test("sets a json_schema responseFormat, parses + validates, returns typed value", async () => {
    const provider = new TestProvider({
      capabilities: caps(true),
      responses: [`{"title":"Pasta","minutes":12}`],
    });
    const recipe = await generateStructured(provider, req, Recipe, { name: "Recipe", retry: false });
    expect(recipe).toEqual({ title: "Pasta", minutes: 12 });

    const sent = provider.requests()[0]!;
    expect(sent.responseFormat?.type).toBe("json_schema");
    expect(sent.responseFormat?.name).toBe("Recipe");
    expect(sent.responseFormat?.schema).toBeDefined();
  });

  test("tolerates a fenced JSON reply", async () => {
    const provider = new TestProvider({
      capabilities: caps(true),
      responses: ["```json\n{\"title\":\"X\",\"minutes\":1}\n```"],
    });
    const recipe = await generateStructured(provider, req, Recipe, { retry: false });
    expect(recipe.title).toBe("X");
  });

  test("rejects output that violates the schema", async () => {
    const provider = new TestProvider({
      capabilities: caps(true),
      responses: [`{"title":"X","minutes":"twelve"}`], // minutes must be a number
    });
    await expect(generateStructured(provider, req, Recipe, { retry: false })).rejects.toThrow();
  });
});

describe("generateStructured — prompt-guided fallback (structuredOutput=false)", () => {
  test("leaves responseFormat unset, appends the schema to the system message, parses prose+fences", async () => {
    const provider = new TestProvider({
      capabilities: caps(false),
      // prose + fence — both tolerated (malformed JSON like trailing commas is NOT)
      responses: ["Sure! Here you go:\n```json\n{\n  \"title\": \"Carbonara\",\n  \"minutes\": 20\n}\n```"],
    });
    const recipe = await generateStructured(provider, req, Recipe, { retry: false });
    expect(recipe).toEqual({ title: "Carbonara", minutes: 20 });

    const sent = provider.requests()[0]!;
    expect(sent.responseFormat).toBeUndefined(); // never set on Bedrock-like providers
    const system = sent.messages.find((m) => m.role === "system");
    expect(system).toBeDefined();
    expect(system!.content.map((p) => p.text).join("")).toContain("JSON Schema");
  });

  test("retries on malformed output, then succeeds on a later attempt", async () => {
    const provider = new TestProvider({
      capabilities: caps(false),
      responses: [
        "I cannot do that.", // attempt 1: no JSON → retry
        `{"title":"Soup","minutes":30}`, // attempt 2: valid
      ],
    });
    const recipe = await generateStructured(provider, req, Recipe, { attempts: 3, retry: false });
    expect(recipe.title).toBe("Soup");
    expect(provider.requests()).toHaveLength(2); // re-asked once
    // The retry turn carries a follow-up nudge.
    const lastUser = provider.requests()[1]!.messages.filter((m) => m.role === "user").at(-1)!;
    expect(lastUser.content.map((p) => p.text).join("")).toMatch(/valid JSON/i);
  });

  test("surfaces an error after exhausting attempts", async () => {
    const provider = new TestProvider({
      capabilities: caps(false),
      responses: ["nope", "still no", "nada"],
    });
    await expect(generateStructured(provider, req, Recipe, { attempts: 3, retry: false })).rejects.toThrow(
      /no valid JSON after 3 attempt/,
    );
    expect(provider.requests()).toHaveLength(3);
  });

  test("does NOT repair malformed JSON (trailing commas) — re-asks instead", async () => {
    const provider = new TestProvider({
      capabilities: caps(false),
      responses: [
        `{"title":"X","minutes":1,}`, // trailing comma → rejected (not repaired)
        `{"title":"X","minutes":1}`, // valid on retry
      ],
    });
    const recipe = await generateStructured(provider, req, Recipe, { attempts: 3, retry: false });
    expect(recipe).toEqual({ title: "X", minutes: 1 });
    expect(provider.requests()).toHaveLength(2); // the malformed reply forced a re-ask
  });
});

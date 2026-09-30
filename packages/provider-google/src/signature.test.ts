import { afterEach, describe, expect, test } from "bun:test";
import { collectStream } from "@galdor/core/provider";
import { toolResultMessage, userMessage } from "@galdor/core/schema";
import { buildRequest, type GenerateResponse, responseFromWire } from "./convert.ts";
import { newGoogle } from "./index.ts";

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

// Gemini 3 attaches a thoughtSignature to every functionCall part and rejects
// the follow-up request that carries the call without it. The signature has to
// survive the stream, the ToolCall, and the way back.
describe("Gemini thoughtSignature on tool calls", () => {
  test("a streamed call keeps its signature and replays it on the same part", async () => {
    const frame = (obj: unknown) => `data: ${JSON.stringify(obj)}\n\n`;
    const sse = [
      frame({
        candidates: [
          {
            content: {
              role: "model",
              parts: [{ functionCall: { name: "weather", args: { city: "Quito" } }, thoughtSignature: "sig-abc" }],
            },
            index: 0,
          },
        ],
        modelVersion: "gemini-3-pro-preview",
      }),
      frame({
        candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP", index: 0 }],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 4 },
        modelVersion: "gemini-3-pro-preview",
      }),
    ].join("");

    const url = serve(() => new Response(sse, { headers: { "content-type": "text/event-stream" } }));
    const p = newGoogle({ apiKey: "AIza-test", baseURL: url });
    const resp = await collectStream(p.stream({ model: "gemini-3-pro-preview", messages: [userMessage("weather?")] }));
    const calls = resp.message.toolCalls ?? [];
    expect(calls).toHaveLength(1);
    expect(calls[0]!.signature).toBe("sig-abc");

    // And back on the wire, on the same part as the call.
    const wire = buildRequest({
      model: "gemini-3-pro-preview",
      messages: [userMessage("weather?"), resp.message, toolResultMessage(calls[0]!.id, "sunny")],
    });
    const fcParts = wire.contents.flatMap((c) => c.parts).filter((part) => part.functionCall);
    expect(fcParts).toHaveLength(1);
    expect(fcParts[0]!.thoughtSignature).toBe("sig-abc");
  });

  test("a non-streamed call keeps its signature", () => {
    const wire: GenerateResponse = {
      candidates: [
        {
          content: {
            role: "model",
            parts: [{ functionCall: { name: "weather", args: { city: "Quito" } }, thoughtSignature: "sig-xyz" }],
          },
          finishReason: "STOP",
        },
      ],
    };
    const resp = responseFromWire(wire);
    expect(resp.message.toolCalls?.[0]?.signature).toBe("sig-xyz");
  });

  test("a call without a signature sends none", () => {
    const wire = buildRequest({
      model: "gemini-2.5-flash",
      messages: [
        userMessage("weather?"),
        { role: "assistant", content: [], toolCalls: [{ id: "weather_0", name: "weather", arguments: {} }] },
      ],
    });
    const fcPart = wire.contents.flatMap((c) => c.parts).find((part) => part.functionCall);
    expect(fcPart).toBeDefined();
    expect("thoughtSignature" in fcPart!).toBe(false);
  });
});

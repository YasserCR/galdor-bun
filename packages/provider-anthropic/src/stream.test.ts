import { afterEach, describe, expect, test } from "bun:test";
import { collectStream } from "@galdor/core/provider";
import { messageText, userMessage } from "@galdor/core/schema";
import { newAnthropic } from "./index.ts";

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

async function streamError(body: string, contentType: string): Promise<Error> {
  const url = serve(() => new Response(body, { headers: { "content-type": contentType } }));
  const p = newAnthropic({ apiKey: "sk-test", baseURL: url });
  const err = await collectStream(p.stream({ model: "claude-sonnet-5", messages: [userMessage("hola")] })).catch((e) => e);
  expect(err).toBeInstanceOf(Error);
  return err as Error;
}

describe("a 2xx that is not a stream", () => {
  // A plain JSON reply from an endpoint that ignored stream:true, an error
  // envelope or an HTML page used to read as an empty stream, which the
  // consumer took for an empty answer.
  test("fails with the body in the message", async () => {
    const err = await streamError('{"error":{"message":"stream not supported here"}}', "application/json");
    expect(err.message).toContain("stream not supported here");
    expect(err.message.startsWith("anthropic:")).toBe(true);
  });

  test("keeps only the start of a long body", async () => {
    const err = await streamError(`<html>\n\n<body>${"x".repeat(1000)}</body>\n\n</html>`, "text/html");
    expect(err.message).toContain("<html> <body>xxx");
    expect(err.message.endsWith("…")).toBe(true);
    expect(err.message.length).toBeLessThan(400);
  });

  test("an empty body says so", async () => {
    const err = await streamError("", "text/event-stream");
    expect(err.message).toBe("anthropic: the endpoint answered without a stream and with an empty body");
  });

  test("a stream with frames still ends cleanly", async () => {
    const url = serve(
      () =>
        new Response(
          'event: message_start\ndata: {"type":"message_start","message":{"model":"m","usage":{"input_tokens":1}}}\n\nevent: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const p = newAnthropic({ apiKey: "sk-test", baseURL: url });
    const resp = await collectStream(p.stream({ model: "claude-sonnet-5", messages: [userMessage("hola")] }));
    expect(messageText(resp.message)).toBe("hi");
  });
});

/** The frames of a short text answer, joined with `eol` line endings. */
function answerFrames(eol: string): string[] {
  return [
    'event: message_start\ndata: {"type":"message_start","message":{"model":"m","usage":{"input_tokens":1}}}',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}',
  ].map((f) => f.replaceAll("\n", eol));
}

async function collectBody(body: string) {
  const url = serve(() => new Response(body, { headers: { "content-type": "text/event-stream" } }));
  const p = newAnthropic({ apiKey: "sk-test", baseURL: url });
  return collectStream(p.stream({ model: "claude-sonnet-5", messages: [userMessage("hola")] }));
}

describe("stream framing", () => {
  // A gateway or proxy may re-emit the stream with CRLF line endings; that used
  // to read as an empty answer with no error.
  test("CRLF framing decodes", async () => {
    const resp = await collectBody(`${answerFrames("\r\n").join("\r\n\r\n")}\r\n\r\n`);
    expect(messageText(resp.message)).toBe("hi");
    expect(resp.stopReason).toBe("end_turn");
    expect(resp.usage.outputTokens).toBe(3);
  });

  // The closing message_delta carries the stop reason and output usage; a
  // connection closed without a blank line after it must not drop it.
  test("a final frame without a blank line is not dropped", async () => {
    const resp = await collectBody(answerFrames("\n").join("\n\n"));
    expect(messageText(resp.message)).toBe("hi");
    expect(resp.stopReason).toBe("end_turn");
    expect(resp.usage.outputTokens).toBe(3);
  });

  test("a CRLF final frame without a blank line is not dropped", async () => {
    const resp = await collectBody(answerFrames("\r\n").join("\r\n\r\n"));
    expect(resp.stopReason).toBe("end_turn");
    expect(resp.usage.outputTokens).toBe(3);
  });
});

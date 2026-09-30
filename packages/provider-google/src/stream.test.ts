import { afterEach, describe, expect, test } from "bun:test";
import { collectStream } from "@galdor/core/provider";
import { messageText, userMessage } from "@galdor/core/schema";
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

async function streamError(body: string, contentType: string): Promise<Error> {
  const url = serve(() => new Response(body, { headers: { "content-type": contentType } }));
  const p = newGoogle({ apiKey: "AIza-test", baseURL: url });
  const err = await collectStream(p.stream({ model: "gemini-2.5-flash", messages: [userMessage("hola")] })).catch((e) => e);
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
    expect(err.message.startsWith("google:")).toBe(true);
  });

  test("keeps only the start of a long body", async () => {
    const err = await streamError(`<html>\n\n<body>${"x".repeat(1000)}</body>\n\n</html>`, "text/html");
    expect(err.message).toContain("<html> <body>xxx");
    expect(err.message.endsWith("…")).toBe(true);
    expect(err.message.length).toBeLessThan(400);
  });

  test("an empty body says so", async () => {
    const err = await streamError("", "text/event-stream");
    expect(err.message).toBe("google: the endpoint answered without a stream and with an empty body");
  });

  test("a stream with frames still ends cleanly", async () => {
    const url = serve(
      () =>
        new Response(
          'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"hi"}]},"finishReason":"STOP"}],"modelVersion":"m"}\n\n',
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const p = newGoogle({ apiKey: "AIza-test", baseURL: url });
    const resp = await collectStream(p.stream({ model: "gemini-2.5-flash", messages: [userMessage("hola")] }));
    expect(messageText(resp.message)).toBe("hi");
  });
});

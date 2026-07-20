# Streaming

A ten-second answer that arrives all at once feels broken. The same answer streaming from the first token feels fast. Nothing about the total time changes — only when the user starts seeing progress.

There are two levels to stream at, and they answer different questions.

## Tokens, from the provider

For a single call where you want text on screen immediately:

```ts
for await (const ev of provider.stream({ model, messages })) {
  if (ev.type === "content_delta") process.stdout.write(ev.contentDelta!);
}
```

It's an `AsyncIterable`, so it's a `for await` loop — no emitter, no subscription to clean up. Breaking out of the loop stops consuming.

The full lifecycle, when you need more than text:

```ts
for await (const ev of provider.stream(req)) {
  switch (ev.type) {
    case "message_start":
      console.log(`model: ${ev.model}`);
      break;
    case "content_delta":
      process.stdout.write(ev.contentDelta ?? "");
      break;
    case "tool_call_delta":
      // arrives in fragments; deltas share a stable id
      break;
    case "message_stop":
      console.log(`\n${ev.usage?.outputTokens} tokens, ${ev.stopReason}`);
      break;
  }
}
```

## Steps, from a graph or agent

For a multi-step run, individual tokens are the wrong granularity — the user wants to know *what it's doing*, not watch it think:

```ts
for await (const ev of react.stream(seedState(question))) {
  switch (ev.type) {
    case "node_start":     ui.status(`working: ${ev.node}`); break;
    case "node_end":       ui.step(ev.node, ev.step); break;
    case "run_end":        ui.answer(ev.state.finalText); break;
    case "error":          ui.error(ev.error); break;
  }
}
```

**`stream()` never rejects.** A failed run arrives as a terminal `error` event and the loop ends normally. Handle that case or you'll render a failure as a completed run.

## To a browser

Server-sent events map onto async iteration almost directly:

```ts
// server.ts
Bun.serve({
  async fetch(req) {
    const { question } = await req.json();

    const stream = new ReadableStream({
      async start(controller) {
        const encode = (data: unknown) =>
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`));

        try {
          for await (const ev of react.stream(seedState(question), { signal: req.signal })) {
            if (ev.type === "node_start") encode({ status: ev.node });
            if (ev.type === "run_end")    encode({ answer: ev.state.finalText });
            if (ev.type === "error")      encode({ error: String(ev.error) });
          }
        } finally {
          controller.close();
        }
      },
    });

    return new Response(stream, {
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
    });
  },
});
```

Passing `req.signal` matters: when the user closes the tab, the abort propagates to the provider's HTTP request and you stop paying for tokens nobody will read.

## Streaming inside a node

Nodes return state, not streams — so a node that streams tokens has to send them somewhere while accumulating the final text:

```ts
const app = new Graph<S>()
  .addNode("answer", async (s, ctx) => {
    let text = "";
    for await (const ev of provider.stream({ model, messages: s.messages }, ctx)) {
      if (ev.type === "content_delta") {
        text += ev.contentDelta ?? "";
        onToken(ev.contentDelta ?? "");     // your sink
      }
    }
    return { ...s, answer: text };
  })
  .compile();
```

Pass `ctx` through so cancellation reaches the provider. The node still returns complete state, so checkpointing and replay work unchanged.

## When you want both

Streaming for time-to-first-token, a single value for the code that follows:

```ts
import { collectStream } from "@galdor/core/provider";

const res = await collectStream(provider.stream(req));
```

`collectStream` drains the stream and assembles an ordinary `Response` — concatenating text, joining tool-call fragments by id, parsing the accumulated arguments. Useful for a proxy that streams to a client while logging the complete response.

It throws `SyntaxError` if a backend truncated mid-JSON in a tool call — a partial stream that never became valid.

## Gotchas

- **`contentDelta` is optional on every event.** Use `ev.contentDelta ?? ""`; the type won't narrow from `ev.type` alone.
- **`stream()` on a graph swallows what `invoke()` throws.** Always handle the `error` event.
- **Tool calls stream as fragments.** Deltas share an `id`, `name` arrives on the first, and arguments accumulate as raw JSON text. Use `collectStream` unless you need them incrementally.
- **Not every backend streams.** Check `capabilities().streaming` — a provider without it rejects the call.
- **Pass the signal down.** A closed connection that doesn't abort keeps generating, and billing, to nobody.
- **The trailing `usage` is the accurate one.** `message_start` carries an estimate; `message_stop` carries the real count.

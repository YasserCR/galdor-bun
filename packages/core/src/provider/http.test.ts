/**
 * Tests for fetchWithHeaderTimeout: it bounds time-to-headers but never cuts off
 * a streaming body once headers have arrived.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { fetchWithHeaderTimeout } from "./http.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("fetchWithHeaderTimeout", () => {
  test("passes through when no timeout is configured", async () => {
    globalThis.fetch = (async () => new Response("ok")) as unknown as typeof fetch;
    const res = await fetchWithHeaderTimeout("http://x", { method: "GET" }, 0);
    expect(await res.text()).toBe("ok");
  });

  test("aborts when headers don't arrive within the timeout", async () => {
    // A fetch that never resolves until its signal aborts.
    globalThis.fetch = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      })) as typeof fetch;
    await expect(fetchWithHeaderTimeout("http://x", { method: "GET" }, 30)).rejects.toThrow();
  });

  test("does NOT abort the body once headers have arrived", async () => {
    // Resolve headers immediately with a body that emits a chunk AFTER the
    // header-timeout window; the timer must have been cleared so the read wins.
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          setTimeout(() => {
            // If the timer wasn't cleared, the signal would have aborted by now.
            if (init?.signal?.aborted) {
              controller.error(new Error("stream aborted unexpectedly"));
              return;
            }
            controller.enqueue(new TextEncoder().encode("late-chunk"));
            controller.close();
          }, 40);
        },
      });
      return new Response(stream);
    }) as typeof fetch;

    const res = await fetchWithHeaderTimeout("http://x", { method: "GET" }, 20);
    expect(await res.text()).toBe("late-chunk");
  });

  test("the caller's signal still stops the body after the headers", async () => {
    const s = Bun.serve({
      port: 0,
      fetch: () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode("first"));
              // Never closes: only an abort ends the read.
            },
          }),
        ),
    });
    try {
      const caller = new AbortController();
      const res = await fetchWithHeaderTimeout(`http://localhost:${s.port}`, { method: "GET" }, 5000, caller.signal);
      const reader = res.body!.getReader();
      await reader.read();
      caller.abort(new Error("stop"));
      await expect(reader.read()).rejects.toThrow();
    } finally {
      s.stop(true);
    }
  });
});

# @galdor/provider-deepseek

The [DeepSeek](https://api-docs.deepseek.com/) provider adapter for
[galdor](https://github.com/YasserCR/galdor-bun), over DeepSeek's native Chat
Completions endpoint (`https://api.deepseek.com/chat/completions`). Implements
the core `Provider` interface, so it drops into any graph, agent, or council.

Covers generate + streaming, tool calling, structured output, vision, thinking,
web search and URL reading as provider tools, prompt cache reporting, the typed
error taxonomy with `Retry-After`, cancellation, and a stream-safe header
timeout (60 s default). It speaks raw HTTP, no third-party SDK.

**[Documentation: provider](https://github.com/YasserCR/galdor-bun/blob/main/docs/concepts/provider.md)** · [Quickstart](https://github.com/YasserCR/galdor-bun/blob/main/docs/quickstart.md)

## Install

```bash
bun add @galdor/provider-deepseek   # or: npm install @galdor/provider-deepseek
```

## Usage

```ts
import { newDeepSeek } from "@galdor/provider-deepseek";
import { messageText, ProviderToolKind, userMessage } from "@galdor/core/schema";

const provider = newDeepSeek({ apiKey: process.env.DEEPSEEK_API_KEY! });

const res = await provider.generate({
  model: "deepseek-flash",
  messages: [userMessage("What changed in the latest Go release?")],
  providerTools: [{ kind: ProviderToolKind.WebSearch }],
});
console.log(messageText(res.message), res.usage);
```

`@galdor/providerset` builds this adapter for `LLM_PROVIDER=deepseek`.

## What it covers

- `generate` and `stream` (SSE) against `/chat/completions`. The default
  `baseURL` is `https://api.deepseek.com`; a `baseURL` ending in `/v1` works
  too.
- Thinking off unless `request.reasoning` enables it. DeepSeek thinks by
  default; the adapter sends `thinking: {"type":"disabled"}` when the request
  does not ask for reasoning. With `reasoning.enabled`, the model's thinking
  comes back as thinking parts, and `reasoning.effort` is sent as
  `reasoning_effort`.
- Thinking sent back: an assistant message's thinking parts go back as
  `reasoning_content`, which DeepSeek requires on earlier turns when the
  request has tools.
- Web search and URL reading as provider tools: `ProviderToolKind.WebSearch`
  sends `deepseek_web_search`, and `ProviderToolKind.WebFetch` sends
  `deepseek_read_url`. Set `native` to send DeepSeek's own declaration instead.
  Each web tool call comes back as a provider tool call part with its sources
  or error, and goes back unchanged on the next request. Citations come back
  as the text part's `grounding`, with `start`/`end` as string indices, so
  `text.slice(start, end)` is the cited span. `usage.webSearches` counts the
  searches.
- Function tools together with web search: see [below](#web-search-with-function-tools).
- Tool calls in both directions, and `toolChoice`. In thinking mode, where
  DeepSeek rejects a forced choice, `"required"` is sent as `"auto"`.
- Vision: image parts, by URL or as `data:` base64.
- `responseFormat`: JSON object output. A JSON schema is sent as JSON object
  output, with the schema in a leading system message; the reply is a JSON
  object, not checked against the schema.
- Prompt cache hits in `usage.cacheReadTokens`, reasoning tokens in
  `usage.reasoningTokens`.
- `request.metadata.user_id` is sent as `user_id`.
- Errors: 401/403 → `AuthError`, 429 → `RateLimitError`, 5xx →
  `TransientError` (kind `server`), other 4xx (402 insufficient balance among
  them) → `InvalidRequestError`, a context-length message →
  `ContextLengthError`. A stream that fails after it started ends with a
  `server` error carrying DeepSeek's message.

```ts
for (const part of res.message.content) {
  for (const c of part.grounding?.citations ?? []) {
    console.log(part.text?.slice(c.start, c.end), c.url);
  }
}
```

## Web search with function tools

DeepSeek takes function tools together with `deepseek_web_search` only in
thinking mode, and its model often skips the search when a turn also needs a
function. So when a request declares both, the adapter does not send the web
search tool. Instead:

- The model gets a `web_search` function next to yours. A function of yours
  with that name is rejected with an `InvalidRequestError`.
- Each call to it runs as a separate request holding only web search, without
  thinking, and its answer and sources go back to the model, which then
  answers or calls your functions. The reply's thinking stays as
  `request.reasoning` asks.
- The reply shows each search as a provider tool call part (the query in
  `input`) and a result part (the cited pages in `sources`). Your code does not
  run them; the reply goes back unchanged on the next request, as with native
  search. `toolCalls` holds only your functions.
- When streaming, the `web_search` calls are not streamed as tool call deltas,
  and the reply has one `MessageStart` and one `MessageStop`.
- `usage` adds up the model turns and the searches. Citations come back as
  `sources`, not as `grounding` on the answer's text.
- A reply searches in at most 4 turns; past that the model is told to answer
  with what it has.
- A `"required"` tool choice is met by a search call, as a provider tool call
  meets it on Anthropic and OpenAI: the turns after a search are not forced.
  `"none"` allows no calls, the `web_search` function's included.

URL reading (`deepseek_read_url`) stays a native tool: DeepSeek takes it
together with functions.

## Models

Model availability is DeepSeek's: `deepseek-flash` takes images and runs the
web tools; `deepseek-v4-pro` does neither, and DeepSeek answers a request that
declares them with an error naming the model.

## Testing

Unit tests run without network access against a local fake endpoint:

```bash
bun test packages/provider-deepseek
```

Integration tests hit the real API. They run only when both
`GALDOR_INTEGRATION=1` and `DEEPSEEK_API_KEY` are set:

```bash
GALDOR_INTEGRATION=1 DEEPSEEK_API_KEY=sk-... bun test packages/provider-deepseek
```

## Notes and gotchas

- `capabilities().promptCaching` is **false**: DeepSeek caches prompt prefixes
  on its own, so a request with a cache-control hint is rejected as
  unsupported. Cache hits are still reported in `usage.cacheReadTokens`.
- With thinking on, DeepSeek ignores `temperature`, and `deepseek-flash` raises
  a `topP` below 0.95 to 0.95.
- The model's thinking is not streamed as deltas: it arrives as a thinking part
  on the terminal `MessageStop`, which `collectStream` keeps.
- `response.providerRaw` carries the original JSON body.

## License

Apache-2.0

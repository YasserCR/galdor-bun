# @galdor/provider-anthropic

The [Anthropic](https://docs.anthropic.com) (Claude Messages API) provider
adapter for [galdor](https://github.com/YasserCR/galdor-bun). Implements the core
`Provider` interface, so it drops into any graph, agent, or council.

Covers generate + streaming, tool calling, structured output, vision, extended
thinking (including signature round-trips and redacted thinking), prompt caching,
web search, web fetch and code execution as provider tools, the typed error taxonomy with `Retry-After`, cancellation, and a stream-safe
header timeout (60 s default).

**[Documentation: provider](https://github.com/YasserCR/galdor-bun/blob/main/docs/concepts/provider.md)** · [Quickstart](https://github.com/YasserCR/galdor-bun/blob/main/docs/quickstart.md)

## Install

```bash
bun add @galdor/provider-anthropic   # or: npm install @galdor/provider-anthropic
```

## Usage

```ts
import { newAnthropic } from "@galdor/provider-anthropic";
import { userMessage, messageText } from "@galdor/core/schema";

const provider = newAnthropic({
  apiKey: process.env.ANTHROPIC_API_KEY!,
  // baseURL: "https://api.anthropic.com",  // optional override
  // timeoutMs: 60_000,                      // header timeout; 0 disables
});

// One-shot
const res = await provider.generate({
  model: "claude-haiku-4-5",
  messages: [userMessage("Explain MCP in one sentence.")],
});
console.log(messageText(res.message), res.usage);

// Streaming
for await (const ev of provider.stream({ model: "claude-haiku-4-5", messages: [userMessage("Count to 3.")] })) {
  // ev is a provider Event (content deltas, tool calls, message stop, …)
}
```

Pass `tools`, `toolChoice`, `responseFormat`, `reasoning`, and message
`cacheControl` on the request; unsupported features surface as a typed
`UnsupportedError` rather than being silently dropped.

## Notes

- `toolChoice: "required"` maps to `tool_choice: {type: "any"}`. Claude Opus
  and Sonnet 5.5 and later, and Claude Fable and Mythos 5.1 and later, reject a
  forced tool choice; on those models the request is sent with `"auto"`, so the
  tool call is the model's decision rather than a guarantee. Name the tool in
  the prompt when the call matters.
- `reasoning` maps per model. Claude 4.6 and later (and any model ID the
  adapter doesn't recognize) get adaptive thinking: `reasoning.effort` becomes
  `output_config.effort` (`low` to `max`; not every model accepts every level)
  and the reasoning comes back summarized as `thinking` parts.
  `reasoning.budget` is ignored there. Claude Haiku 4.5, Opus 4.5 and older
  models take `reasoning.budget` as `budget_tokens` (minimum 1024) and ignore
  `effort`. Turning reasoning on drops `temperature` and `topP`.
- Thinking blocks are kept on the response message, signature included, even
  when the model returns them with empty text, and must be sent back unchanged
  on the next turn of a tool loop. Appending the response message to the
  history does that. Streamed blocks stay separate parts, each with its own
  signature; `redacted_thinking` blocks are kept too.
- `responseFormat` with a JSON schema: on models that reject a forced tool
  choice the schema goes in `output_config.format`, the JSON arrives as the
  reply text, and tools and reasoning can be used in the same request. On other
  models it is sent as a single forced tool, which replaces any `tools` on the
  request and can't be combined with reasoning on Haiku 4.5, Opus 4.5 and older
  models. `providerTools` stay declared, so a history that used them is
  accepted, but the forced call keeps them from running in that request.
- Web search, web fetch and code execution run as provider tools:
  `providerTools: [{ kind: ProviderToolKind.WebSearch }]` sends
  `web_search_20250305`, `ProviderToolKind.WebFetch` sends
  `web_fetch_20250910`, and `ProviderToolKind.CodeExecution` sends
  `code_execution_20250825`; set `native` to another declaration for another
  version or for options such as `max_uses`. Calls and results come back as
  `provider_tool_call` and `provider_tool_result` parts and go back unchanged
  when the response message is appended to the history; citations come back as
  the text part's `grounding`. Streamed, they ride the terminal message-stop
  event, whose message holds the whole reply in order. `pause_turn` maps to
  `StopReason.PauseTurn`, the reply's code-execution container is reused on the
  next request, and `usage.webSearches` counts the searches.
- `Response.id` (and `responseId` on the stream's start event) carries the
  Messages API message ID.

## License

Apache-2.0

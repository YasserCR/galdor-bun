# @galdor/provider-openai

The [OpenAI](https://platform.openai.com/docs) provider adapter for
[galdor](https://github.com/YasserCR/galdor-bun), over the
[Chat Completions API](https://platform.openai.com/docs/api-reference/chat) and the
[Responses API](https://platform.openai.com/docs/api-reference/responses).
Implements the core `Provider` interface, so it drops into any graph, agent, or
council.

Because it speaks the Chat Completions wire format, it also targets
**OpenAI-compatible** endpoints (Groq, Together, MiniMax, Mistral,
vLLM, Ollama, …) via `baseURL`. Covers generate + streaming, tool calling,
structured output, vision, reasoning effort, the typed error taxonomy with
`Retry-After`, cancellation, and a stream-safe header timeout (60 s default).

**[Documentation: provider](https://github.com/YasserCR/galdor-bun/blob/main/docs/concepts/provider.md)** · [Quickstart](https://github.com/YasserCR/galdor-bun/blob/main/docs/quickstart.md)

## Install

```bash
bun add @galdor/provider-openai   # or: npm install @galdor/provider-openai
```

## Usage

```ts
import { newOpenAI } from "@galdor/provider-openai";
import { userMessage, messageText } from "@galdor/core/schema";

const provider = newOpenAI({ apiKey: process.env.OPENAI_API_KEY! });

const res = await provider.generate({
  model: "gpt-4.1-mini",
  messages: [userMessage("Explain MCP in one sentence.")],
});
console.log(messageText(res.message), res.usage);
```

Point it at an OpenAI-compatible backend with `baseURL`:

```ts
const groq = newOpenAI({
  apiKey: process.env.GROQ_API_KEY!,
  baseURL: "https://api.groq.com/openai/v1",
  name: "groq",
});
const local = newOpenAI({ apiKey: "no-key", baseURL: "http://localhost:11434/v1", name: "ollama" });
```

Set `name` alongside `baseURL`: it is what `name()` reports and what every
thrown `APIError` carries as `provider` (and so what traces show). Without it,
a failure at a gateway is attributed to `openai`. It defaults to `"openai"`.

When a gateway routes to a third-party upstream (OpenRouter), its own error
message is often just `Provider returned error`; the adapter appends the
`error.metadata` the gateway attaches (upstream name and raw response), and
falls back to the raw HTTP body when the error envelope doesn't parse at all,
so the actual cause always reaches the caller.

The token cap (`maxTokens`) is sent as `max_completion_tokens` to OpenAI's own
endpoint (`https://api.openai.com/...`) and as `max_tokens` to every other
`baseURL`.

### The Responses API

Chat Completions is the default. Set `api: API.Responses` to use `/v1/responses`
instead. OpenAI's GPT-6 models need it to use function tools with reasoning:
Chat Completions rejects that combination with a 400.

```ts
import { API, newOpenAI } from "@galdor/provider-openai";

const provider = newOpenAI({ apiKey: process.env.OPENAI_API_KEY!, api: API.Responses });
const res = await provider.generate({
  model: "gpt-6-luna",
  tools,
  reasoning: { enabled: true, effort: "medium" },
  messages,
});
```

Everything in the request maps the same way, with these differences:

- Requests are sent with `store: false`: OpenAI keeps no conversation state, and
  the whole history goes with every request, as with Chat Completions.
- Reasoning comes back as thinking parts: the reasoning summary as the text, the
  encrypted reasoning as `signature`. Keep the assistant message as returned and
  send it back on the next turn; the model then continues from its own reasoning
  across tool calls.
- `stopSequences` is rejected with an `InvalidRequestError`: the Responses API
  has no stop sequences.
- `maxTokens` is sent as `max_output_tokens`, which the API requires to be at
  least 16.
- Web search and code execution run as provider tools (`request.providerTools`):
  `ProviderToolKind.WebSearch` sends `web_search`, and
  `ProviderToolKind.CodeExecution` sends `code_interpreter` with an automatic
  container. Set `native` to send OpenAI's own declaration instead, such as
  `{ type: "web_search", search_context_size: "low" }`. Each call comes back as
  one provider tool call part, with its sources or the code's output, and goes
  back unchanged on the next request. Citations come back as the text part's
  `grounding`, with `start`/`end` as string indices, so
  `text.slice(start, end)` is the cited span. There is no web fetch tool, and
  OpenAI does not report a search count, so `usage.webSearches` stays absent.
  Chat Completions has no provider tools: a request that declares any fails with
  an `UnsupportedError`.

```ts
import { ProviderToolKind } from "@galdor/core/schema";

const res = await provider.generate({
  model: "gpt-4.1-mini",
  providerTools: [{ kind: ProviderToolKind.WebSearch }],
  messages,
});
for (const part of res.message.content) {
  for (const c of part.grounding?.citations ?? []) {
    console.log(part.text?.slice(c.start, c.end), c.url);
  }
}
```

OpenAI-compatible servers mostly implement Chat Completions only, so keep the
default when `baseURL` points elsewhere. With `@galdor/providerset`, the provider
name `openai-responses` selects this mode.

> Tip: [`@galdor/providerset`](https://www.npmjs.com/package/@galdor/providerset)
> resolves these aliases by name (`groq`, `ollama`, …) with the right preset
> `baseURL`.

## License

Apache-2.0

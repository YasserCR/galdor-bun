# Provider tools

Provider tools are tools the model's provider runs on its own servers: web search, reading a URL, running code. You declare them on the request; the model decides when to call them, the provider runs them, and the reply comes back with what they did and the answer built from it. Your process never executes them, so they need no `Registry` entry.

They sit next to function tools (`request.tools`), which your code runs. A request can carry both.

## Declaring them

```ts
import { ProviderToolKind, userMessage } from "@galdor/core/schema";

const res = await provider.generate({
  model: "claude-haiku-4-5",
  messages: [userMessage("What changed in the latest Go release?")],
  providerTools: [{ kind: ProviderToolKind.WebSearch }],
});
```

`kind` names the capability: `ProviderToolKind.WebSearch`, `ProviderToolKind.WebFetch` or `ProviderToolKind.CodeExecution`. Each adapter sends its provider's declaration for that kind.

To use a provider-specific version or option, set `native` to the provider's own declaration, a JSON object. It is sent as is:

```ts
{ kind: ProviderToolKind.WebSearch, native: { type: "web_search_20250305", name: "web_search", max_uses: 3 } }
```

In an agent, set `providerTools` on the agent config; every model call in the run carries them. A plan-and-execute config gives them to the executor of each step, and a `@galdor/temporalagent` `Input` to every model call of a durable run.

```ts
import { newReAct } from "@galdor/core/agent";

const react = newReAct({
  provider,
  model: "deepseek-flash",
  tools: registry, // your function tools
  providerTools: [{ kind: ProviderToolKind.WebSearch }],
});
```

## Support

| Adapter | Web search | Web fetch | Code execution |
|---|---|---|---|
| `@galdor/provider-anthropic` | `web_search_20250305` | `web_fetch_20250910` | `code_execution_20250825` |
| `@galdor/provider-openai`, `api: API.Responses` | `web_search` | — | `code_interpreter` (auto container) |
| `@galdor/provider-google` | `googleSearch` | `urlContext` | `codeExecution` |
| `@galdor/provider-deepseek` | `deepseek_web_search` | `deepseek_read_url` | — |
| `@galdor/provider-openai`, Chat Completions | — | — | — |
| `@galdor/provider-bedrock` | — | — | — |

A kind an adapter has no tool for fails with an `UnsupportedError` before any request is sent. So does any provider tool on an adapter whose `capabilities().providerTools` is not `true`. Whether a given model offers a tool is the provider's call: DeepSeek's web tools run on `deepseek-flash`, not `deepseek-v4-pro`, and the provider answers a model without them with an error.

On Anthropic, newer tool versions (`web_search_20260318` and later) can be passed through `native` on the models that accept them.

## Reading the reply

What the tools did comes back in `message.content`, in the order the provider reported it, as parts of type `ContentType.ProviderToolCall` and `ContentType.ProviderToolResult`. Each carries a `ProviderToolContent` on `providerTool`:

| Field | Holds |
|---|---|
| `id` | the provider's id for the call; a result shares its call's id |
| `kind` | the capability, when the adapter recognizes the tool |
| `name` | the provider's name for the tool |
| `input` | what the model asked for: the search queries, the URL, the code |
| `sources` | the pages a search returned or a fetch read |
| `output` | what code execution printed |
| `error` | the provider's error code, when the call failed |
| `container` | the code-execution container the call ran in |

Some providers report a call and its outcome separately (Anthropic, Gemini), others in one item (OpenAI, DeepSeek). Read `sources`, `output` and `error` from whichever part carries them. `isProviderToolPart(part)` tells both kinds apart from the rest of the content.

`messageText(message)` skips these parts and returns only the answer.

When the answer cites its sources, the text part carries a `grounding`. Each `Citation` has the source's `url` and `title`, the `citedText` when the provider quotes it, and `start`/`end` into the part's `text` (both absent or 0 when the citation covers the whole part). `start` and `end` are string indices (UTF-16 code units), so `text.slice(start, end)` is the cited span:

```ts
for (const part of res.message.content) {
  for (const c of part.grounding?.citations ?? []) {
    const span = c.end ? (part.text ?? "").slice(c.start ?? 0, c.end) : part.text;
    console.log(JSON.stringify(span), "—", c.url);
  }
}
```

`usage.webSearches` counts the searches the reply ran, on the providers that report it (Anthropic, DeepSeek). OpenAI and Gemini do not report a count, so it stays absent there.

## Continuing the conversation

Append the whole reply message to the history, as you would any assistant message. The adapter that produced the parts sends them back to the provider in the provider's own format, which keeps the pages read and the code containers available to the next turn. Another adapter leaves them out, so a history can move between providers.

Keep the same `providerTools` on every request of a conversation.

## Paused turns

A provider can stop a long turn partway and ask to be resumed: the reply has `stopReason` `StopReason.PauseTurn` and no tool calls. The ReAct agent and `@galdor/temporalagent` resume it on their own (each resumption counts as an iteration and toward the token budget). When you call `generate` yourself, append the reply and send the request again.

## With function tools

A turn can call your function tools and provider tools together; the reply carries the provider tool parts and the `toolCalls` your code must run. Two providers need special handling for that combination, which the adapter does for you:

- **Gemini** is sent `toolConfig.includeServerSideToolInvocations`, which it requires to mix built-in and function tools. The reply's parts then come in the order Gemini produced them, and go back in that order.
- **DeepSeek** takes function tools together with web search only in thinking mode, and its model often skips the search in that case. The adapter gives the model web search as a function and runs each search as a separate request; the reply shows the searches as provider tool parts, with their cited pages as `sources`. See the `@galdor/provider-deepseek` README.

## Streaming

Text streams as content deltas, as usual. The provider tool parts and the citations arrive with the terminal `message_stop` event, whose `message` holds the reply's full content; `collectStream` keeps it as the provider ordered it.

## Observability and replay

Provider spans record the reply's web searches as `galdor.usage.web_searches`, and, with `captureContent` on, the request's provider tools as `galdor.request.provider_tools`; the provider tool parts and citations are kept in the recorded messages. Replay fingerprints include the provider tools, so a fixture recorded with them matches only a request that declares the same ones; fixtures recorded without them keep matching.

## Gotchas

- **Code containers expire.** Anthropic keeps a code-execution container for 30 days; OpenAI's expire after 20 minutes idle. A history that refers to an expired container fails on the next request.
- **Provider tools are billed by the provider**, per call or as tokens, on top of the model's tokens.
- **A provider tool cannot be forced.** `toolChoice` names no provider tool. Whether a provider tool call meets `"required"` is the provider's rule: on Anthropic, OpenAI and DeepSeek it does, so the reply may search and answer without calling a function; Gemini requires a function call.
- **Citation offsets are string indices.** `start` and `end` count UTF-16 code units, the unit `String.prototype.slice` uses, not bytes.

## See also

- [Provider](provider.md) — the `Request`, `Response` and `Capabilities` these build on.
- [Agent](agent.md) — `providerTools` on the agent config and how paused turns count as iterations.
- [Replay](replay.md) — fingerprints and fixtures.

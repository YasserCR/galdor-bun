# @galdor/provider-google

The [Google Gemini](https://ai.google.dev/gemini-api/docs) (Generative Language
API) provider adapter for [galdor](https://github.com/YasserCR/galdor-bun).
Implements the core `Provider` interface, so it drops into any graph, agent, or
council.

Covers generate + streaming, function calling, structured output, vision,
thinking, the typed error taxonomy with `Retry-After` (including safety-blocked
prompts surfaced as errors), cancellation, and a stream-safe header timeout
(60 s default).

**[Documentation: provider](https://github.com/YasserCR/galdor-bun/blob/main/docs/concepts/provider.md)** · [Quickstart](https://github.com/YasserCR/galdor-bun/blob/main/docs/quickstart.md)

## Install

```bash
bun add @galdor/provider-google   # or: npm install @galdor/provider-google
```

## Usage

```ts
import { newGoogle } from "@galdor/provider-google";
import { userMessage, messageText } from "@galdor/core/schema";

const provider = newGoogle({ apiKey: process.env.GOOGLE_API_KEY! });

const res = await provider.generate({
  model: "gemini-3.8-flash",
  messages: [userMessage("Explain MCP in one sentence.")],
});
console.log(messageText(res.message), res.usage);
```

Pass `tools`, `toolChoice`, `responseFormat`, and `reasoning` on the request.

- Tool and response schemas are sent as JSON Schema (`parametersJsonSchema`,
  `responseJsonSchema`), so schemas with `additionalProperties`, such as the
  ones derived from zod, are accepted.
- `reasoning` turns on thought summaries (returned as thinking parts).
  `reasoning.effort` is sent as `thinkingLevel` (`low`, `medium`, `high`,
  `xhigh` on the models that accept it), the control for Gemini 3 and later;
  without an effort, `reasoning.budget` is sent as `thinkingBudget`, the
  Gemini 2.5 control. When both are set, `effort` wins. Thinking tokens count
  against `maxTokens` and are reported in `usage.reasoningTokens`.
- A turn that calls tools reports stop reason `tool_use`.
- Gemini's function calls carry no ID, so the adapter gives each one an ID of
  the form `gfc_<index>_<name>`, where the index is the call's position among
  the reply's content parts and calls. `generate` and `stream` give the same
  IDs for the same reply. A tool result sent back finds its function name
  through the assistant turn's tool call with that ID.

This package also re-exports a Gemini embedder (`newEmbedder`) for the memory
stack.

## Provider tools

Google Search, URL context and code execution run as provider tools: declare
them on `providerTools` by kind, and Gemini runs them itself.

| Kind | Sent as |
| --- | --- |
| `ProviderToolKind.WebSearch` | `{"googleSearch":{}}` |
| `ProviderToolKind.WebFetch` | `{"urlContext":{}}` |
| `ProviderToolKind.CodeExecution` | `{"codeExecution":{}}` |

`native` replaces the default declaration with Gemini's own, to set options
such as a search time range. Any other kind without `native` fails with
`UnsupportedError`.

```ts
import { ProviderToolKind, userMessage, messageText } from "@galdor/core/schema";

const res = await provider.generate({
  model: "gemini-3.8-flash",
  messages: [userMessage("What is the latest stable Go release?")],
  providerTools: [{ kind: ProviderToolKind.WebSearch }],
});
for (const part of res.message.content) {
  for (const c of part.grounding?.citations ?? []) {
    console.log(part.text!.slice(c.start, c.end), "->", c.url);
  }
}
```

- What the tools did comes back in `message.content` as `provider_tool_call`
  and `provider_tool_result` parts with `provider: "google"`: the code the
  model ran and its output (`input`, `output`, `error` for an outcome other
  than `OUTCOME_OK`), the search queries and the pages found (`sources`), the
  URLs read.
- Cited text carries `grounding` on its text part. `start` and `end` are
  string indices, so `text.slice(start, end)` is the cited span; Gemini's
  UTF-8 byte offsets are converted.
- With function tools in the same request, the adapter sends
  `toolConfig.includeServerSideToolInvocations`, which Gemini requires for the
  pair. The reply's parts then come in the order Gemini produced them, each
  with its `raw` form, and go back in that order, function calls included.
  Send the assistant message back unchanged.
- Without function tools, Gemini reports searches and URL reads only in its
  metadata; the adapter records them as provider tool parts without `raw`,
  which are not sent back.
- Provider tool parts produced by another API are left out of the request.
- When streaming, the terminal event's message carries the whole content in
  Gemini's order, citations attached; `collectStream` keeps it.
- Gemini does not report a search count, so `usage.webSearches` stays unset.

## License

Apache-2.0

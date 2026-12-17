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
This package also re-exports a Gemini embedder (`newEmbedder`) for the memory
stack.

## License

Apache-2.0

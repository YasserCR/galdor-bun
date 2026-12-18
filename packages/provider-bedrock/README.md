# @galdor/provider-bedrock

The [Amazon Bedrock](https://docs.aws.amazon.com/bedrock/) provider adapter for
[galdor](https://github.com/YasserCR/galdor-bun), speaking the Bedrock Runtime
**Converse** API. Implements the core `Provider` interface, so it drops into any
graph, agent, or council. Also ships a Bedrock **embedder** (Amazon Titan /
Cohere) for the memory stack.

Bundles the full AWS credential chain, SigV4 request signing, and an
event-stream decoder — no AWS SDK client required. Covers generate + streaming,
tool calling, vision, reasoning/thinking (with signature and redacted-thinking
round-trips), the typed error taxonomy with `Retry-After`, and cancellation.

**[Documentation: provider](https://github.com/YasserCR/galdor-bun/blob/main/docs/concepts/provider.md)** · [Quickstart](https://github.com/YasserCR/galdor-bun/blob/main/docs/quickstart.md)

## Install

```bash
bun add @galdor/provider-bedrock   # or: npm install @galdor/provider-bedrock
```

## Credentials

Resolved by the AWS default provider chain (environment variables → shared
`~/.aws` config → ECS container credentials → EC2 IMDS / task role). Only
`region` is required; static keys are optional.

## Usage

```ts
import { newBedrock } from "@galdor/provider-bedrock";
import { userMessage, messageText } from "@galdor/core/schema";

const provider = newBedrock({ region: "us-east-1" }); // default AWS chain

const res = await provider.generate({
  model: "global.anthropic.claude-haiku-4-5-20251001-v1:0",
  messages: [userMessage("Explain MCP in one sentence.")],
});
console.log(messageText(res.message), res.usage);
```

### Embeddings

```ts
import { newEmbedder } from "@galdor/provider-bedrock"; // re-exported from the package entry

const embedder = newEmbedder({ region: "us-east-1", model: "amazon.titan-embed-text-v2:0", dim: 1024 });
const [vec] = await embedder.embed(["quito ecuador capital"]);
```

Titan and Cohere embedding families are supported; unknown model ids are
rejected at construction, and throttling/5xx responses are retried with backoff.

## Notes

- Model IDs: recent Claude models are typically served only through an
  inference profile (`global.anthropic.…` or `us.anthropic.…`); use the
  prefixed ID the Bedrock console lists for your account.
- Tool choice: Converse has no "none" mode, so `toolChoice: "none"` keeps the
  tools declared, sets no choice, and drops any tool call from the response.
  Claude Opus and Sonnet 5.5 and later, and Fable and Mythos 5.1 and later,
  reject a forced tool choice, so on them `toolChoice: "required"` is sent as
  `auto`.
- Reasoning: on Claude 4.6 and later, `reasoning` is sent as adaptive thinking
  with summarized output, and `reasoning.effort` as `output_config.effort`;
  `budget` is ignored. Older Claude models, and model IDs that don't name a
  Claude model (application inference profile ARNs, other vendors), get
  `reasoning_config` with a thinking budget. Each reasoning block comes back as
  its own thinking part with its signature, encrypted blocks as redacted
  thinking parts; send the assistant message back unchanged on the next turn.
- No provider tools: the Converse API runs no web search, fetch or code
  execution for the model, so a request with `providerTools` fails with an
  `UnsupportedError` before it is sent.

## License

Apache-2.0

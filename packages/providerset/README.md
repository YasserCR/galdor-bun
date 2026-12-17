# @galdor/providerset

A centralized factory for galdor providers: construct any backend by name, or
from environment variables, so provider selection is configuration rather than
code.

**[Documentation: provider](https://github.com/YasserCR/galdor-bun/blob/main/docs/concepts/provider.md)** · [Quickstart](https://github.com/YasserCR/galdor-bun/blob/main/docs/quickstart.md)

## Usage

```ts
import { newProvider, fromEnv } from "@galdor/providerset";

// By name — native adapters: anthropic, openai, google, bedrock
const claude = newProvider({ provider: "anthropic", apiKey: process.env.ANTHROPIC_API_KEY! });

// OpenAI over the Responses API, for OpenAI models that need it to combine
// function tools with reasoning
const gpt = newProvider({ provider: "openai-responses", apiKey: process.env.OPENAI_API_KEY! });

// OpenAI-compatible aliases resolve to the OpenAI adapter with a preset baseURL:
//   groq · together · mistral · minimax · deepseek · vllm · ollama
const groq = newProvider({ provider: "groq", apiKey: process.env.GROQ_API_KEY! });
const local = newProvider({ provider: "ollama" }); // self-hosted, no key needed

// Bedrock resolves AWS credentials from the default chain; region from
// Config.region or $AWS_REGION.
const bedrock = newProvider({ provider: "bedrock", region: "us-east-1" });

// From the environment: LLM_PROVIDER (required), LLM_API_KEY, LLM_BASE_URL
const provider = fromEnv();
```

An explicit `baseURL` overrides an alias's default endpoint. An alias is also the
provider's name: `name()`, error messages and trace attributes read `groq`, not
`openai`. The provider name is case-insensitive and trimmed.

/**
 * Selecting a provider by name — configuration instead of code.
 *
 *   bun packages/examples/providerset.ts
 *
 * `@galdor/providerset` builds any backend from a name (or from environment
 * variables via `fromEnv`), including OpenAI-compatible aliases that resolve to
 * the OpenAI adapter with a preset base URL. This script only *constructs* the
 * providers and prints what they report — it makes no network calls — so it
 * runs offline with throwaway keys.
 */

import { fromEnv, newProvider, openAICompatBaseURLs } from "@galdor/providerset";

// Native adapters, by name.
for (const provider of ["anthropic", "openai", "google"]) {
  const p = newProvider({ provider, apiKey: "demo-key" });
  const caps = p.capabilities();
  console.log(`${provider.padEnd(10)} → ${p.name().padEnd(10)} tools=${caps.toolCalling} vision=${caps.visionInput}`);
}

console.log("\nOpenAI-compatible aliases (resolve to the openai adapter):");
for (const alias of Object.keys(openAICompatBaseURLs)) {
  // vllm/ollama need no key; the rest take one.
  const p = newProvider({ provider: alias, apiKey: "demo-key" });
  console.log(`  ${alias.padEnd(9)} → ${p.name()}  @ ${openAICompatBaseURLs[alias]}`);
}

// From the environment: set LLM_PROVIDER (+ LLM_API_KEY / LLM_BASE_URL).
if (process.env.LLM_PROVIDER) {
  const p = fromEnv();
  console.log(`\nfromEnv() → ${p.name()} (LLM_PROVIDER=${process.env.LLM_PROVIDER})`);
} else {
  console.log("\nSet LLM_PROVIDER (and LLM_API_KEY) to try fromEnv().");
}

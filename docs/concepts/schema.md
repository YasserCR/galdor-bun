# Schema

`@galdor/core/schema` is the vocabulary every other module speaks. Messages, content parts, tool calls, usage — none of it is provider-specific, which is what lets you swap backends without touching the code in between.

## Messages

```ts
interface Message {
  role: Role;                    // "system" | "user" | "assistant" | "tool"
  content: ContentPart[];
  name?: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  cacheControl?: CacheControl;
}
```

`content` is always an array, even for one line of text. The constructors save you from writing that out:

```ts
import { systemMessage, userMessage, assistantMessage, toolResultMessage } from "@galdor/core/schema";

systemMessage("You are terse.");
userMessage("What's the weather in Quito?");
assistantMessage("It's 21°C and clear.");
toolResultMessage("call_1", "21");     // sets toolCallId
```

### Tool calls sit beside content, not inside it

This trips people up. An assistant turn that calls a tool carries its prose in `content` and its calls in `toolCalls` — there is no content part type for a tool call:

```ts
{
  role: "assistant",
  content: [textPart("Let me check.")],
  toolCalls: [{ id: "call_1", name: "get_weather", arguments: { city: "Quito" } }],
}
```

The *result* is a separate message with `role: "tool"` and `toolCallId` pointing back at the call. A full round trip is four messages:

```ts
userMessage("weather in Quito?")
// assistant turn with toolCalls (built by the provider)
toolResultMessage("call_1", "21")
assistantMessage("It's 21°C.")
```

`toolCalls` is **omitted** rather than set to `[]` when there are none, so read it as `msg.toolCalls ?? []`.

### Arguments are already parsed

`ToolCall.arguments` and `ToolDef.schema` are `JSONValue`, not JSON strings. The provider adapter parses on the way in, so you never call `JSON.parse` on them and never re-serialise to inspect them.

```ts
interface ToolCall { id: string; name: string; arguments: JSONValue; signature?: string }
interface ToolDef  { name: string; description: string; schema: JSONValue }
```

### Keep a call's signature with the call

Some providers attach an opaque token to a tool call and require it back, unchanged, when the call is sent again with its result. Gemini 3 does this for the tool calls of a turn (with parallel calls, only the first carries a token), and rejects the follow-up request if a signed call comes back without it. The adapter puts the token in `ToolCall.signature` and sends it back for you. If you store conversations and load them later, store `signature` with the call. For every other provider, the field is not set.

## Content parts

```ts
import { textPart, thinkingPart, imagePartURL, imagePartData } from "@galdor/core/schema";

textPart("hello");
imagePartURL("https://example.com/receipt.png");
imagePartData(bytes, "image/png");
```

`ContentPart` has a `type` discriminator but every payload field is optional on every variant, so **TypeScript won't narrow for you**:

```ts
if (part.type === "text") {
  part.text.toUpperCase();      // ✗ still string | undefined
  (part.text ?? "").toUpperCase();  // ✓
}
```

That's why the library writes `part.text ?? ""` everywhere, and you should too.

### Reading text out

```ts
import { messageText } from "@galdor/core/schema";

const answer = messageText(res.message);
```

`messageText` concatenates only `text` parts, with no separator, skipping images and thinking blocks. A message that's entirely thinking returns `""` — worth checking before you treat an empty string as a failed call.

## Usage

```ts
interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
}

usageTotal(usage);   // inputTokens + outputTokens
```

`usageTotal` deliberately leaves out the cache buckets — they're already a subset of `inputTokens`, so adding them would double-count. If you're computing cost, price the four fields separately at your provider's rates rather than using the total.

## Enums are const objects

`Role`, `ContentType`, `StopReason`, `EventType` and `ResponseFormatType` are all const objects with a companion type, not TypeScript `enum`s:

```ts
const Role = { System: "system", User: "user", Assistant: "assistant", Tool: "tool" } as const;
type Role = (typeof Role)[keyof typeof Role];
```

So each name is a value *and* a type, and plain string literals typecheck too — `Role.User` and `"user"` are interchangeable. Use whichever reads better; the strings are what serialise.

```ts
import { StopReason } from "@galdor/core/schema";

if (res.stopReason === StopReason.MaxTokens) { /* ... */ }
if (res.stopReason === "max_tokens")          { /* identical */ }
```

`isValidRole(s)` is a type predicate for narrowing an untrusted string.

## Prompt caching

```ts
import { ephemeralCache } from "@galdor/core/schema";

const cachedSystem = { ...systemMessage(longPreamble), cacheControl: ephemeralCache() };
```

`cacheControl` attaches to a whole message, not to individual parts. Providers without `promptCaching` in their capabilities reject it — `validateRequest` catches that locally if you'd rather not spend the round trip.

## Parsing model output

Models asked for JSON return JSON wrapped in prose, fenced in markdown, or both. `parseJSON` handles that:

```ts
import { parseJSON, BadOutputError } from "@galdor/core/schema";

try {
  const value = parseJSON<{ intent: string }>(messageText(res.message));
} catch (err) {
  if (err instanceof BadOutputError) console.error(err.raw);   // what the model actually said
}
```

It tolerates surrounding text, ```` ```json ```` fences and whitespace. It does **not** repair malformed JSON — single quotes, trailing commas and unquoted keys still fail. That's deliberate: silently fixing broken output hides a prompt that needs work.

`BadOutputError` carries `.raw` (truncated at 2048 characters), `.reason` and `.provider`. Note it extends `Error` directly, **not** `GaldorError` — a `catch (e) { if (e instanceof GaldorError) }` won't catch it.

For schema-validated output rather than raw parsing, see [Structured output](structured-output.md).

## Gotchas

- **`content` is never a bare string.** `{ role: "user", content: "hi" }` doesn't typecheck; use `userMessage("hi")`.
- **`messageText` skips thinking parts.** A reasoning model's full reply isn't what you get back.
- **No constructor sets `toolCalls`, `name` or `cacheControl`.** Spread them on: `{ ...userMessage(q), cacheControl: ephemeralCache() }`.
- **`usageTotal` isn't your bill.** Cache reads are usually cheaper than input tokens; price the fields separately.
- **`BadOutputError` sits outside the `GaldorError` hierarchy.** Catch it explicitly.

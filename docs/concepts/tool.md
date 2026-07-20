# Tool

A tool is a function the model can call. You declare it once with a [Zod](https://zod.dev) schema, and that single declaration does three jobs: it types the handler at compile time, it validates the model's arguments at runtime, and it produces the JSON Schema advertised to the provider.

```ts
import { z } from "zod";
import { defineTool } from "@galdor/core/tool";

const getWeather = defineTool({
  name: "get_weather",
  description: "current conditions for a city",
  input: z.object({
    city: z.string(),
    units: z.enum(["celsius", "fahrenheit"]).default("celsius"),
  }),
  handler: async ({ city, units }) => {
    const res = await fetch(`https://api.example.com/weather?q=${city}&u=${units}`);
    return res.json();
  },
});
```

## Types come from the schema

There is no generic parameter to supply. `handler` receives `z.output<typeof input>`, so `city` is a `string` and `units` is `"celsius" | "fahrenheit"` — narrowed to the literals, not widened to `string`. Rename a field in the schema and the handler stops compiling.

The output type is inferred too. `getWeather` above is a `Tool<{ city: string; units: "celsius" | "fahrenheit" }, unknown>`, and if the handler returned a typed value that type would flow through to `execute`.

Note that `units` is typed as required in the handler even though callers may omit it — that is `z.output` (post-parse, defaults applied) rather than `z.input`. Defaults are filled in before your code runs.

## The JSON Schema is derived once

`defineTool` calls `z.toJSONSchema()` at declaration time and caches the result. Building a `Registry` and serialising it into a request never re-walks your schemas, so a large toolset costs nothing per request.

Read it back with `.schema()` if you need to inspect what the model is being told:

```ts
console.log(getWeather.schema());
// { type: "object", properties: { city: { type: "string" }, ... } }
```

## Registry

A `Registry` names and orders the tools available for a call.

```ts
import { Registry } from "@galdor/core/tool";

const registry = new Registry(getWeather, getForecast);
registry.add(searchPlaces);          // chainable, returns the registry

registry.size;                       // 3
registry.get("get_weather");         // AnyTool | undefined
registry.tools();                    // sorted by name, stable across runs
registry.toolDefs();                 // what you hand to a provider request
```

Registration is strict: an empty name or a duplicate throws immediately rather than silently shadowing an earlier tool. `tools()` and `toolDefs()` always come back sorted by name, so the tool block you send to a provider is byte-identical between runs — which is what makes prompt caching and fixture replay work.

## Running the calls

When a response comes back with `toolCalls`, hand them to `executeCalls`:

```ts
import { executeCalls, asToolResultMessages } from "@galdor/core/tool";

const results = await executeCalls(registry, res.message.toolCalls ?? []);
messages.push(res.message, ...asToolResultMessages(results));
```

Calls run **concurrently** — `executeCalls` dispatches them all and awaits together — but the returned array is in the same order as the input, so a result always lines up with the call that produced it. Two independent lookups cost one round trip, not two.

`asToolResultMessages` folds the outcomes into the tool-result messages the assistant expects on its next turn, including failures. That last part is deliberate: a tool that throws becomes a result the model can read and react to, not an exception that kills the run.

## When things go wrong

Every failure mode ends up in `Result.error` rather than propagating:

| Error | Cause |
|---|---|
| `InvalidInputError` | Arguments failed schema validation. The `ZodError` is attached as `cause`. |
| `UnknownToolError` | The model called a name that isn't registered. |
| `ToolPanicError` | The handler threw a non-`Error` value. Carries `.tool` and the original `.value`. |

A handler that throws a real `Error` has it recorded as-is — the wrapping only applies to values that aren't `Error`s, so `throw "nope"` still reaches you as something with a `.message`.

```ts
for (const r of results) {
  if (r.error instanceof InvalidInputError) {
    // the model sent malformed arguments; cause holds the Zod detail
    console.error(r.error.cause);
  }
}
```

## Cancellation

Pass a `RunContext` carrying an `AbortSignal`. If it's already aborted, pending calls short-circuit into error results instead of starting work:

```ts
const controller = new AbortController();
setTimeout(() => controller.abort(), 5_000);

const results = await executeCalls(registry, calls, { signal: controller.signal });
```

The same context reaches your handler as its second argument, so long-running work can pass the signal down to `fetch` and be cancelled mid-flight:

```ts
handler: async ({ city }, ctx) => {
  const res = await fetch(url, { signal: ctx?.signal });
  return res.json();
}
```

## Gotchas

- **A tool with no arguments still needs a schema.** Use `z.object({})`. When the model sends `null` or omits arguments, validation is skipped and the handler receives `{}`.
- **`execute` skips validation, `executeJSON` doesn't.** `execute` is the typed path for calling a tool yourself; `executeJSON` is what the dispatcher uses on untrusted model output. Don't reach for `execute` to handle model arguments.
- **Handler output must be JSON-serialisable.** It goes through `JSON.stringify` on its way back to the model. A `Date` becomes a string, a `Map` becomes `{}`, and `undefined` fields disappear.
- **`defineTool` throws, `newTool` doesn't.** When a spec is built from configuration and an invalid one should be handled rather than crash, `newTool` returns `{ tool, error }` instead.

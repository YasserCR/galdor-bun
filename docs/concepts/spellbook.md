# Spellbook

Prompts embedded in source get edited casually, and you can't tell from a diff whether a change was a typo fix or a behavioural one. A spellbook keeps them as versioned files with a template language, so a prompt change is a reviewable artefact.

```ts
import { openBook, render } from "@galdor/core/spellbook";

const book = openBook("./spells");
const spell = book.latest("triage");

const prompt = render(spell, { product: "Acme Cloud", tone: "terse" });
```

## Files on disk

```
spells/
├── triage/
│   ├── 001.md
│   └── 002.md
└── summarise/
    └── 001.md
```

`<dir>/<name>/<version>.md`, and the file content is the template — no frontmatter, no wrapper. Version names are opaque strings.

For prompts that live in code rather than on disk:

```ts
import { newBook } from "@galdor/core/spellbook";

const book = newBook(
  { name: "triage", version: "001", template: "Classify: {{.input}}" },
  { name: "triage", version: "002", template: "Classify concisely: {{.input}}" },
);
```

Only the in-memory form supports `metadata` — the file backend doesn't read or write it.

## Versions sort lexically, not semantically

`latest()` returns the **lexically greatest** version string. That's byte comparison, not semver:

```
"002" > "001"        ✓ as you'd expect
"10"  < "9"          ✗ "1" sorts before "9"
"1.10" < "1.9"       ✗ same problem
```

Zero-pad (`001`, `002`, … `010`) or use dates (`2026-07-20`). Bare incrementing integers break silently at the tenth version, and the failure is a prompt quietly reverting to an old one.

## Template language

A subset of Go's `text/template` — deliberately small, and *not* Handlebars:

```
{{.name}}                       field
{{.user.email}}                 path
{{.}}                           the whole value
{{if .premium}}…{{else}}…{{end}}
{{range .examples}}- {{.}}
{{end}}
{{.name | upper}}               pipeline
{{.nickname | default "there"}}
```

Built-in functions: `upper`, `lower`, `trim`, `len`, `default`. Add your own, which can override the built-ins:

```ts
render(spell, data, {
  bullets: (v) => (Array.isArray(v) ? v.map((x) => `- ${x}`).join("\n") : String(v)),
});
```

Falsy for `{{if}}`: `null`, `undefined`, `false`, `""`, `0`, `[]`, `{}`.

### A missing key throws

```ts
render(spell, {});   // throws: spellbook: render "triage": missing key "input"
```

This is the opposite of most template engines, which render an empty string and let a half-formed prompt reach the model. Here you find out at render time. When a field is genuinely optional, supply it and use `default`:

```
{{.nickname | default "there"}}
```

## Rendering

```ts
render(spell, data?, funcs?)
```

Values are stringified with `String()`, so an object interpolates as `[object Object]` — format it in a custom function or pre-serialise it. Field path segments must look like identifiers (`/^[A-Za-z_][A-Za-z0-9_]*$/`), so kebab-case and numeric keys can't be reached.

## Using it

```ts
const book = openBook("./spells");

async function triage(input: string): Promise<string> {
  const prompt = render(book.latest("triage"), { input });
  const res = await provider.generate({
    model: "claude-sonnet-4-5",
    messages: [systemMessage(prompt), userMessage(input)],
  });
  return messageText(res.message);
}
```

Pin the version in production and let `latest()` float in development:

```ts
const spell = process.env.NODE_ENV === "production"
  ? book.get("triage", "002")
  : book.latest("triage");
```

Pinning is what makes an eval number mean something — [`eval`](eval.md) results are only comparable when the prompt is fixed.

## Inspecting from the CLI

```bash
galdor spellbook list
galdor spellbook show triage 002
galdor spellbook render triage --data '{"input":"charged twice"}'
galdor spellbook diff triage 001 002
```

`diff` is the one to reach for in review: it shows what actually changed between two prompt versions.

## Gotchas

- **`latest()` is lexical.** Zero-pad your versions or `"10"` will lose to `"9"`.
- **Missing keys throw.** Use `| default` for anything optional.
- **`{{else if}}` isn't supported.** It parses as a plain `{{else}}` and the condition is silently discarded — nest a second `{{if}}` instead.
- **`{{else}}` inside `{{range}}` doesn't work** either; it falls through to field resolution and produces a confusing `missing key "else"`.
- **Call `book.latest(...)` as a method.** Destructuring it off an in-memory book (`const { latest } = newBook(...)`) breaks, because it depends on `this`.
- **File I/O is synchronous and uncached.** Every `get` re-reads from disk — fine for a handful of prompts, not for a hot loop.
- **The file backend drops `metadata`.** It exists only on in-memory spells.

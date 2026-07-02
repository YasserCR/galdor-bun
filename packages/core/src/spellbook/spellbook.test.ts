import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Book, NotFoundError, newBook, openBook, render, type Spell } from "./index.ts";

describe("render", () => {
  test("substitutes {{ key }}, {{key}} and {{.key}} tokens", () => {
    const spell: Spell = { name: "t", version: "v1", template: "Summarize {{Topic}} in {{ N }} points." };
    expect(render(spell, { Topic: "rivers", N: 3 })).toBe("Summarize rivers in 3 points.");

    // The dotted token form `{{.Name}}` resolves to the same key as `{{Name}}`.
    const dotted: Spell = { name: "t", version: "v1", template: "Hi {{.Name}}" };
    expect(render(dotted, { Name: "Ada" })).toBe("Hi Ada");
  });

  test("template with no tokens is returned verbatim", () => {
    expect(render({ name: "t", version: "v1", template: "Bye" })).toBe("Bye");
  });

  test("a missing key throws loudly rather than rendering an empty string", () => {
    const spell: Spell = { name: "t", version: "v1", template: "Summarize {{Topic}} in {{N}} points." };
    expect(() => render(spell, { Topic: "rivers" })).toThrow(/missing key/);
  });

  test("resolves nested field paths", () => {
    const spell: Spell = { name: "t", version: "v1", template: "Hi {{.user.name}} from {{.user.city}}" };
    expect(render(spell, { user: { name: "Ada", city: "London" } })).toBe("Hi Ada from London");
  });

  test("conditionals: if/else/end", () => {
    const spell: Spell = { name: "t", version: "v1", template: "{{if .admin}}root{{else}}guest{{end}}" };
    expect(render(spell, { admin: true })).toBe("root");
    expect(render(spell, { admin: false })).toBe("guest");
    expect(render(spell, { admin: [] })).toBe("guest"); // empty array is falsey
  });

  test("ranges re-bind the dot to each element", () => {
    const spell: Spell = { name: "t", version: "v1", template: "{{range .items}}[{{.}}]{{end}}" };
    expect(render(spell, { items: ["a", "b", "c"] })).toBe("[a][b][c]");
  });

  test("ranges over objects of records", () => {
    const spell: Spell = { name: "t", version: "v1", template: "{{range .users}}{{.name}};{{end}}" };
    expect(render(spell, { users: [{ name: "Ada" }, { name: "Bo" }] })).toBe("Ada;Bo;");
  });

  test("an unterminated block throws", () => {
    expect(() => render({ name: "t", version: "v1", template: "{{if .x}}oops" }, { x: true })).toThrow(/missing .*end/);
  });

  test("pipelines flow a value through built-in functions", () => {
    expect(render({ name: "t", version: "v1", template: "{{.name | upper}}" }, { name: "ada" })).toBe("ADA");
    expect(render({ name: "t", version: "v1", template: "{{.s | trim | lower}}" }, { s: "  HI  " })).toBe("hi");
    expect(render({ name: "t", version: "v1", template: "{{.x | default \"n/a\"}}" }, { x: "" })).toBe("n/a");
    expect(render({ name: "t", version: "v1", template: "{{.items | len}}" }, { items: [1, 2, 3] })).toBe("3");
  });

  test("custom pipeline functions can be supplied", () => {
    const out = render(
      { name: "t", version: "v1", template: "{{.n | double}}" },
      { n: 21 },
      { double: (v) => Number(v) * 2 },
    );
    expect(out).toBe("42");
  });

  test("an unknown pipeline function throws", () => {
    expect(() => render({ name: "t", version: "v1", template: "{{.x | nope}}" }, { x: 1 })).toThrow(/unknown function/);
  });
});

describe("newBook (in-memory)", () => {
  const book = (): Book =>
    newBook(
      { name: "greet", version: "v1", template: "Hi {{.Name}}" },
      { name: "greet", version: "v2", template: "Hello {{.Name}}" },
      { name: "bye", version: "v1", template: "Bye" },
    );

  test("get fetches a specific (name, version)", () => {
    expect(book().get("greet", "v1").template).toBe("Hi {{.Name}}");
  });

  test("latest returns the lexically-greatest version", () => {
    expect(book().latest("greet").version).toBe("v2");
  });

  test("list is sorted by (name, version)", () => {
    const all = book().list();
    expect(all).toHaveLength(3);
    expect(all.map((s) => `${s.name}@${s.version}`)).toEqual(["bye@v1", "greet@v1", "greet@v2"]);
  });

  test("a later spell replaces an earlier one with the same key", () => {
    const b = newBook(
      { name: "x", version: "v1", template: "old" },
      { name: "x", version: "v1", template: "new" },
    );
    expect(b.get("x", "v1").template).toBe("new");
  });

  test("preserves metadata", () => {
    const b = newBook({ name: "x", version: "v1", template: "t", metadata: { author: "ada" } });
    expect(b.get("x", "v1").metadata).toEqual({ author: "ada" });
  });

  test("get/latest throw NotFoundError when missing", () => {
    const b = newBook();
    expect(() => b.get("nope", "v1")).toThrow(NotFoundError);
    expect(() => b.latest("nope")).toThrow(NotFoundError);
  });
});

describe("openBook (file-backed)", () => {
  const dirs: string[] = [];
  const mkTmp = (): string => {
    const d = mkdtempSync(join(tmpdir(), "spellbook-"));
    dirs.push(d);
    return d;
  };
  const writeSpell = (dir: string, name: string, version: string, content: string): void => {
    const d = join(dir, name);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, `${version}.md`), content);
  };

  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  test("round-trips spells through a temp dir", () => {
    const dir = mkTmp();
    writeSpell(dir, "summarize", "v1", "Summarize:\n{{.Input}}");
    writeSpell(dir, "summarize", "2024-06-01", "Summarize concisely:\n{{.Input}}");
    writeSpell(dir, "translate", "v1", "Translate to {{.Lang}}");

    const b = openBook(dir);

    expect(b.get("summarize", "v1").template).toStartWith("Summarize:");

    // Lexically greatest: "v1" > "2024-06-01".
    expect(b.latest("summarize").version).toBe("v1");

    const all = b.list();
    expect(all).toHaveLength(3);
    expect(all.map((s) => `${s.name}@${s.version}`)).toEqual([
      "summarize@2024-06-01",
      "summarize@v1",
      "translate@v1",
    ]);

    // A template loaded from disk renders identically to an in-memory one.
    expect(render(b.get("translate", "v1"), { Lang: "fr" })).toBe("Translate to fr");
  });

  test("get throws NotFoundError when the spell is missing", () => {
    const b = openBook(mkTmp());
    expect(() => b.get("ghost", "v1")).toThrow(NotFoundError);
  });

  test("openBook on a non-directory throws", () => {
    const dir = mkTmp();
    const f = join(dir, "afile");
    writeFileSync(f, "x");
    expect(() => openBook(f)).toThrow();
  });

  test("get rejects path traversal in name or version", () => {
    const b = openBook(mkTmp());
    for (const bad of ["../etc", "a/b", "..", "", "x\x00y"]) {
      expect(() => b.get(bad, "v1")).toThrow();
      expect(() => b.get("ok", bad)).toThrow();
    }
  });
});

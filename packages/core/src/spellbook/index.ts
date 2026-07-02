/**
 * core/spellbook — galdor's prompt registry: versioned prompt templates,
 * retrievable by name and version.
 *
 * A {@link Spell} is one versioned prompt template. A {@link Book} is a registry
 * of spells, available as an in-memory implementation ({@link newBook}) and a
 * file-backed one ({@link openBook}) that reads `dir/<name>/<version>.md`. The
 * registry uses themed naming ("spell", "book"); the constructors stay unthemed
 * so application code can adopt them without buying into the theme.
 *
 * Templating model — {@link render} supports field references (`{{name}}`,
 * `{{.name}}`, dotted paths `{{.a.b}}`, and `{{.}}`), conditionals
 * (`{{if .x}}…{{else}}…{{end}}`), ranges (`{{range .items}}…{{end}}`, which
 * re-bind `.` to each element), and pipelines that flow a value through
 * functions (`{{.name | upper}}`, `{{.x | default "n/a"}}`). An unknown field
 * throws rather than rendering an empty string, so a typo'd template fails
 * loudly.
 *
 * @example
 * ```ts
 * const book = newBook(
 *   { name: "greet", version: "v1", template: "Hello {{name}}" },
 * );
 * render(book.latest("greet"), { name: "Ada" }); // "Hello Ada"
 * ```
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Error raised by {@link Book} lookups ({@link Book.get}, {@link Book.latest})
 * when the requested spell or version does not exist in the registry.
 */
export class NotFoundError extends Error {
  override name = "NotFoundError";
}

/**
 * One versioned prompt template.
 *
 * @property name - Identifier of the prompt family this version belongs to.
 * @property version - Opaque version label, compared as a string (see {@link Book}).
 * @property template - Raw template text with optional `{{ token }}` placeholders.
 * @property metadata - Optional free-form labels. Only the in-memory book carries
 * these; the file-backed book does not persist or load them.
 */
export interface Spell {
  name: string;
  version: string;
  template: string;
  /** Free-form labels. Only the in-memory book carries these; the file book omits them. */
  metadata?: Record<string, string>;
}

/** Data supplied to {@link render}; keys are looked up by template token name. */
export type TemplateData = Record<string, unknown>;

/**
 * A template function usable in a pipeline. The piped value arrives as the first
 * argument, followed by any literal/path arguments written after the function
 * name: `{{ .x | fn "arg" 2 }}` calls `fn(x, "arg", 2)`.
 */
export type TemplateFunc = (value: unknown, ...args: unknown[]) => unknown;

/** Built-in pipeline functions available to every template. */
const BUILTIN_FUNCS: Record<string, TemplateFunc> = {
  upper: (v) => String(v).toUpperCase(),
  lower: (v) => String(v).toLowerCase(),
  trim: (v) => String(v).trim(),
  len: (v) => (Array.isArray(v) || typeof v === "string" ? v.length : v && typeof v === "object" ? Object.keys(v).length : 0),
  // default(value, fallback): the fallback when the value is empty/absent.
  default: (v, fallback) => (truthy(v) ? v : fallback),
};

/**
 * Render a spell's template against `data`.
 *
 * Supported constructs:
 *
 *  - **Fields / paths** — `{{name}}`, `{{.name}}`, `{{.a.b.c}}` (dotted paths
 *    navigate nested objects), and `{{.}}` for the current value.
 *  - **Conditionals** — `{{if .x}}…{{else}}…{{end}}` (empty string, `0`,
 *    `false`, `null`/`undefined`, and empty arrays/objects are falsey).
 *  - **Ranges** — `{{range .items}}…{{end}}` re-binds `.` to each element of an
 *    array (or each value of an object).
 *  - **Pipelines** — `{{ .name | upper }}`, `{{ .x | default "n/a" }}`: the value
 *    flows left-to-right through functions, each receiving it as its first
 *    argument. Built-ins: `upper`, `lower`, `trim`, `len`, `default`; extend or
 *    override them via the `funcs` argument.
 *
 * A referenced field that is absent throws (missingkey=error).
 *
 * @param spell - The spell whose `template` is rendered.
 * @param data - The root data context. Defaults to an empty object.
 * @param funcs - Extra pipeline functions, merged over the built-ins.
 * @returns The rendered string.
 * @throws Error on a missing field, an unknown function, or a malformed template.
 * @example
 * ```ts
 * render({ name: "t", version: "v1", template: "Hi {{.name | upper}}" }, { name: "ada" });
 * // "Hi ADA"
 * ```
 */
export function render(spell: Spell, data: TemplateData = {}, funcs: Record<string, TemplateFunc> = {}): string {
  const where = (msg: string): Error => new Error(`spellbook: render ${JSON.stringify(spell.name)}: ${msg}`);
  const allFuncs = { ...BUILTIN_FUNCS, ...funcs };
  const nodes = parseTemplate(spell.template, where);
  return evalNodes(nodes, data, allFuncs, where);
}

/** A parsed template node. The `expr` is a raw pipeline, evaluated at render time. */
type TplNode =
  | { kind: "text"; text: string }
  | { kind: "field"; expr: string }
  | { kind: "if"; expr: string; then: TplNode[]; else: TplNode[] }
  | { kind: "range"; expr: string; body: TplNode[] };

/** Parse a template string into a node tree. */
function parseTemplate(tpl: string, where: (m: string) => Error): TplNode[] {
  // Tokenize into text and {{action}} segments.
  const tokens: Array<{ text: string } | { action: string }> = [];
  const re = /\{\{(.*?)\}\}/gs;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tpl)) !== null) {
    if (m.index > last) tokens.push({ text: tpl.slice(last, m.index) });
    tokens.push({ action: m[1]!.trim() });
    last = re.lastIndex;
  }
  if (last < tpl.length) tokens.push({ text: tpl.slice(last) });

  let pos = 0;
  // Parse a sequence of nodes until a terminator action (else/end) or EOF.
  const parseSeq = (stoppers: string[]): { nodes: TplNode[]; stopper: string | null } => {
    const nodes: TplNode[] = [];
    while (pos < tokens.length) {
      const tok = tokens[pos]!;
      if ("text" in tok) {
        nodes.push({ kind: "text", text: tok.text });
        pos++;
        continue;
      }
      const action = tok.action;
      const verb = action.split(/\s+/)[0]!;
      if (stoppers.includes(verb)) {
        pos++; // consume the stopper ({{else}} / {{end}}) so the caller resumes after it
        return { nodes, stopper: verb };
      }
      pos++;
      if (verb === "if") {
        const expr = action.slice(2).trim();
        const thenBranch = parseSeq(["else", "end"]);
        let elseBranch: TplNode[] = [];
        if (thenBranch.stopper === "else") {
          const e = parseSeq(["end"]);
          if (e.stopper !== "end") throw where("unterminated {{if}} (missing {{end}})");
          elseBranch = e.nodes;
        } else if (thenBranch.stopper !== "end") {
          throw where("unterminated {{if}} (missing {{end}})");
        }
        nodes.push({ kind: "if", expr, then: thenBranch.nodes, else: elseBranch });
      } else if (verb === "range") {
        const expr = action.slice(5).trim();
        const body = parseSeq(["end"]);
        if (body.stopper !== "end") throw where("unterminated {{range}} (missing {{end}})");
        nodes.push({ kind: "range", expr, body: body.nodes });
      } else {
        nodes.push({ kind: "field", expr: action });
      }
    }
    return { nodes, stopper: null };
  };

  const top = parseSeq([]);
  return top.nodes;
}

/** Resolve a dotted-path term (`.a.b`, a bare `.`, or `name`) from the current dot. */
function resolvePath(term: string, dot: unknown, where: (m: string) => Error): unknown {
  const e = term.trim();
  if (e === "." || e === "") return dot;
  const body = e.startsWith(".") ? e.slice(1) : e;
  let cur = dot;
  for (const key of body.split(".")) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw where(`invalid field path ${JSON.stringify(term)}`);
    if (cur === null || cur === undefined || typeof cur !== "object" || !Object.prototype.hasOwnProperty.call(cur, key)) {
      throw where(`missing key ${JSON.stringify(key)}`);
    }
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

/** Evaluate a pipeline expression: a path term piped through zero or more functions. */
function evalExpr(expr: string, dot: unknown, funcs: Record<string, TemplateFunc>, where: (m: string) => Error): unknown {
  const stages = splitTopLevel(expr, "|").map((s) => s.trim());
  let value = resolvePath(stages[0]!, dot, where);
  for (let i = 1; i < stages.length; i++) {
    const argv = splitTopLevel(stages[i]!, " ").filter((s) => s.trim() !== "");
    const name = argv[0]!;
    const fn = funcs[name];
    if (!fn) throw where(`unknown function ${JSON.stringify(name)}`);
    const args = argv.slice(1).map((a) => literalOrPath(a, dot, where));
    value = fn(value, ...args);
  }
  return value;
}

/** Parse a function argument: a quoted string, number, boolean, or a path term. */
function literalOrPath(tok: string, dot: unknown, where: (m: string) => Error): unknown {
  const t = tok.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1);
  if (t === "true") return true;
  if (t === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  return resolvePath(t, dot, where);
}

/** Split `s` on `sep`, ignoring separators inside single/double quotes. */
function splitTopLevel(s: string, sep: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote = "";
  for (const ch of s) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === sep) {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

/** Truthiness: "", 0, false, null/undefined, empty array/object are falsey. */
function truthy(v: unknown): boolean {
  if (v === null || v === undefined || v === false || v === "" || v === 0) return false;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "object") return Object.keys(v as object).length > 0;
  return true;
}

/** Evaluate a node sequence against the current dot. */
function evalNodes(nodes: TplNode[], dot: unknown, funcs: Record<string, TemplateFunc>, where: (m: string) => Error): string {
  let out = "";
  for (const n of nodes) {
    switch (n.kind) {
      case "text":
        out += n.text;
        break;
      case "field":
        out += String(evalExpr(n.expr, dot, funcs, where));
        break;
      case "if":
        out += truthy(evalExpr(n.expr, dot, funcs, where))
          ? evalNodes(n.then, dot, funcs, where)
          : evalNodes(n.else, dot, funcs, where);
        break;
      case "range": {
        const v = evalExpr(n.expr, dot, funcs, where);
        if (Array.isArray(v)) {
          for (const item of v) out += evalNodes(n.body, item, funcs, where);
        } else if (v && typeof v === "object") {
          for (const item of Object.values(v as Record<string, unknown>)) out += evalNodes(n.body, item, funcs, where);
        }
        break;
      }
    }
  }
  return out;
}

/**
 * A registry of spells.
 *
 * `get` fetches a specific `(name, version)`. `latest` returns the
 * lexically-greatest version of a name — version strings are opaque labels, so
 * "latest" means greatest under string ordering (use zero-padded or
 * date-prefixed versions if you need a particular order). `list` returns every
 * spell, sorted by `(name, version)`. Lookups throw {@link NotFoundError} when a
 * spell or version is missing.
 */
export interface Book {
  /**
   * Fetch the spell registered under an exact `(name, version)` pair.
   * @throws NotFoundError if no such spell exists.
   */
  get(name: string, version: string): Spell;
  /**
   * Fetch the lexically-greatest version registered for `name`.
   * @throws NotFoundError if `name` has no registered versions.
   */
  latest(name: string): Spell;
  /** List every spell, sorted ascending by `(name, version)`. */
  list(): Spell[];
}

/** Byte-order string comparison; orders ASCII labels by code point. */
function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortSpells(spells: Spell[]): void {
  spells.sort((x, y) => cmp(x.name, y.name) || cmp(x.version, y.version));
}

function key(name: string, version: string): string {
  return `${name}\x00${version}`;
}

/**
 * Build an in-memory {@link Book} holding the given spells.
 *
 * @param spells - The spells to register. If two share a `(name, version)`, the
 * later one wins.
 * @returns A {@link Book} backed entirely by memory; it preserves each spell's
 * {@link Spell.metadata}.
 * @example
 * ```ts
 * const book = newBook(
 *   { name: "greet", version: "v1", template: "Hi {{name}}" },
 *   { name: "greet", version: "v2", template: "Hello {{name}}" },
 * );
 * book.latest("greet").version; // "v2"
 * ```
 */
export function newBook(...spells: Spell[]): Book {
  const byKey = new Map<string, Spell>();
  for (const s of spells) byKey.set(key(s.name, s.version), s);

  return {
    get(name, version) {
      const s = byKey.get(key(name, version));
      if (s === undefined) {
        throw new NotFoundError(`spellbook: spell not found: ${JSON.stringify(name)}@${JSON.stringify(version)}`);
      }
      return s;
    },
    latest(name) {
      const versions: string[] = [];
      for (const s of byKey.values()) {
        if (s.name === name) versions.push(s.version);
      }
      if (versions.length === 0) {
        throw new NotFoundError(`spellbook: spell not found: ${JSON.stringify(name)}`);
      }
      versions.sort(cmp);
      return this.get(name, versions[versions.length - 1]!);
    },
    list() {
      const out = [...byKey.values()];
      sortSpells(out);
      return out;
    },
  };
}

/** File extension for spell version files; the file content is the raw template. */
const SPELL_EXT = ".md";

/**
 * Rejects spell/version labels that could escape the store directory (path
 * separators, "..", NUL bytes, empty). The file store joins these into a path,
 * so they must be single, non-traversing segments.
 */
function safeName(s: string): void {
  if (s === "") {
    throw new Error("spellbook: name/version must not be empty");
  }
  if (s === "." || s === ".." || /[/\\\x00]/.test(s) || s.includes("..")) {
    throw new Error(
      `spellbook: invalid name/version ${JSON.stringify(s)} (no path separators, NUL, or '..')`,
    );
  }
}

function isNotExist(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "ENOENT";
}

/**
 * Returns a file-backed {@link Book} rooted at `dir`. The layout is
 *
 *     dir/<name>/<version>.md
 *
 * where each file's content is the raw prompt template. Names and versions are
 * the directory and file names. The file backend does not store or load
 * {@link Spell.metadata}.
 *
 * @param dir - Root directory of the spell store.
 * @returns A {@link Book} that reads spells lazily from disk on each call.
 * @throws Error if `dir` does not exist or is not a directory.
 * @example
 * ```ts
 * const book = openBook("./prompts"); // reads ./prompts/<name>/<version>.md
 * book.get("summarize", "v1");
 * ```
 */
export function openBook(dir: string): Book {
  let info;
  try {
    info = statSync(dir);
  } catch (err) {
    throw new Error(`spellbook: open ${dir}: ${(err as Error).message}`);
  }
  if (!info.isDirectory()) {
    throw new Error(`spellbook: ${dir} is not a directory`);
  }

  function versionsOf(name: string): string[] {
    safeName(name);
    let entries;
    try {
      entries = readdirSync(join(dir, name), { withFileTypes: true });
    } catch (err) {
      if (isNotExist(err)) return [];
      throw new Error(`spellbook: list ${JSON.stringify(name)}: ${(err as Error).message}`);
    }
    const versions: string[] = [];
    for (const e of entries) {
      if (e.isDirectory() || !e.name.endsWith(SPELL_EXT)) continue;
      versions.push(e.name.slice(0, -SPELL_EXT.length));
    }
    return versions;
  }

  const book: Book = {
    get(name, version) {
      safeName(name);
      safeName(version);
      const path = join(dir, name, version + SPELL_EXT);
      let data: string;
      try {
        data = readFileSync(path, "utf8");
      } catch (err) {
        if (isNotExist(err)) {
          throw new NotFoundError(
            `spellbook: spell not found: ${JSON.stringify(name)}@${JSON.stringify(version)}`,
          );
        }
        throw new Error(`spellbook: read ${JSON.stringify(name)}@${JSON.stringify(version)}: ${(err as Error).message}`);
      }
      return { name, version, template: data };
    },
    latest(name) {
      const versions = versionsOf(name);
      if (versions.length === 0) {
        throw new NotFoundError(`spellbook: spell not found: ${JSON.stringify(name)}`);
      }
      versions.sort(cmp);
      return book.get(name, versions[versions.length - 1]!);
    },
    list() {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch (err) {
        throw new Error(`spellbook: list ${dir}: ${(err as Error).message}`);
      }
      const out: Spell[] = [];
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        for (const v of versionsOf(e.name)) {
          out.push(book.get(e.name, v));
        }
      }
      sortSpells(out);
      return out;
    },
  };
  return book;
}

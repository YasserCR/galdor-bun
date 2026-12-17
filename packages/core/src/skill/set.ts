/**
 * A collection of skills, the scanner that builds one, and the tools that let
 * a model load skills on demand.
 */

import { type Dirent, readdirSync, statSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { join, posix, relative, resolve, sep } from "node:path";
import type { JSONValue } from "../schema/index.ts";
import { type AnyTool, InvalidInputError } from "../tool/index.ts";
import { FILE_NAME, load, nameProblem, type Skill } from "./skill.ts";

/** Name of the tool that returns a skill's instructions. */
export const ACTIVATE_TOOL_NAME = "activate_skill";
/** Name of the tool that returns a file bundled with a skill. */
export const READ_TOOL_NAME = "read_skill_file";

/** Caps what `read_skill_file` returns from one file, in bytes. */
export const MAX_READ_BYTES = 256 << 10;
/** Caps the file list `activate_skill` returns. */
const MAX_LISTED_RESOURCES = 200;

/** Scan limits, so a root pointed at a large tree stays cheap. */
const MAX_SCAN_DEPTH = 5;
const MAX_SCAN_DIRS = 2000;

/** Thrown for a skill name the set does not hold. */
export class SkillNotFoundError extends Error {
  override name = "SkillNotFoundError";
  /** The name that was asked for. */
  readonly skill: string;
  constructor(skill: string) {
    super(`skill: no such skill: ${JSON.stringify(skill)}`);
    this.skill = skill;
  }
}

/**
 * A collection of skills with unique names. Build one with {@link scan} or
 * {@link newSet}. A set does not change once built.
 */
export class SkillSet {
  readonly #skills: Skill[];
  readonly #byName: Map<string, Skill>;
  readonly #warnings: Error[];

  /**
   * Prefer {@link scan} or {@link newSet}, which check names.
   *
   * @param skills - Skills with unique names; a later duplicate is dropped.
   * @param warnings - Problems to report through {@link SkillSet.warnings}.
   */
  constructor(skills: Skill[] = [], warnings: Error[] = []) {
    this.#byName = new Map();
    for (const sk of skills) if (!this.#byName.has(sk.name)) this.#byName.set(sk.name, sk);
    this.#skills = [...this.#byName.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    this.#warnings = [...warnings];
  }

  /** The problems {@link scan} let through or skipped over. */
  warnings(): Error[] {
    return [...this.#warnings];
  }

  /** The number of skills. */
  get size(): number {
    return this.#skills.length;
  }

  /** The skills, sorted by name. */
  skills(): Skill[] {
    return [...this.#skills];
  }

  /**
   * @param name - The skill's name.
   * @returns The skill, or `undefined` when the set has none by that name.
   */
  get(name: string): Skill | undefined {
    return this.#byName.get(name);
  }

  /** The skill names, sorted. */
  names(): string[] {
    return this.#skills.map((s) => s.name);
  }

  /**
   * The skills' names and descriptions as an `<available_skills>` block, the
   * form recommended for putting a skill catalog in front of a model.
   *
   * @returns The block, or `""` for an empty set.
   */
  catalog(): string {
    if (this.size === 0) return "";
    let b = "<available_skills>\n";
    for (const sk of this.#skills) {
      b += `<skill>\n<name>${escapeHTML(sk.name)}</name>\n<description>${escapeHTML(sk.description)}</description>\n</skill>\n`;
    }
    return `${b}</available_skills>`;
  }

  /**
   * System-prompt text that tells the model which skills exist and how to load
   * them with the tools from {@link SkillSet.tools}.
   *
   * @returns The text, or `""` for an empty set, so it can be appended
   * unconditionally.
   */
  prompt(): string {
    if (this.size === 0) return "";
    return (
      "You have skills: packaged instructions for specific tasks. " +
      `When a task matches a skill's description, call the ${ACTIVATE_TOOL_NAME} tool with the skill's name before you start, then follow the instructions it returns. ` +
      `A skill may point to other files by paths relative to the skill's directory; read one with the ${READ_TOOL_NAME} tool only when the instructions call for it.\n\n` +
      this.catalog()
    );
  }

  /**
   * The tools that let a model load skills on demand:
   *
   *   - `activate_skill` returns a skill's instructions, wrapped in a
   *     `<skill_content>` element together with the list of other files the
   *     skill bundles.
   *   - `read_skill_file` returns one of those files, given the skill name and
   *     a path relative to the skill's directory. Paths cannot leave the
   *     skill's directory, symbolic links included.
   *
   * Neither tool runs anything: bundled scripts are listed and can be read,
   * not executed.
   *
   * @returns The two tools, or an empty array for an empty set.
   */
  tools(): AnyTool[] {
    if (this.size === 0) return [];
    return [activateTool(this), readTool(this)];
  }

  /**
   * The content `activate_skill` gives the model for the named skill.
   *
   * @throws {SkillNotFoundError} When the set has no such skill.
   */
  async activate(name: string): Promise<string> {
    const sk = this.#byName.get(name);
    if (!sk) throw new SkillNotFoundError(name);
    let b = `<skill_content name="${escapeHTML(sk.name)}">\n${sk.body.trim()}\n`;
    const { files, more } = resources(sk.dir);
    if (files.length > 0) {
      b += `\nOther files in this skill, by path relative to its directory. Read one with ${READ_TOOL_NAME} only when the instructions call for it.\n<skill_resources>\n`;
      for (const f of files) b += `<file>${escapeHTML(f)}</file>\n`;
      if (more) b += "<!-- more files not listed -->\n";
      b += "</skill_resources>\n";
    }
    return `${b}</skill_content>`;
  }

  /**
   * A file bundled with the named skill. The file must stay inside the skill's
   * directory (symbolic links included), be UTF-8 text and be at most
   * {@link MAX_READ_BYTES} long.
   *
   * @param name - The skill's name.
   * @param rel - A slash-separated path relative to the skill's directory.
   * @returns The file's text.
   * @throws {SkillNotFoundError} When the set has no such skill.
   * @throws Error when the path leaves the skill, does not exist, is not a
   * file, is too large or is not text.
   */
  async readFile(name: string, rel: string): Promise<string> {
    const sk = this.#byName.get(name);
    if (!sk) throw new SkillNotFoundError(name);
    const where = `in skill ${JSON.stringify(name)}`;
    let clean = posix.normalize(rel.trim().replaceAll("\\", "/"));
    if (clean.length > 1 && clean.endsWith("/")) clean = clean.slice(0, -1);
    if (rel === "" || clean === "." || posix.isAbsolute(clean) || !validPath(clean)) {
      throw new Error(`skill: ${JSON.stringify(rel)} is not a path inside skill ${JSON.stringify(name)}`);
    }
    const q = JSON.stringify(clean);
    let root: string;
    let real: string;
    try {
      root = await realpath(sk.dir);
      real = await realpath(join(root, ...clean.split("/")));
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === "ENOENT") throw new Error(`skill: ${q} does not exist ${where}`);
      throw new Error(`skill: cannot read ${q} ${where}`);
    }
    if (real !== root && !real.startsWith(root + sep)) throw new Error(`skill: cannot read ${q} ${where}`);
    const info = await stat(real);
    if (!info.isFile()) throw new Error(`skill: ${q} ${where} is not a file`);
    if (info.size > MAX_READ_BYTES) throw new Error(`skill: ${q} ${where} is ${info.size} bytes; the limit is ${MAX_READ_BYTES}`);
    const data = await readFile(real);
    if (data.length > MAX_READ_BYTES) throw new Error(`skill: ${q} ${where} is ${data.length} bytes; the limit is ${MAX_READ_BYTES}`);
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(data);
    } catch {
      throw new Error(`skill: ${q} ${where} is not a text file`);
    }
  }
}

/**
 * Build a set from loaded skills.
 *
 * @param skills - The skills; each must have a name.
 * @returns The set, sorted by name.
 * @throws Error when a skill has no name or two share a name.
 */
export function newSet(...skills: Skill[]): SkillSet {
  const seen = new Set<string>();
  for (const sk of skills) {
    if (sk == null) throw new Error("skill: nil skill");
    if (sk.name === "") throw new Error("skill: skill without a name");
    if (seen.has(sk.name)) throw new Error(`skill: two skills named ${JSON.stringify(sk.name)}`);
    seen.add(sk.name);
  }
  return new SkillSet(skills);
}

/**
 * Find skills under each root directory, in priority order: when two skills
 * share a name, the one found under the earlier root wins.
 *
 * A root that holds a SKILL.md is itself a skill. Otherwise `scan` looks for
 * skill directories below it, a few levels deep, skipping hidden directories
 * and `node_modules`, and does not descend into a skill. A root that does not
 * exist is skipped, so the usual locations (`.agents/skills` in a project,
 * `~/.agents/skills`) can be listed whether or not they are there.
 *
 * `scan` is lenient, the way agent clients are expected to be: a skill whose
 * name breaks the naming rules still loads, and a skill that cannot be parsed
 * is skipped. Each such case is recorded in {@link SkillSet.warnings}.
 *
 * @param roots - Directories to search, highest priority first.
 * @returns The set of skills found.
 * @throws Error only when a root exists but cannot be read, or is not a
 * directory.
 */
export function scan(...roots: string[]): SkillSet {
  const acc: ScanAcc = { byName: new Map(), warnings: [] };
  for (const root of roots) scanRoot(acc, root);
  return new SkillSet([...acc.byName.values()], acc.warnings);
}

interface ScanAcc {
  byName: Map<string, Skill>;
  warnings: Error[];
}

function addScanned(acc: ScanAcc, sk: Skill): void {
  const prev = acc.byName.get(sk.name);
  if (prev) {
    acc.warnings.push(new Error(`skill: ${sk.dir} is shadowed by ${prev.dir}, which has the same name ${JSON.stringify(sk.name)}`));
    return;
  }
  const p = nameProblem(sk);
  if (p !== "") acc.warnings.push(new Error(`skill: ${sk.dir} loaded anyway: ${p}`));
  acc.byName.set(sk.name, sk);
}

function scanRoot(acc: ScanAcc, root: string): void {
  const abs = resolve(root);
  let info: ReturnType<typeof statSync>;
  try {
    info = statSync(abs);
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return;
    throw new Error(`skill: ${(e as Error).message}`, { cause: e });
  }
  if (!info?.isDirectory()) throw new Error(`skill: ${abs} is not a directory`);

  let dirs = 0;
  let stopped = false;
  const walk = (path: string, depth: number): void => {
    if (stopped) return;
    if (++dirs > MAX_SCAN_DIRS) {
      acc.warnings.push(new Error(`skill: stopped scanning ${abs} after ${MAX_SCAN_DIRS} directories`));
      stopped = true;
      return;
    }
    if (hasSkillFile(path)) {
      try {
        addScanned(acc, load(path));
      } catch (e) {
        acc.warnings.push(new Error(`skill: skipping ${path}: ${(e as Error).message}`, { cause: e }));
      }
      return;
    }
    let entries: Dirent[];
    try {
      entries = readdirSync(path, { withFileTypes: true });
    } catch (e) {
      if (path === abs) throw new Error(`skill: ${(e as Error).message}`, { cause: e });
      acc.warnings.push(new Error(`skill: skipping ${path}: ${(e as Error).message}`, { cause: e }));
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const d of entries) {
      if (stopped) return;
      if (!d.isDirectory()) continue;
      if (d.name.startsWith(".") || d.name === "node_modules") continue;
      if (depth + 1 > MAX_SCAN_DEPTH) continue;
      walk(join(path, d.name), depth + 1);
    }
  };
  walk(abs, 0);
}

function hasSkillFile(dir: string): boolean {
  for (const name of [FILE_NAME, FILE_NAME.toLowerCase()]) {
    try {
      if (statSync(join(dir, name)).isFile()) return true;
    } catch {
      // not there
    }
  }
  return false;
}

/**
 * List the files in a skill directory other than SKILL.md, skipping hidden
 * entries, `node_modules` and symbolic links. Best effort: unreadable entries
 * are left out.
 */
function resources(dir: string): { files: string[]; more: boolean } {
  const files: string[] = [];
  let more = false;
  const walk = (path: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(path, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const d of entries) {
      if (more) return;
      if (d.name.startsWith(".") || d.name === "node_modules") continue;
      const p = join(path, d.name);
      if (d.isDirectory()) {
        walk(p);
        continue;
      }
      if (!d.isFile()) continue;
      const rel = relative(dir, p).split(sep).join("/");
      if (rel === FILE_NAME || rel === FILE_NAME.toLowerCase()) continue;
      if (files.length === MAX_LISTED_RESOURCES) {
        more = true;
        return;
      }
      files.push(rel);
    }
  };
  walk(dir);
  files.sort();
  return { files, more };
}

/** Whether `p` is an unrooted, slash-separated path with no `.`, `..` or empty elements. */
function validPath(p: string): boolean {
  return p.split("/").every((e) => e !== "" && e !== "." && e !== "..");
}

function escapeHTML(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("'", "&#39;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&#34;");
}

function nameSchema(s: SkillSet): JSONValue {
  return { type: "string", description: "The skill's name.", enum: s.names() };
}

function stringField(input: JSONValue, key: string): string {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new InvalidInputError("expected an object");
  }
  const v = input[key];
  if (v === undefined) return "";
  if (typeof v !== "string") throw new InvalidInputError(`${key} must be a string`);
  return v;
}

function activateTool(s: SkillSet): AnyTool {
  return {
    name: () => ACTIVATE_TOOL_NAME,
    description: () => "Load a skill's instructions. Call it when a task matches one of the available skills, before starting the task.",
    schema: () => ({
      type: "object",
      properties: { name: nameSchema(s) },
      required: ["name"],
      additionalProperties: false,
    }),
    executeJSON: async (input) => s.activate(stringField(input, "name")),
  };
}

function readTool(s: SkillSet): AnyTool {
  return {
    name: () => READ_TOOL_NAME,
    description: () =>
      "Read a file bundled with a skill, such as a reference document or a template, by its path relative to the skill's directory.",
    schema: () => ({
      type: "object",
      properties: {
        name: nameSchema(s),
        path: {
          type: "string",
          description: "Path relative to the skill's directory, for example references/REFERENCE.md.",
        },
      },
      required: ["name", "path"],
      additionalProperties: false,
    }),
    executeJSON: async (input) => s.readFile(stringField(input, "name"), stringField(input, "path")),
  };
}

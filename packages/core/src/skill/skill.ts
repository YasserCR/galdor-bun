/**
 * Loading and validating a single skill directory.
 */

import { closeSync, openSync, readSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { type FrontValue, parseFrontmatter, splitFrontmatter } from "./frontmatter.ts";

/** The file that makes a directory a skill. */
export const FILE_NAME = "SKILL.md";

/** Longest skill name the Agent Skills specification allows. */
export const MAX_NAME_LEN = 64;
/** Longest description the Agent Skills specification allows. */
export const MAX_DESCRIPTION_LEN = 1024;
/** Longest compatibility note the Agent Skills specification allows. */
export const MAX_COMPATIBILITY_LEN = 500;

/** Caps how much of a SKILL.md is read. */
const MAX_SKILL_FILE = 1 << 20;

/**
 * One loaded skill: a directory holding a SKILL.md file and any scripts,
 * references or assets it bundles.
 */
export interface Skill {
  /** Identifies the skill. It should match the directory name. */
  name: string;
  /**
   * What the skill does and when to use it. Agents see it before they decide
   * to load the skill.
   */
  description: string;
  /** The skill's license or a bundled license file. Empty when absent. */
  license: string;
  /** Environment requirements, such as packages or network access. Empty when absent. */
  compatibility: string;
  /** The frontmatter's free-form string properties. */
  metadata: Record<string, string>;
  /**
   * The tools the skill declares as pre-approved, from the space-separated
   * `allowed-tools` field. Advisory: nothing in this module grants or enforces
   * it.
   */
  allowedTools: string[];
  /**
   * Top-level frontmatter fields the specification does not define, as
   * written. {@link validate} reports them.
   */
  extra: Record<string, string>;
  /** The Markdown after the frontmatter: the instructions an agent reads on activation. */
  body: string;
  /** The skill's directory, as an absolute path (empty when parsed without one). */
  dir: string;
}

/**
 * The absolute path of a skill's SKILL.md file.
 *
 * @param s - The skill.
 */
export function skillPath(s: Skill): string {
  return join(s.dir, FILE_NAME);
}

const decoder = new TextDecoder("utf-8", { fatal: true });

function decode(doc: string | Uint8Array): string {
  if (typeof doc === "string") return doc;
  try {
    return decoder.decode(doc);
  } catch {
    throw new Error("SKILL.md is not valid UTF-8");
  }
}

/**
 * Parse a SKILL.md document. It checks only what it needs to build a
 * {@link Skill}: frontmatter that parses and a non-empty description. Use
 * {@link validate} for the full rule set.
 *
 * @param doc - The document, as text or bytes.
 * @param dir - Recorded as the skill's directory; may be empty.
 * @returns The parsed skill.
 * @throws Error when the frontmatter does not parse or the description is
 * missing.
 */
export function parse(doc: string | Uint8Array, dir = ""): Skill {
  const { front, body } = splitFrontmatter(decode(doc));
  const fields = parseFrontmatter(front);
  const s: Skill = {
    name: "",
    description: "",
    license: "",
    compatibility: "",
    metadata: {},
    allowedTools: [],
    extra: {},
    body,
    dir,
  };
  for (const [key, v] of fields) {
    switch (key) {
      case "name":
      case "description":
      case "license":
      case "compatibility":
        if (v.kind !== "scalar") throw new Error(`field ${JSON.stringify(key)} must be a string`);
        s[key] = v.scalar.trim();
        break;
      case "metadata":
        if (v.kind === "map") s.metadata = Object.fromEntries(v.map);
        else if (!(v.kind === "scalar" && v.scalar === "")) throw new Error('field "metadata" must be a mapping of strings');
        break;
      case "allowed-tools":
        if (v.kind === "scalar") s.allowedTools = fields_(v.scalar);
        else if (v.kind === "seq") s.allowedTools = v.seq.map((t) => t.trim()).filter((t) => t !== "");
        else throw new Error('field "allowed-tools" must be a string');
        break;
      default:
        s.extra[key] = extraText(v);
    }
  }
  if (s.description === "") throw new Error("missing required field in frontmatter: description");
  return s;
}

function fields_(s: string): string[] {
  return s.split(/\s+/).filter((t) => t !== "");
}

function extraText(v: FrontValue): string {
  switch (v.kind) {
    case "scalar":
      return v.scalar;
    case "seq":
      return v.seq.join(" ");
    case "map":
      return [...v.map].map(([k, val]) => `${k}: ${val}`).join(", ");
  }
}

/**
 * Read the skill in `dir`. Like {@link parse} it is lenient: a name that breaks
 * the naming rules or does not match the directory still loads, and a missing
 * name falls back to the directory name. {@link validate} reports what `load`
 * lets through.
 *
 * @param dir - The skill directory.
 * @returns The loaded skill, with `dir` made absolute.
 * @throws Error when SKILL.md is missing, too large, or does not parse.
 */
export function load(dir: string): Skill {
  const abs = resolve(dir);
  const doc = readSkillFile(abs);
  let s: Skill;
  try {
    s = parse(doc, abs);
  } catch (e) {
    throw new Error(`skill ${abs}: ${(e as Error).message}`, { cause: e });
  }
  if (s.name === "") s.name = basename(abs);
  return s;
}

function isMissing(e: unknown): boolean {
  return (e as NodeJS.ErrnoException)?.code === "ENOENT";
}

/** Read `dir/SKILL.md`, accepting a lowercase `skill.md` too. */
function readSkillFile(dir: string): Uint8Array {
  let fd: number;
  try {
    fd = openSync(join(dir, FILE_NAME), "r");
  } catch (e) {
    if (!isMissing(e)) throw e;
    try {
      fd = openSync(join(dir, FILE_NAME.toLowerCase()), "r");
    } catch (e2) {
      if (isMissing(e2)) throw new Error(`skill ${dir}: missing required file: ${FILE_NAME}`);
      throw e2;
    }
  }
  try {
    const buf = new Uint8Array(MAX_SKILL_FILE + 1);
    let n = 0;
    while (n < buf.length) {
      const r = readSync(fd, buf, n, buf.length - n, null);
      if (r === 0) break;
      n += r;
    }
    if (n > MAX_SKILL_FILE) throw new Error(`skill ${dir}: ${FILE_NAME} is larger than ${MAX_SKILL_FILE} bytes`);
    return buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

const KNOWN_FIELDS = new Set(["name", "description", "license", "compatibility", "metadata", "allowed-tools"]);

/** Length in Unicode code points, as the specification counts characters. */
function runeCount(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

/**
 * Check the skill in `dir` against the Agent Skills specification.
 *
 * @param dir - The skill directory.
 * @returns Every problem found, or an empty array when the skill is valid.
 */
export function validate(dir: string): Error[] {
  let abs: string;
  let fields: Map<string, FrontValue>;
  try {
    const info = statSync(dir);
    if (!info.isDirectory()) return [new Error(`not a directory: ${dir}`)];
    abs = resolve(dir);
    fields = parseFrontmatter(splitFrontmatter(decode(readSkillFile(abs))).front);
  } catch (e) {
    return [e instanceof Error ? e : new Error(String(e))];
  }
  const errs: Error[] = [];
  const unknown = [...fields.keys()].filter((k) => !KNOWN_FIELDS.has(k));
  if (unknown.length > 0) errs.push(new Error(`unexpected fields in frontmatter: ${unknown.join(", ")}`));
  for (const k of ["name", "description"]) {
    if (!fields.has(k)) errs.push(new Error(`missing required field in frontmatter: ${k}`));
  }
  const name = fields.get("name");
  if (name) {
    if (name.kind !== "scalar" || name.scalar.trim() === "") errs.push(new Error('field "name" must be a non-empty string'));
    else errs.push(...checkName(name.scalar.trim(), basename(abs)));
  }
  const desc = fields.get("description");
  if (desc) {
    const d = desc.kind === "scalar" ? desc.scalar.trim() : "";
    if (d === "") errs.push(new Error('field "description" must be a non-empty string'));
    else if (runeCount(d) > MAX_DESCRIPTION_LEN) {
      errs.push(new Error(`description is ${runeCount(d)} characters; the limit is ${MAX_DESCRIPTION_LEN}`));
    }
  }
  const compat = fields.get("compatibility");
  if (compat) {
    const c = compat.kind === "scalar" ? compat.scalar.trim() : "";
    if (c === "") errs.push(new Error('field "compatibility" must be a non-empty string'));
    else if (runeCount(c) > MAX_COMPATIBILITY_LEN) {
      errs.push(new Error(`compatibility is ${runeCount(c)} characters; the limit is ${MAX_COMPATIBILITY_LEN}`));
    }
  }
  const license = fields.get("license");
  if (license && license.kind !== "scalar") errs.push(new Error('field "license" must be a string'));
  const metadata = fields.get("metadata");
  if (metadata && metadata.kind !== "map" && !(metadata.kind === "scalar" && metadata.scalar === "")) {
    errs.push(new Error('field "metadata" must be a mapping of strings'));
  }
  const allowed = fields.get("allowed-tools");
  if (allowed && allowed.kind !== "scalar") errs.push(new Error('field "allowed-tools" must be a space-separated string'));
  return errs;
}

/** Apply the specification's naming rules. */
function checkName(name: string, dirName: string): Error[] {
  const errs: Error[] = [];
  const q = JSON.stringify(name);
  const n = runeCount(name);
  if (n > MAX_NAME_LEN) errs.push(new Error(`name ${q} is ${n} characters; the limit is ${MAX_NAME_LEN}`));
  if (name.toLowerCase() !== name) errs.push(new Error(`name ${q} must be lowercase`));
  if (name.startsWith("-") || name.endsWith("-")) errs.push(new Error(`name ${q} must not start or end with a hyphen`));
  if (name.includes("--")) errs.push(new Error(`name ${q} must not contain consecutive hyphens`));
  if (!/^[\p{L}\p{Nd}-]*$/u.test(name)) errs.push(new Error(`name ${q} may contain only letters, digits and hyphens`));
  if (name !== dirName) errs.push(new Error(`directory name ${JSON.stringify(dirName)} must match skill name ${q}`));
  return errs;
}

/**
 * Why a loaded skill's name would fail {@link validate}, or `""` when it would
 * pass.
 */
export function nameProblem(s: Skill): string {
  return checkName(s.name, basename(s.dir))[0]?.message ?? "";
}

/**
 * core/skill — loads Agent Skills and offers them to a model.
 *
 * A skill is a directory with a SKILL.md file: YAML frontmatter naming the
 * skill and saying when to use it, followed by Markdown instructions. The
 * directory may also bundle reference documents, templates and scripts. The
 * format is the open Agent Skills specification (agentskills.io).
 *
 * Skills reach the model in stages, so a large library costs little context
 * until it is used:
 *
 *   - {@link SkillSet.prompt} goes in the system prompt. It lists each skill's
 *     name and description.
 *   - {@link SkillSet.tools} gives the model `activate_skill`, which returns a
 *     skill's instructions, and `read_skill_file`, which returns one of the
 *     skill's other files.
 *
 * Skills are instructions the model will follow, so load them only from
 * directories you trust. Nothing in this module runs a skill's scripts; to let
 * a model run them, give it your own sandboxed tool. The `allowed-tools` field
 * is parsed into {@link Skill.allowedTools} and is not enforced.
 *
 * @example
 * ```ts
 * import { homedir } from "node:os";
 * import { join } from "node:path";
 * import { scan } from "@galdor/core/skill";
 * import { Registry } from "@galdor/core/tool";
 * import { run } from "@galdor/core/agent";
 *
 * const skills = scan(".agents/skills", join(homedir(), ".agents/skills"));
 * for (const w of skills.warnings()) console.warn(w.message);
 * const tools = new Registry(...myTools, ...skills.tools());
 * const answer = await run({ provider, model, tools }, question, {
 *   system: [systemPrompt, skills.prompt()],
 * });
 * ```
 */

export {
  ACTIVATE_TOOL_NAME,
  MAX_READ_BYTES,
  newSet,
  READ_TOOL_NAME,
  SkillNotFoundError,
  SkillSet,
  scan,
} from "./set.ts";
export {
  FILE_NAME,
  load,
  MAX_COMPATIBILITY_LEN,
  MAX_DESCRIPTION_LEN,
  MAX_NAME_LEN,
  parse,
  type Skill,
  skillPath,
  validate,
} from "./skill.ts";

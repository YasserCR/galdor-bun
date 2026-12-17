# Skill

`@galdor/core/skill` loads [Agent Skills](https://agentskills.io) and offers them to a model. A skill is a directory with a `SKILL.md` file: YAML frontmatter that names the skill and says when to use it, then Markdown instructions. The directory can also hold reference documents, templates and scripts.

Skills reach the model in stages, so a large library costs little context until a skill is used. The system prompt lists each skill's name and description. When a task matches, the model calls `activate_skill` to read the instructions, and `read_skill_file` to read any other file the instructions point to.

## The shape

```ts
interface Skill {
  name: string;
  description: string;
  license: string;
  compatibility: string;
  metadata: Record<string, string>;
  allowedTools: string[];          // parsed, not enforced
  extra: Record<string, string>;   // frontmatter fields the specification does not define
  body: string;                    // the Markdown instructions
  dir: string;                     // absolute path of the skill directory
}

function parse(doc: string | Uint8Array, dir?: string): Skill;
function load(dir: string): Skill;
function validate(dir: string): Error[];

function scan(...roots: string[]): SkillSet;
function newSet(...skills: Skill[]): SkillSet;

class SkillSet {
  prompt(): string;                    // system-prompt text: instructions plus the catalog
  catalog(): string;                   // the <available_skills> block alone
  tools(): AnyTool[];                  // activate_skill and read_skill_file
  activate(name: string): Promise<string>;
  readFile(name: string, rel: string): Promise<string>;
  warnings(): Error[];
  skills(): Skill[];
  names(): string[];
  get(name: string): Skill | undefined;
  readonly size: number;
}

const ACTIVATE_TOOL_NAME = "activate_skill";
const READ_TOOL_NAME = "read_skill_file";
```

`scan`, `load`, `validate` and `parse` are synchronous; the two methods the tools call, `activate` and `readFile`, return promises.

A skill directory looks like this:

```
pdf-processing/
├── SKILL.md
├── scripts/extract.sh
└── references/REFERENCE.md
```

```markdown
---
name: pdf-processing
description: Extract text and tables from PDF files. Use when the user mentions PDFs.
metadata:
  author: example-org
---

# PDF processing

Run scripts/extract.sh. If tables come out wrong, read references/REFERENCE.md.
```

## Things you do with it

### 1. Give an agent your skills

```ts
import { homedir } from "node:os";
import { join } from "node:path";
import { run } from "@galdor/core/agent";
import { scan } from "@galdor/core/skill";
import { Registry } from "@galdor/core/tool";

const skills = scan(".agents/skills", join(homedir(), ".agents/skills"));
for (const w of skills.warnings()) console.warn(w.message);

const tools = new Registry(...myTools, ...skills.tools());
const answer = await run({ provider, model, tools }, question, {
  system: ["You are a helpful assistant.", skills.prompt()],
});
```

`scan` takes roots in priority order. When two skills share a name, the one under the earlier root wins, and the other is reported in `warnings()`. A root that does not exist is skipped, so you can always list the usual locations. A root that holds a `SKILL.md` is itself one skill. Otherwise `scan` looks for skill directories below it, a few levels deep, skipping hidden directories and `node_modules`.

`prompt()` returns `""` and `tools()` returns `[]` for an empty set, so the code above works when no skills are installed (`seedState` and `run` skip empty system prompts).

### 2. Check a skill before you publish it

`validate` applies every rule of the specification and returns all the problems it finds:

```ts
import { validate } from "@galdor/core/skill";

for (const err of validate("skills/pdf-processing")) console.log(err.message);
```

It checks that the name is lowercase letters, digits and single hyphens, at most 64 characters, and matches the directory. It also checks that the description is at most 1,024 characters and that no undefined fields are present. An empty array means the skill is valid.

### 3. Keep skill instructions through compaction

When the conversation is compacted, keep what `activate_skill` returned, so the model does not lose instructions it is following:

```ts
import { summarize } from "@galdor/core/compact";
import { ACTIVATE_TOOL_NAME } from "@galdor/core/skill";

const compactor = summarize({
  provider,
  model: "claude-haiku-5-5",
  threshold: 150_000,
  keepTools: [ACTIVATE_TOOL_NAME],
});
```

## Gotchas

- **Loading is lenient, `validate` is strict.** `scan` and `load` accept a skill whose name breaks the naming rules or does not match its directory, and record a warning. A skill with no description, or with frontmatter that does not parse, is skipped by `scan` (and makes `load` throw). A missing name falls back to the directory name.
- **`scan` throws only for a root it cannot use.** A root that exists but is a file, or that cannot be read, throws; problems below a root become warnings.
- **Skills are instructions the model follows.** Load them only from directories you trust, and do not scan a repository you have not reviewed.
- **Scripts do not run.** `activate_skill` lists a skill's scripts and `read_skill_file` can return their source, but nothing executes them. To let a model run them, give it your own sandboxed tool.
- **`allowed-tools` is not enforced.** It is parsed into `allowedTools` for your own policy code.
- **`read_skill_file` stays inside the skill.** It refuses absolute paths, paths that climb out with `..`, and symbolic links that lead outside the skill directory. It returns UTF-8 text only, up to 256 KiB.
- **An unknown skill name throws `SkillNotFoundError`.** Inside an agent the tool error reaches the model as a tool result, so it can correct the name.
- **The frontmatter parser covers what skills use.** It reads plain, quoted and block scalars, flat mappings and lists. It does not support anchors, aliases, tags or nested collections, and reports them as errors.

## See also

- [Agent](agent.md) — the loop the tools plug into.
- [Compact](compact.md) — keeping skill content when the conversation is shortened.
- [Tool](tool.md) — registries and tool execution.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { executeCalls, Registry } from "../tool/index.ts";
import { ACTIVATE_TOOL_NAME, newSet, parse, READ_TOOL_NAME, SkillNotFoundError, SkillSet, scan, validate } from "./index.ts";

const temps: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "galdor-skill-"));
  temps.push(d);
  return d;
}
afterAll(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

function write(path: string, content: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

const pdfSkill = `---
name: pdf-processing
description: >
  Extract text and tables from PDF files.
  Use when the user mentions PDFs.
license: Apache-2.0
compatibility: "Requires pdftotext"
metadata:
  author: example-org
  version: "1.0"
allowed-tools: Bash(pdftotext:*) Read
---

# PDF processing

Run scripts/extract.sh, then read references/REFERENCE.md if tables fail.
`;

describe("parse", () => {
  test("reads every field", () => {
    const s = parse(pdfSkill, "/x/pdf-processing");
    expect(s.name).toBe("pdf-processing");
    expect(s.license).toBe("Apache-2.0");
    expect(s.compatibility).toBe("Requires pdftotext");
    expect(s.description).toBe("Extract text and tables from PDF files. Use when the user mentions PDFs.");
    expect(s.metadata).toEqual({ author: "example-org", version: "1.0" });
    expect(s.allowedTools).toEqual(["Bash(pdftotext:*)", "Read"]);
    expect(s.body.startsWith("# PDF processing")).toBe(true);
  });

  const forms: [string, string, string][] = [
    ["plain with colon", "description: Use when: the user asks", "Use when: the user asks"],
    ["plain comment", "description: Does things # not this", "Does things"],
    ["plain continuation", "description: first line\n  second line", "first line second line"],
    ["double quoted escapes", 'description: "a \\"quoted\\" \\u00e9 \\n b"', 'a "quoted" é \n b'],
    ["single quoted", "description: 'it''s here'", "it's here"],
    ["quoted over lines", 'description: "one\n  two"', "one two"],
    ["literal block", "description: |\n  line one\n  line two\n", "line one\nline two"],
    ["folded paragraphs", "description: >\n  one\n  two\n\n  three\n", "one two\nthree"],
    ["strip chomp", "description: |-\n  x\n", "x"],
    ["crlf", "description: windows\r\nlicense: MIT", "windows"],
    ["comment lines", "# a comment\ndescription: ok\n# another", "ok"],
  ];
  for (const [name, front, want] of forms) {
    test(`YAML form: ${name}`, () => {
      const s = parse(`---\nname: n\n${front}\n---\nbody`);
      expect(s.description).toBe(want);
    });
  }

  test("collections and extra fields", () => {
    const s = parse(
      "---\nname: n\ndescription: d\nallowed-tools:\n  - Read\n  - Bash(git:*)\nmetadata: {team: core, tier: 'gold'}\nx-owner: me\n---\n",
    );
    expect(s.allowedTools).toEqual(["Read", "Bash(git:*)"]);
    expect(s.metadata).toEqual({ team: "core", tier: "gold" });
    expect(s.extra["x-owner"]).toBe("me");
  });

  test("accepts bytes and rejects invalid UTF-8", () => {
    expect(parse(new TextEncoder().encode("---\nname: n\ndescription: d\n---\n")).name).toBe("n");
    expect(() => parse(new Uint8Array([0x2d, 0x2d, 0x2d, 0x0a, 0xff, 0xfe]))).toThrow(/UTF-8/);
  });

  const errors: Record<string, string> = {
    "no frontmatter": "# just markdown",
    unclosed: "---\nname: n\ndescription: d\n",
    "no description": "---\nname: n\n---\n",
    "duplicate key": "---\nname: n\nname: m\ndescription: d\n---\n",
    "bad indentation": "---\nname: n\n  description: d\n---\n",
    unterminated: '---\nname: n\ndescription: "open\n---\n',
    "nested map": "---\nname: n\ndescription: d\nmetadata:\n  a:\n    b: c\n---\n",
    anchor: "---\nname: n\ndescription: &a d\n---\n",
    "description list": "---\nname: n\ndescription:\n  - a\n---\n",
    "not a mapping": "---\njust text\n---\n",
  };
  for (const [name, doc] of Object.entries(errors)) {
    test(`rejects: ${name}`, () => {
      expect(() => parse(doc)).toThrow();
    });
  }

  // Checked through extra, which keeps the value exactly as parsed (parse
  // trims the spec fields). YAML 1.2 spec 7.3: a backslash at the end of a
  // line in double quotes escapes the line break, and flow folding drops
  // white space before a line break.
  const quotedForms: [string, string, string][] = [
    ["double-quoted escaped line break", '"abc\\\n  def"', "abcdef"],
    ["escaped line break keeps white space before it", '"abc \\\n  def"', "abc def"],
    ["escaped backslash before a line break", '"abc\\\\\n  def"', "abc\\ def"],
    ["empty line after an escaped line break", '"abc\\\n\n  def"', "abc\ndef"],
    ["escaped space at the end of a line", '"sp\\ \n  next"', "sp  next"],
    ["escaped tab at the end of a line", '"c\\\t\n d"', "c\t d"],
    ["double-quoted trailing white space folds", '"abc   \n  def"', "abc def"],
    ["single-quoted trailing white space folds", "'abc   \n  def'", "abc def"],
    ["two blank lines fold to two newlines", '"abc\n\n\n  def"', "abc\n\ndef"],
    ["trailing white space on the last line is kept", "'it''s\n\n  ok  '", "it's\nok  "],
  ];
  for (const [name, value, want] of quotedForms) {
    test(`quoted value: ${name}`, () => {
      const s = parse(`---\ndescription: d\nx-value: ${value}\nlicense: MIT\n---\nbody`);
      expect(s.extra["x-value"]).toBe(want);
      expect(s.license).toBe("MIT");
    });
  }

  // Line 1 is the opening "---".
  const errorLines: [string, string, number][] = [
    ["tag on the key line", "---\ndescription: !str d\n---\n", 2],
    ["unclosed flow mapping", "---\ndescription: d\nmetadata: {a: b\n---\n", 3],
    ["unclosed flow sequence", "---\ndescription: d\nallowed-tools: [a, b\n---\n", 3],
    ["flow mapping duplicate key", "---\ndescription: d\nmetadata: {a: 1, a: 2}\n---\n", 3],
    ["invalid block header", "---\ndescription: |x\n  text\n---\n", 2],
    ["block line under-indented", "---\ndescription: |\n    a\n  b\n---\n", 4],
    ["text after quoted value", '---\nname: "n" extra\ndescription: d\n---\n', 2],
    ["text after a multi-line quoted value", '---\nname: "n\n  m" extra\ndescription: d\n---\n', 3],
    ["unknown escape", '---\ndescription: "\\q"\n---\n', 2],
    ["unterminated quoted value", '---\ndescription: "open\nlicense: MIT\n---\n', 2],
    ["unterminated quoted mapping value", "---\ndescription: d\nmetadata:\n  a: 'open\n---\n", 4],
    ["unexpected top-level indentation", '---\nname: "n"\n  description: d\n---\n', 3],
    ["sequence item expected", "---\ndescription: d\nallowed-tools:\n  - a\n  b: c\n---\n", 5],
    ["nested sequence item", "---\ndescription: d\nallowed-tools:\n  - [a, b]\n---\n", 4],
    ["nested mapping value", "---\ndescription: d\nmetadata:\n  a: [x]\n---\n", 4],
    ["duplicate nested key", "---\ndescription: d\nmetadata:\n  a: b\n  a: c\n---\n", 5],
    ["after blank and comment lines", "---\n\n# c\ndescription: !str d\n---\n", 4],
  ];
  for (const [name, doc, line] of errorLines) {
    test(`error line: ${name}`, () => {
      expect(() => parse(doc)).toThrow(`(line ${line}):`);
    });
  }
});

describe("validate", () => {
  test("applies the specification's rules", () => {
    const root = tempDir();
    const good = join(root, "pdf-processing");
    write(join(good, "SKILL.md"), pdfSkill);
    expect(validate(good)).toEqual([]);

    const bad = join(root, "other");
    write(join(bad, "SKILL.md"), `---\nname: Bad--Name-\ndescription: ${"x".repeat(1025)}\nversion: 2\n---\n`);
    const joined = validate(bad)
      .map((e) => e.message)
      .join("\n");
    for (const want of [
      "unexpected fields in frontmatter: version",
      "must be lowercase",
      "start or end with a hyphen",
      "consecutive hyphens",
      "must match skill name",
      "the limit is 1024",
    ]) {
      expect(joined).toContain(want);
    }

    const empty = join(root, "empty");
    mkdirSync(empty, { recursive: true });
    const errs = validate(empty);
    expect(errs).toHaveLength(1);
    expect(errs[0]?.message).toContain("missing required file");
  });
});

describe("scan", () => {
  test("finds skills under several roots in priority order", () => {
    const project = tempDir();
    const user = tempDir();
    write(join(project, "pdf-processing", "SKILL.md"), pdfSkill);
    write(join(project, "pdf-processing", "scripts", "extract.sh"), "#!/bin/sh\necho hi\n");
    write(join(project, "pdf-processing", "references", "REFERENCE.md"), "# Reference\n");
    write(join(project, "group", "deep", "SKILL.md"), "---\nname: deep\ndescription: nested one level\n---\nDeep.\n");
    write(join(project, "mismatch", "SKILL.md"), "---\nname: other-name\ndescription: loads anyway\n---\n");
    write(join(project, "noname", "SKILL.md"), "---\ndescription: named after its folder\n---\n");
    write(join(project, "broken", "SKILL.md"), "---\nname: broken\n---\n");
    write(join(project, ".hidden", "SKILL.md"), "---\nname: hidden\ndescription: skipped\n---\n");
    write(join(project, "node_modules", "x", "SKILL.md"), "---\nname: x\ndescription: skipped\n---\n");
    // The user-level copy is shadowed by the project's.
    write(join(user, "pdf-processing", "SKILL.md"), "---\nname: pdf-processing\ndescription: user copy\n---\n");
    write(join(user, "notes", "SKILL.md"), "---\nname: notes\ndescription: Take notes.\n---\n");

    const set = scan(project, join(project, "does-not-exist"), user);
    expect(set.names().join(",")).toBe("deep,noname,notes,other-name,pdf-processing");
    expect(set.get("pdf-processing")?.description.startsWith("Extract text")).toBe(true);
    const w = set
      .warnings()
      .map((e) => e.message)
      .join("\n");
    for (const want of ["shadowed", "loaded anyway", "skipping"]) expect(w).toContain(want);

    // A root that is itself a skill.
    expect(scan(join(user, "notes")).size).toBe(1);
  });

  test("a root that is a file is an error", () => {
    const root = tempDir();
    write(join(root, "file.txt"), "x");
    expect(() => scan(join(root, "file.txt"))).toThrow(/not a directory/);
  });
});

describe("prompt and catalog", () => {
  test("an empty set adds nothing", () => {
    const empty = new SkillSet();
    expect(empty.prompt()).toBe("");
    expect(empty.tools()).toEqual([]);
    expect(empty.size).toBe(0);
  });

  test("lists escaped names and descriptions", () => {
    const s1 = parse('---\nname: a\ndescription: Use <b> & "c"\n---\n', "/a");
    const p = newSet(s1).prompt();
    expect(p).toContain("<name>a</name>");
    expect(p).toContain("Use &lt;b&gt; &amp; &#34;c&#34;");
    expect(p).toContain(ACTIVATE_TOOL_NAME);
    expect(() => newSet(s1, s1)).toThrow(/two skills/);
  });
});

describe("tools", () => {
  test("activate_skill and read_skill_file stay inside the skill", async () => {
    const root = tempDir();
    const dir = join(root, "pdf-processing");
    write(join(dir, "SKILL.md"), pdfSkill);
    write(join(dir, "scripts", "extract.sh"), "#!/bin/sh\n");
    write(join(dir, "references", "REFERENCE.md"), "# Tables\nUse -layout.\n");
    write(join(dir, "assets", "logo.bin"), new Uint8Array([0xff, 0xfe, 0x00]));
    write(join(dir, ".git", "config"), "secret");
    write(join(root, "outside.txt"), "outside");
    const symlinks = process.platform !== "win32";
    if (symlinks) symlinkSync(join(root, "outside.txt"), join(dir, "link.txt"));

    const set = scan(root);
    const reg = new Registry(...set.tools());
    const defs = reg.toolDefs();
    expect(defs).toHaveLength(2);
    expect(JSON.stringify(defs)).toContain('"enum":["pdf-processing"]');

    const call = async (name: string, args: Record<string, unknown>): Promise<string> => {
      const [res] = await executeCalls(reg, [{ id: "1", name, arguments: args as never }]);
      if (res?.error !== undefined) throw res.error;
      expect(typeof res?.output).toBe("string");
      return res?.output as string;
    };

    const out = await call(ACTIVATE_TOOL_NAME, { name: "pdf-processing" });
    for (const want of [
      '<skill_content name="pdf-processing">',
      "# PDF processing",
      "<file>references/REFERENCE.md</file>",
      "<file>scripts/extract.sh</file>",
      "</skill_content>",
    ]) {
      expect(out).toContain(want);
    }
    expect(out).not.toContain(".git");
    expect(out).not.toContain("<file>SKILL.md</file>");
    expect(out).not.toContain("link.txt");
    await expect(call(ACTIVATE_TOOL_NAME, { name: "nope" })).rejects.toBeInstanceOf(SkillNotFoundError);

    expect(await call(READ_TOOL_NAME, { name: "pdf-processing", path: "references/REFERENCE.md" })).toContain("Use -layout.");
    for (const p of ["../outside.txt", "/etc/passwd", "references/../../outside.txt", "", "assets/logo.bin", "references", "missing.md"]) {
      await expect(call(READ_TOOL_NAME, { name: "pdf-processing", path: p })).rejects.toThrow();
    }
    if (symlinks) {
      await expect(call(READ_TOOL_NAME, { name: "pdf-processing", path: "link.txt" })).rejects.toThrow(/cannot read/);
    }
    await expect(call(READ_TOOL_NAME, { name: "pdf-processing", path: 3 })).rejects.toThrow(/invalid input/);
  });
});

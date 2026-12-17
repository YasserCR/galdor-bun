/**
 * Authoring-side validation. The loader never rejects a bundle (§11.2); it
 * only records warnings. `Bundle.validate` is the strict counterpart a
 * producer or CI runs before publishing. Errors are conformance failures
 * (§11.1): frontmatter that does not parse as a YAML mapping, duplicate keys,
 * and reserved files that break §8 or §9. Warnings are values that do not
 * follow the rest of the specification, including Markdown files that are not
 * concepts (§3.2 asks validators to warn about them). Info findings need no
 * fix, for example a concept that is past its `stale_after` date.
 *
 * Codes match the reference validator that ships with the specification, so
 * a finding can be looked up in either tool.
 */

import {
  type Concept,
  dateInstant,
  instantOf,
  isDateOnly,
  StatusDeprecated,
  StatusDraft,
  StatusStable,
  staleAt,
  TypeAttestedComputation,
  validActor,
  type Window,
} from "./concept.ts";
import { blank, deref, type Frontmatter, isStr, mapGet, okfState } from "./frontmatter.ts";
import { isIsoDate, type Log } from "./indexfile.ts";
import type { Bundle, MdFile } from "./okfbundle.ts";
import { SpecVersion } from "./okfbundle.ts";
import { bodyLinks, computationBlocks, footnotes, joinPath, quote } from "./paths.ts";
import type { YamlNode } from "./yaml.ts";

/** Classifies a validation {@link Problem}. */
export type Severity = "error" | "warning" | "info";

/** One finding of `Bundle.validate`. */
export interface Problem {
  /** The bundle-relative file (`"tables/orders.md"`), or `"."` for the bundle as a whole. */
  where: string;
  /** The 1-based line of the finding, or 0 when it concerns the file's frontmatter as a whole. */
  line: number;
  /**
   * `"error"` for a conformance failure (§11.1), `"warning"` for a value that
   * does not follow the specification but leaves the bundle conformant, and
   * `"info"` for a finding that needs no fix.
   */
  severity: Severity;
  /** The rule, for example `"E002"` or `"W120"`. */
  code: string;
  message: string;
}

/** A problem as one line: `severity code where[:line]: message`. */
export function formatProblem(p: Problem): string {
  return `${p.severity} ${p.code} ${p.where}${p.line > 0 ? `:${p.line}` : ""}: ${p.message}`;
}

/** Whether any problem is an error, for gating a publish or CI step. */
export function hasErrors(problems: Problem[]): boolean {
  return problems.some((p) => p.severity === "error");
}

const SPDX_RE = /^[A-Za-z0-9.+-]+( (AND|OR|WITH) [A-Za-z0-9.+-]+)*$/;

/** Check a bundle against OKF v0.3. @internal Use `Bundle.validate`. */
export function validateBundle(b: Bundle, now: Date): Problem[] {
  const v = new Validator(b, dateInstant(now));
  v.rootIndex();
  for (const dir of [...b.indexes.keys()].sort()) {
    const st = b.indexes.get(dir)?.[okfState];
    if (dir !== "" && st && st.fm.state !== "absent") {
      v.add(joinPath(dir, "index.md"), 0, "error", "E004", "an index.md below the bundle root has no frontmatter (section 8)");
    }
  }
  for (const dir of [...b.logs.keys()].sort()) v.log(joinPath(dir, "log.md"), b.logs.get(dir)!);
  for (const f of b[okfState].files) v.file(f);
  // A stable sort, by file and then line.
  return v.ps
    .map((p, i) => ({ p, i }))
    .sort((x, y) => (x.p.where !== y.p.where ? (x.p.where < y.p.where ? -1 : 1) : x.p.line - y.p.line || x.i - y.i))
    .map((x) => x.p);
}

class Validator {
  readonly ps: Problem[] = [];

  constructor(
    readonly b: Bundle,
    readonly now: bigint,
  ) {}

  add(where: string, line: number, severity: Problem["severity"], code: string, message: string): void {
    this.ps.push({ where, line, severity, code, message });
  }

  warn(where: string, code: string, message: string): void {
    this.add(where, 0, "warning", code, message);
  }

  rootIndex(): void {
    const idx = this.b.indexes.get("");
    if (!idx) {
      this.warn(".", "W125", `add a bundle-root index.md with okf_version: "${SpecVersion}" (section 8.1)`);
      return;
    }
    const where = "index.md";
    const st = idx[okfState];
    if (!st || !this.frontmatterOK(where, st.fm)) {
      if (!st || st.fm.state === "absent")
        this.warn(where, "W125", `give the root index.md frontmatter with okf_version: "${SpecVersion}" (section 8.1)`);
      return;
    }
    if (idx.version === "") {
      this.warn(where, "W125", `add okf_version: "${SpecVersion}" to the root index.md (section 8.1)`);
    } else if (st?.versionNotString) {
      this.warn(where, "W117", `quote okf_version as a string, for example "${SpecVersion}" (section 8.1); found ${idx.version}`);
    }
    const lic = idx.license ?? "";
    if (lic !== "" && !SPDX_RE.test(lic)) {
      const [, kind] = this.b[okfState].ix.resolve(where, lic, true);
      if (kind === "missing")
        this.warn(where, "W116", `license ${quote(lic)} is not an SPDX expression or a file in the bundle (section 8.1)`);
    }
  }

  /** Report the two conformance failures any block can have; whether the block parsed. */
  frontmatterOK(where: string, fm: Frontmatter): boolean {
    if (fm.state === "duplicate") {
      this.add(where, fm.dupLine, "error", "E007", `frontmatter repeats the key ${quote(fm.dupKey)}; keys must be unique (section 4)`);
    } else if (fm.state === "invalid") {
      this.add(where, 0, "error", "E002", `frontmatter does not parse as a YAML mapping: ${fm.problem} (section 4)`);
    }
    return fm.state === "ok";
  }

  log(where: string, lg: Log): void {
    const st = lg[okfState];
    if (!st) return;
    if (st.fmPresent) this.add(where, 1, "error", "E006", "log.md has no frontmatter (section 9)");
    let prev = "";
    for (const h of st.headings) {
      if (!isIsoDate(h.text)) {
        this.add(where, h.line, "error", "E005", `a log.md date heading must be YYYY-MM-DD (section 9); found ${quote(h.text)}`);
        continue;
      }
      if (prev !== "" && h.text > prev)
        this.add(where, h.line, "warning", "W118", `log.md puts the newest date first (section 9); ${h.text} follows ${prev}`);
      prev = h.text;
    }
  }

  file(f: MdFile): void {
    if (f.readError) return;
    if (!this.frontmatterOK(f.path, f.fm)) {
      if (f.fm.state === "absent") this.warn(f.path, "W120", "not a concept: the file has no frontmatter (section 3.2)");
      return;
    }
    if (!f.concept) {
      this.warn(f.path, "W120", "not a concept: the frontmatter has no non-empty type (section 3.2)");
      return;
    }
    const c = f.concept;
    const m = f.fm.node;
    const where = f.path;
    this.ps.push(...f.decode);

    for (const key of ["type", "title", "description", "status"]) {
      const n = mapGet(m, key);
      if (!blank(n) && !isStr(n)) this.warn(where, "W117", `quote ${key}: it is not a string (section 4)`);
    }
    this.tags(where, mapGet(m, "tags"));
    this.lifecycle(where, c);
    const genAt = this.generated(where, c);
    this.verified(where, c, genAt);
    this.sources(where, c);
    if (c.staleAfter !== "" || !blank(mapGet(m, "stale_after"))) {
      const { stale, malformed } = staleAt(c.staleAfter, this.now);
      if (malformed) {
        this.warn(
          where,
          "W101",
          `stale_after does not parse, so consumers never treat the concept as fresh (section 5.5); found ${quote(c.staleAfter)}`,
        );
      } else if (stale) {
        this.add(where, 0, "info", "I201", `the concept is stale: stale_after ${c.staleAfter} has passed (section 5.5)`);
      }
    }
    if (c.resource !== "") this.pathField(where, "resource", c.resource);
    this.body(where, c, f.fm.bodyLine);
    if (c.type === TypeAttestedComputation) this.computation(where, c, m);
    const unknown = Object.keys(c.extensions)
      .filter((k) => !k.startsWith("x-"))
      .sort();
    if (unknown.length > 0) this.add(where, 0, "info", "I203", `extension keys without the x- prefix: ${unknown.join(", ")} (section 4.1)`);
  }

  tags(where: string, node: YamlNode | undefined): void {
    const n = deref(node);
    if (blank(n) || !n) return;
    if (n.kind === "scalar" && isStr(n)) {
      const hint = n.value.includes(",") ? `; consumers read it as the single tag ${quote(n.value)}` : "";
      this.warn(where, "W110", `write tags as a YAML list (sections 4.1 and 11.2)${hint}`);
    } else if (n.kind !== "sequence") {
      this.warn(where, "W110", "write tags as a YAML list of strings (section 4.1)");
    } else if (n.content.some((item) => !isStr(item))) {
      this.warn(where, "W110", "write tags as a YAML list of strings (section 4.1)");
    }
  }

  lifecycle(where: string, c: Concept): void {
    if (c.status !== "" && c.status !== StatusDraft && c.status !== StatusStable && c.status !== StatusDeprecated) {
      this.warn(where, "W105", `status is draft, stable, or deprecated; consumers treat ${quote(c.status)} as not current (section 5.4)`);
    }
    if (c.supersededBy === "") return;
    if (c.status !== StatusDeprecated) this.warn(where, "W123", "superseded_by has a meaning only with status: deprecated (section 5.4)");
    this.pathField(where, "superseded_by", c.supersededBy);
  }

  /** Check `generated` and return its parsed `at`, if any. */
  generated(where: string, c: Concept): bigint | undefined {
    const g = c.generated;
    if (!g) return undefined;
    this.actor(where, "generated.by", g.by);
    const at = g.at ?? "";
    if (at === "") return undefined;
    const t = this.timestamp(where, "generated.at", at);
    if (t !== undefined && isDateOnly(at)) {
      this.warn(where, "W122", "write generated.at as a date-time, because consumers compare it with verified[].at (section 5)");
    }
    return t;
  }

  verified(where: string, c: Concept, genAt: bigint | undefined): void {
    const times: bigint[] = [];
    c.verified.forEach((e, i) => {
      const field = `verified[${i}]`;
      this.actor(where, `${field}.by`, e.by);
      const t = this.timestamp(where, `${field}.at`, e.at);
      if (t === undefined) return;
      times.push(t);
      if (isDateOnly(e.at))
        this.warn(where, "W122", `write ${field}.at as a date-time, because consumers compare it with generated.at (section 5)`);
    });
    if (times.length === 0 || genAt === undefined) return;
    if (times.some((t) => t >= genAt)) return;
    this.add(
      where,
      0,
      "info",
      "I204",
      "no verification is current: each verified event is older than generated.at, so consumers read the concept as unverified (section 5.3)",
    );
  }

  sources(where: string, c: Concept): void {
    if (c.usageWindow) this.window(where, "usage_window", c.usageWindow);
    const ids = new Set<string>();
    c.sources.forEach((s, i) => {
      const field = `sources[${i}]`;
      const id = s.id ?? "";
      if (id !== "") {
        if (ids.has(id)) this.warn(where, "W107", `${field}.id ${quote(id)} is not unique (section 5.1)`);
        ids.add(id);
      }
      if ((s.author ?? "") !== "") this.actor(where, `${field}.author`, s.author ?? "");
      if ((s.lastModified ?? "") !== "") this.timestamp(where, `${field}.last_modified`, s.lastModified ?? "");
      if (s.usageWindow) this.window(where, `${field}.usage_window`, s.usageWindow);
      if (s.usageCount !== undefined && !c.usageWindow && !s.usageWindow) {
        this.warn(where, "W109", `${field}.usage_count needs a usage_window that gives its period (section 5.1)`);
      }
      if (!/[ \t\n]/.test(s.resource)) this.pathField(where, `${field}.resource`, s.resource);
    });
  }

  window(where: string, field: string, w: Window): void {
    this.timestamp(where, `${field}.from`, w.from);
    this.timestamp(where, `${field}.to`, w.to);
  }

  body(where: string, c: Concept, bodyLine: number): void {
    const ids = new Set(c.sources.map((s) => s.id ?? "").filter((id) => id !== ""));
    for (const r of footnotes(c.body)) {
      if (!ids.has(r.label))
        this.add(where, bodyLine + r.line, "warning", "W108", `footnote [^${r.label}] has no sources entry with that id (section 5.1)`);
    }
    for (const l of bodyLinks(c.body)) {
      const [, kind] = this.b[okfState].ix.resolve(where, l.target, false);
      if (kind === "missing")
        this.add(where, bodyLine + l.line, "warning", "W115", `link target ${quote(l.target)} is not in the bundle (section 6.1)`);
    }
  }

  computation(where: string, c: Concept, m: YamlNode | undefined): void {
    if (c.runtime === "") this.warn(where, "W111", "an Attested Computation needs runtime (section 10.2)");
    const fences = computationBlocks(c.body).length;
    if (c.computation !== "") {
      this.pathField(where, "computation", c.computation);
      if (fences > 0)
        this.warn(where, "W112", "with a computation field, do not also put a fenced block in the Computation section (section 10.3)");
    } else if (fences === 0) {
      this.warn(
        where,
        "W112",
        "no computation: no computation field and no fenced block in a Computation section, so the concept is not attestable (section 10.3)",
      );
    } else if (fences > 1) {
      this.warn(
        where,
        "W126",
        `put exactly one fenced block in the Computation section; consumers use the first of ${fences} (section 10.3)`,
      );
    }
    if (c.executor) {
      const r = deref(mapGet(mapGet(m, "executor"), "receipt"));
      if (r?.kind !== "sequence") this.warn(where, "W114", "executor.receipt lists the fields that a run returns (section 10.2)");
      this.pathField(where, "executor.resource", c.executor.resource);
    }
    if (c.attester) {
      this.pathField(where, "attester.resource", c.attester.resource);
    } else {
      this.add(
        where,
        0,
        "info",
        "I205",
        "without an attester, consumers cannot show values from this computation as attested (section 10.2)",
      );
    }
  }

  actor(where: string, field: string, value: string): void {
    if (!validActor(value)) {
      this.warn(
        where,
        "W103",
        `${field} is an actor: <producer>/<version> or <scheme>:<id>, such as human:<id> (section 7); found ${quote(value)}`,
      );
    }
  }

  timestamp(where: string, field: string, value: string): bigint | undefined {
    const t = instantOf(value);
    if (t === undefined) {
      this.warn(
        where,
        "W101",
        `${field} is an RFC 3339 date-time with an offset, such as 2026-06-30T14:00:00Z, or a date such as 2026-06-30 (section 5); found ${quote(value)}`,
      );
    }
    return t;
  }

  pathField(where: string, field: string, value: string): void {
    const [, kind] = this.b[okfState].ix.resolve(where, value, true);
    if (kind === "missing") {
      this.warn(where, "W116", `${field} ${quote(value)} does not resolve to a file in the bundle (section 6.2)`);
    } else if (kind === "fallback") {
      this.warn(
        where,
        "W119",
        `${field} ${quote(value)} resolves only from the bundle root, through the v0.2 fallback; write it as /${value} (section 6.2)`,
      );
    }
  }
}

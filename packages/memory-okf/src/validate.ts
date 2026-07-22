/**
 * Authoring-side validation. The loader is deliberately permissive (§9): it
 * never rejects a bundle, only records warnings. `validate` is its strict
 * counterpart — the check a producer or CI runs before publishing a bundle.
 * An empty result means the bundle is clean against OKF v0.1's required and
 * recommended rules.
 */

import { containsMarkdownLink, dirOfId, MetaConceptID, MetaDesc, MetaTimestamp, MetaType, resolveLinks } from "./bundle.ts";
import type { Bundle } from "./okfbundle.ts";
import { majorOf, SUPPORTED_MAJOR } from "./okfbundle.ts";

/** Classifies a validation {@link Problem}. */
export type Severity = "error" | "warning";

/** One issue found by {@link Bundle.validate}. */
export interface Problem {
  /** Locates the problem: a concept id, or a reserved path such as `index.md`. */
  where: string;
  /** `"error"` for a hard OKF requirement, `"warning"` for a recommendation. */
  severity: Severity;
  /** Human-readable description. */
  message: string;
}

/** An OKF timestamp: an ISO-8601 date, optionally with a time and timezone. */
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?$/;

const LIST_ITEM_RE = /^\s*[-*]\s+(.*)$/;

/**
 * Whether any problem is an error (as opposed to only warnings). Convenient
 * for gating a publish/CI step: warnings inform, errors block.
 */
export function hasErrors(problems: Problem[]): boolean {
  return problems.some((p) => p.severity === "error");
}

/**
 * Check a bundle against OKF v0.1's conformance rules (§9) and authoring
 * recommendations, returning every problem found, concepts in id order:
 *
 * - §9.1: every concept must carry a parseable frontmatter block (error).
 * - §9.2: `type` is required on every concept (error if missing).
 * - §9.3: reserved files must follow their structure when present —
 *   frontmatter in a non-root `index.md` and non-ISO date headings in a
 *   `log.md` are errors; index entries without a markdown link and log items
 *   outside any date group are warnings.
 * - `description` and `timestamp` are recommended (warning if missing); a
 *   present timestamp must be ISO-8601 (warning otherwise).
 * - Cross-links must resolve to a concept in the bundle (warning per broken
 *   target; the spec tolerates them).
 * - The root `index.md` should declare an `okf_version` this package supports
 *   (warning if missing or a newer major).
 *
 * `title` is intentionally not checked: the spec makes it optional (derive
 * from the filename). Never mutates the bundle.
 */
export function validateBundle(bundle: Bundle): Problem[] {
  const problems: Problem[] = [];

  // Spec version (declared in the root index.md, §11).
  if (bundle.version === "") {
    problems.push({ where: "index.md", severity: "warning", message: "missing okf_version" });
  } else if (majorOf(bundle.version) !== SUPPORTED_MAJOR) {
    problems.push({
      where: "index.md",
      severity: "warning",
      message: `okf_version ${bundle.version} has an unsupported major (this package targets ${SUPPORTED_MAJOR}.x)`,
    });
  }

  const noFm = new Set(bundle.noFrontmatter);
  const idSet = new Set(bundle.concepts.map((c) => c.metadata?.[MetaConceptID] ?? c.id));

  const sorted = [...bundle.concepts].sort((a, b) =>
    (a.metadata?.[MetaConceptID] ?? a.id).localeCompare(b.metadata?.[MetaConceptID] ?? b.id),
  );
  for (const c of sorted) {
    const id = c.metadata?.[MetaConceptID] ?? c.id;
    if (noFm.has(id)) {
      problems.push({ where: id, severity: "error", message: "missing frontmatter block" });
    }
    if ((c.metadata?.[MetaType] ?? "").trim() === "") {
      problems.push({ where: id, severity: "error", message: "missing required field: type" });
    }
    if ((c.metadata?.[MetaDesc] ?? "") === "") {
      problems.push({ where: id, severity: "warning", message: "missing recommended field: description" });
    }
    const ts = c.metadata?.[MetaTimestamp] ?? "";
    if (ts === "") {
      problems.push({ where: id, severity: "warning", message: "missing recommended field: timestamp" });
    } else if (!ISO_TIMESTAMP_RE.test(ts)) {
      problems.push({ where: id, severity: "warning", message: `timestamp is not ISO-8601: ${ts}` });
    }
    const { broken } = resolveLinks(c.text, dirOfId(id), idSet, id);
    for (const target of broken) {
      problems.push({ where: id, severity: "warning", message: `broken link -> ${target}` });
    }
  }

  problems.push(...validateReserved(bundle));
  return problems;
}

/**
 * §9's third rule: reserved files must follow the structure of §6 (index.md)
 * and §7 (log.md) when present.
 */
function validateReserved(bundle: Bundle): Problem[] {
  const problems: Problem[] = [];
  for (const dir of [...bundle.indexes.keys()].sort()) {
    const idx = bundle.indexes.get(dir);
    if (!idx) continue;
    const where = dir === "" ? "index.md" : `${dir}/index.md`;
    // Frontmatter is permitted only in the bundle root's index (§11).
    if (idx.fmPresent && dir !== "") {
      problems.push({ where, severity: "error", message: "frontmatter is only permitted in the bundle-root index.md" });
    }
    // §6 entries are list items carrying a markdown link.
    for (const line of idx.body.split("\n")) {
      const m = LIST_ITEM_RE.exec(line);
      const item = m?.[1]?.trim() ?? "";
      if (item !== "" && !containsMarkdownLink(item)) {
        problems.push({ where, severity: "warning", message: `index entry without a markdown link: ${item}` });
      }
    }
  }
  for (const dir of [...bundle.logs.keys()].sort()) {
    const log = bundle.logs.get(dir);
    if (!log) continue;
    const where = dir === "" ? "log.md" : `${dir}/log.md`;
    for (const d of log.badDates ?? []) {
      problems.push({ where, severity: "error", message: `log date heading is not ISO 8601 (YYYY-MM-DD): ${d}` });
    }
    if ((log.undated ?? 0) > 0) {
      problems.push({ where, severity: "warning", message: `log entries outside any date heading: ${log.undated}` });
    }
  }
  return problems;
}

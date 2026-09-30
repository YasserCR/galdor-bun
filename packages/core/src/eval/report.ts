/**
 * core/eval — report rendering.
 *
 * Turns a {@link Report} into a human-readable summary or indented JSON. Kept
 * out of the runner so a CI pipeline can import and render a report without
 * pulling the CLI in: `import { printSummary, writeJSON } from "@galdor/core/eval"`.
 *
 * The output mirrors the reference framework's report shape (dataset line, roll-
 * up counters, pass rate, per-scorer aggregates sorted by name, then a one-line
 * preview of each failing/errored case).
 */

import type { CaseResult, Report } from "./types.ts";

/** A sink for report text; defaults to stdout. */
export type Writer = (chunk: string) => void;

const toStdout: Writer = (chunk) => {
  process.stdout.write(chunk);
};

/**
 * Write a human-readable summary of `report` to `write` (stdout by default).
 * Use this from a CI script to get a readable verdict without spelunking
 * through JSON.
 */
export function printSummary(report: Report, write: Writer = toStdout): void {
  write(formatSummary(report));
}

/** Build the summary string without emitting it (handy for tests). */
export function formatSummary(r: Report): string {
  const lines: string[] = [];
  lines.push("");
  lines.push(`Dataset:  ${r.dataset} @ ${r.version}`);
  lines.push(`Cases:    ${r.cases.length}  (pass ${r.passed}, fail ${r.failed}, error ${r.errored})`);
  lines.push(`Pass rate: ${(r.passRate() * 100).toFixed(1)}%`);
  lines.push(`Duration: ${formatDuration(r.durationMs)}`);
  lines.push("");
  lines.push("Per-scorer aggregates:");
  for (const name of Object.keys(r.aggregates).sort()) {
    const a = r.aggregates[name]!;
    lines.push(`  ${a.scorer.padEnd(18)} mean=${a.mean.toFixed(2)}  pass=${a.pass}  fail=${a.fail}`);
  }
  lines.push("");

  // Failing / errored cases get a one-line preview each.
  if (r.failed + r.errored > 0) {
    lines.push("Cases needing attention:");
    for (const c of r.cases) {
      if (c.err !== "") {
        lines.push(`  [ERR ] ${c.case.id.padEnd(24)} ${truncate(c.err, 80)}`);
      } else if (!c.pass) {
        const detail = failingScorers(c);
        lines.push(`  [FAIL] ${c.case.id.padEnd(24)} actual=${JSON.stringify(truncate(c.actual, 50))}  ${detail}`);
      }
    }
    lines.push("");
  }

  return `${lines.join("\n")}\n`;
}

/** Write the full report as indented JSON to `write` (stdout by default). */
export function writeJSON(report: Report, write: Writer = toStdout): void {
  write(formatJSON(report));
}

/** Serialize the report as indented JSON with a trailing newline. */
export function formatJSON(r: Report): string {
  return `${JSON.stringify(r, null, 2)}\n`;
}

/** " failed: name(value), …" for a failing case's failing scorers, name-sorted. */
function failingScorers(c: CaseResult): string {
  const parts: string[] = [];
  for (const [name, s] of Object.entries(c.scores)) {
    if (!s.pass) parts.push(`${name}(${s.value.toFixed(2)})`);
  }
  if (parts.length === 0) return "";
  parts.sort();
  return `failed: ${parts.join(", ")}`;
}

/** Single-line, rune-safe truncation with an ellipsis marker. */
function truncate(s: string, n: number): string {
  const flat = s.replace(/\n/g, " ");
  const runes = [...flat];
  if (runes.length <= n) return flat;
  return `${runes.slice(0, n).join("")}…`;
}

/** Format a millisecond duration compactly (e.g. "1.234s", "500ms", "2m3s"). */
function formatDuration(ms: number): string {
  if (ms <= 0) return "0s";
  if (ms < 1000) {
    // Sub-second: milliseconds (trim trailing zeros).
    return `${trim(ms)}ms`;
  }
  let secs = ms / 1000;
  if (secs < 60) return `${trim(secs)}s`;
  const h = Math.floor(secs / 3600);
  secs -= h * 3600;
  const m = Math.floor(secs / 60);
  secs -= m * 60;
  let out = "";
  if (h > 0) out += `${h}h`;
  if (h > 0 || m > 0) out += `${m}m`;
  out += `${trim(secs)}s`;
  return out;
}

function trim(n: number): string {
  return Number.parseFloat(n.toFixed(3)).toString();
}

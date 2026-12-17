import { fileURLToPath } from "node:url";
import { type Bundle, loadBundle, loadBundleFiles, type Problem } from "./index.ts";

/** The fixture bundle, the same files as the Go module's testdata. */
export const bundlePath = fileURLToPath(new URL("./testdata/bundle", import.meta.url));

/** The fixture's concept ids, in path order. */
export const fixtureConcepts = [
  "computations/mrr_total",
  "references/attesters/run_on_bq",
  "references/metrics/churn_rate",
  "references/metrics/mrr",
  "tables/subscriptions",
];

/** The "now" the validation tests use. */
export const validateNow = new Date("2026-07-01T00:00:00Z");

export const fixture = (): Bundle => loadBundle(bundlePath);
export const loadMap = (files: Record<string, string>): Bundle => loadBundleFiles(files);

export const hasFinding = (ps: Problem[], where: string, code: string): boolean => ps.some((p) => p.where === where && p.code === code);
export const hasCode = (ps: Problem[], code: string): boolean => ps.some((p) => p.code === code);
export const hasWarning = (warnings: string[], sub: string): boolean => warnings.some((w) => w.includes(sub));

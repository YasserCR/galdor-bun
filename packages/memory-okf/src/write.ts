/**
 * Producer side: rendering OKF back to disk. {@link marshal} is the inverse
 * of the loader for one concept; {@link writeBundle} writes a whole
 * {@link Bundle} (concepts plus the `index.md` / `log.md` reserved files).
 * Together with `load`/`loadBundle` this makes the package a read-and-write
 * OKF implementation, not just a reader.
 *
 * Round-trip fidelity covers the standard frontmatter fields (`type`,
 * `title`, `description`, `tags`, `resource`, `timestamp`), producer-defined
 * extension keys (§4.1 — carried under {@link MetaExtraPrefix} and written
 * back, as the spec asks of round-tripping consumers) and the body verbatim.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Document } from "@galdor/core/memory";
import { MetaConceptID, MetaDesc, MetaExtraPrefix, MetaResource, MetaTags, MetaTimestamp, MetaTitle, MetaType } from "./bundle.ts";
import { dateOf, type Index, type Log, OKF_VERSION_KEY } from "./indexfile.ts";
import type { Bundle } from "./okfbundle.ts";

/**
 * Render a concept document to its OKF markdown form: a YAML frontmatter
 * block followed by the body. It is the inverse of the loader: standard
 * fields first, then any producer-defined extension keys, sorted for
 * determinism.
 */
export function marshal(doc: Document): string {
  const m = doc.metadata ?? {};
  const lines: string[] = ["---"];
  pushScalar(lines, "type", m[MetaType] ?? "");
  pushScalar(lines, "title", m[MetaTitle] ?? "");
  pushScalar(lines, "description", m[MetaDesc] ?? "");
  const tags = (m[MetaTags] ?? "")
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t !== "");
  if (tags.length > 0) lines.push(`tags: [${tags.join(", ")}]`);
  pushScalar(lines, "resource", m[MetaResource] ?? "");
  pushScalar(lines, "timestamp", m[MetaTimestamp] ?? "");
  for (const key of extraKeys(m)) {
    const val = m[MetaExtraPrefix + key] ?? "";
    if (val.startsWith("[") && val.endsWith("]")) {
      // Inline list form: written verbatim, reparses as a list.
      lines.push(`${key}: ${val}`);
    } else {
      pushScalar(lines, key, val);
    }
  }
  lines.push("---", "");
  return `${lines.join("\n")}\n${doc.text.replace(/\n+$/, "")}\n`;
}

/** Producer-defined frontmatter keys in a metadata map (prefix stripped), sorted. */
function extraKeys(metadata: Record<string, string>): string[] {
  return Object.keys(metadata)
    .filter((k) => k.startsWith(MetaExtraPrefix))
    .map((k) => k.slice(MetaExtraPrefix.length))
    .sort();
}

/**
 * Write an entire bundle under `root` as OKF markdown: one file per concept
 * (at `concept_id + ".md"`, creating directories as needed), plus each
 * directory's `index.md` and `log.md` when the bundle carries them.
 * Synthesized indexes are not written (they hold no on-disk state). It is the
 * inverse of `loadBundle` for the standard fields.
 *
 * World-readable permissions are correct here: an OKF bundle is shareable
 * knowledge meant to be committed to git and distributed, not a secret.
 */
export function writeBundle(root: string, bundle: Bundle): void {
  for (const doc of bundle.concepts) {
    const id = doc.metadata?.[MetaConceptID] ?? doc.id;
    writeFile(root, `${id}.md`, marshal(doc));
  }
  for (const [dir, idx] of bundle.indexes) {
    if (idx.synthesized) continue;
    writeFile(root, dir === "" ? "index.md" : `${dir}/index.md`, marshalIndex(idx));
  }
  for (const [dir, log] of bundle.logs) {
    writeFile(root, dir === "" ? "log.md" : `${dir}/log.md`, marshalLog(log));
  }
}

function writeFile(root: string, rel: string, data: string): void {
  const p = join(root, ...rel.split("/"));
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, data, "utf8");
}

/**
 * Render an `index.md`. Frontmatter is written only for the bundle root — the
 * only place the spec permits it (§11) — carrying `okf_version` plus any
 * title/description the loaded file really had. Non-root indexes are
 * body-only, per §6.
 */
export function marshalIndex(idx: Index): string {
  const lines: string[] = [];
  const isRoot = idx.dir === "";
  if (isRoot && (idx.version !== "" || (idx.fmTitle ?? "") !== "" || (idx.fmDesc ?? "") !== "")) {
    lines.push("---");
    pushScalar(lines, OKF_VERSION_KEY, idx.version);
    pushScalar(lines, "title", idx.fmTitle ?? "");
    pushScalar(lines, "description", idx.fmDesc ?? "");
    lines.push("---", "");
  }
  return `${lines.join("\n")}${lines.length > 0 ? "\n" : ""}${idx.body.replace(/\n+$/, "")}\n`;
}

/**
 * Render a `log.md` in §7's date-grouped form: `## YYYY-MM-DD` headings (in
 * entry order, which convention keeps newest first), each followed by its
 * `* **Kind**: text` list items. Entries without a timestamp are written
 * before any date heading; an entry carrying a full datetime is grouped under
 * its date part.
 */
export function marshalLog(log: Log): string {
  const lines: string[] = ["# Update Log"];
  let currentDate = "";
  for (const e of log.entries) {
    const d = dateOf(e.timestamp);
    if (d !== currentDate && d !== "") {
      lines.push("", `## ${d}`);
      currentDate = d;
    }
    lines.push(`* ${e.kind !== "" ? `**${e.kind}**: ` : ""}${e.text}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Append a `key: value` line, quoting the value only when a bare YAML plain
 * scalar would be ambiguous. Empty values are skipped.
 */
function pushScalar(lines: string[], key: string, value: string): void {
  if (value === "") return;
  lines.push(`${key}: ${yamlScalar(value)}`);
}

/**
 * A YAML scalar, single-quoted when it contains characters a plain scalar
 * cannot safely carry (a colon that could start a mapping, list/flow
 * indicators, comment markers) or a leading digit a parser might coerce. A
 * comma is deliberately absent: in YAML block context it needs no quoting.
 */
function yamlScalar(value: string): string {
  const needsQuote = /[:#[\]{}&*!|>'"%@`]/.test(value) || value.startsWith(" ") || value.endsWith(" ") || /^[0-9]/.test(value);
  return needsQuote ? `'${value.split("'").join("''")}'` : value;
}

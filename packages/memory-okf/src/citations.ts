/**
 * Citations and computations: the two places where a concept's body and its
 * frontmatter meet.
 */

import type { Concept, Source } from "./concept.ts";
import { footnotes, splitByHeading, trimSpace } from "./paths.ts";

/** How a concept attributes a claim to a source. */
export interface Citation {
  /**
   * The footnote label (`[^label]`) that cites the source; it is the join key
   * into the concept's sources (§5.1). Empty for a v0.1 citation-list entry.
   */
  label: string;
  /** The sources entry whose id equals `label`, or `undefined` when the footnote names no source. */
  source: Source | undefined;
  /**
   * A v0.1 citation-list entry's `[n]` number (`[n] [title](target)` under a
   * `# Citations` heading); 0 when the entry was not numbered or is a footnote.
   */
  number: number;
  /** A v0.1 entry's link text. */
  title: string;
  /** A v0.1 entry's link destination: an external URL or a bundle path. */
  target: string;
}

/**
 * How a concept attributes its claims. For a v0.3 concept that is one
 * citation per distinct footnote label, in order of first use, joined to the
 * matching sources entry. A concept with no sources and no footnotes falls
 * back to its v0.1 `# Citations` list (Appendix B). @internal
 */
export function conceptCitations(c: Concept): Citation[] {
  const refs = footnotes(c.body);
  if (refs.length === 0 && c.sources.length === 0) return parseLegacyCitations(c.body);
  const byId = new Map<string, Source>();
  for (const s of c.sources) {
    const id = s.id ?? "";
    if (id !== "" && !byId.has(id)) byId.set(id, s);
  }
  return refs.map((r) => ({ label: r.label, source: byId.get(r.label), number: 0, title: "", target: "" }));
}

/** An optional list bullet, an optional `[n]` number, then a Markdown link. */
const LEGACY_CITATION_RE = /^(?:[-*][\t\n\f\r ]+)?(?:\[(\d+)\][\t\n\f\r ]*)?\[([^\]]*)\]\(([^)]+)\)/;

/**
 * The conventional section label (§4.2) of a top-level heading, or `""` when
 * the heading is not one of them. `"citations"` is the v0.1 body citation
 * list. @internal
 */
export function conventionalSection(heading: string): string {
  const h = trimSpace(heading).toLowerCase();
  switch (h) {
    case "schema":
    case "examples":
    case "computation":
    case "citations":
      return h;
  }
  return "";
}

/**
 * Extract the entries of a v0.1 `# Citations` body section. v0.3 replaced
 * that list with sources and footnotes; consumers may still read it from
 * older documents (Appendix B).
 */
export function parseLegacyCitations(body: string): Citation[] {
  const out: Citation[] = [];
  for (const sec of splitByHeading(body)) {
    if (conventionalSection(sec.heading) !== "citations") continue;
    for (const line of sec.text.split("\n")) {
      const m = LEGACY_CITATION_RE.exec(trimSpace(line));
      if (!m) continue;
      out.push({ label: "", source: undefined, number: m[1] ? Number.parseInt(m[1], 10) : 0, title: m[2] ?? "", target: m[3] ?? "" });
    }
  }
  return out;
}

/**
 * Extract the entries of a v0.1 `# Citations` body section.
 *
 * @deprecated Use `Bundle.citations`, which reads v0.3 footnotes and falls
 * back to this list, or {@link parseLegacyCitations}.
 */
export function parseCitations(body: string): Citation[] {
  return parseLegacyCitations(body);
}

/** Where an Attested Computation's computation lives (§10.3). */
export interface ComputationSource {
  /** The bundle-relative file named by the `computation` field, or `""` for an inline computation. */
  path: string;
  /** The inline fence's info string (conventionally the language); empty for a file. */
  info: string;
  /** The computation text: the file contents, or the first fenced block of the Computation section. */
  code: string;
}

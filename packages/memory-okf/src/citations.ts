/**
 * Citations (§8). A concept sourcing claims from external material lists them
 * under a `# Citations` heading, numbered `[1] [text](url)`. Citation links
 * may be absolute URLs, bundle-relative paths, or paths into a `references/`
 * subdirectory. The section is plain markdown — this parser gives consumers
 * the structured view.
 */

import { conventionalSection, splitByHeading } from "./bundle.ts";

/** One entry of a concept's `# Citations` section. */
export interface Citation {
  /** The citation's `[n]` index, or 0 when the entry wasn't numbered (tolerated). */
  number: number;
  /** The link text. */
  title: string;
  /** The link destination: an external URL or a bundle path. */
  target: string;
}

/** An optional list bullet, an optional `[n]` number, then a markdown link. */
const CITATION_RE = /^(?:[-*]\s+)?(?:\[(\d+)\]\s*)?\[([^\]]*)\]\(([^)]+)\)/;

/**
 * Extract the citations from a concept body: every linked line under a
 * top-level `# Citations` heading. Lines in the section without a markdown
 * link are ignored.
 */
export function parseCitations(body: string): Citation[] {
  const out: Citation[] = [];
  for (const sec of splitByHeading(body)) {
    if (conventionalSection(sec.heading) !== "citations") continue;
    for (const line of sec.text.split("\n")) {
      const m = CITATION_RE.exec(line.trim());
      if (!m) continue;
      out.push({ number: m[1] ? Number.parseInt(m[1], 10) : 0, title: m[2] ?? "", target: m[3] ?? "" });
    }
  }
  return out;
}

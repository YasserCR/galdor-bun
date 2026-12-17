/**
 * The `okf_read` tool: one concept in full.
 */

import { defineTool } from "@galdor/core/tool";
import { z } from "zod";
import type { Bundle } from "./okfbundle.ts";
import { cleanPath, quote, trimSpace } from "./paths.ts";

/** The most body bytes {@link newReadTool} returns, so one oversized concept cannot flood the model's context. */
const MAX_READ_BODY = 64 << 10;

/** What {@link newReadTool} returns: one concept in full. */
export interface ReadOutput {
  concept_id: string;
  type: string;
  title: string;
  description?: string;
  /** The effective status (§5.4). */
  status?: string;
  /** The trust tier (§5.3). */
  trust?: string;
  /** The date after which the content needs checking. */
  stale_after?: string;
  /** Names the concept that replaces a deprecated one. */
  superseded_by?: string;
  /** The concept's Markdown after its frontmatter. */
  body: string;
  /** True when `body` was cut at 64 KiB. */
  truncated?: boolean;
  /** The concepts this one links to, in document order. */
  links?: string[];
  /** The concepts that link to this one. */
  linked_from?: string[];
}

/**
 * Wrap a {@link Bundle} as a ReAct-callable tool that reads one concept in
 * full: its body, its status and trust, and the concepts it links to and is
 * linked from. It completes `newSearchTool`, whose hits carry a one-line
 * snippet, and `newBrowseTool`, which lists concepts.
 */
export function newReadTool(bundle: Bundle) {
  return defineTool({
    name: "okf_read",
    description:
      "Read one concept of the Open Knowledge Format bundle in full, given " +
      "its id: its body, status and trust tier, and the concepts it links " +
      "to and is linked from. Use it when a concept's title or a short " +
      "snippet is not enough to answer. Bodies longer than 64 KiB are cut " +
      "and marked truncated.",
    input: z.object({
      id: z.string().describe("The concept id: its path inside the bundle without .md (for example tables/orders)."),
    }),
    handler: async ({ id }): Promise<ReadOutput> => {
      const c = bundle.lookup(conceptIdOf(id));
      if (!c) {
        throw new Error(
          `no concept ${quote(id)} in the bundle; a concept id is the concept's path inside the bundle without .md, such as tables/orders`,
        );
      }
      const { body, truncated } = capBody(c.body);
      const out: ReadOutput = { concept_id: c.id, type: c.type, title: c.displayTitle(), body };
      if (c.description !== "") out.description = c.description;
      out.status = c.effectiveStatus();
      out.trust = c.trust();
      if (c.staleAfter !== "") out.stale_after = c.staleAfter;
      if (c.supersededBy !== "") out.superseded_by = c.supersededBy;
      if (truncated) out.truncated = true;
      const links = bundle.outlinks(c.id);
      if (links.length > 0) out.links = links;
      const linkedFrom = bundle.inlinks(c.id);
      if (linkedFrom.length > 0) out.linked_from = linkedFrom;
      return out;
    },
  });
}

/** Turn what a model may pass for a concept id (`"./x.md"`, `"/x"`, `"x.md"`) into the id itself. @internal */
export function conceptIdOf(s: string): string {
  let t = trimSpace(s);
  if (t.endsWith(".md")) t = t.slice(0, -3);
  return cleanPath(`/${t}`).replace(/^\//, "");
}

/** Cut a body at 64 KiB of UTF-8, on a character boundary. @internal */
export function capBody(body: string): { body: string; truncated: boolean } {
  let bytes = 0;
  let i = 0;
  for (const ch of body) {
    const cp = ch.codePointAt(0)!;
    const n = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    if (bytes + n > MAX_READ_BODY) return { body: body.slice(0, i), truncated: true };
    bytes += n;
    i += ch.length;
  }
  return { body, truncated: false };
}

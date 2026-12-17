/**
 * The `Document` forms of the API, kept so code written against them still
 * compiles and behaves as before.
 */

import type { Document } from "@galdor/core/memory";
import { Concept, type Generated } from "./concept.ts";
import { okfState, setKey } from "./frontmatter.ts";
import {
  ListSep,
  MetaDesc,
  MetaExtraPrefix,
  MetaGeneratedAt,
  MetaGeneratedBy,
  MetaResource,
  MetaStaleAfter,
  MetaStatus,
  MetaSupersededBy,
  MetaTags,
  MetaTitle,
  MetaType,
  splitList,
} from "./meta.ts";
import { type Bundle, documentId } from "./okfbundle.ts";
import { trimSpace } from "./paths.ts";
import { marshalConcept } from "./write.ts";

/**
 * Render a concept given in its `Document` form as an OKF file. Returns
 * `undefined` for a document without a type, which is not a concept.
 *
 * @deprecated Use `marshalConcept`, which keeps a loaded concept's
 * frontmatter as written.
 */
export function marshal(doc: Document): string | undefined {
  try {
    return marshalConcept(conceptFromDocument(doc));
  } catch {
    return undefined;
  }
}

/** A concept built from its `Document` form. @internal */
export function conceptFromDocument(doc: Document): Concept {
  const id = doc.id !== "" ? doc.id : doc.source.replace(/\.md$/, "");
  return applyDocument(new Concept({ id }), doc);
}

/** A shallow copy of a concept that keeps what it knows from its file. */
function cloneConcept(c: Concept): Concept {
  return Object.assign(new Concept(), c);
}

/**
 * A copy of `c` with the fields that `doc`, a `Document` form of `c`,
 * changes. Fields the form leaves as `c` has them keep their typed values.
 * @internal
 */
export function applyDocument(c: Concept, doc: Document): Concept {
  const before = c.document().metadata ?? {};
  const meta = doc.metadata ?? {};
  const out = cloneConcept(c);
  const changed = (key: string): string | undefined => {
    const v = Object.hasOwn(meta, key) ? (meta[key] ?? "") : "";
    const b = Object.hasOwn(before, key) ? (before[key] ?? "") : "";
    return v !== b ? v : undefined;
  };
  let v: string | undefined;
  if ((v = changed(MetaType)) !== undefined) out.type = v;
  if ((v = changed(MetaTitle)) !== undefined) out.title = v;
  if ((v = changed(MetaDesc)) !== undefined) out.description = v;
  if ((v = changed(MetaTags)) !== undefined) out.tags = splitDocumentList(v);
  if ((v = changed(MetaResource)) !== undefined) out.resource = v;
  if ((v = changed(MetaStatus)) !== undefined) out.status = v;
  if ((v = changed(MetaStaleAfter)) !== undefined) out.staleAfter = v;
  if ((v = changed(MetaSupersededBy)) !== undefined) out.supersededBy = v;
  const at = changed(MetaGeneratedAt);
  const by = changed(MetaGeneratedBy);
  if (at !== undefined || by !== undefined) {
    const g: Generated = c.generated ? { ...c.generated } : { by: "", at: "" };
    if (at !== undefined) g.at = at;
    if (by !== undefined) g.by = by;
    if (g.by === "" && !c.generated) {
      // generated needs a by (§5.1); a bare time stays the v0.1 timestamp,
      // which readers fall back to.
      out.timestamp = g.at ?? "";
    } else {
      out.generated = g;
      if (at !== undefined) out.timestamp = "";
    }
  }
  for (const [key, val] of Object.entries(meta)) {
    if (!key.startsWith(MetaExtraPrefix) || val === (Object.hasOwn(before, key) ? before[key] : undefined)) continue;
    out.extensions = { ...out.extensions };
    setKey(out.extensions, key.slice(MetaExtraPrefix.length), val);
  }
  for (const key of Object.keys(before)) {
    if (key.startsWith(MetaExtraPrefix) && !Object.hasOwn(meta, key)) {
      out.extensions = { ...out.extensions };
      delete out.extensions[key.slice(MetaExtraPrefix.length)];
    }
  }
  if (doc.text !== c.document().text) out.body = doc.text;
  return out;
}

/**
 * Split a list value of a `Document`: joined with `ListSep`, or, as documents
 * built for OKF v0.1 joined them, with commas.
 */
function splitDocumentList(s: string): string[] {
  if (s.includes(ListSep)) return splitList(s);
  return s
    .split(",")
    .map((t) => trimSpace(t))
    .filter((t) => t !== "");
}

function sameDocument(a: Document, b: Document): boolean {
  if (a.id !== b.id || a.text !== b.text) return false;
  const am = a.metadata ?? {};
  const bm = b.metadata ?? {};
  const ak = Object.keys(am);
  return ak.length === Object.keys(bm).length && ak.every((k) => Object.hasOwn(bm, k) && am[k] === bm[k]);
}

/**
 * The concepts `writeBundle` writes: `all`, with the changes made to their
 * forms in the deprecated `concepts` field applied, and a new concept for each
 * document there that `all` lacks. A document is a change when it differs from
 * the form the loader read, so edits made to the typed concepts in `all` are
 * kept. @internal
 */
export function conceptsToWrite(b: Bundle): Concept[] {
  if (b.concepts.length === 0) return b.all;
  const loaded = b[okfState].loaded;
  const byId = new Map<string, Document>();
  const order: string[] = [];
  for (const d of b.concepts) {
    const id = documentId(d);
    if (!byId.has(id)) order.push(id);
    byId.set(id, d);
  }
  const out: Concept[] = [];
  const seen = new Set<string>();
  for (let c of b.all) {
    seen.add(c.id);
    const d = byId.get(c.id);
    if (d && !sameDocument(d, loaded?.get(c.id) ?? c.document())) c = applyDocument(c, d);
    out.push(c);
  }
  for (const id of order) if (!seen.has(id)) out.push(conceptFromDocument(byId.get(id)!));
  return out;
}

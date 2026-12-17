/**
 * The whole bundle: its concepts, the reserved `index.md` and `log.md` files,
 * its assets, and the bundle graph (§6.4) and directory hierarchy (§3) over
 * them.
 */

import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import type { Document } from "@galdor/core/memory";
import { type Citation, type ComputationSource, conceptCitations } from "./citations.ts";
import { type Concept, conceptState, decodeConcept, TypeAttestedComputation } from "./concept.ts";
import { type Frontmatter, isStr, mapGet, okfState, readFrontmatter, scalar } from "./frontmatter.ts";
import { dirTitle, type Index, type Log, parseIndex, parseLog } from "./indexfile.ts";
import {
  BundleIndex,
  basePath,
  bodyLinks,
  compareVersion,
  computationBlocks,
  dirOfId,
  escapePath,
  joinPath,
  lastSegment,
  normalizeDir,
  rootFallbackFor,
  trimSpace,
  versionTuple,
} from "./paths.ts";
import { type Problem, validateBundle } from "./validate.ts";

/** The OKF version this package implements. */
export const SpecVersion = "0.3";

/**
 * The OKF major version this package reads.
 *
 * @deprecated Compare against {@link SpecVersion}; a bundle newer than it is
 * reported in `Bundle.warnings` and read best-effort.
 */
export const SUPPORTED_MAJOR = "0";

/** A bundle as an in-memory map of `relative/path` → file contents. */
export type BundleFiles = Record<string, string>;

/** One Markdown file of the bundle. @internal */
export interface MdFile {
  /** Bundle-relative, with `.md`. */
  path: string;
  fm: Frontmatter;
  /** Set when the file is a concept. */
  concept: Concept | undefined;
  /** Shape problems found while decoding the concept. */
  decode: Problem[];
  readError: boolean;
}

/** What a bundle keeps for validation and resolution. @internal */
export interface BundleState {
  files: MdFile[];
  ix: BundleIndex;
  computations: Map<string, ComputationSource>;
  /**
   * The `Document` form of each concept as the loader read it, keyed by
   * concept id, so `writeBundle` applies only the documents in `concepts`
   * that were changed after loading.
   */
  loaded?: Map<string, Document>;
}

/** The concept id a document stands for: its id, or its source path without the extension. @internal */
export function documentId(d: Document): string {
  return d.id !== "" ? d.id : d.source.replace(/\.md$/, "");
}

/**
 * A parsed OKF bundle: its concepts, the reserved `index.md` and `log.md`
 * files, and the bundle graph. Build one with {@link loadBundle} or
 * {@link loadBundleFiles}.
 */
export class Bundle {
  /** The `okf_version` declared by the root `index.md` (§8.1), or `""` when the bundle declares none. */
  version = "";
  /** The bundle's concepts (§3.2), in path order. */
  all: Concept[] = [];
  /**
   * The `Document` form of each concept in {@link all}, as the loader read it.
   * `writeBundle` writes a document changed or added here back to its
   * concept's file.
   *
   * @deprecated Use {@link all} for the typed concepts and {@link documents}
   * for this form.
   */
  concepts: Document[] = [];
  /**
   * Bundle-relative directory (`""` = root) → its parsed `index.md`. Use
   * {@link indexFor} to get a synthesized index for a directory that has none.
   */
  indexes = new Map<string, Index>();
  /** Bundle-relative directory (`""` = root) → its `log.md`. */
  logs = new Map<string, Log>();
  /** The bundle-relative paths of non-Markdown files (§3.2). */
  assets: string[] = [];
  /**
   * The `.md` files that are not concepts: no frontmatter, no type, or a
   * frontmatter block that does not parse.
   */
  skipped: string[] = [];
  /** Every non-fatal issue found while loading. */
  warnings: string[] = [];

  /** @internal */
  [okfState]: BundleState = { files: [], ix: new BundleIndex(), computations: new Map() };

  #outAdj: Map<string, string[]> | undefined;
  #inAdj: Map<string, string[]> | undefined;
  #byId: Map<string, Concept> | undefined;

  /** The concepts as `Document`s for retrieval, in path order. */
  documents(): Document[] {
    return this.all.map((c) => c.document());
  }

  // ── Lookup and the directory hierarchy (§3) ──────────────────────────────

  /** The concept with the given id, or `undefined` when the bundle has none. */
  lookup(id: string): Concept | undefined {
    if (!this.#byId) {
      this.#byId = new Map();
      for (const c of this.all) this.#byId.set(c.id, c);
    }
    return this.#byId.get(id);
  }

  /**
   * The `Document` form of the concept with the given id.
   *
   * @deprecated Use {@link lookup} for the typed concept; its `document()`
   * method gives this form.
   */
  concept(id: string): Document | undefined {
    return this.lookup(id)?.document();
  }

  /** The ids of concepts directly in `dir` (not in a subdirectory), sorted. */
  children(dir: string): string[] {
    const base = normalizeDir(dir);
    return this.all
      .map((c) => c.id)
      .filter((id) => dirOfId(id) === base)
      .sort();
  }

  /**
   * The immediate subdirectories of `dir`, sorted. A directory exists if any
   * concept, `index.md` or `log.md` lives beneath it.
   */
  dirs(dir: string): string[] {
    const base = normalizeDir(dir);
    const all = new Set<string>();
    const add = (d: string) => {
      for (let cur = d; cur !== ""; cur = dirOfId(cur)) all.add(cur);
    };
    for (const c of this.all) add(dirOfId(c.id));
    for (const d of this.indexes.keys()) add(d);
    for (const d of this.logs.keys()) add(d);
    return [...all].filter((d) => dirOfId(d) === base).sort();
  }

  /** The directory that directly contains `conceptId` (`""` = root). */
  parent(conceptId: string): string {
    return dirOfId(conceptId);
  }

  // ── The bundle graph (§6.4) ──────────────────────────────────────────────

  #graph(): { out: Map<string, string[]>; in: Map<string, string[]> } {
    if (!this.#outAdj || !this.#inAdj) {
      const out = new Map<string, string[]>();
      const inn = new Map<string, string[]>();
      for (const c of this.all) {
        const links = c[okfState]?.links ?? [];
        out.set(c.id, links);
        for (const o of links) {
          const list = inn.get(o);
          if (list) list.push(c.id);
          else inn.set(o, [c.id]);
        }
      }
      this.#outAdj = out;
      this.#inAdj = inn;
    }
    return { out: this.#outAdj, in: this.#inAdj };
  }

  /** The concept ids that `conceptId` links to (forward edges), in document order. */
  outlinks(conceptId: string): string[] {
    return [...(this.#graph().out.get(conceptId) ?? [])];
  }

  /** The concept ids that link to `conceptId` (reverse edges), sorted. */
  inlinks(conceptId: string): string[] {
    return [...(this.#graph().in.get(conceptId) ?? [])].sort();
  }

  /**
   * Every concept reachable from `conceptId` within `depth` forward hops
   * (depth 1 = direct outlinks, depth 2 also their outlinks, …), in
   * breadth-first discovery order and excluding the seed. `depth <= 0` → `[]`.
   */
  neighborhood(conceptId: string, depth: number): string[] {
    if (depth <= 0) return [];
    const { out } = this.#graph();
    const seen = new Set<string>([conceptId]);
    const result: string[] = [];
    let frontier = [conceptId];
    for (let d = 0; d < depth && frontier.length > 0; d++) {
      const next: string[] = [];
      for (const id of frontier) {
        for (const nb of out.get(id) ?? []) {
          if (seen.has(nb)) continue;
          seen.add(nb);
          result.push(nb);
          next.push(nb);
        }
      }
      frontier = next;
    }
    return result;
  }

  /** @internal Adjacency for the graph expander. */
  adjacency(id: string, includeInlinks: boolean): string[] {
    const { out, in: inn } = this.#graph();
    const fwd = out.get(id) ?? [];
    return includeInlinks ? [...fwd, ...(inn.get(id) ?? [])] : fwd;
  }

  // ── Progressive disclosure (§8) ──────────────────────────────────────────

  /** The directory's `index.md` when present, otherwise a synthesized one (`synthesized === true`). */
  indexFor(dir: string): Index {
    const base = normalizeDir(dir);
    return this.indexes.get(base) ?? this.synthesizeIndex(base);
  }

  /**
   * Build an {@link Index} for a directory that has no `index.md` (§8 lets a
   * consumer make one). The body uses §8's entry format,
   * `* [Title](relative-url) - description`, listing the immediate
   * subdirectories, then the concepts directly in the directory.
   */
  synthesizeIndex(dir: string): Index {
    const base = normalizeDir(dir);
    const title = dirTitle(base);
    const lines: string[] = [`# ${title}`, ""];
    for (const sub of this.dirs(base)) lines.push(`* [${lastSegment(sub)}](${escapePath(lastSegment(sub))}/)`);
    for (const id of this.children(base)) {
      const c = this.lookup(id)!;
      let line = `* [${c.displayTitle()}](${escapePath(lastSegment(id))}.md)`;
      if (c.description !== "") line += ` - ${c.description}`;
      lines.push(line);
    }
    return { dir: base, title, description: "", version: "", body: trimSpace(lines.join("\n")), synthesized: true };
  }

  // ── Citations and computations ───────────────────────────────────────────

  /**
   * How a concept attributes its claims. For a v0.3 concept that is one
   * citation per distinct footnote label, in order of first use, joined to
   * the matching sources entry. A concept with no sources and no footnotes
   * falls back to its v0.1 `# Citations` list (Appendix B).
   */
  citations(conceptId: string): Citation[] {
    const c = this.lookup(conceptId);
    return c ? conceptCitations(c) : [];
  }

  /**
   * The computation of an Attested Computation concept (§10.3): the file its
   * `computation` field names, or else the first fenced code block of its
   * Computation section. `undefined` when the concept is not an Attested
   * Computation or the computation is missing, in which case the concept is
   * not attestable.
   */
  computation(conceptId: string): ComputationSource | undefined {
    return this[okfState].computations.get(conceptId);
  }

  /**
   * Whether values from an Attested Computation may be shown as attested:
   * the concept has a runtime, an attester and a computation (§10.2, §10.3).
   * A consumer must also run the attester and see it pass before it shows a
   * value as attested.
   */
  attestable(conceptId: string): boolean {
    const c = this.lookup(conceptId);
    if (!c || c.type !== TypeAttestedComputation || c.runtime === "" || !c.attester) return false;
    return this[okfState].computations.has(conceptId);
  }

  // ── Validation ───────────────────────────────────────────────────────────

  /**
   * Check the bundle against OKF v0.3 and return every finding, ordered by
   * file. The loader never rejects a bundle; this is the strict counterpart a
   * producer or CI runs before publishing. Uses the current time for
   * `stale_after` checks.
   */
  validate(): Problem[] {
    return validateBundle(this, new Date());
  }

  /** {@link validate} with an explicit "now" for `stale_after` checks. */
  validateAt(now: Date): Problem[] {
    return validateBundle(this, now);
  }
}

// ── Loading ─────────────────────────────────────────────────────────────────

/** Reads one bundle-relative file; throws when it cannot. */
type ReadFn = (rel: string) => string;

/**
 * Read a complete OKF bundle from a directory. Only an unreadable bundle root
 * is an error; everything else is reported through {@link Bundle.warnings},
 * because consumers never reject a bundle (§11.2). Dot-paths are not part of
 * the bundle, and symbolic links that leave the bundle root are not followed
 * (§3.2).
 */
export function loadBundle(root: string): Bundle {
  if (!statSync(root).isDirectory()) throw new Error(`okf: ${root} is not a directory`);
  const rootReal = realpathSync(root);
  const b = new Bundle();
  const { ix } = b[okfState];
  const mdPaths: string[] = [];
  const walk = (rel: string) => {
    let entries: string[];
    try {
      entries = readdirSync(rel === "" ? root : join(root, ...rel.split("/"))).sort();
    } catch (e) {
      if (rel === "") throw e;
      b.warnings.push(`${rel}: ${errorText(e)}`);
      return;
    }
    for (const name of entries) {
      // Dot-paths are not part of the bundle (§3.2).
      if (name.startsWith(".")) continue;
      const childRel = rel === "" ? name : `${rel}/${name}`;
      let isDir = false;
      try {
        isDir = lstatSync(join(root, ...childRel.split("/"))).isDirectory();
      } catch (e) {
        b.warnings.push(`${childRel}: ${errorText(e)}`);
        continue;
      }
      if (isDir) {
        ix.dirs.add(childRel);
        walk(childRel);
        continue;
      }
      ix.files.add(childRel);
      if (childRel.endsWith(".md")) mdPaths.push(childRel);
      else b.assets.push(childRel);
    }
  };
  walk("");
  const read: ReadFn = (rel) => {
    const abs = join(root, ...rel.split("/"));
    const real = realpathSync(abs);
    if (real !== rootReal && !real.startsWith(rootReal + sep)) throw new Error(`openat ${rel}: path escapes from parent`);
    return readFileSync(real, "utf8");
  };
  return finishLoad(b, mdPaths, read);
}

/**
 * {@link loadBundle} over an in-memory file map (embedded bundles, tests):
 * bundle-relative, forward-slash paths → file contents.
 */
export function loadBundleFiles(files: BundleFiles): Bundle {
  const b = new Bundle();
  const { ix } = b[okfState];
  const mdPaths: string[] = [];
  const contents = new Map<string, string>();
  for (const [key, text] of Object.entries(files)) {
    const rel = joinPath(key.replace(/^\/+/, ""));
    if (rel === "" || rel === "." || rel.startsWith("../") || rel === "..") continue;
    if (rel.split("/").some((seg) => seg.startsWith("."))) continue;
    contents.set(rel, text);
  }
  for (const rel of [...contents.keys()].sort()) {
    for (let d = dirOfId(rel); d !== ""; d = dirOfId(d)) ix.dirs.add(d);
    ix.files.add(rel);
    if (rel.endsWith(".md")) mdPaths.push(rel);
    else b.assets.push(rel);
  }
  return finishLoad(b, mdPaths, (rel) => {
    const text = contents.get(rel);
    if (text === undefined) throw new Error(`open ${rel}: file does not exist`);
    return text;
  });
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function finishLoad(b: Bundle, mdPaths: string[], read: ReadFn): Bundle {
  const st = b[okfState];
  mdPaths.sort();
  b.assets.sort();
  // The root index comes first: its okf_version decides whether the v0.2
  // compatibility rules apply (§12.1).
  const haveRoot = st.ix.files.has("index.md");
  if (haveRoot) {
    try {
      const idx = parseIndex("", read("index.md"));
      b.indexes.set("", idx);
      b.version = idx.version;
    } catch (e) {
      b.warnings.push(`index.md: ${errorText(e)}`);
    }
  }
  st.ix.rootFallback = rootFallbackFor(b.version);
  b.warnings.push(...versionWarnings(b.version, haveRoot));

  for (const rel of mdPaths) {
    switch (basePath(rel)) {
      case "index.md": {
        if (rel === "index.md") continue;
        try {
          const idx = parseIndex(dirOfId(rel.slice(0, -3)), read(rel));
          b.indexes.set(idx.dir, idx);
        } catch (e) {
          b.warnings.push(`${rel}: ${errorText(e)}`);
        }
        break;
      }
      case "log.md": {
        try {
          const lg = parseLog(dirOfId(rel.slice(0, -3)), read(rel));
          b.logs.set(lg.dir, lg);
        } catch (e) {
          b.warnings.push(`${rel}: ${errorText(e)}`);
        }
        break;
      }
      default:
        readConcept(b, rel, read);
    }
  }
  linkConcepts(b);
  locateComputations(b, read);
  b.concepts = b.documents();
  b[okfState].loaded = new Map(b.documents().map((d) => [documentId(d), d]));
  return b;
}

/** Read one non-reserved Markdown file and, when it is a concept (§3.2), decode it. */
function readConcept(b: Bundle, rel: string, read: ReadFn): void {
  const f: MdFile = { path: rel, fm: readFrontmatter(""), concept: undefined, decode: [], readError: false };
  b[okfState].files.push(f);
  let text: string;
  try {
    text = read(rel);
  } catch (e) {
    f.readError = true;
    b.warnings.push(`${rel}: ${errorText(e)}`);
    return;
  }
  f.fm = readFrontmatter(text);
  const skip = (why: string) => {
    b.skipped.push(rel);
    b.warnings.push(`${rel}: ${why}`);
  };
  switch (f.fm.state) {
    case "absent":
      skip("not a concept: the file has no frontmatter");
      return;
    case "invalid":
      skip(`not a concept: frontmatter does not parse as a YAML mapping: ${f.fm.problem}`);
      return;
    case "duplicate":
      skip(`not a concept: frontmatter repeats the key ${f.fm.dupKey}`);
      return;
  }
  const typ = mapGet(f.fm.node, "type");
  const v = scalar(typ);
  if (v === undefined || !isStr(typ) || trimSpace(v) === "") {
    skip("not a concept: the frontmatter has no non-empty type");
    return;
  }
  const { concept, problems } = decodeConcept(rel.slice(0, -3), f.fm);
  f.concept = concept;
  f.decode = problems;
  b.all.push(concept);
  for (const p of problems) b.warnings.push(`${rel}: ${p.message}`);
}

/** A path-field value of a concept (§6.2). @internal */
export interface PathField {
  name: string;
  value: string;
}

/**
 * A concept's path-field values. A `sources[].resource` holding whitespace
 * is a scope descriptor, not a path (§5.1). @internal
 */
export function pathFields(c: Concept): PathField[] {
  const out: PathField[] = [];
  const add = (name: string, v: string | undefined) => {
    if (v !== undefined && v !== "") out.push({ name, value: v });
  };
  add("resource", c.resource);
  c.sources.forEach((s, i) => {
    if (!/[ \t\n]/.test(s.resource)) add(`sources[${i}].resource`, s.resource);
  });
  add("computation", c.computation);
  if (c.executor) add("executor.resource", c.executor.resource);
  if (c.attester) add("attester.resource", c.attester.resource);
  add("superseded_by", c.supersededBy);
  return out;
}

/** Resolve every concept's links and path fields into graph edges (§6.4). */
function linkConcepts(b: Bundle): void {
  const { ix } = b[okfState];
  const isConcept = new Set(b.all.map((c) => `${c.id}.md`));
  for (const c of b.all) {
    const st = conceptState(c);
    st.links = [];
    st.supersededId = "";
    const from = `${c.id}.md`;
    const seen = new Set<string>([c.id]);
    const add = (target: string) => {
      const id = target.endsWith(".md") ? target.slice(0, -3) : target;
      if (isConcept.has(target) && !seen.has(id)) {
        seen.add(id);
        st.links.push(id);
      }
    };
    for (const l of bodyLinks(c.body)) {
      const [target, kind] = ix.resolve(from, l.target, false);
      if (kind === "found") add(target);
      else if (kind === "missing") b.warnings.push(`${from}: broken link -> ${l.target}`);
    }
    for (const f of pathFields(c)) {
      const [target, kind] = ix.resolve(from, f.value, true);
      if (kind === "found" || kind === "fallback") add(target);
    }
    if (c.supersededBy !== "") {
      const [target, kind] = ix.resolve(from, c.supersededBy, true);
      if ((kind === "found" || kind === "fallback") && isConcept.has(target)) st.supersededId = target.slice(0, -3);
    }
  }
}

/**
 * Find the computation of every Attested Computation concept and read
 * computation files, so the bundle holds no open file system after loading.
 */
function locateComputations(b: Bundle, read: ReadFn): void {
  const { ix, computations } = b[okfState];
  for (const c of b.all) {
    if (c.type !== TypeAttestedComputation) continue;
    if (c.computation !== "") {
      const [target, kind] = ix.resolve(`${c.id}.md`, c.computation, true);
      if ((kind !== "found" && kind !== "fallback") || !ix.files.has(target)) continue;
      try {
        computations.set(c.id, { path: target, info: "", code: read(target) });
      } catch (e) {
        b.warnings.push(`${c.id}.md: computation ${c.computation}: ${errorText(e)}`);
      }
      continue;
    }
    const blocks = computationBlocks(c.body);
    if (blocks.length > 0) computations.set(c.id, { path: "", info: blocks[0]!.info, code: blocks[0]!.code });
  }
}

/** A missing or unfamiliar okf_version. Consumers still read the bundle best-effort (§12). */
function versionWarnings(version: string, haveRoot: boolean): string[] {
  if (!haveRoot) return ["no root index.md: okf_version unknown"];
  if (version === "") return ["index.md: missing okf_version"];
  const v = versionTuple(version);
  if (v === undefined || compareVersion(v, versionTuple(SpecVersion)!) > 0) {
    return [`index.md: okf_version ${version} is newer than or unknown to this module (${SpecVersion}); reading it best-effort`];
  }
  return [];
}

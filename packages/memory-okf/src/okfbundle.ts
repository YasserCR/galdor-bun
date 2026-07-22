/**
 * The whole-bundle view: concepts plus the navigational and historical
 * material the OKF spec layers on top of them — per-directory `index.md`
 * progressive disclosure (§6), `log.md` change history (§7), citations (§8),
 * the declared `okf_version` (§11), the link graph (§5) and the directory
 * hierarchy (§3).
 *
 * `load` remains the concept-only entry point; {@link loadBundle} is the whole
 * picture.
 */

import type { Document } from "@galdor/core/memory";
import {
  type BundleFiles,
  buildConcepts,
  classifyFiles,
  dirOfId,
  lastSegment,
  MetaConceptID,
  MetaDesc,
  MetaOutlinks,
  MetaTitle,
  normalizeDir,
  readBundleDir,
} from "./bundle.ts";
import { type Citation, parseCitations } from "./citations.ts";
import { dirTitle, type Index, type Log, parseIndexFile, parseLogFile } from "./indexfile.ts";
import { type Problem, validateBundle } from "./validate.ts";

/**
 * The OKF spec major version this package targets (v0.1). A bundle declaring
 * a newer major still loads (permissive consumption), but the loader and
 * `validate` flag it so a consumer knows it may be reading a format it only
 * partially understands.
 */
export const SUPPORTED_MAJOR = "0";

/** The major component of a dotted version (`"0.1"` → `"0"`). @internal */
export function majorOf(version: string): string {
  const dot = version.indexOf(".");
  return dot >= 0 ? version.slice(0, dot) : version;
}

/**
 * A fully-parsed OKF bundle. Everything a bundle surfaces beyond the concepts
 * is optional per the spec's permissive consumption model: a broken link, a
 * missing `okf_version` or a malformed `log.md` is a warning (or a `validate`
 * problem), never a load error.
 */
export class Bundle {
  /** The `okf_version` declared in the root `index.md` (§11), or `""`. */
  readonly version: string;
  /** The retrievable documents, exactly what `load` returns. */
  readonly concepts: Document[];
  /** Bundle-relative directory (`""` = root) → its parsed `index.md`. */
  readonly indexes: ReadonlyMap<string, Index>;
  /** Bundle-relative directory → its parsed `log.md`. */
  readonly logs: ReadonlyMap<string, Log>;
  /** Every non-fatal issue found while loading. */
  readonly warnings: string[];
  /** Concepts lacking a frontmatter block — a §9 rule-1 fact. @internal */
  readonly noFrontmatter: string[];

  #outAdj: Map<string, string[]> | undefined;
  #inAdj: Map<string, string[]> | undefined;
  #byId: Map<string, Document> | undefined;

  /** @internal Build through {@link loadBundle} / {@link loadBundleFiles}. */
  constructor(fields: {
    version: string;
    concepts: Document[];
    indexes: Map<string, Index>;
    logs: Map<string, Log>;
    warnings: string[];
    noFrontmatter: string[];
  }) {
    this.version = fields.version;
    this.concepts = fields.concepts;
    this.indexes = fields.indexes;
    this.logs = fields.logs;
    this.warnings = fields.warnings;
    this.noFrontmatter = fields.noFrontmatter;
  }

  // ── The link graph (§5) ────────────────────────────────────────────────

  #graph(): { out: Map<string, string[]>; in: Map<string, string[]> } {
    if (!this.#outAdj || !this.#inAdj) {
      const out = new Map<string, string[]>();
      const inn = new Map<string, string[]>();
      for (const c of this.concepts) {
        const id = c.metadata?.[MetaConceptID] ?? c.id;
        const outs = splitCsv(c.metadata?.[MetaOutlinks] ?? "");
        out.set(id, outs);
        for (const o of outs) inn.set(o, [...(inn.get(o) ?? []), id]);
      }
      this.#outAdj = out;
      this.#inAdj = inn;
    }
    return { out: this.#outAdj, in: this.#inAdj };
  }

  /** Concept ids that `conceptId` links to (forward edges), in document order. */
  outlinks(conceptId: string): string[] {
    return [...(this.#graph().out.get(conceptId) ?? [])];
  }

  /** Concept ids that link to `conceptId` (reverse edges), sorted. */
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

  /** @internal Adjacency access for the graph expander. */
  adjacency(id: string, includeInlinks: boolean): string[] {
    const { out, in: inn } = this.#graph();
    const fwd = out.get(id) ?? [];
    return includeInlinks ? [...fwd, ...(inn.get(id) ?? [])] : fwd;
  }

  // ── Directory hierarchy (§3) ───────────────────────────────────────────

  /** The loaded document for a concept id, or `undefined`. */
  concept(id: string): Document | undefined {
    if (!this.#byId) {
      this.#byId = new Map(this.concepts.map((c) => [c.metadata?.[MetaConceptID] ?? c.id, c]));
    }
    return this.#byId.get(id);
  }

  /** Ids of concepts living directly in `dir` (not in a subdirectory), sorted. */
  children(dir: string): string[] {
    const base = normalizeDir(dir);
    return this.concepts
      .map((c) => c.metadata?.[MetaConceptID] ?? c.id)
      .filter((id) => dirOfId(id) === base)
      .sort();
  }

  /** Immediate subdirectories of `dir`, sorted. */
  dirs(dir: string): string[] {
    const base = normalizeDir(dir);
    const all = this.#allDirs();
    return [...all].filter((d) => dirOfId(d) === base).sort();
  }

  /** The directory that directly contains `conceptId` (`""` = root). */
  parent(conceptId: string): string {
    return dirOfId(conceptId);
  }

  #allDirs(): Set<string> {
    const dirs = new Set<string>();
    const add = (d: string) => {
      let cur = d;
      while (cur !== "") {
        dirs.add(cur);
        cur = dirOfId(cur);
      }
    };
    for (const c of this.concepts) add(dirOfId(c.metadata?.[MetaConceptID] ?? c.id));
    for (const d of this.indexes.keys()) add(d);
    for (const d of this.logs.keys()) add(d);
    return dirs;
  }

  // ── Progressive disclosure (§6) ────────────────────────────────────────

  /**
   * The directory's `index.md` when present, otherwise a synthesized one
   * (`index.synthesized === true`).
   */
  indexFor(dir: string): Index {
    const base = normalizeDir(dir);
    return this.indexes.get(base) ?? this.synthesizeIndex(base);
  }

  /**
   * Build an {@link Index} for a directory on the fly, for when no `index.md`
   * exists (§6 lets a consumer synthesize progressive disclosure). The body
   * follows §6's entry format — `* [Title](relative-url) - description` —
   * listing the immediate subdirectories first, then the direct-child
   * concepts. Only direct children are considered, mirroring what a real
   * `index.md` conventionally lists.
   */
  synthesizeIndex(dir: string): Index {
    const base = normalizeDir(dir);
    const title = dirTitle(base);
    const lines: string[] = [`# ${title}`, ""];
    for (const sub of this.dirs(base)) {
      lines.push(`* [${lastSegment(sub)}](${lastSegment(sub)}/)`);
    }
    for (const id of this.children(base)) {
      const c = this.concept(id);
      const entryTitle = c?.metadata?.[MetaTitle] || lastSegment(id);
      const desc = c?.metadata?.[MetaDesc] ?? "";
      lines.push(`* [${entryTitle}](${lastSegment(id)}.md)${desc !== "" ? ` - ${desc}` : ""}`);
    }
    return { dir: base, title, description: "", version: "", body: lines.join("\n").trim(), synthesized: true };
  }

  // ── Citations (§8) ─────────────────────────────────────────────────────

  /** The parsed `# Citations` section of a concept, in order (`[]` if none). */
  citations(conceptId: string): Citation[] {
    const c = this.concept(conceptId);
    return c ? parseCitations(c.text) : [];
  }

  // ── Conformance (§9) ───────────────────────────────────────────────────

  /**
   * Check the bundle against the spec's conformance rules and authoring
   * recommendations. The loader never rejects; this is the strict counterpart
   * a producer or CI runs before publishing. See `validate.ts` for the rules.
   */
  validate(): Problem[] {
    return validateBundle(this);
  }
}

/**
 * Read a complete OKF bundle from a directory on disk: concepts, `index.md` /
 * `log.md` reserved files, and the declared spec version. Only an unreadable
 * bundle root is a hard error; everything else surfaces through
 * {@link Bundle.warnings} (permissive consumption).
 */
export function loadBundle(root: string): Bundle {
  return loadBundleFiles(readBundleDir(root));
}

/** {@link loadBundle} over an in-memory file map (embedded bundles, tests). */
export function loadBundleFiles(files: BundleFiles): Bundle {
  const { concepts, indexes, logs } = classifyFiles(files);
  const { documents, warnings, noFrontmatter } = buildConcepts(files, concepts);

  const indexMap = new Map<string, Index>();
  for (const p of indexes) {
    const idx = parseIndexFile(p, files[p] ?? "");
    indexMap.set(idx.dir, idx);
  }
  const logMap = new Map<string, Log>();
  for (const p of logs) {
    const lg = parseLogFile(p, files[p] ?? "");
    logMap.set(lg.dir, lg);
  }

  // okf_version lives in the root index.md (§11); its absence or an
  // unfamiliar major is a best-effort miss, not an error.
  let version = "";
  const rootIdx = indexMap.get("");
  if (rootIdx) {
    version = rootIdx.version;
    if (version === "") {
      warnings.push("index.md: missing okf_version");
    } else if (majorOf(version) !== SUPPORTED_MAJOR) {
      warnings.push(`index.md: okf_version ${version} has an unsupported major (this package targets ${SUPPORTED_MAJOR}.x)`);
    }
  } else {
    warnings.push("no root index.md: okf_version unknown");
  }

  return new Bundle({ version, concepts: documents, indexes: indexMap, logs: logMap, warnings, noFrontmatter });
}

function splitCsv(s: string): string[] {
  if (s === "") return [];
  return s
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t !== "");
}

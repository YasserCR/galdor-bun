/**
 * `@galdor/memory-okf` reads, searches, writes and validates Open Knowledge
 * Format (OKF) v0.3 bundles: knowledge kept as Markdown files with YAML
 * frontmatter in a git-versioned directory tree. A concept is a `.md` file
 * whose frontmatter has a `type`; links and path fields between concepts form
 * a directed graph.
 *
 * # Reading
 *
 * {@link loadBundle} reads a bundle into a {@link Bundle}. Its concepts, in
 * `all`, are typed: every frontmatter key the specification defines has a
 * field (provenance in `sources`, trust in `generated` and `verified`,
 * lifecycle in `status`, `supersededBy` and `staleAfter`, and the Attested
 * Computation contract), and keys it does not define are kept in `extensions`
 * at every level. Values of an unexpected shape never fail a load: blank
 * values are absent, one item is a list of one, a scalar tag is one tag, and
 * incomplete family entries are dropped with a warning. Markdown files that
 * are not concepts are listed in `skipped`, other files in `assets`.
 *
 * `Concept.trust()` computes the trust tier from current verification events
 * only, `Concept.stale()` applies `stale_after` (an unparseable value is never
 * fresh), and `Concept.current()` tells draft and stable concepts from
 * deprecated ones. `Bundle.citations` joins footnotes to sources,
 * `Bundle.computation` locates an Attested Computation's code, and
 * `Bundle.attestable` checks that a value from it may be attested.
 *
 * Links resolve from the file's directory, or from the bundle root when they
 * start with "/"; values outside the root are external and never read.
 * Bundles that declare okf_version 0.2 or earlier, or none, also resolve bare
 * path fields from the root, and every bundle falls back to the v0.1
 * `timestamp` key and `# Citations` list when the newer field is absent.
 *
 * # Retrieval
 *
 * {@link load} returns the concepts as `Document`s with their frontmatter
 * summarized under the `Meta*` keys. {@link chunkConcepts} turns them into
 * retrieval chunks concept-first, and {@link OkfStore} indexes the chunks for
 * BM25 retrieval with galdor's code-aware tokenizer. The store applies OKF
 * filters the core `Query` contract cannot express (tags, generation time,
 * current status, minimum trust tier, freshness) through reserved filter
 * keys. {@link open} is `load` + `chunkConcepts` + {@link newStore}. Compose
 * a store with a dense source under `HybridRetriever` for hybrid search.
 *
 * Three ReAct-callable tools sit on top: {@link newSearchTool} finds concepts
 * by text and reports each hit's status, trust tier and replacement,
 * {@link newBrowseTool} walks the directory tree and its `index.md` files,
 * and {@link newReadTool} reads one concept in full with its links.
 * {@link GraphExpander} appends a hit's graph neighbors to retrieval results.
 *
 * # Writing and validating
 *
 * {@link marshalConcept} renders a concept as Markdown. For a concept read
 * from a file it rewrites only the frontmatter keys whose values changed and
 * leaves every other line as written; an untouched concept comes back byte
 * for byte. {@link writeBundle} writes a whole bundle, keeping the
 * bundle-root `index.md` frontmatter. `Bundle.validate` is the strict
 * counterpart of the permissive loader: it reports conformance errors,
 * warnings and info findings with the codes of the reference validator, for a
 * producer or CI to gate on with {@link hasErrors}.
 */

import type { Chunk, Query, Result, Store } from "@galdor/core/memory";
import { Bm25Store } from "@galdor/core/memory";
import { defineTool } from "@galdor/core/tool";
import { z } from "zod";
import { chunkConcepts, load } from "./bundle.ts";
import {
  instantOf,
  StatusDraft,
  StatusStable,
  staleAt,
  TrustHumanReviewed,
  TrustMachineConfirmed,
  TrustUnverified,
  trustAtLeast,
} from "./concept.ts";
import {
  MetaConceptID,
  MetaGeneratedAt,
  MetaSection,
  MetaStaleAfter,
  MetaStatus,
  MetaSupersededBy,
  MetaTags,
  MetaTitle,
  MetaTrust,
  MetaType,
  splitList,
} from "./meta.ts";
import type { Bundle } from "./okfbundle.ts";
import { lastSegment, normalizeDir, quote, trimSpace } from "./paths.ts";

export { chunkConcepts, type LoadResult, load, loadFiles } from "./bundle.ts";
export { type Citation, type ComputationSource, parseCitations, parseLegacyCitations } from "./citations.ts";
export { marshal } from "./compat.ts";
export {
  type Attester,
  Concept,
  type ConceptInit,
  currentVerifications,
  type Executor,
  type Generated,
  isHuman,
  type Parameter,
  parseTimestamp,
  type Source,
  StatusDeprecated,
  StatusDraft,
  StatusStable,
  TrustHumanReviewed,
  TrustMachineConfirmed,
  type TrustTier,
  TrustUnverified,
  TypeAttestedComputation,
  trustAtLeast,
  type Verification,
  validActor,
  type Window,
} from "./concept.ts";
export { asList, asString, type FrontmatterValue, parseFrontmatter, splitFrontmatter } from "./frontmatter.ts";
export { GraphExpander, type GraphExpanderOptions } from "./graph.ts";
export { type Index, type Log, type LogEntry, OKF_VERSION_KEY } from "./indexfile.ts";
export {
  ListSep,
  MetaConceptID,
  MetaDesc,
  MetaExtraPrefix,
  MetaGeneratedAt,
  MetaGeneratedBy,
  MetaOutlinks,
  MetaResource,
  MetaSection,
  MetaStaleAfter,
  MetaStatus,
  MetaSupersededBy,
  MetaTags,
  MetaTimestamp,
  MetaTitle,
  MetaTrust,
  MetaType,
  splitList,
} from "./meta.ts";
export { Bundle, type BundleFiles, loadBundle, loadBundleFiles, SpecVersion, SUPPORTED_MAJOR } from "./okfbundle.ts";
export { newReadTool, type ReadOutput } from "./read.ts";
export { formatProblem, hasErrors, type Problem, type Severity } from "./validate.ts";
export { marshalConcept, NoTypeError, writeBundle } from "./write.ts";

/**
 * Reserved `Query.filter` keys understood by {@link OkfStore.retrieve}. They
 * are query-time directives that the core `Query` contract (exact key/value
 * matching) cannot express, so the store applies them as post-filters:
 *
 * - {@link FilterTag} keeps results whose concept carries the tag (tags are a
 *   list; the match ignores case).
 * - {@link FilterSince} / {@link FilterUntil} keep results whose
 *   `generated.at` (or v0.1 `timestamp`) is at or after / at or before the
 *   bound. Bounds and values are §5 timestamps, compared as instants. A
 *   concept with no parseable generation time is excluded whenever either
 *   bound is set. A bound that is not a timestamp is an error.
 * - {@link FilterCurrent} (`"true"`) keeps concepts whose status is draft or
 *   stable (§5.4).
 * - {@link FilterMinTrust} keeps concepts at or above a trust tier (§5.3):
 *   `"machine-confirmed"` or `"human-reviewed"`. Another value is an error.
 * - {@link FilterFresh} (`"true"`) drops stale concepts (§5.5), including
 *   those whose `stale_after` does not parse.
 *
 * Every other filter entry ({@link MetaType}, {@link MetaStatus},
 * {@link MetaTrust}, {@link MetaSection}, …) is a metadata key pushed down to
 * the underlying store as an exact match.
 */
export const FilterTag = "tag";
export const FilterSince = "since";
export const FilterUntil = "until";
export const FilterCurrent = "current";
export const FilterMinTrust = "min_trust";
export const FilterFresh = "fresh";

const RESERVED_FILTERS = [FilterTag, FilterSince, FilterUntil, FilterCurrent, FilterMinTrust, FilterFresh];

/** The reserved filters of one query. */
interface PostFilter {
  tag: string;
  since: bigint | undefined;
  until: bigint | undefined;
  current: boolean;
  minTrust: string;
  fresh: boolean;
}

function active(f: PostFilter): boolean {
  return f.tag !== "" || f.since !== undefined || f.until !== undefined || f.current || f.minTrust !== "" || f.fresh;
}

function keep(f: PostFilter, meta: Record<string, string>, now: bigint): boolean {
  if (f.tag !== "" && !hasTag(meta[MetaTags] ?? "", f.tag)) return false;
  if (f.since !== undefined || f.until !== undefined) {
    const t = instantOf(meta[MetaGeneratedAt] ?? "");
    if (t === undefined || (f.since !== undefined && t < f.since) || (f.until !== undefined && t > f.until)) return false;
  }
  if (f.current) {
    const st = meta[MetaStatus] ?? "";
    if (st !== StatusStable && st !== StatusDraft) return false;
  }
  if (f.minTrust !== "" && !trustAtLeast(meta[MetaTrust] ?? "", f.minTrust)) return false;
  if (f.fresh && staleAt(meta[MetaStaleAfter] ?? "", now).stale) return false;
  return true;
}

function hasTag(list: string, want: string): boolean {
  const w = want.toLowerCase();
  return splitList(list).some((t) => t.toLowerCase() === w);
}

/**
 * A {@link Store} over an OKF bundle — a lexical (BM25) backend. It wraps
 * galdor's native BM25 index, whose code-aware tokenizer keeps compound
 * identifiers (`customer_id`) findable both whole and by their parts, and
 * adds OKF-aware filters (tags, lifecycle, trust, staleness). Compose it with
 * a vector `Retriever` under a `HybridRetriever` for hybrid search.
 */
export class OkfStore implements Store {
  readonly #inner: Bm25Store;
  /** Returns the time used by {@link FilterFresh}. Unset means the current time. */
  now: (() => Date) | undefined;

  constructor(inner: Bm25Store) {
    this.#inner = inner;
  }

  /** Ingest additional chunks. */
  async add(chunks: Chunk[], signal?: AbortSignal): Promise<void> {
    return this.#inner.add(chunks, signal);
  }

  /**
   * Run a BM25 query. The reserved keys are applied as post-filters; every
   * other filter entry is pushed down to the underlying store as an exact
   * metadata match.
   *
   * @throws when a `since` or `until` bound is not a timestamp, or
   * `min_trust` is not a trust tier.
   */
  async retrieve(query: Query, signal?: AbortSignal): Promise<Result[]> {
    const pf: PostFilter = { tag: "", since: undefined, until: undefined, current: false, minTrust: "", fresh: false };
    let q = query;
    const filter = query.filter;
    if (filter && RESERVED_FILTERS.some((k) => Object.hasOwn(filter, k))) {
      // Copy the filter without the reserved keys so the caller's object is
      // never mutated and the store sees only real metadata keys.
      const rest: Record<string, string> = {};
      for (const [k, v] of Object.entries(filter)) {
        switch (k) {
          case FilterTag:
            pf.tag = v;
            break;
          case FilterSince:
          case FilterUntil: {
            const t = instantOf(v);
            if (t === undefined && v !== "") throw new Error(`okf: ${k} filter ${quote(v)} is not a timestamp`);
            if (k === FilterSince) pf.since = t;
            else pf.until = t;
            break;
          }
          case FilterCurrent:
            pf.current = v === "true";
            break;
          case FilterMinTrust:
            if (v === TrustUnverified || v === TrustMachineConfirmed || v === TrustHumanReviewed) pf.minTrust = v;
            else if (v !== "") throw new Error(`okf: ${FilterMinTrust} filter ${quote(v)} is not a trust tier`);
            break;
          case FilterFresh:
            pf.fresh = v === "true";
            break;
          default:
            rest[k] = v;
        }
      }
      const { filter: _reserved, ...others } = query;
      q = Object.keys(rest).length > 0 ? { ...others, filter: rest } : others;
    }
    const res = await this.#inner.retrieve(q, signal);
    if (!active(pf)) return res;
    const now = BigInt((this.now ? this.now() : new Date()).getTime()) * 1_000_000n;
    return res.filter((r) => keep(pf, r.chunk.metadata ?? {}, now));
  }

  /** Remove every chunk of a concept. */
  async delete(documentId: string, signal?: AbortSignal): Promise<void> {
    return this.#inner.delete(documentId, signal);
  }

  /** Release the underlying store. */
  async close(): Promise<void> {
    return this.#inner.close();
  }

  /** Number of indexed chunks. Useful for tests and CLIs. */
  len(): number {
    return this.#inner.len();
  }
}

/**
 * Build an in-memory BM25 store from pre-chunked concepts (typically the
 * output of {@link chunkConcepts}). The caller owns {@link OkfStore.close}.
 */
export async function newStore(chunks: Chunk[]): Promise<OkfStore> {
  const inner = new Bm25Store();
  try {
    await inner.add(chunks);
  } catch (e) {
    await inner.close();
    throw e;
  }
  return new OkfStore(inner);
}

/**
 * Load an OKF bundle from a directory and return a ready BM25 store. It is
 * {@link load} + {@link chunkConcepts} + {@link newStore}; use the pieces
 * directly when you also need the documents (e.g. to build a second,
 * vector-backed source for hybrid retrieval), and {@link loadBundle} when you
 * need the graph, navigation, history or validation.
 */
export async function open(root: string): Promise<OkfStore> {
  return newStore(chunkConcepts(load(root).documents));
}

/** One result row returned by the search tool. */
export interface SearchHit {
  concept_id: string;
  title: string;
  type: string;
  score: number;
  snippet: string;
  /** The effective status (§5.4). */
  status?: string;
  /** The trust tier (§5.3). */
  trust?: string;
  /** The date after which the content needs checking. */
  stale_after?: string;
  /** Names the concept that replaces a deprecated one. */
  superseded_by?: string;
}

/** `yaml.v3`-style integer property: `{"type": "integer"}` in the JSON Schema, with no range bounds. */
const integer = () =>
  z
    .number()
    .refine((v) => Number.isInteger(v), { message: "expected an integer" })
    .meta({ type: "integer" });

/**
 * Wrap a retrieval source as a ReAct-callable tool so an agent can query an
 * OKF bundle by text, optionally narrowing by type, tag, generation time,
 * section, lifecycle, trust tier or freshness. Pass an {@link OkfStore} so
 * the OKF-specific filters are honored. Each hit carries its status, trust
 * tier, `stale_after` and replacement, so the agent can weigh what it reads.
 *
 * @example
 * ```ts
 * const store = await open("./bundle");
 * const answer = await run({ provider, model, tools: new Registry(newSearchTool(store)) }, "What is MRR?");
 * ```
 */
export function newSearchTool(store: Store) {
  return defineTool({
    name: "okf_search",
    description:
      "Search the Open Knowledge Format bundle for concepts relevant to a query. " +
      'Optionally filter by concept type (e.g. Metric, "Warehouse Table"), tag, ' +
      "generation time, current status, minimum trust tier or freshness. " +
      "Each hit reports its status, trust tier and replacement when deprecated.",
    // Properties are declared in alphabetical order so the JSON Schema lists
    // them the way the Go module does.
    input: z.object({
      current_only: z.boolean().optional(),
      fresh_only: z.boolean().optional(),
      k: integer().optional(),
      min_trust: z.string().optional(),
      query: z.string(),
      section: z.string().optional(),
      since: z.string().optional(),
      tag: z.string().optional(),
      type: z.string().optional(),
      until: z.string().optional(),
    }),
    handler: async (input): Promise<{ hits: SearchHit[] }> => {
      const filter: Record<string, string> = {};
      const set = (k: string, v: string | undefined) => {
        if (v) filter[k] = v;
      };
      set(MetaType, input.type);
      set(FilterTag, input.tag);
      set(FilterSince, input.since);
      set(FilterUntil, input.until);
      set(MetaSection, input.section);
      set(FilterMinTrust, input.min_trust);
      if (input.current_only) filter[FilterCurrent] = "true";
      if (input.fresh_only) filter[FilterFresh] = "true";
      const q: Query = { text: input.query, ...(input.k ? { k: input.k } : {}), ...(Object.keys(filter).length > 0 ? { filter } : {}) };
      const res = await store.retrieve(q);
      return {
        hits: res.map((r) => {
          const m = r.chunk.metadata ?? {};
          const hit: SearchHit = {
            concept_id: m[MetaConceptID] ?? "",
            title: m[MetaTitle] ?? "",
            type: m[MetaType] ?? "",
            score: r.score,
            snippet: snippet(r.chunk.text),
          };
          if (m[MetaStatus]) hit.status = m[MetaStatus];
          if (m[MetaTrust]) hit.trust = m[MetaTrust];
          if (m[MetaStaleAfter]) hit.stale_after = m[MetaStaleAfter];
          if (m[MetaSupersededBy]) hit.superseded_by = m[MetaSupersededBy];
          return hit;
        }),
      };
    },
  });
}

/** One concept listed by the browse tool. */
export interface BrowseChild {
  concept_id: string;
  title: string;
  type?: string;
  description?: string;
  /** The effective status (§5.4): draft, stable, deprecated, or an unknown value as written. */
  status?: string;
}

/** What the browse tool returns: the directory's index (real or synthesized), its subdirectories, and the concepts directly inside it. */
export interface BrowseOutput {
  dir: string;
  title?: string;
  description?: string;
  /** True when no `index.md` exists for `dir` and the index was generated on the fly (§8 progressive disclosure). */
  synthesized: boolean;
  subdirs?: string[];
  concepts?: BrowseChild[];
}

/**
 * Wrap a {@link Bundle} as a ReAct-callable navigation tool: given a
 * directory, it returns that directory's progressive-disclosure index, its
 * subdirectories and its direct concepts. It is the browsing complement to
 * {@link newSearchTool}: search finds concepts by text, browse walks the tree.
 */
export function newBrowseTool(bundle: Bundle) {
  return defineTool({
    name: "okf_browse",
    description:
      "Browse the Open Knowledge Format bundle's directory tree. Given a " +
      "directory (empty for the bundle root), returns its subdirectories, " +
      "the concepts directly inside it, and the directory's index. Use it " +
      "to explore what a bundle contains before searching.",
    input: z.object({
      dir: z.string().optional(),
    }),
    handler: async ({ dir }): Promise<BrowseOutput> => {
      const base = normalizeDir(dir ?? "");
      const idx = bundle.indexFor(base);
      const out: BrowseOutput = { dir: base, synthesized: idx.synthesized };
      if (idx.title !== "") out.title = idx.title;
      if (idx.description !== "") out.description = idx.description;
      const subdirs = bundle.dirs(base);
      if (subdirs.length > 0) out.subdirs = subdirs;
      const concepts: BrowseChild[] = bundle.children(base).map((id) => {
        const c = bundle.lookup(id);
        if (!c) return { concept_id: id, title: lastSegment(id) };
        const child: BrowseChild = { concept_id: id, title: c.displayTitle() };
        if (c.type !== "") child.type = c.type;
        if (c.description !== "") child.description = c.description;
        child.status = c.effectiveStatus();
        return child;
      });
      if (concepts.length > 0) out.concepts = concepts;
      return out;
    },
  });
}

/**
 * The first substantive line of a chunk (skipping the folded header, Markdown
 * headings, table rows and fences) for display.
 */
function snippet(text: string): string {
  const lines = text.split("\n");
  // Skip the first line: it is the folded "title. description tags: …".
  for (let i = 1; i < lines.length; i++) {
    const s = trimSpace(lines[i] ?? "");
    if (s === "" || s.startsWith("#") || s.startsWith("|") || s.startsWith("```")) continue;
    return s.length > 140 ? `${s.slice(0, 140)}…` : s;
  }
  return "";
}

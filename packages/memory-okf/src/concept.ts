/**
 * The typed OKF concept (§3.2, §4) and the rules that read it: trust tiers
 * (§5.3), lifecycle (§5.4, §5.5), actors (§7) and timestamps (§5).
 */

import type { Document } from "@galdor/core/memory";
import { type Citation, conceptCitations } from "./citations.ts";
import { blank, deref, type Frontmatter, generic, items, mapGet, okfState, scalar, setKey } from "./frontmatter.ts";
import {
  ListSep,
  MetaConceptID,
  MetaDesc,
  MetaExtraPrefix,
  MetaGeneratedAt,
  MetaGeneratedBy,
  MetaOutlinks,
  MetaResource,
  MetaStaleAfter,
  MetaStatus,
  MetaSupersededBy,
  MetaTags,
  MetaTitle,
  MetaTrust,
  MetaType,
} from "./meta.ts";
import { lastSegment } from "./paths.ts";
import type { Problem } from "./validate.ts";
import { goFormatFloat, type YamlNode } from "./yaml.ts";

/** One entry of a concept's `sources` list (§5.1). */
export interface Source {
  /** The footnote label that attributes claims to this source. */
  id?: string;
  /**
   * Required: an absolute URL, a bundle path, or a scope descriptor such as
   * "all queries in project X".
   */
  resource: string;
  title?: string;
  /** An actor (§7). */
  author?: string;
  /** How often something used `resource` during the usage window. */
  usageCount?: number;
  lastModified?: string;
  /** This entry's own window, overriding the concept's. */
  usageWindow?: Window;
  extensions?: Record<string, unknown>;
}

/** A `{ from, to }` time range (§5.1). */
export interface Window {
  from: string;
  to: string;
  extensions?: Record<string, unknown>;
}

/**
 * How the current content was made (§5.2). `by` is required; `at` is the last
 * meaningful change to the content.
 */
export interface Generated {
  by: string;
  at?: string;
  extensions?: Record<string, unknown>;
}

/**
 * One confirmation event (§5.2). Both `by` and `at` are required; an event
 * missing either is ignored.
 */
export interface Verification {
  by: string;
  at: string;
  extensions?: Record<string, unknown>;
}

/** One typed, named hole of an Attested Computation (§10.2). */
export interface Parameter {
  name: string;
  type: string;
  required?: boolean;
  extensions?: Record<string, unknown>;
}

/** How to run an Attested Computation (§10.2). */
export interface Executor {
  /** A path (§6.2) to run instructions or code. */
  resource: string;
  /** The fields a run must return. */
  receipt?: string[];
  extensions?: Record<string, unknown>;
}

/** The deterministic check of an Attested Computation (§10.2). */
export interface Attester {
  /** A path (§6.2) to the attester code. */
  resource: string;
  extensions?: Record<string, unknown>;
}

/** The concept type of §10. */
export const TypeAttestedComputation = "Attested Computation";

/** Status values (§5.4). */
export const StatusDraft = "draft";
export const StatusStable = "stable";
export const StatusDeprecated = "deprecated";

/** A concept's trust tier (§5.3), from lowest to highest. */
export type TrustTier = "unverified" | "machine-confirmed" | "human-reviewed";

/** No current verification event. */
export const TrustUnverified: TrustTier = "unverified";
/** Current events from non-human actors only. */
export const TrustMachineConfirmed: TrustTier = "machine-confirmed";
/** A current event from a `human:` actor. */
export const TrustHumanReviewed: TrustTier = "human-reviewed";

function trustRank(t: string): number {
  switch (t) {
    case TrustMachineConfirmed:
      return 1;
    case TrustHumanReviewed:
      return 2;
  }
  return 0;
}

/** Whether `tier` is the same tier as `min` or a higher one. An unknown tier ranks lowest. */
export function trustAtLeast(tier: string, min: string): boolean {
  return trustRank(tier) >= trustRank(min);
}

/** The fields a concept can be built from. */
export type ConceptInit = Partial<Omit<Concept, ConceptMethod>>;
type ConceptMethod =
  typeof okfState | "displayTitle" | "generatedAt" | "effectiveStatus" | "current" | "stale" | "trust" | "document" | "links" | "citations";

/** What a concept knows from being loaded as part of a bundle. @internal */
export interface ConceptState {
  /** The ids of the concepts this one points to (§6.4). */
  links: string[];
  /** `supersededBy` resolved to a concept id, if it resolves to one. */
  supersededId: string;
  /** The frontmatter as read, so `marshalConcept` can keep what did not change. */
  fm: Frontmatter | undefined;
}

/** The loader's state of a concept, created on first use. @internal */
export function conceptState(c: Concept): ConceptState {
  c[okfState] ??= { links: [], supersededId: "", fm: undefined };
  return c[okfState];
}

/**
 * One OKF concept document (§3.2, §4): a Markdown file that is not reserved
 * and whose frontmatter has a non-empty type. Fields mirror the frontmatter
 * keys the specification defines; keys it does not define are kept in
 * `extensions`, at every level, so a concept read and written back keeps
 * them (§4.1).
 *
 * String fields hold the value as written. A timestamp keeps its source form;
 * use {@link parseTimestamp} to compare it. An empty string means absent
 * (§11.2).
 */
export class Concept {
  /** The bundle-relative path without the ".md" extension, for example "tables/orders". */
  id = "";
  /** The only required key (§4.1). */
  type = "";
  title = "";
  description = "";
  /** A URI, or a path (§6.2), for the asset the concept describes. */
  resource = "";
  tags: string[] = [];
  /** Provenance (§5.1). */
  sources: Source[] = [];
  usageWindow: Window | undefined = undefined;
  /** Trust (§5.2). */
  generated: Generated | undefined = undefined;
  verified: Verification[] = [];
  /** Lifecycle (§5.4): the raw value; `""` means absent, which reads as stable. */
  status = "";
  /** A path (§6.2) to the concept that replaces this one. */
  supersededBy = "";
  /** Lifecycle (§5.5). */
  staleAfter = "";
  /** Attested Computation fields (§10.2). */
  runtime = "";
  parameters: Parameter[] = [];
  /** A path (§6.2) to the computation file. */
  computation = "";
  executor: Executor | undefined = undefined;
  attester: Attester | undefined = undefined;
  /**
   * The v0.1 key that `generated.at` replaced. It is read only when
   * `generated` has no `at` (Appendix B).
   */
  timestamp = "";
  /** Top-level keys the specification does not define, decoded into plain values. */
  extensions: Record<string, unknown> = {};
  /** The Markdown after the frontmatter block, verbatim. */
  body = "";
  /** @internal What the concept knows from being loaded as part of a bundle. */
  declare [okfState]?: ConceptState;

  constructor(init: ConceptInit = {}) {
    Object.assign(this, init);
  }

  /** `title`, or the file name when `title` is absent (§4.1). */
  displayTitle(): string {
    return this.title !== "" ? this.title : lastSegment(this.id);
  }

  /** `generated.at`, falling back to the v0.1 `timestamp` key when `generated` has no `at`. */
  generatedAt(): string {
    if (this.generated && (this.generated.at ?? "") !== "") return this.generated.at ?? "";
    if (!this.generated) return this.timestamp;
    return "";
  }

  /**
   * The concept's status, with an absent value read as stable (§5.4). An
   * unknown value is returned as written.
   */
  effectiveStatus(): string {
    return this.status === "" ? StatusStable : this.status;
  }

  /**
   * Whether the concept belongs in results filtered to current knowledge: its
   * status is draft or stable. Deprecated concepts and unknown status values
   * are not current (§5.4).
   */
  current(): boolean {
    const s = this.effectiveStatus();
    return s === StatusStable || s === StatusDraft;
  }

  /**
   * Whether the concept is stale at `now` (§5.5): `now` is at or after
   * `stale_after`. A value that does not parse is never fresh, so it reads as
   * stale; `malformed` reports that case.
   */
  stale(now: Date = new Date()): { stale: boolean; malformed: boolean } {
    return staleAt(this.staleAfter, dateInstant(now));
  }

  /**
   * The trust tier (§5.3) from the current verification events. An event is
   * current when its `at` is at or after `generated.at`, or when the
   * generation time is unknown. Events missing `by` or a parseable `at` are
   * ignored.
   */
  trust(): TrustTier {
    let tier = TrustUnverified;
    for (const e of currentVerifications(this.generatedAt(), this.verified)) {
      if (isHuman(e.by)) return TrustHumanReviewed;
      tier = TrustMachineConfirmed;
    }
    return tier;
  }

  /**
   * The ids of the concepts this concept points to through links and path
   * fields (§6.4). Set for concepts loaded as part of a bundle.
   */
  links(): string[] {
    return [...(this[okfState]?.links ?? [])];
  }

  /**
   * How the concept attributes its claims: one citation per distinct footnote
   * label, joined to the matching sources entry, or the v0.1 `# Citations`
   * list when the concept has no sources and no footnotes.
   */
  citations(): Citation[] {
    return conceptCitations(this);
  }

  /**
   * The concept as a `Document`: the body as text and the frontmatter
   * summarized under the `Meta*` keys.
   */
  document(): Document {
    const st = this[okfState];
    const meta: Record<string, string> = {
      [MetaType]: this.type,
      [MetaTitle]: this.displayTitle(),
      [MetaDesc]: this.description,
      [MetaTags]: this.tags.join(ListSep),
      [MetaResource]: this.resource,
      [MetaConceptID]: this.id,
      [MetaOutlinks]: (st?.links ?? []).join(ListSep),
      [MetaGeneratedAt]: this.generatedAt(),
      [MetaStatus]: this.effectiveStatus(),
      [MetaTrust]: this.trust(),
      [MetaStaleAfter]: this.staleAfter,
    };
    if (this.generated) meta[MetaGeneratedBy] = this.generated.by;
    if (this.supersededBy !== "") meta[MetaSupersededBy] = st && st.supersededId !== "" ? st.supersededId : this.supersededBy;
    for (const [k, v] of Object.entries(this.extensions)) {
      if (typeof v === "string") setKey(meta, MetaExtraPrefix + k, v);
      else if (typeof v === "boolean" || typeof v === "number" || typeof v === "bigint") setKey(meta, MetaExtraPrefix + k, scalarText(v));
    }
    return { id: this.id, source: `${this.id}.md`, text: this.body.replace(/^[\r\n]+/, ""), metadata: meta };
  }
}

/** A plain scalar extension value as metadata text. @internal */
export function scalarText(v: boolean | number | bigint): string {
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "bigint") return v.toString();
  if (Number.isInteger(v) && Math.abs(v) < 2 ** 63) return BigInt(v).toString();
  return goFormatFloat(v);
}

/**
 * The events that count for the trust tier (§5.3): complete events whose `at`
 * is at or after `generatedAt`. When `generatedAt` is empty or does not
 * parse, every complete event counts.
 */
export function currentVerifications(generatedAt: string, events: Verification[]): Verification[] {
  const gen = instantOf(generatedAt);
  const out: Verification[] = [];
  for (const e of events) {
    if ((e.by ?? "") === "" || (e.at ?? "") === "") continue;
    const at = instantOf(e.at);
    if (at === undefined) continue;
    if (gen !== undefined && at < gen) continue;
    out.push(e);
  }
  return out;
}

/** Whether an actor (§7) uses the `human:` scheme, the only one that earns the human-reviewed tier. */
export function isHuman(actor: string): boolean {
  return actor.startsWith("human:");
}

const ACTOR_RE = /^([^\t\n\f\r /:]+\/[^\t\n\f\r ]+|[A-Za-z][A-Za-z0-9+.-]*:[^\t\n\f\r ]+)$/;

/** Whether `s` has one of the two actor forms (§7): `<producer>/<version>` or `<scheme>:<id>`. */
export function validActor(s: string): boolean {
  return ACTOR_RE.test(s);
}

// ── Timestamps ──────────────────────────────────────────────────────────────

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;

/** Whether a timestamp uses the date-only form. @internal */
export function isDateOnly(s: string): boolean {
  return DATE_RE.test(s);
}

function daysIn(month: number, year: number): number {
  if (month === 2) return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/** Milliseconds since the epoch of a UTC civil time, for any year 0–9999. */
function utcMillis(y: number, mo: number, d: number, h: number, mi: number, s: number): number {
  const dt = new Date(0);
  dt.setUTCFullYear(y, mo - 1, d);
  dt.setUTCHours(h, mi, s, 0);
  return dt.getTime();
}

/**
 * A §5 timestamp as nanoseconds since the epoch, or `undefined` when it is
 * neither an RFC 3339 date-time with an offset nor a full date. @internal
 */
export function instantOf(s: string): bigint | undefined {
  let m = DATE_RE.exec(s);
  if (m) {
    const y = Number(s.slice(0, 4));
    const mo = Number(s.slice(5, 7));
    const d = Number(s.slice(8, 10));
    if (mo < 1 || mo > 12 || d < 1 || d > daysIn(mo, y)) return undefined;
    return BigInt(utcMillis(y, mo, d, 0, 0, 0)) * 1_000_000n;
  }
  m = DATE_TIME_RE.exec(s);
  if (!m) return undefined;
  const [y, mo, d, h, mi, sec] = [m[1], m[2], m[3], m[4], m[5], m[6]].map(Number) as [number, number, number, number, number, number];
  if (mo < 1 || mo > 12 || d < 1 || d > daysIn(mo, y) || h > 23 || mi > 59 || sec > 59) return undefined;
  let ns = BigInt(utcMillis(y, mo, d, h, mi, sec)) * 1_000_000n;
  const frac = m[7];
  if (frac) ns += BigInt(frac.slice(1, 10).padEnd(9, "0"));
  const zone = m[8] ?? "Z";
  if (zone !== "Z" && zone !== "z") {
    const oh = Number(zone.slice(1, 3));
    const om = Number(zone.slice(4, 6));
    if (oh > 23 || om > 59) return undefined;
    const off = BigInt((oh * 60 + om) * 60) * 1_000_000_000n;
    ns += zone[0] === "-" ? off : -off;
  }
  return ns;
}

/** A `Date` as nanoseconds since the epoch. @internal */
export function dateInstant(d: Date): bigint {
  return BigInt(d.getTime()) * 1_000_000n;
}

/**
 * Parse one of the two timestamp forms of §5: an RFC 3339 date-time with an
 * offset, or a full date meaning the start of that day in UTC. Any other form
 * is invalid and yields `undefined`. The result has millisecond precision;
 * comparisons inside this package use the full precision written.
 */
export function parseTimestamp(s: string): Date | undefined {
  const ns = instantOf(s);
  if (ns === undefined) return undefined;
  const ms = ns / 1_000_000n - (ns < 0n && ns % 1_000_000n !== 0n ? 1n : 0n);
  return new Date(Number(ms));
}

/** §5.5 staleness of a `stale_after` value at `now`. @internal */
export function staleAt(staleAfter: string, now: bigint): { stale: boolean; malformed: boolean } {
  if (staleAfter === "") return { stale: false, malformed: false };
  const t = instantOf(staleAfter);
  if (t === undefined) return { stale: true, malformed: true };
  return { stale: now >= t, malformed: false };
}

// ── Decoding ────────────────────────────────────────────────────────────────

/** The top-level concept keys the specification defines, plus the v0.1 timestamp. */
const DEFINED_KEYS = new Set([
  "type",
  "title",
  "description",
  "resource",
  "tags",
  "sources",
  "usage_window",
  "generated",
  "verified",
  "status",
  "superseded_by",
  "stale_after",
  "runtime",
  "parameters",
  "computation",
  "executor",
  "attester",
  "timestamp",
]);
const SOURCE_KEYS = new Set(["id", "resource", "title", "author", "usage_count", "last_modified", "usage_window"]);
const FROM_TO_KEYS = new Set(["from", "to"]);
const BY_AT_KEYS = new Set(["by", "at"]);
const PARAM_KEYS = new Set(["name", "type", "required"]);
const EXECUTOR_KEYS = new Set(["resource", "receipt"]);
const RESOURCE_KEYS = new Set(["resource"]);

/**
 * Build a concept from a parsed frontmatter mapping. It never fails: family
 * entries missing a required key are dropped and reported (§11.2 rule 3), and
 * every other shape problem is reported and the value skipped. @internal
 */
export function decodeConcept(id: string, fm: Frontmatter): { concept: Concept; problems: Problem[] } {
  const m = fm.node;
  const d = new Decoder(`${id}.md`);
  const c = new Concept({ id, body: fm.body });
  conceptState(c).fm = fm;
  c.type = str(m, "type");
  c.title = str(m, "title");
  c.description = str(m, "description");
  c.resource = str(m, "resource");
  c.tags = tagsOf(m);
  c.sources = d.sources(mapGet(m, "sources"));
  c.usageWindow = d.window(mapGet(m, "usage_window"), "usage_window");
  c.generated = d.generated(mapGet(m, "generated"));
  c.verified = d.verified(mapGet(m, "verified"));
  c.status = str(m, "status");
  c.supersededBy = str(m, "superseded_by");
  c.staleAfter = str(m, "stale_after");
  c.runtime = str(m, "runtime");
  c.parameters = d.parameters(mapGet(m, "parameters"));
  c.computation = str(m, "computation");
  c.executor = d.executor(mapGet(m, "executor"));
  c.attester = d.attester(mapGet(m, "attester"));
  c.timestamp = str(m, "timestamp");
  c.extensions = extensions(m, DEFINED_KEYS) ?? {};
  return { concept: c, problems: d.problems };
}

/** A scalar key; a value of another shape reads as absent. */
function str(m: YamlNode | undefined, key: string): string {
  return scalar(mapGet(m, key)) ?? "";
}

/** The tags list. A scalar is one tag, never split at commas (§11.2). */
function tagsOf(m: YamlNode | undefined): string[] {
  const out: string[] = [];
  for (const n of items(mapGet(m, "tags"))) {
    const v = scalar(n);
    if (v !== undefined) out.push(v);
  }
  return out;
}

/** Whether a node decodes as a 64-bit integer, and its value. */
function intValue(n: YamlNode | undefined): number | undefined {
  const d = deref(n);
  if (d?.kind !== "scalar" || d.tag !== "!!int") return undefined;
  const v = generic(d);
  return typeof v === "number" ? v : undefined;
}

class Decoder {
  readonly problems: Problem[] = [];

  constructor(readonly where: string) {}

  #warn(code: string, message: string): void {
    this.problems.push({ where: this.where, line: 0, severity: "warning", code, message });
  }

  sources(n: YamlNode | undefined): Source[] {
    const out: Source[] = [];
    items(n).forEach((e, i) => {
      const field = `sources[${i}]`;
      const res = scalar(mapGet(e, "resource")) ?? "";
      if (e.kind !== "mapping" || res === "") {
        this.#warn("W106", `${field} needs a resource; ignored (section 5.1)`);
        return;
      }
      const s: Source = {
        id: scalar(mapGet(e, "id")) ?? "",
        resource: res,
        title: scalar(mapGet(e, "title")) ?? "",
        author: scalar(mapGet(e, "author")) ?? "",
        lastModified: scalar(mapGet(e, "last_modified")) ?? "",
      };
      const uc = mapGet(e, "usage_count");
      if (!blank(uc)) {
        const v = intValue(uc);
        if (v !== undefined) s.usageCount = v;
        else this.#warn("W117", `${field}.usage_count is not an integer; ignored (section 5.1)`);
      }
      const w = this.window(mapGet(e, "usage_window"), `${field}.usage_window`);
      if (w) s.usageWindow = w;
      const ext = extensions(e, SOURCE_KEYS);
      if (ext) s.extensions = ext;
      out.push(s);
    });
    return out;
  }

  window(n: YamlNode | undefined, field: string): Window | undefined {
    if (blank(n)) return undefined;
    const from = scalar(mapGet(n, "from")) ?? "";
    const to = scalar(mapGet(n, "to")) ?? "";
    if (n?.kind !== "mapping" || from === "" || to === "") {
      this.#warn("W101", `${field} is a { from, to } mapping of timestamps; ignored (section 5.1)`);
      return undefined;
    }
    return withExt<Window>({ from, to }, extensions(n, FROM_TO_KEYS));
  }

  generated(node: YamlNode | undefined): Generated | undefined {
    const n = deref(node);
    if (blank(n)) return undefined;
    const by = scalar(mapGet(n, "by")) ?? "";
    if (n?.kind !== "mapping" || by === "") {
      this.#warn("W102", "generated is a mapping with a by field; ignored (section 5.2)");
      return undefined;
    }
    return withExt<Generated>({ by, at: scalar(mapGet(n, "at")) ?? "" }, extensions(n, BY_AT_KEYS));
  }

  verified(n: YamlNode | undefined): Verification[] {
    const out: Verification[] = [];
    items(n).forEach((e, i) => {
      const by = scalar(mapGet(e, "by")) ?? "";
      const at = scalar(mapGet(e, "at")) ?? "";
      if (e.kind !== "mapping" || by === "" || at === "") {
        this.#warn("W104", `verified[${i}] needs by and at; ignored (section 5.2)`);
        return;
      }
      out.push(withExt<Verification>({ by, at }, extensions(e, BY_AT_KEYS)));
    });
    return out;
  }

  parameters(n: YamlNode | undefined): Parameter[] {
    const out: Parameter[] = [];
    items(n).forEach((e, i) => {
      const name = scalar(mapGet(e, "name")) ?? "";
      const type = scalar(mapGet(e, "type")) ?? "";
      if (e.kind !== "mapping" || name === "" || type === "") {
        this.#warn("W113", `parameters[${i}] needs name and type; ignored (section 10.2)`);
        return;
      }
      const p: Parameter = { name, type };
      if (generic(mapGet(e, "required")) === true) p.required = true;
      out.push(withExt(p, extensions(e, PARAM_KEYS)));
    });
    return out;
  }

  executor(node: YamlNode | undefined): Executor | undefined {
    const n = deref(node);
    if (blank(n)) return undefined;
    const res = scalar(mapGet(n, "resource")) ?? "";
    if (n?.kind !== "mapping" || res === "") {
      this.#warn("W114", "executor is a mapping with a resource field; ignored (section 10.2)");
      return undefined;
    }
    const e: Executor = { resource: res };
    const receipt: string[] = [];
    for (const r of items(mapGet(n, "receipt"))) {
      const v = scalar(r);
      if (v !== undefined) receipt.push(v);
    }
    if (receipt.length > 0) e.receipt = receipt;
    return withExt(e, extensions(n, EXECUTOR_KEYS));
  }

  attester(node: YamlNode | undefined): Attester | undefined {
    const n = deref(node);
    if (blank(n)) return undefined;
    const res = scalar(mapGet(n, "resource")) ?? "";
    if (n?.kind !== "mapping" || res === "") {
      this.#warn("W114", "attester is a mapping with a resource field; ignored (section 10.2)");
      return undefined;
    }
    return withExt<Attester>({ resource: res }, extensions(n, RESOURCE_KEYS));
  }
}

function withExt<T extends { extensions?: Record<string, unknown> }>(v: T, ext: Record<string, unknown> | undefined): T {
  if (ext) v.extensions = ext;
  return v;
}

/** The keys of a mapping that are not in `known`, decoded; `undefined` when there are none. @internal */
export function extensions(node: YamlNode | undefined, known: Set<string>): Record<string, unknown> | undefined {
  const m = deref(node);
  if (m?.kind !== "mapping") return undefined;
  let out: Record<string, unknown> | undefined;
  for (let i = 0; i + 1 < m.content.length; i += 2) {
    const k = m.content[i]!.value;
    if (known.has(k)) continue;
    out ??= {};
    setKey(out, k, generic(m.content[i + 1]));
  }
  return out;
}

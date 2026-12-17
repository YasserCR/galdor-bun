/**
 * Metadata keys set on every `Document` and `Chunk` built from a concept.
 * Values are strings. List values (tags, outlinks) are joined with
 * {@link ListSep}; split them with {@link splitList}.
 */

export const MetaType = "type";
/** The title, or the file name when absent. */
export const MetaTitle = "title";
export const MetaDesc = "description";
/** Joined with {@link ListSep}. */
export const MetaTags = "tags";
/** As written. */
export const MetaResource = "resource";
export const MetaConceptID = "concept_id";
/** Concept ids (§6.4), joined with {@link ListSep}. */
export const MetaOutlinks = "outlinks";
/** `generated.at` as written, or the v0.1 `timestamp` key when `generated` has no `at`. */
export const MetaGeneratedAt = "generated_at";
export const MetaGeneratedBy = "generated_by";
/** The effective status (§5.4): `"stable"` when absent, otherwise the value as written. */
export const MetaStatus = "status";
/** The trust tier (§5.3): `"unverified"`, `"machine-confirmed"` or `"human-reviewed"`. */
export const MetaTrust = "trust";
/** As written. */
export const MetaStaleAfter = "stale_after";
/**
 * `superseded_by` resolved to a concept id when it names a concept in the
 * bundle, otherwise the value as written.
 */
export const MetaSupersededBy = "superseded_by";
/**
 * Labels a chunk carved from a conventional body section (§4.2): `"schema"`,
 * `"examples"` or `"computation"`, or `"citations"` for a v0.1 citation list.
 * Only set on per-section chunks, which exist when a concept is large enough
 * to split by heading.
 */
export const MetaSection = "section";
/**
 * Prefixes top-level extension keys (§4.1) that hold a scalar value:
 * `x-acme-owner: data-team` becomes `metadata["fm.x-acme-owner"] ===
 * "data-team"`. The full extension values, nested ones included, are in
 * `Concept.extensions`.
 */
export const MetaExtraPrefix = "fm.";

/**
 * The metadata key of a concept's generation time.
 *
 * @deprecated Use {@link MetaGeneratedAt}, which holds `generated.at` or, when
 * it is absent, a v0.1 `timestamp`.
 */
export const MetaTimestamp = MetaGeneratedAt;

/**
 * Joins list values in metadata. A tag may contain a comma (§11.2 forbids
 * splitting a scalar tag at commas), so lists use a newline.
 */
export const ListSep = "\n";

/** Split a list-valued metadata entry ({@link MetaTags}, {@link MetaOutlinks}). */
export function splitList(s: string): string[] {
  return s === "" ? [] : s.split(ListSep);
}

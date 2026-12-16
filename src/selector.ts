import { hasWholeWord, matchesTerms } from "./classify.js";
import type { FilterProfile, TasteConfig } from "./config.js";
import type { Ledger, LedgerRow } from "./ledger.js";
import { indexDecorated, indexKind } from "./adapters/common.js";
import { hasDateInfo, isNewKingdom } from "./period.js";
import type { Artwork, IndexRow, ObjectClass } from "./types.js";

const FAIRNESS_WINDOW = 6;
const CAP_WINDOW = 24;
const CULTURE_WINDOW = 2;
const MAX_ATTEMPTS = 5;
/** Fetch failures from one source in one run before the rest of that source is dropped for the run (a source that is down fails every pick; 2026-12-16 the SMB search was empty and four of five attempts were its 404s). */
const SOURCE_DOWN_AFTER = 2;

const norm = (s: string | null) => (s ?? "").trim().toLowerCase();

/**
 * Spec 5.2 step 2: `score x source_weight x 0.5^n`, n = how many of the last 6 posts came from the same source.
 * `taste` (owner 2026-11-05) adds the class and culture boosts.
 */
export function rowWeight(row: IndexRow, recent6: LedgerRow[], sourceWeights: Record<string, number>, taste?: TasteConfig): number {
  const n = recent6.filter((r) => r.source === row.source).length;
  let w = row.score * (sourceWeights[row.source] ?? 1) * 0.5 ** n;
  if (row.objectClass === "pottery" && taste?.pottery_boost) w *= row.decorated || indexDecorated([], [row.medium]) ? taste.pottery_boost.decorated : taste.pottery_boost.plain;
  else w *= taste?.class_boost?.[row.objectClass] ?? 1;
  if (taste?.culture_boost && row.culture && matchesTerms(row.culture, taste.culture_boost.terms)) w *= taste.culture_boost.factor;
  if (taste?.heritage_boost && row.culture && hasWholeWord(row.culture, taste.heritage_boost.terms)) w *= taste.heritage_boost.factor;
  else if (taste?.islamic_boost && (row.kind === "islamic" || taste.islamic_boost.regions.includes(row.regionGroup) || (row.culture && hasWholeWord(row.culture, taste.islamic_boost.terms)))) w *= taste.islamic_boost.factor;
  if (row.kind && taste?.kind_boost?.[row.kind]) w *= taste.kind_boost[row.kind]!;
  if (row.named && taste?.named_boost) w *= taste.named_boost;
  if (row.afroArtist && taste?.afro_artist_boost) w *= taste.afro_artist_boost;
  const pe = taste?.precious_egypt;
  if (pe && row.regionGroup === "egypt" && isPreciousMedium(row.medium, row.objectClass, pe)) w *= pe.boost;
  const pj = taste?.precious_jewelry_boost;
  if (pj && row.kind === "jewelry" && row.medium && hasWholeWord(row.medium, pj.terms)) w *= pj.factor;
  const sm = taste?.sahara_metal_boost;
  if (sm && row.medium && ((row.regionGroup === "north-africa" && !(row.culture && /egypt/i.test(row.culture))) || (row.culture && hasWholeWord(row.culture, sm.cultures))) && hasWholeWord(row.medium, sm.medium_terms)) w *= sm.factor;
  const m = taste?.material;
  if (m && row.medium) {
    if (hasWholeWord(row.medium, m.boost_terms)) w *= m.boost;
    else if (row.objectClass === "other" && hasWholeWord(row.medium, m.organic_terms)) w *= m.organic;
  }
  return w;
}

/** Chance (0 to 1) that a fetched record is kept at all; below 1 it is re-picked. The taste ladder (owner 2026-11-05). */
export function keepProbability(a: Artwork, taste?: TasteConfig): number {
  const base = baseKeepProbability(a, taste);
  const nk = taste?.new_kingdom;
  // Owner 2026-11-22: New Kingdom Egypt is favoured, so a dated Egyptian record from another period is kept less often.
  if (nk && a.regionGroup === "egypt" && a.objectClass !== "mask" && !isHeritage(a, taste) && !isJewelry(a) && !isPreciousEgypt(a, taste) && hasDateInfo(a) && !isNewKingdom(a, nk.terms)) return base * nk.other_accept;
  return base;
}

/** The medium names a precious material (`terms`), or one that counts for this object class only (glass for a vessel, not for a bead). */
function isPreciousMedium(medium: string | null | undefined, cls: ObjectClass, pe: NonNullable<TasteConfig["precious_egypt"]>): boolean {
  return !!medium && (hasWholeWord(medium, pe.terms) || (pe.class_terms ?? []).some((c) => c.classes.includes(cls) && hasWholeWord(medium, c.terms)));
}

/** An Egyptian piece whose medium names a precious material and whose type is not a trinket kind: spared the period thinning too. */
function isPreciousEgypt(a: Artwork, taste?: TasteConfig): boolean {
  const pe = taste?.precious_egypt;
  return !!pe && a.regionGroup === "egypt" && isPreciousMedium(a.medium, a.objectClass, pe) && !matchesTerms([a.title, a.objectType].filter(Boolean).join(" \n "), [...pe.thinned_terms, ...(taste?.low_interest?.terms ?? [])]);
}

/** Jewellery by the record's own type or title (a pin, pendant, earring, necklace, headband...); the same reading as the index row's `kind`. */
function isJewelry(a: Artwork): boolean {
  return indexKind(a.objectType, a.title) === "jewelry";
}

/** A record of the wider Africana boost (Nubia, Kush, the Sahel, the Amazigh...): spared the Egypt-only period and subject rules. */
function isHeritage(a: Artwork, taste?: TasteConfig): boolean {
  // Islamic pieces (Mamluk, Fatimid...) are spared too, owner 2026-12-15: an Egyptian Mamluk lamp is not "another period" to thin.
  return !!(a.culture && ((taste?.heritage_boost && hasWholeWord(a.culture, taste.heritage_boost.terms)) || (taste?.islamic_boost && hasWholeWord(a.culture, taste.islamic_boost.terms))));
}

function baseKeepProbability(a: Artwork, taste?: TasteConfig): number {
  const li = taste?.low_interest;
  const hi = taste?.high_interest;
  const text = [a.title, a.objectType].filter(Boolean).join(" \n ");
  // Owner 2026-12-15: a plaster cast is a copy and has no awe (SMB "Gipsabguss einer Maske", Benin, was posted). Checked before the
  // culture boost on purpose: a cast of a Benin mask is not a Benin work.
  // Owner 2026-12-15: except an Egyptian moulage of a temple relief (the painted Hatshepsut moulage, louvre:cl010371936, is among the best Egyptian pieces).
  if (li?.casts && matchesTerms(text, li.casts.terms) && !(a.regionGroup === "egypt" && matchesTerms(text, li.casts.egypt_spare_terms ?? []))) return li.casts.accept;
  // Featured cultures (Edo/Benin, the same terms as the pick boost) are never down-weighted: the Met's "Fragment of a leopard head" stays.
  if (taste?.culture_boost && a.culture && matchesTerms(a.culture, taste.culture_boost.terms)) return 1;
  if (li?.egypt_osiris && a.regionGroup === "egypt" && matchesTerms(text, li.egypt_osiris.terms)) return li.egypt_osiris.accept;
  // Owner 2026-12-15: an Egyptian piece in ivory, gold, garnet or inlay (a horse whip handle, a gazelle "figurine") is not a shabti-like trinket.
  const pe = taste?.precious_egypt;
  if (pe && a.regionGroup === "egypt" && isPreciousMedium(a.medium, a.objectClass, pe) && !matchesTerms(text, [...pe.thinned_terms, ...(li?.terms ?? [])])) return 1;
  if (li?.egypt_strict && a.regionGroup === "egypt" && matchesTerms(text, li.egypt_strict.terms)) return li.egypt_strict.accept;
  if (li && (matchesTerms(text, li.terms) || (a.regionGroup === "egypt" && matchesTerms(text, li.egypt_terms)))) return li.accept;
  // Owner 2026-12-15: small refined jewellery is wanted (gold earrings, pendants, hairpins); only amulets, beads and fragments are not, and
  // those were caught above. So Egyptian jewellery is not thinned as "another kind of object".
  if (a.regionGroup === "egypt" && isJewelry(a)) return 1;
  if (hi && a.regionGroup === "egypt" && a.objectClass !== "pottery" && a.objectClass !== "mask" && !isHeritage(a, taste)) return hasWholeWord(text, hi.terms) ? 1 : hi.other_accept;
  const ca = taste?.catch_all;
  if (ca && a.objectClass === "other" && a.medium) {
    if (taste?.material && hasWholeWord(a.medium, taste.material.organic_terms)) return ca.organic_accept;
    if (!hasWholeWord(a.medium, ca.refined_terms)) return ca.unrefined_accept;
  }
  return 1;
}

/** Region groups already at their share of the last 24 posts (spec 5.2). The cap is never relaxed. */
export function cappedRegions(recent24: LedgerRow[], caps: Record<string, number>): Set<string> {
  return cappedBy(recent24, caps, (r) => r.regionGroup);
}

/** Object classes already at their share of the last 24 posts (owner 2026-11-29). Same rule as the regions: never relaxed. */
export function cappedClasses(recent24: LedgerRow[], caps: Record<string, number> | undefined): Set<string> {
  return cappedBy(recent24, caps ?? {}, (r) => r.objectClass);
}

function cappedBy(recent24: LedgerRow[], caps: Record<string, number>, key: (r: LedgerRow) => string): Set<string> {
  const out = new Set<string>();
  for (const [name, cap] of Object.entries(caps)) {
    if (recent24.filter((r) => key(r) === name).length >= cap * CAP_WINDOW) out.add(name);
  }
  return out;
}

/** True when the last 2 posts both share this culture. Applied to the fetched record because SMB index rows carry none. */
export function cultureRepeats(culture: string | null, recent2: LedgerRow[]): boolean {
  const c = norm(culture);
  return c !== "" && recent2.length >= CULTURE_WINDOW && recent2.every((r) => norm(r.culture) === c);
}

/**
 * Owner rule 2026-10-14: at least one mask in every 24 hours. Masks are about 1% of the index, so weights alone gave 3 masks in
 * 58 posts. True when no mask was published in the last `hours` (the profile sets 23, so a missed hour still lands inside 24).
 */
export function maskDue(ledger: Ledger, hours: number | undefined, now: Date): boolean {
  if (!hours) return false;
  const since = now.getTime() - hours * 3_600_000;
  return !ledger.posts().some((r) => r.objectClass === "mask" && Date.parse(r.postedAt ?? r.claimedAt) >= since);
}

export function weightedPick<T>(items: T[], weight: (t: T) => number, rng: () => number): T | null {
  const total = items.reduce((s, t) => s + Math.max(weight(t), 0), 0);
  if (items.length === 0 || total <= 0) return null;
  let x = rng() * total;
  for (const t of items) {
    x -= Math.max(weight(t), 0);
    if (x < 0) return t;
  }
  return items[items.length - 1]!;
}

const DENIAL_KINDS: Array<[RegExp, string]> = [
  [/^manual override/, "manual-key"], [/^dated/, "date"], [/^modern material/, "modern-material"], [/^explicit/, "explicit"],
  [/^condition/, "condition-text"], [/^image looks/, "image-check"], [/^image is (blank|a placeholder)/, "placeholder-image"], [/^image not checked/, "image-check-error"], [/^photograph/, "photograph"], [/^(object type|record mentions)/, "sensitive"],
];
export const denialKind = (detail: string | undefined) => DENIAL_KINDS.find(([re]) => re.test(detail ?? ""))?.[1] ?? "other";

/**
 * One line of counts for a run's attempts, so how often a stale index row is picked and then refused (the Louvre index keeps rows
 * cached before a filter existed) can be read from the logs: `denied_by_source` and `denied_by_kind` say where and why.
 * `by_class` (owner 2026-11-29) counts each outcome per object class, so a class the post-fetch filters thin (or spare) shows up.
 */
export function summariseAttempts(attempts: Attempt[]) {
  const outcomes: Record<string, number> = {};
  const deniedBySource: Record<string, number> = {};
  const deniedByKind: Record<string, number> = {};
  const byClass: Record<string, Record<string, number>> = {};
  for (const a of attempts) {
    outcomes[a.outcome] = (outcomes[a.outcome] ?? 0) + 1;
    if (a.objectClass) {
      const c = (byClass[a.objectClass] ??= {});
      c[a.outcome] = (c[a.outcome] ?? 0) + 1;
    }
    if (a.outcome !== "denied") continue;
    const source = a.key.slice(0, a.key.indexOf(":"));
    const kind = denialKind(a.detail);
    deniedBySource[source] = (deniedBySource[source] ?? 0) + 1;
    deniedByKind[kind] = (deniedByKind[kind] ?? 0) + 1;
  }
  return { attempts: attempts.length, outcomes, denied_by_source: deniedBySource, denied_by_kind: deniedByKind, by_class: byClass };
}

/** Postable classes that have index rows but none left after removing already-posted keys (spec 5.2 step 5). */
export function exhaustedTiers(rows: IndexRow[], ledger: Ledger, profile: FilterProfile): ObjectClass[] {
  const seen = new Set<ObjectClass>();
  const open = new Set<ObjectClass>();
  for (const r of rows) {
    seen.add(r.objectClass);
    if (!ledger.blocks(r.key)) open.add(r.objectClass);
  }
  return [...seen].filter((c) => (profile.classes[c] ?? 0) > 0 && !open.has(c));
}

export interface Attempt {
  key: string;
  /** The index row's class, for the per-class counts in the run summary. */
  objectClass?: ObjectClass;
  outcome: "picked" | "fetch-failed" | "image-failed" | "duplicate" | "no-image" | "culture-repeat" | "denied" | "low-interest";
  detail?: string;
}

export interface SelectorDeps<P = undefined> {
  rows: IndexRow[];
  ledger: Ledger;
  profile: FilterProfile;
  sourceWeights: Record<string, number>;
  fetch(row: IndexRow): Promise<Artwork>;
  /** Extra rejection reason for a fetched record (the sensitive-object denylist). */
  deny?(a: Artwork): string | null;
  /**
   * Fetch and prepare the image. A record can look fine and still have no usable file (Mia's image host lacks about 6%
   * of its newest records), so a failure here re-picks like any other rejection and the result rides along on success.
   */
  prepare?(a: Artwork): Promise<P>;
  /** Rejection reason found by looking at the prepared image (a photograph with a real person in it), or null. */
  checkImage?(a: Artwork, prepared: P): Promise<string | null>;
  rng?: () => number;
  maxAttempts?: number;
  now?: Date;
}

export type Selection<P = undefined> =
  | { ok: true; artwork: Artwork; row: IndexRow; prepared: P; attempts: Attempt[]; exhaustedTiers: ObjectClass[]; maskDue: boolean }
  | { ok: false; reason: "POOL_EMPTY" | "ATTEMPTS_EXHAUSTED"; attempts: Attempt[]; exhaustedTiers: ObjectClass[] };

/**
 * Spec 5.2: drop posted keys, apply fairness and the region caps, weighted-random pick by score, fetch the record,
 * re-check it, and re-pick on any failure (max 5 attempts). Tier fall-through needs no code: the weights already
 * draw masks first and move down the classes as they run out.
 */
export async function selectArtwork<P = undefined>(d: SelectorDeps<P>): Promise<Selection<P>> {
  const rng = d.rng ?? Math.random;
  const max = d.maxAttempts ?? MAX_ATTEMPTS;
  const recent24 = d.ledger.recent(CAP_WINDOW);
  const recent6 = recent24.slice(-FAIRNESS_WINDOW);
  const recent2 = recent24.slice(-CULTURE_WINDOW);
  const capped = cappedRegions(recent24, d.profile.region_share_caps);
  const cappedClass = cappedClasses(recent24, d.profile.class_share_caps);
  const tiers = exhaustedTiers(d.rows, d.ledger, d.profile);

  let pool = d.rows.filter((r) => !d.ledger.blocks(r.key) && !capped.has(r.regionGroup) && !cappedClass.has(r.objectClass) && (d.profile.classes[r.objectClass] ?? 0) > 0);
  pool = pool.filter((r) => !cultureRepeats(r.culture, recent2));
  const attempts: Attempt[] = [];
  if (pool.length === 0) return { ok: false, reason: "POOL_EMPTY", attempts, exhaustedTiers: tiers };

  // While a mask is due, draw only from masks; once none are left (or all were rejected) the normal pool takes over.
  const due = maskDue(d.ledger, d.profile.force_mask_after_hours, d.now ?? new Date());
  let masks = due ? pool.filter((r) => r.objectClass === "mask") : [];

  // Taste rejections are cheap re-picks (nothing is downloaded yet), so they do not use up the attempts, but they are capped.
  const taste = d.profile.taste;
  let tasteRejects = 0;
  const fetchFailures = new Map<string, number>();
  while (attempts.filter((a) => a.outcome !== "low-interest").length < max) {
    const row = weightedPick(masks.length > 0 ? masks : pool, (r) => rowWeight(r, recent6, d.sourceWeights, taste), rng);
    if (!row) return { ok: false, reason: "POOL_EMPTY", attempts, exhaustedTiers: tiers };
    pool = pool.filter((r) => r !== row);
    masks = masks.filter((r) => r !== row);

    let artwork: Artwork;
    try {
      artwork = await d.fetch(row);
    } catch (e) {
      attempts.push({ key: row.key, objectClass: row.objectClass, outcome: "fetch-failed", detail: String(e instanceof Error ? e.message : e) });
      const n = (fetchFailures.get(row.source) ?? 0) + 1;
      fetchFailures.set(row.source, n);
      if (n >= SOURCE_DOWN_AFTER) {
        pool = pool.filter((r) => r.source !== row.source);
        masks = masks.filter((r) => r.source !== row.source);
      }
      continue;
    }
    const reject = (outcome: Attempt["outcome"], detail?: string) => attempts.push({ key: row.key, objectClass: row.objectClass, outcome, detail });
    if (d.ledger.isDuplicate(artwork)) { reject("duplicate"); continue; }
    if (!artwork.imageUrl || artwork.rightsStatus === "blocked") { reject("no-image"); continue; }
    if (cultureRepeats(artwork.culture, recent2)) { reject("culture-repeat", artwork.culture ?? undefined); continue; }
    const denied = d.deny?.(artwork);
    if (denied) { reject("denied", denied); continue; }
    if (taste?.low_interest && tasteRejects < taste.low_interest.max_rejects && rng() >= keepProbability(artwork, taste)) {
      tasteRejects++;
      reject("low-interest", artwork.title ?? undefined);
      continue;
    }

    let prepared = undefined as P;
    if (d.prepare) {
      try {
        prepared = await d.prepare(artwork);
      } catch (e) {
        reject("image-failed", String(e instanceof Error ? e.message : e));
        continue;
      }
    }

    const imageDenied = d.checkImage ? await d.checkImage(artwork, prepared) : null;
    if (imageDenied) { reject("denied", imageDenied); continue; }

    attempts.push({ key: row.key, objectClass: row.objectClass, outcome: "picked" });
    return { ok: true, artwork, row, prepared, attempts, exhaustedTiers: tiers, maskDue: due };
  }
  return { ok: false, reason: "ATTEMPTS_EXHAUSTED", attempts, exhaustedTiers: tiers };
}

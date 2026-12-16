import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { parse } from "yaml";
import type { ObjectClass } from "./types.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export interface Keywords {
  archive: string[];
  specimen: string[];
  mask: string[];
  not_mask: string[];
  "carved-instrument": string[];
  "other-carved-cast": string[];
  pottery: string[];
  pottery_whole_word: string[];
  sculpture: string[];
  sculpture_whole_word: string[];
}

/** Owner 2026-11-05: favour whole, refined objects. Applied at pick time, so no index has to be rebuilt. */
export interface TasteConfig {
  /** Multiplies the pick weight of every row of a class. */
  class_boost?: Partial<Record<ObjectClass, number>>;
  /**
   * Owner 2026-12-15: decorated, whole pottery is boosted (`decorated`), plain pottery is not (`plain`). Replaces `class_boost.pottery`. A row is decorated
   * when it carries `decorated` (set at index time from the record's type, title, medium and description) or, for rows indexed before that, when its
   * medium names a decoration ("Pottery, paint").
   */
  pottery_boost?: { decorated: number; plain: number };
  /** Owner 2026-12-15: rows whose `kind` (set at index time from the type or title) is jewelry or scepter are drawn this many times as often. */
  kind_boost?: Partial<Record<"jewelry" | "scepter" | "islamic" | "relief", number>>;
  /** Owner 2026-12-15: more Saharan and Maghreb metalwork (Tuareg, Amazigh, Moroccan, Algerian...). A row of that region or culture whose medium names a metal is drawn `factor` times as often, on top of `heritage_boost` and `material`. */
  /**
   * Owner 2026-12-15: Egyptian pieces worked in ivory, gold, silver, garnet, lapis or inlay (the Met's ivory whip handle in the shape of a horse and ivory
   * gazelle) are wanted. A row of the Egyptian region whose medium names one of `terms` is drawn `boost` times as often, and after the fetch such a
   * piece is kept always (`class_terms`: materials that count only for the listed object classes, such as glass for vessels and sculpture, because most Egyptian glass is beads), unless its title or type names one of `thinned_terms` (shabtis, amulets, scarabs, beads, seals, fragments...).
   */
  precious_egypt?: { boost: number; terms: string[]; thinned_terms: string[]; class_terms?: Array<{ terms: string[]; classes: string[] }> };
  /** Owner 2026-12-15: more refined jewellery. A row of kind `jewelry` whose medium names a precious material is drawn `factor` times as often, on top of `kind_boost` and `material`. */
  precious_jewelry_boost?: { factor: number; terms: string[] };
  sahara_metal_boost?: { factor: number; cultures: string[]; medium_terms: string[] };
  /** Owner 2026-12-15: a New Kingdom piece that bears a name (whose it was) is drawn this many times as often. Read from the index row's `named`, so rows carry it only after the next index build. */
  named_boost?: number;
  /** Owner 2026-12-16: a work by an Afro-Brazilian artist on the source's list (`afro_brazilian_artists`) is drawn this many times as often. Read from the index row's `afroArtist`. */
  afro_artist_boost?: number;
  /** Rows whose culture names one of these (Edo, Benin) are drawn `factor` times as often. */
  culture_boost?: { terms: string[]; factor: number };
  /**
   * Owner 2026-11-29: a second boost for the wider Africana record (Nubia and Kush, the Sahel empires, the Amazigh and North Africa).
   * Rows whose culture names one of `terms` are drawn `factor` times as often. After the fetch, such a record is also exempt from the
   * Egypt-only rules (`high_interest.other_accept`, `new_kingdom`), so a Kushite piece is not thinned for not being New Kingdom.
   */
  heritage_boost?: { terms: string[]; factor: number };
  /**
   * Owner 2026-12-15: any Islamic art, from anywhere in Africa (Morocco, Mali, Egypt, Zanzibar, Mauritania, Somalia...). A row is drawn
   * `factor` times as often when its `kind` is "islamic" (type or title, set at index time), its region is one of `regions` (the Met's
   * North African rows carry no culture at all, only the region) or its culture names one of `terms`. Not stacked on the heritage boost: a row that has that one is left at it. After the fetch, a
   * record whose culture names a term is exempt from the Egypt-only period and subject rules, like a heritage record.
   */
  islamic_boost?: { terms: string[]; regions: string[]; factor: number };
  /**
   * After the record is fetched: a title or type naming one of `terms` (any region) or, for Egypt, `egypt_terms`, is kept with
   * probability `accept` and otherwise re-picked, at most `max_rejects` times per run so a post never fails on it.
   */
  low_interest?: { accept: number; max_rejects: number; terms: string[]; egypt_terms: string[]; egypt_strict?: { accept: number; terms: string[] }; egypt_osiris?: { accept: number; terms: string[] }; casts?: { accept: number; terms: string[]; egypt_spare_terms?: string[] } };
  /**
   * Egypt only: a title or type naming one of `terms` as a whole word (heads, statues, coffins, stelae, wall reliefs) is always kept;
   * any other Egyptian record that is not pottery or a mask is kept with probability `other_accept`. Shares `low_interest.max_rejects`.
   */
  high_interest?: { terms: string[]; other_accept: number };
  /**
   * Egypt only, owner 2026-11-22: favour the New Kingdom. After the fetch, an Egyptian record (not a mask) whose date or period is
   * stated and is not New Kingdom (see `isNewKingdom`) is multiplied by `other_accept` on top of the rules above; New Kingdom and
   * undated records are untouched. `terms` are period and ruler names that mark a record as New Kingdom. Shares `low_interest.max_rejects`.
   */
  new_kingdom?: { other_accept: number; terms: string[] };
  /**
   * Material at pick time, from the index row's `medium` (whole words; German terms for SMB). A medium naming one of `boost_terms` (cast
   * metal, ivory, stone) is drawn `boost` times as often; a catch-all (`other`) row naming one of `organic_terms` (fur, leather, raffia,
   * fibre) and no boost term is drawn `organic` times as often. Rows with no recorded medium are neutral.
   */
  material?: { boost_terms: string[]; boost: number; organic_terms: string[]; organic: number };
  /**
   * After the fetch, for the catch-all class (`other`), by the record's medium: soft organic material (`material.organic_terms`) is kept
   * with probability `organic_accept`; otherwise a medium that names none of `refined_terms` (metal, ivory, stone, ceramic) is kept with
   * `unrefined_accept`. No recorded medium is left alone. Shares `low_interest.max_rejects`.
   */
  catch_all?: { organic_accept: number; refined_terms: string[]; unrefined_accept: number };
}

export interface FilterProfile {
  enabled: boolean;
  taste?: TasteConfig;
  region_share_caps: Record<string, number>;
  /** Owner 2026-11-29: like `region_share_caps`, per object class (max fraction of the last 24 posts), so no one class takes over the feed. */
  class_share_caps?: Record<string, number>;
  require_image: boolean;
  /** Draw only masks once none was published for this many hours; unset or 0 turns the rule off. */
  force_mask_after_hours?: number;
  classes: Record<ObjectClass, number>;
  keywords: Keywords;
  exclude_keywords: string[];
}

export interface SmbSourceConfig {
  enabled: boolean;
  kind: "scrape";
  rights_mode: "open" | "attributed" | "attributed-nc";
  source_weight: number;
  min_interval_ms: number;
  org_units_africa: string[];
  org_units_egypt: string[];
  /** Units filed by period (Islamic, Byzantine, Antiquities): kept when every place of origin they name is African (owner 2026-10-09). */
  org_units_origin?: string[];
  /** Non-African terms; an origin-unit object that also matches one is left out of the index (it is "Egypt or Syria"). */
  origin_exclude_terms?: string[];
  /** Egyptian towns that appear next to "Ägypten" in origin lines ("Ägypten" + "Fustat" is one origin, not two). */
  origin_egypt_places?: string[];
  africa_terms: string[];
  /** Index terms whose rows carry that name as `culture`, so the pick-time boost sees them (search rows have no culture otherwise). */
  featured_cultures?: string[];
  /**
   * Material terms the portal can filter on (`materials=`). The search rows carry no material, so after the index is enumerated each term is
   * searched once per unit and every indexed row it hits gets the term in its `medium` (a few hundred requests, not one page per object).
   */
  material_terms?: string[];
  egypt_terms: string[];
  north_africa_terms: string[];
  allowed_licenses: Record<"open" | "attributed" | "attributed-nc", string[]>;
}

/** Settings every source shares; adapters add their own keys (spec 3, 5.2). */
export interface SourceConfig {
  enabled: boolean;
  kind: "api" | "scrape";
  rights_mode: "open" | "attributed" | "attributed-nc";
  source_weight: number;
  /** Minimum gap between requests to the source, in ms. */
  min_interval_ms: number;
  timeout_ms?: number;
  retries?: number;
  /** Language of the record's free text; anything but English is machine-translated at post time (spec 6.7). */
  language?: string;
}

function load<T>(file: string): T {
  return parse(readFileSync(path.join(root, "config", file), "utf8")) as T;
}

function requireKeys(obj: object, keys: string[], where: string): void {
  for (const k of keys) {
    if (!(k in obj)) throw new Error(`config error: ${where} is missing "${k}"`);
  }
}

export function loadProfile(name = "africana-masks-and-sculpture"): FilterProfile {
  const file = load<{ profiles: Record<string, FilterProfile> }>("filters.yaml");
  const p = file.profiles?.[name];
  if (!p) throw new Error(`config error: filter profile "${name}" not found`);
  requireKeys(p, ["classes", "keywords", "region_share_caps"], `profile ${name}`);
  requireKeys(
    p.keywords,
    ["archive", "specimen", "mask", "not_mask", "carved-instrument", "other-carved-cast", "pottery", "pottery_whole_word", "sculpture", "sculpture_whole_word"],
    `profile ${name}.keywords`,
  );
  return p;
}

export function loadSmbConfig(): SmbSourceConfig {
  const file = load<{ sources: { smb?: SmbSourceConfig } }>("sources.yaml");
  const s = file.sources?.smb;
  if (!s) throw new Error('config error: sources.smb not found');
  requireKeys(
    s,
    ["org_units_africa", "org_units_egypt", "africa_terms", "egypt_terms", "north_africa_terms", "allowed_licenses", "min_interval_ms"],
    "sources.smb",
  );
  return s;
}

export interface Denylist {
  provenance_flags: string[];
  blocked_terms: string[];
  blocked_type_tokens: string[];
  blocked_keys: string[];
  photograph_terms?: string[];
  allowed_phrases?: string[];
  modern_material_terms?: string[];
  explicit_terms?: string[];
  explicit_title_terms?: string[];
  /** Owner 2026-12-16: nothing that depicts or is about enslavement, torture or violence to bodies. Refused on title, type, medium and description (not provenance). */
  inhumane_terms?: string[];
  condition_terms?: string[];
  /** Owner 2026-11-12: no human hair. Blocked when the medium or title names it (museum wording, original language). */
  human_hair_terms?: string[];
  /** Owner 2026-12-15: object kinds with no awe, refused outright when the title or object type names them (not thinned, never let through after max_rejects). */
  low_awe_title_terms?: string[];
  /** Owner 2026-12-15: for a record whose medium names a metal, the score (0 to 1) of "corroded" against "clean" from which the image is refused; unset or 0 turns it off. */
  metal_corrosion_threshold?: number;
  /** Whole words in the title or object type that exempt a record from the check above (necklaces: beads and silverwork, not corrosion). */
  metal_check_exempt_terms?: string[];
  /** Whole words in the medium or object type that make a record a metal object for the check above. */
  metal_medium_terms?: string[];
  /** CLIP score (0 to 1) from which an image counts as uncanny (corpse-like, horror prop); unset or 0 turns the image check off. Fails open. */
  uncanny_image_threshold?: number;
  /** Owner 2026-12-16: keys the uncanny image check does not apply to (a poster the owner wants posted though its fanged-mouth picture scores 0.44). The other image checks still run. */
  uncanny_exempt_keys?: string[];
  /** Owner 2026-12-16: score (0 to 1) of the local NSFW image model from which a picture is refused; unset or 0 turns the check off. Fails closed. See src/nudity.ts. */
  nudity_image_threshold?: number;
  /** Sources the nudity image check runs on: the model does not see nude sculpture, so the African sources are left out. */
  nudity_image_sources?: string[];
  /** Object classes the nudity image check runs on (`other`: paintings, drawings, prints, textiles). On carved figures it flags about a third of them (25 of 80 Museu Afro Brasil sculptures scored over 0.6), so they are left out. */
  nudity_image_classes?: string[];
  /** Museum wording that gets the post a Bluesky "nudity" self-label (sensitive-media blur) instead of a block. */
  sensitive_nudity_terms?: string[];
  /** CLIP score (0 to 1) from which an image counts as corroded or encrusted; unset or 0 turns the image check off. */
  condition_image_threshold?: number;
  /** Sources whose image check fails closed: when the CLIP model cannot run, their pick is refused instead of posted unchecked (owner 2026-11-06: an encrusted Osiris slipped through). */
  condition_fail_closed_sources?: string[];
  latest_year?: number;
  /** Owner 2026-12-16: region groups the `latest_year` cutoff does not apply to (the diaspora: contemporary Afro-Brazilian art is the point). */
  latest_year_exempt_regions?: string[];
  /** Owner 2026-12-16: sources the `latest_year` cutoff does not apply to whatever the region (NMAAHC: its African-made baskets are 2010 and 2015). */
  latest_year_exempt_sources?: string[];
  /** Owner rule 2026-10-14 (no photograph with a real person) for sources whose records are not typed as photographs but can carry one (NMAAHC buttons and posters): the person detector runs on every pick. */
  person_check_sources?: string[];
  /** Owner 2026-12-16: region groups the `modern_material_terms` rule does not apply to. It was written against plastic and synthetic cloth on traditional African objects; acrylic or polyester on a 20th-century American painting is just the medium. */
  modern_material_exempt_regions?: string[];
  /** Owner 2026-11-05: a work in a traditional medium by a living craft tradition (Edo brass from Benin City) is exempt from `latest_year`. */
  latest_year_exempt?: { culture_terms: string[]; medium_terms: string[] };
}

export function loadDenylist(): Denylist {
  const d = load<Denylist>("denylist.yaml");
  requireKeys(d, ["provenance_flags", "blocked_terms", "blocked_type_tokens", "blocked_keys"], "denylist.yaml");
  return d;
}

export function loadSourceConfig<T extends SourceConfig = SourceConfig>(id: string): T {
  const s = load<{ sources: Record<string, T> }>("sources.yaml").sources?.[id];
  if (!s) throw new Error(`config error: sources.${id} not found`);
  requireKeys(s, ["enabled", "kind", "rights_mode", "source_weight", "min_interval_ms"], `sources.${id}`);
  return s;
}

/** Source id -> `source_weight` for the fairness step (spec 5.2). */
export function loadSourceWeights(): Record<string, number> {
  const all = load<{ sources: Record<string, SourceConfig> }>("sources.yaml").sources ?? {};
  return Object.fromEntries(Object.entries(all).map(([id, s]) => [id, s.source_weight ?? 1]));
}

export function enabledSourceIds(): string[] {
  const all = load<{ sources: Record<string, SourceConfig> }>("sources.yaml").sources ?? {};
  return Object.entries(all).filter(([, s]) => s.enabled).map(([id]) => id);
}

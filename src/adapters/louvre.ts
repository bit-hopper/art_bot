import { classWeight, hasWholeWord, matchesTerms } from "../classify.js";
import { loadDenylist, loadProfile, loadSourceConfig, type Denylist, type FilterProfile, type SourceConfig } from "../config.js";
import { denyReason } from "../denylist.js";
import { HttpClient, HttpError, StopCrawlError } from "../http.js";
import type { JsonCache } from "../state.js";
import { isNewKingdom } from "../period.js";
import type { Artwork, IndexRow, MuseumAdapter, ObjectClass, RegionGroup } from "../types.js";
import { classifyRecord, indexMedium, isFlatFragment, mapLimit, nonEmpty, regionGroupFromPlace, scoreFor, indexKind, decoratedFlag } from "./common.js";

const SITE = "https://collections.louvre.fr";
const SITEMAP_INDEX = `${SITE}/sitemap.xml`;
/** An Egyptian object without an image is looked at again after this many days; any other result is kept. */
const NO_IMAGE_RECHECK_DAYS = 30;
const IDS_MAX_AGE_DAYS = 7;
const CHUNK = 200;

/**
 * Owner 2026-12-15: the Egyptian Antiquities department is full of pieces with no awe (broken lamps, vases, cups, bowls, stelae, corroded
 * amulets, statuettes, coins...). Only New Kingdom pieces outside the excluded kinds are kept; everything else in that department is
 * refused, at index time and again at pick time. The origin-rule departments (Islamic, Greek and Roman...) are not touched.
 */
export interface LouvreNewKingdomRule {
  /** First and last year of the New Kingdom, negative for BCE, with slack for rounding (-1580 to -1040). A record counts when every dated span lies wholly inside. */
  from: number;
  to: number;
  /** Whole words (plural folded) in the title or any denomination: a record naming one is refused. Every record the classifier files as pottery is refused too. */
  excluded_terms: string[];
}

export interface LouvreSourceConfig extends SourceConfig {
  /** The Egyptian Antiquities department's `collection` value. */
  egypt_collections: string[];
  /**
   * Departments that hold African-made work among much else (Greek and Roman, Oriental Antiquities with Phoenician/Punic,
   * Islamic Arts, Byzantine): only objects whose place of creation is African are kept (owner 2026-10-09, origin rule).
   */
  origin_collections?: string[];
  /** Ark id prefixes worth fetching (the other prefix holds prints and drawings). */
  ark_prefixes: string[];
  /** A denomination containing one of these is a broken piece and is not posted (owner, 2026-10-08). */
  exclude_terms: string[];
  max_new_per_run: number;
  /** Owner 2026-12-15: Egyptian Antiquities only keeps New Kingdom pieces outside the excluded kinds. Unset turns the rule off. */
  new_kingdom_only?: LouvreNewKingdomRule;
  /**
   * The ids carry no department, but a department holds long runs of consecutive ids. Every Nth id is fetched first (a
   * probe); then only the stretches between probes that touch a wanted department are crawled, Egyptian ones before the
   * origin-rule ones, and a stretch whose two probes are the same other department is skipped. Unset or 0 crawls every id.
   */
  probe_stride?: number;
  /**
   * Crawl the stretches of the origin-rule departments too. Off by default in config: they are 60% of the ids and yielded
   * 11 postable objects in 1,563 fetched (2026-10-10); the probes still index any African-made object they land on.
   */
  crawl_origin_stretches?: boolean;
}

/** Bumped when the selection rule changes, so ids rejected under an older rule are fetched again. */
export const CACHE_VERSION = 3;   // 3: a cast is dated by its model (2026-12-15), so the New Kingdom moulages refused before are fetched again; about 5 nightly runs
/** Rows indexed before index rows carried `medium` are re-fetched (rows only, not the whole crawl) until they carry it. */
const MEDIUM_VERSION = 3;   // 2: index rows carry `kind` (jewelry, scepter), owner 2026-12-15; 3: the New Kingdom rule and `named`, the same day. Cached rows are re-fetched a run at a time (the rule drops the ones it refuses)

export interface LouvreCacheEntry {
  day: number;
  v?: number;
  /** `MEDIUM_VERSION` when the row was built with its medium. */
  mv?: number;
  row: IndexRow | null;
  /** The record's department, kept for every fetched object so the probes can steer the crawl (absent on older entries). */
  dept?: string;
  /** Set on an Egyptian object that had no image yet. */
  retry?: true;
}

export interface LouvreIdsEntry {
  day: number;
  ids: string[];
}

interface LouvreImage {
  urlImage?: string;
  copyright?: string;
  type?: string;
  position?: number;
}

/** The subset of `/ark:/53355/{id}.json` this adapter reads. */
export interface LouvreRecord {
  arkId: string;
  url?: string;
  title?: string;
  denominationTitle?: Array<{ type?: string; value?: string }>;
  displayDateCreated?: string;
  dateCreated?: Array<{ text?: string; startYear?: number; endYear?: number; type?: string }>;
  currentLocation?: string;
  room?: string;
  isMuseesNationauxRecuperation?: boolean;
  objectNumber?: Array<{ value?: string; type?: string }>;
  collection?: string;
  description?: string;
  /** Names borne by the object, with their titles: "Imenemipet (scribe royal) ; Piiay (père)". */
  namesAndTitles?: string;
  onomastics?: string;
  dimension?: Array<{ type?: string; displayDimension?: string }>;
  materialsAndTechniques?: string;
  placeOfCreation?: string;
  provenance?: string;
  objectHistory?: string;
  acquisitionDetails?: Array<{ mode?: string; dates?: Array<{ value?: string; startYear?: number }> }>;
  image?: LouvreImage[];
}

const DIMENSION_LABELS: Record<string, string> = {
  hauteur: "H", largeur: "W", longueur: "L", profondeur: "D", "diamètre": "Diam.", "épaisseur": "Thickness", poids: "Weight",
};
const ACQUISITION_MODES: Record<string, string> = {
  achat: "Purchase", don: "Gift", legs: "Bequest", "ancien fonds": "Former collection", "dépôt": "Deposit",
};

/** The JSON gives an empty string, not an empty list, for some absent lists. */
const arr = <T>(x: T[] | string | null | undefined): T[] => (Array.isArray(x) ? x : []);
const lines = (s: string | undefined): string[] => (s ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
const upperFirst = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

const EGYPTIAN_ANTIQUITIES = "Département des Antiquités égyptiennes";
const strip = (s: string): string => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
// Stems on diacritic-stripped text, French and English, plus the ancient and Roman names the Louvre uses in `placeOfCreation`
// ("Cuicul = Djemila"). Only a leading boundary: "egypte", "tunisie", "copte" end in different letters.
const EGYPT_STEMS = "egypt|copt|fayoum|fayum|alexandri|le caire|caire|cairo|fustat|fostat|oxyrhynch|antinoe|hermopolis|karanis";
const NORTH_STEMS =
  "libya|libye|tunis|alger|morocc|maroc|maghreb|mauretan|numid|cartha|cyren|djemila|cuicul|timgad|thamugadi|tipasa|volubilis|leptis|sabratha|utique|utica|hadrumet|thysdrus|el jem|dougga|thugga|cherchel|cirta|kairouan|fes\\b|fez\\b|marrakech|tlemcen";
const OTHER_STEMS = "nubi|kush|meroit|ethiop|sudan|soudan|afri";
const AFRICAN_STEMS = new RegExp(`\\b(${EGYPT_STEMS}|${NORTH_STEMS}|${OTHER_STEMS})`);

/**
 * Region group of a Louvre `placeOfCreation` that is wholly African, else null. Several places separated by ";" are
 * alternatives (or both): all must be African, as for the Met ("Liban (?) ; Syrie (?)" is not). "A = B" gives the same
 * place under two names and counts once. Find-spots are not read: origin decides (owner 2026-10-09).
 */
export function louvreAfricanPlace(place: string | undefined | null): RegionGroup | null {
  const pieces = strip(place ?? "").split(";").map((x) => x.replace(/\(\?\)/g, "").trim()).filter(Boolean);
  if (pieces.length === 0 || !pieces.every((x) => AFRICAN_STEMS.test(x))) return null;
  const text = pieces.join(" ");
  if (new RegExp(`\\b(${EGYPT_STEMS})`).test(text)) return "egypt";
  if (new RegExp(`\\b(${NORTH_STEMS})`).test(text)) return "north-africa";
  return regionGroupFromPlace(text);
}

/** "serviteur funéraire momiforme (fragment)" and the like: every denomination, since `title` leaves the note out. */
export function denominations(r: LouvreRecord): string[] {
  return arr(r.denominationTitle).filter((d) => d.type !== "Titre").map((d) => nonEmpty(d.value)).filter((v): v is string => v !== null);
}

export function isExcludedPiece(r: LouvreRecord, terms: string[]): boolean {
  const text = [...denominations(r), r.title ?? ""].join(" ; ");
  return matchesTerms(text, terms);
}

/**
 * True when the record's dated spans all lie within the New Kingdom. The Louvre gives a ruler or a period as text and the years as
 * numbers ("Amenhotep III", -1388 to -1349), so the years decide; a record with no years falls back to the period wording ("époque
 * ramesside", "XIXe dynastie"). Undated or wider ("Nouvel Empire ; Troisième Période intermédiaire") is not New Kingdom.
 */
export function louvreIsNewKingdom(r: LouvreRecord, rule: Pick<LouvreNewKingdomRule, "from" | "to">, periodTerms: string[]): boolean {
  const dated = arr(r.dateCreated).filter((d) => typeof d.startYear === "number" && typeof d.endYear === "number");
  // A cast or copy carries two dates: the model's ("Date du modèle", Nouvel Empire) and its own making ("époque contemporaine", 1792-2025).
  // The model's date decides (owner 2026-12-15: the painted moulage of a Hatshepsut temple relief is wanted), else every span must fit.
  const model = dated.filter((d) => d.type === "Date du modèle");
  const spans = model.length > 0 ? model : dated;
  if (spans.length > 0) return spans.every((d) => d.startYear! >= rule.from && d.endYear! <= rule.to);
  return isNewKingdom({ dateDisplay: dateOf(r), culture: null }, periodTerms);
}

/** Why the Egyptian Antiquities record is refused under the New Kingdom rule, or null when it may be posted. */
export function louvreNewKingdomRefusal(r: LouvreRecord, objectClass: ObjectClass, rule: LouvreNewKingdomRule, periodTerms: string[]): string | null {
  if (!louvreIsNewKingdom(r, rule, periodTerms)) return "not New Kingdom";
  if (objectClass === "pottery") return "vessel";
  const text = [...denominations(r), r.title ?? ""].join(" ; ");
  const term = rule.excluded_terms.find((t) => hasWholeWord(text, [t]));
  return term ? `excluded kind "${term}"` : null;
}

const RELIEF = /\breliefs?\b/i;

/**
 * The row's `kind`: jewellery, sceptre or Islamic as for every museum, plus "relief" for an Egyptian Antiquities relief or a moulage of one
 * (owner 2026-12-15: the painted moulage of a Hatshepsut temple relief is among the best Egyptian pieces; more of them). Louvre only, and
 * only that department: its rows have already passed the New Kingdom rule, so no Late Period relief is lifted.
 */
export function louvreKind(a: Pick<Artwork, "objectType" | "title" | "department">, egyptCollections: string[]): IndexRow["kind"] {
  return indexKind(a.objectType, a.title) ?? (egyptCollections.includes(a.department ?? "") && RELIEF.test(`${a.objectType ?? ""} ${a.title ?? ""}`) ? "relief" : undefined);
}

/** The object bears a name (owner 2026-12-15: favoured, as it says whose it was). */
export function louvreNamed(r: LouvreRecord): boolean {
  return [r.namesAndTitles, r.onomastics].some((v) => typeof v === "string" && v.trim() !== "");
}

/** "© 2017 Musée du Louvre, Dist. GrandPalaisRmn / Christian Décamps" -> credit and photographer. */
export function splitCopyright(c: string | undefined): { credit: string | null; photographer: string | null } {
  const text = nonEmpty(c);
  if (!text) return { credit: null, photographer: null };
  const m = /^(.*?GrandPalaisRmn)\s*\/\s*(.+)$/.exec(text);
  return m ? { credit: m[1]!.trim(), photographer: m[2]!.trim() } : { credit: text, photographer: null };
}

/**
 * First image whose credit does not name another institution: "GrandPalaisRmn (Musée d'Orsay)" needs that institution's
 * agreement (terms of use, art. 4.1).
 */
export function pickImage(images: LouvreImage[] | undefined): LouvreImage | null {
  const ok = arr(images).filter((i) => i.urlImage && !/GrandPalaisRmn\s*\(/i.test(i.copyright ?? ""));
  return ok[0] ?? null;
}

function dateOf(r: LouvreRecord): string | null {
  const text = nonEmpty(arr(r.dateCreated)[0]?.text);
  if (text) return text;
  const first = lines(r.displayDateCreated)[0];
  return nonEmpty(first?.replace(/^[^:]*:\s*/, ""));
}

function mediumOf(r: LouvreRecord): string | null {
  const first = lines(r.materialsAndTechniques).find((l) => /^Mat[ée]riau\s*:/i.test(l)) ?? lines(r.materialsAndTechniques)[0];
  return nonEmpty(first?.replace(/^[^:]*:\s*/, "").replace(/\s*\([^)]*\)/g, ""));
}

function dimensionsOf(r: LouvreRecord): string | null {
  const parts = arr(r.dimension).slice(0, 3).flatMap((d) => {
    const v = nonEmpty(d.displayDimension);
    if (!v) return [];
    const label = DIMENSION_LABELS[(d.type ?? "").toLowerCase()] ?? d.type;
    return [label ? `${label} ${v}` : v];
  });
  return parts.length > 0 ? parts.join(", ") : null;
}

function creditOf(r: LouvreRecord): string | null {
  const a = arr(r.acquisitionDetails)[0];
  const mode = nonEmpty(a?.mode);
  if (!mode) return null;
  const label = ACQUISITION_MODES[mode.toLowerCase()] ?? upperFirst(mode);
  const year = arr(a?.dates).find((d) => d.startYear)?.startYear;
  return year ? `${label}, ${year}` : label;
}

function galleryOf(r: LouvreRecord): string | null {
  const m = /^Salle\s+(\S+?)[,\s]/i.exec(`${r.room ?? ""} `);
  return m ? `Room ${m[1]}` : null;
}

export function normaliseLouvreRecord(r: LouvreRecord, profile: FilterProfile, excludeTerms: string[] = [], egyptCollections: string[] = [EGYPTIAN_ANTIQUITIES], newKingdom?: LouvreNewKingdomRule): Artwork {
  const names = denominations(r);
  const type = names.join(" ; ") || nonEmpty(r.title);
  const img = pickImage(r.image);
  const { credit, photographer } = splitCopyright(img?.copyright);
  const gallery = galleryOf(r);
  const broken = isExcludedPiece(r, excludeTerms);
  const egyptian = egyptCollections.includes(r.collection ?? "");
  const objectClass = classifyRecord(type, r.title, profile);
  // Owner 2026-12-15: blocked the way a fragment is, so the index drops it and a stale row is refused when picked.
  const notNewKingdom = egyptian && !!newKingdom && louvreNewKingdomRefusal(r, objectClass, newKingdom, profile.taste?.new_kingdom?.terms ?? []) !== null;
  const place = louvreAfricanPlace(r.placeOfCreation);
  const number = arr(r.objectNumber).find((n) => n.type === "Numéro principal") ?? arr(r.objectNumber)[0];
  return {
    key: `louvre:${r.arkId}`,
    source: "louvre",
    sourceObjectId: r.arkId,
    accessionNumber: nonEmpty(number?.value),
    title: nonEmpty(r.title) ?? names[0] ?? null,
    objectType: type,
    objectClass,
    culture: nonEmpty(r.placeOfCreation),
    country: egyptian ? "Egypt" : nonEmpty(r.placeOfCreation?.split(";")[0]?.replace(/\(\?\)/g, "").split("=")[0]),
    region: null,
    regionGroup: egyptian ? "egypt" : place ?? "unspecified-africa",
    dateDisplay: dateOf(r),
    medium: mediumOf(r),
    dimensions: dimensionsOf(r),
    department: nonEmpty(r.collection),
    creditLine: creditOf(r),
    description: nonEmpty(lines(r.description).join(" ; ")),
    provenanceNote: nonEmpty(r.objectHistory) ?? nonEmpty(r.provenance),
    onView: gallery !== null,
    gallery,
    imageUrl: img?.urlImage ?? null,
    imageLicense: credit,
    photographer,
    // Owner decision 2026-10-08: a non-profit educational feed falls under the terms' teaching use, so the image is
    // posted with the Louvre's credit and permalink (the terms' only condition). No open licence is claimed.
    // Recovered (MNR) works and broken pieces are not posted.
    rightsStatus: !img || r.isMuseesNationauxRecuperation || broken || notNewKingdom ? "blocked" : "attributed",
    objectUrl: r.url || `${SITE}/ark:/53355/${r.arkId}`,
  };
}

export class LouvreAdapter implements MuseumAdapter {
  readonly id = "louvre";
  readonly kind = "scrape" as const;
  readonly rightsMode: SourceConfig["rights_mode"];
  readonly enabled: boolean;

  constructor(
    private readonly cfg: LouvreSourceConfig = loadSourceConfig<LouvreSourceConfig>("louvre"),
    private readonly profile: FilterProfile = loadProfile(),
    private readonly http: HttpClient = new HttpClient({ minIntervalMs: cfg.min_interval_ms, stopOnBlock: true }),
    private readonly opts: { maxObjects?: number; cache?: JsonCache<LouvreCacheEntry>; idsCache?: JsonCache<LouvreIdsEntry>; deny?: Denylist } = {},
  ) {
    this.rightsMode = cfg.rights_mode;
    this.enabled = cfg.enabled;
    this.deny = opts.deny ?? loadDenylist();
  }

  /** Applied at index time (spec 7.4), so blocked objects (mummy labels are most of the first ids) never take a pick; the selector checks again before posting. */
  private readonly deny: Denylist;

  /** Set when the build stopped early (per-run cap or a block): the index is what the cache holds, and grows next run. */
  incomplete = false;

  private record(id: string): Promise<LouvreRecord> {
    return this.http.getJson<LouvreRecord>(`${SITE}/ark:/53355/${id}.json`);
  }

  /** The search page sits behind a bot challenge, so objects are listed from the sitemaps (about 25 MB each). */
  private async listIds(today: number): Promise<string[]> {
    const cached = this.opts.idsCache?.get("ids");
    if (cached && today - cached.day <= IDS_MAX_AGE_DAYS) return cached.ids;
    const prefixes = this.cfg.ark_prefixes.join("|");
    const wanted = new RegExp(String.raw`<loc>https://collections\.louvre\.fr/ark:/53355/((?:${prefixes})\d+)</loc>`, "g");
    const ids = new Set<string>();
    try {
      const index = await this.http.getText(SITEMAP_INDEX);
      for (const m of index.matchAll(/<loc>([^<]+sitemap\d+\.xml)<\/loc>/g)) {
        const xml = await this.http.getText(m[1]!);
        for (const hit of xml.matchAll(wanted)) ids.add(hit[1]!);
      }
    } catch (e) {
      // A refused or failed refresh keeps the previous list rather than losing the index.
      if (cached && (e instanceof StopCrawlError || e instanceof HttpError)) return cached.ids;
      throw e;
    }
    const list = [...ids].sort();
    this.opts.idsCache?.set("ids", { day: today, ids: list });
    this.opts.idsCache?.save();
    return list;
  }

  /**
   * One record fetch per object, cached: only the Egyptian Antiquities department is wanted and the sitemap does not say
   * which department an id belongs to. A rebuild fetches only new ids; a block stops the build and it resumes next run.
   */
  async *buildIndex(): AsyncIterable<IndexRow> {
    const today = Math.floor(Date.now() / 86_400_000);
    const all = (await this.listIds(today)).slice(0, this.opts.maxObjects ?? Infinity);
    const cache = this.opts.cache;
    const local = new Map<string, LouvreCacheEntry>();
    const known = (id: string) => cache?.get(id) ?? local.get(id);
    const stale = (e: LouvreCacheEntry | undefined) => !e || e.v !== CACHE_VERSION || (e.row !== null && e.mv !== MEDIUM_VERSION) || (e.retry === true && today - e.day > NO_IMAGE_RECHECK_DAYS);
    const remember = (id: string, entry: LouvreCacheEntry) => (cache ? cache.set(id, entry) : void local.set(id, entry));

    let budget = this.cfg.max_new_per_run;
    const fetchOne = async (id: string): Promise<void> => {
      let r: LouvreRecord;
      try {
        r = await this.record(id);
      } catch (e) {
        if (!(e instanceof HttpError && e.status === 404)) throw e;
        return remember(id, { day: today, row: null });
      }
      const a = normaliseLouvreRecord(r, this.profile, this.cfg.exclude_terms, this.cfg.egypt_collections, this.cfg.new_kingdom_only);
      const weight = classWeight(a.objectClass, this.profile);
      const wanted = this.wanted(a, r);
      // A row that survives the New Kingdom rule in the Egyptian department is New Kingdom, so a name on it is a named New Kingdom piece.
      const named = !!this.cfg.new_kingdom_only && this.cfg.egypt_collections.includes(a.department ?? "") && louvreNamed(r);
      const row: IndexRow | null =
        !wanted || !a.imageUrl || a.rightsStatus === "blocked" || weight <= 0 || denyReason(a, this.deny) !== null
          ? null
          : { key: a.key, source: "louvre", sourceObjectId: a.sourceObjectId, objectClass: a.objectClass, regionGroup: a.regionGroup, culture: a.culture, medium: indexMedium(a.medium), kind: louvreKind(a, this.cfg.egypt_collections), ...decoratedFlag(a.objectClass, [a.objectType, a.title], [a.medium, a.description]), ...(named ? { named: true as const } : {}), score: scoreFor(weight, { fragment: isFlatFragment(a.objectType, a.title) }) };
      const dept = a.department ?? undefined;
      remember(id, wanted && !a.imageUrl && !r.isMuseesNationauxRecuperation ? { day: today, v: CACHE_VERSION, mv: MEDIUM_VERSION, row, dept, retry: true } : { day: today, v: CACHE_VERSION, mv: MEDIUM_VERSION, row, dept });
    };
    /** Fetches the stale ids of one list within the per-run budget; false once the budget is spent. */
    const crawl = async (ids: string[]): Promise<boolean> => {
      for (let i = 0; i < ids.length; i += CHUNK) {
        const wanted = ids.slice(i, i + CHUNK).filter((id) => stale(known(id)));
        const todo = wanted.slice(0, budget);
        budget -= todo.length;
        if (todo.length < wanted.length) this.incomplete = true;
        await mapLimit(todo, 1, fetchOne);
        if (budget <= 0) {
          this.incomplete = true;
          return false;
        }
        if (i % (CHUNK * 5) === 0) cache?.save();
      }
      return true;
    };
    try {
      const stride = this.cfg.probe_stride ?? 0;
      if (stride > 1) {
        if (await crawl(all.filter((_, i) => i % stride === 0))) await crawl(this.stretches(all, stride, known));
      } else {
        await crawl(all);
      }
    } catch (e) {
      cache?.save();
      if (!(e instanceof StopCrawlError)) throw e;
      this.incomplete = true;
    }
    cache?.save();

    for (const id of all) {
      const row = known(id)?.row;
      if (row) yield row;
    }
  }

  /**
   * The ids between the probes that are worth fetching: Egyptian stretches first, then the origin-rule departments, each in
   * id order. A stretch is skipped when both its probes are the same unwanted department; a probe with no known department
   * (an older cache entry, a 404) counts as wanted.
   */
  private stretches(all: string[], stride: number, known: (id: string) => LouvreCacheEntry | undefined): string[] {
    const egypt = new Set(this.cfg.egypt_collections);
    const origin = new Set(this.cfg.origin_collections ?? []);
    const deptOf = (id: string): string | undefined => known(id)?.dept;
    const tierOf = (d: string | undefined): number => (d === undefined || egypt.has(d) ? 1 : origin.has(d) ? 2 : 3);
    const egyptFirst: string[] = [];
    const originNext: string[] = [];
    for (let lo = 0; lo < all.length; lo += stride) {
      const left = deptOf(all[lo]!);
      const right = lo + stride < all.length ? deptOf(all[lo + stride]!) : left;
      const tier = Math.min(tierOf(left), tierOf(right));
      if (tier === 3 && left === right) continue;
      if (tier > 1 && !this.cfg.crawl_origin_stretches) continue;
      (tier === 1 ? egyptFirst : originNext).push(...all.slice(lo + 1, lo + stride));
    }
    return [...egyptFirst, ...originNext];
  }

  /** Egyptian Antiquities in full; the mixed departments only when the place of creation is African. */
  private wanted(a: Artwork, r: LouvreRecord): boolean {
    const dept = a.department ?? "";
    return this.cfg.egypt_collections.includes(dept) || ((this.cfg.origin_collections ?? []).includes(dept) && louvreAfricanPlace(r.placeOfCreation) !== null);
  }

  async fetchArtwork(sourceObjectId: string): Promise<Artwork> {
    const r = await this.record(sourceObjectId);
    const a = normaliseLouvreRecord(r, this.profile, this.cfg.exclude_terms, this.cfg.egypt_collections, this.cfg.new_kingdom_only);
    return this.wanted(a, r) ? a : { ...a, rightsStatus: "blocked" };
  }
}

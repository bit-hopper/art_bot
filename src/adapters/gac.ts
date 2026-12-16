import { classWeight, matchesTerms } from "../classify.js";
import { loadDenylist, loadProfile, loadSourceConfig, type FilterProfile, type SourceConfig } from "../config.js";
import { HttpClient, HttpError } from "../http.js";
import { decodeEntities, htmlToText } from "../text.js";
import type { Artwork, IndexRow, MuseumAdapter, ObjectClass, RegionGroup } from "../types.js";
import { classifyRecord, indexMedium, nonEmpty, regionGroupFromPlace, scoreFor } from "./common.js";
import { artistInList, subjectMatches } from "./mab.js";
import { spread } from "./saam.js";

/**
 * Google Arts & Culture (owner 2026-12-17: "can we add google arts and culture", first mam-bahia and le-centre-d-art-haiti). Collections of partner
 * museums, read from the site's public HTML pages only: robots.txt allows everything but `/api/*`, and the "load more" of a collection page is a POST to
 * `/api/faceting/getcontentpage`, which is NOT used. So a partner is read from what its pages carry themselves:
 *  1. the partner's own pages (its collection page, its partner page): the first ~20-26 assets, with title and creator;
 *  2. the stories linked from them (`/story/ID`): each lists its assets with title, date, creators and the partner that holds them.
 * Only assets of the configured partner are kept. The asset's own page (title, creator, type, medium, dimensions, place, picture) is read at post time.
 * Every row is `diaspora` (the partners are in the Americas), except a partner marked `africa`, whose work is made in Africa (owner 2026-12-16: the Timbuktu
 * manuscripts of SAVAMA-DCI) and posts as African, with the African tags.
 */
export const SITE = "https://artsandculture.google.com";

export interface GacPartner {
  /** The partner's address name: `/partner/<slug>`. */
  slug: string;
  /** As posted: "Museum of Modern Art of Bahia". */
  name: string;
  /** The country the partner's work is made in, unless the asset names its own place. */
  country: string;
  /** Pages (paths on the site) listing the partner's assets and linking its stories. */
  pages: string[];
  /** Stories followed per partner, at most. */
  max_stories: number;
  /** Owner 2026-12-17: only work with an Afro-diaspora subject (a word in the title, creator or description) or by a listed Afro artist, as for the Museu Afro Brasil. */
  afro_gate: boolean;
  /** Artists who pass the gate whatever the title says (names as written, accents and case ignored). */
  afro_artists?: string[];
  /** Creators whose work is never posted (the partner's own archive and logos). */
  excluded_artists?: string[];
  /** The partner's work is made in Africa (its `country`): it is posted as African, not as diaspora. */
  africa?: boolean;
  /** Records with no named maker are works (manuscripts are anonymous or unrecorded); for the others a record with no maker is a building, a park or a view. */
  anonymous_ok?: boolean;
  /** Only titles matching this pattern (case ignored) are works; the partner's page also holds photographs of the building, of conservation work, maps and animation stills. */
  title_pattern?: string;
  /** Title words that keep a record out even when `title_pattern` matches (classifier token rules). */
  exclude_title_terms?: string[];
  /** The type given to a record that states neither type nor medium (the partner holds only this kind of object). */
  default_type?: string;
  /** A shelfmark title ("MS 03844 P002 MH") is posted as "<label> MS 3844, page 2". */
  shelfmark_label?: string;
}

export interface GacSourceConfig extends SourceConfig {
  /** Longest side asked of the picture server, in px. */
  image_size: number;
  /** Words (classifier token rules) that keep a work out: violence, and what is not an artwork. */
  exclude_terms: string[];
  /** Words of the afro gate, shared with the Museu Afro Brasil's list (whole words, phrases as substrings). */
  diaspora_subject_terms: string[];
  /** At most this many works of one numbered series ("The Owl's Tale #1" ... "#25"), spread over the series: the owner turns down repetitive runs (shabtis, ex-votos). */
  max_per_series: number;
  /** A place of creation naming one of these is not the Americas or Africa: refused. */
  foreign_places: string[];
  partners: GacPartner[];
}

export interface GacRules { excludeTerms: string[]; subjectTerms: string[]; foreignPlaces: string[] }

const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

// --- a listing page or a story ------------------------------------------------------------------------------------------------

export interface GacEntry {
  /** The asset's id, the last part of its address. */
  id: string;
  title: string | null;
  creators: string[];
  date: string | null;
  /** The partner's address name, when the page says it (stories do; a partner's own page does not need to). */
  partner: string | null;
}

const STR = String.raw`"((?:[^"\\]|\\.)*)"`;
/** A partner or collection page: `["gac.oi","Title","Creator","//lh3...","/asset/slug/ID"`. */
const LISTED = new RegExp(String.raw`\["gac\.oi",${STR},${STR},"//lh3[^"]*","/asset/[^"/]+/([^"]+)"`, "g");
/** A story: `["Title","1983",[["Creator"],["Creator"]],["Partner name","/partner/slug"],"/asset/slug/ID"`; date and creators are `null` for a manuscript page. */
const STORIED = new RegExp(String.raw`\[${STR},(?:${STR}|null),(?:\[((?:\[(?:${STR}(?:,|(?=\])))*\](?:,|(?=\])))*)\]|null),\[${STR},"/partner/([^"]+)"\],"/asset/[^"/]+/([^"]+)"`, "g");

const unescape = (s: string | undefined): string | null => {
  if (s == null) return null;
  let v = s;
  try { v = JSON.parse(`"${s}"`) as string; } catch { /* kept as written */ }
  return nonEmpty(decodeEntities(v));
};

export function parseEntries(html: string): GacEntry[] {
  const out = new Map<string, GacEntry>();
  for (const m of html.matchAll(LISTED)) {
    const id = m[3]!;
    if (!out.has(id)) out.set(id, { id, title: unescape(m[1]), creators: [unescape(m[2])].filter((x): x is string => !!x), date: null, partner: null });
  }
  for (const m of html.matchAll(STORIED)) {
    const id = m[7]!;
    const creators = [...(m[3] ?? "").matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((c) => unescape(c[1])).filter((x): x is string => !!x);
    if (!out.has(id)) out.set(id, { id, title: unescape(m[1]), creators: [...new Set(creators)], date: unescape(m[2]), partner: m[6]! });
  }
  return [...out.values()];
}

/** The stories a page links to, in the order it shows them. */
export function parseStoryLinks(html: string): string[] {
  return [...new Set([...html.matchAll(/"\/story\/([A-Za-z0-9_-]{8,})"/g)].map((m) => m[1]!))];
}

// --- an asset page ------------------------------------------------------------------------------------------------------------

export interface GacFields {
  id: string;
  title: string | null;
  creators: string[];
  date: string | null;
  type: string | null;
  medium: string | null;
  dimensions: string | null;
  /** "Location" and "Location Created" as the page writes them. */
  places: string[];
  description: string | null;
  partnerSlug: string | null;
  partnerName: string | null;
  imageUrl: string | null;
  longEdge: number | null;
  url: string;
}

/** "Michel M. OBIN,  Michel M. OBIN": the page lists a creator once per role; a repeat is one person. */
function creatorsOf(text: string | null): string[] {
  if (!text) return [];
  const rep = /^(.+?),\s+\1$/.exec(text);
  return [rep ? rep[1]! : text];
}

export function parseAssetPage(html: string, size: number): GacFields | null {
  const url = /<meta property="og:url" content="([^"]+)"/.exec(html)?.[1];
  const id = url ? /\/asset\/[^/]+\/([^/?#]+)$/.exec(decodeEntities(url))?.[1] : undefined;
  if (!url || !id) return null;
  const labelled = new Map<string, string>();
  for (const m of html.matchAll(/<li class="XD0Pkb"><span class="PUhAff">([^<]*?):<\/span>([\s\S]*?)<\/li>/g)) {
    const label = fold(decodeEntities(m[1]!)).trim();
    const value = nonEmpty(htmlToText(m[2]));
    if (value && !labelled.has(label)) labelled.set(label, value);
  }
  let image: { contentUrl?: string; width?: number; height?: number } | undefined;
  for (const m of html.matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)) {
    try {
      const j = JSON.parse(m[1]!) as Array<{ image?: typeof image }>;
      image = j.find((x) => x.image?.contentUrl)?.image;
      if (image) break;
    } catch { /* a malformed block is skipped */ }
  }
  const base = image?.contentUrl?.replace(/=[sw]\d+.*$/, "");
  const partnerSlug = /<a[^>]+href="\/partner\/([a-z0-9-]+)"/.exec(html)?.[1] ?? null;
  const partnerName = nonEmpty(htmlToText(/<h3 class="To7WBf">([\s\S]*?)(?:<br>|<\/h3>)/.exec(html)?.[1]));
  const places = ["location created", "location"].map((k) => labelled.get(k)).filter((x): x is string => !!x);
  const longEdge = Math.max(image?.width ?? 0, image?.height ?? 0) || null;
  return {
    id,
    title: labelled.get("title") ?? null,
    creators: creatorsOf(labelled.get("creator") ?? null),
    date: labelled.get("date created") ?? labelled.get("date") ?? null,
    type: labelled.get("type") ?? null,
    medium: labelled.get("medium") ?? null,
    dimensions: labelled.get("physical dimensions") ?? null,
    places: [...new Set(places)],
    description: labelled.get("description") ?? null,
    partnerSlug,
    partnerName,
    imageUrl: base ? `${base}=s${size}` : null,
    longEdge,
    url: decodeEntities(url),
  };
}

// --- classification and rules -------------------------------------------------------------------------------------------------

const PHOTOGRAPH = /\b(?:photograph\w*|photo|fotografia\w*|photographie|gelatin silver|silver print|polaroid|negative|daguerreotype|c-print|chromogenic|slide|contact sheet)\b/i;
const NOT_A_WORK = /\b(?:logo|poster|flyer|brochure|document|letter|certificate|building|architecture|facade|façade|interior|staircase|chapel|church|garden|floor plan|blueprint)\b/i;

/**
 * Paintings, drawings and prints are `other`; carved or cast work follows the museum's own type word. Photographs are archive (class weight 0):
 * a photograph may show a real person (owner 2026-10-14). A building or an interior view is not an object and is refused too.
 */
export function classOf(type: string | null, medium: string | null, title: string | null, profile: FilterProfile): ObjectClass {
  if (PHOTOGRAPH.test([type, medium].filter(Boolean).join(" "))) return "archive";
  return classifyRecord(type, title, profile, medium);
}

/** True when the work is about, or by someone of, the African diaspora: a gate word in the title, creator or description, or a listed artist. */
export function passesAfroGate(texts: Array<string | null | undefined>, creators: string[], partner: GacPartner, rules: GacRules): boolean {
  if (!partner.afro_gate) return true;
  if (partner.afro_artists && artistInList(creators, partner.afro_artists)) return true;
  return subjectMatches(texts.filter(Boolean).join(" \n "), rules.subjectTerms);
}

/** "The Owl's Tale #14" and "The Owl's Tale #2" are one series; a title without a number stands alone (or with an identical one). */
export const seriesKey = (title: string) => fold(title).replace(/\s*#\s*\d+\s*$/, "").trim();

const creatorKey = (s: string) => fold(s).replace(/[^a-z0-9]+/g, " ").trim();
const isExcludedCreator = (creators: string[], partner: GacPartner) => {
  const keys = new Set((partner.excluded_artists ?? []).map(creatorKey));
  return creators.some((c) => keys.has(creatorKey(c)));
};

export function partnerOf(cfg: Pick<GacSourceConfig, "partners">, slug: string | null): GacPartner | undefined {
  return cfg.partners.find((p) => p.slug === slug);
}

const SHELFMARK = /^MS\s*0*(\d+)\s+P0*(\d+)(?:-0*(\d+))?\s+MH$/i;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/**
 * "MS 03844 P002 MH" is a library shelfmark, not a title: "Timbuktu manuscript MS 3844, page 2" (pages 12-13 for a double page). Other titles lose the partner's
 * picture number ("IMAGE 22-2 Manuscrit astrologique") and its own name as a suffix ("Manuscrit d'astronomie, SAVAMA-DCI").
 */
export function readableTitle(title: string | null, partner: GacPartner): string | null {
  if (!title || !partner.shelfmark_label) return title;
  const m = SHELFMARK.exec(title.trim());
  if (m) return `${partner.shelfmark_label} MS ${m[1]}, ${m[3] ? "pages" : "page"} ${m[2]}${m[3] ? `-${m[3]}` : ""}`;
  return title.replace(/^IMAGE\s+\d+-\d+\s+/i, "").replace(new RegExp(`,\\s*${escapeRe(partner.name)}$`, "i"), "").trim() || title;
}

/** Whether a title is one of the partner's works (see `title_pattern` and `exclude_title_terms`); every title is when the partner sets neither. */
export function titleIsWork(title: string | null, partner: GacPartner): boolean {
  if (partner.title_pattern && !(title && new RegExp(partner.title_pattern, "i").test(title))) return false;
  return !(title && partner.exclude_title_terms && matchesTerms(title, partner.exclude_title_terms));
}

const regionOf = (partner: GacPartner): RegionGroup => (partner.africa ? regionGroupFromPlace(partner.country) : "diaspora");

/** Smaller than this the picture is a thumbnail (a 149 x 200 scan of a manuscript page): it would post as a blur. */
const MIN_LONG_EDGE = 500;

// --- records ------------------------------------------------------------------------------------------------------------------

export function normaliseGac(f: GacFields, partner: GacPartner, profile: FilterProfile, rules: GacRules): Artwork {
  const type = f.type ?? (f.medium ? null : (partner.default_type ?? null));
  const cls = classOf(type, f.medium, f.title, profile);
  const text = [f.title, f.description, type].filter(Boolean).join(" \n ");
  const place = f.places[0] ?? null;
  const blocked =
    !f.imageUrl ||
    f.partnerSlug !== partner.slug || // an asset the partner's page showed that another partner holds
    cls === "archive" ||
    (f.longEdge != null && f.longEdge < MIN_LONG_EDGE) ||
    (f.creators.length === 0 && !partner.anonymous_ok) || // no maker: a building, a park, a view of the museum, not an artwork
    (!f.type && !f.medium && !partner.default_type) || // nothing says it is a painting and not a photograph (Museum of Modern Art of Bahia: untyped photographs of people)
    !titleIsWork(f.title, partner) ||
    matchesTerms(text, rules.excludeTerms) ||
    NOT_A_WORK.test([type, f.title].filter(Boolean).join(" ")) ||
    f.places.some((p) => matchesTerms(p, rules.foreignPlaces)) ||
    isExcludedCreator(f.creators, partner) ||
    !passesAfroGate([f.title, f.description, type, ...f.creators], f.creators, partner, rules);
  return {
    key: `gac:${f.id}`,
    source: "gac",
    sourceObjectId: f.id,
    accessionNumber: null,
    title: readableTitle(f.title, partner),
    objectType: type,
    objectClass: cls,
    culture: null,
    country: place && !/,/.test(place) && place.length < 40 ? place : partner.country,
    region: null,
    regionGroup: regionOf(partner),
    dateDisplay: f.date,
    medium: f.medium,
    dimensions: f.dimensions,
    department: partner.name,
    creditLine: f.creators.length > 0 ? `Artist: ${f.creators.join(", ")}` : null,
    description: f.description,
    provenanceNote: null,
    onView: false,
    gallery: null,
    imageUrl: f.imageUrl,
    imageLicense: "no open licence stated on Google Arts & Culture",
    photographer: null,
    // Licensing never blocks (owner 2026-10-08). Blocked: no picture, another partner's asset, a photograph, a record with no maker or with neither type nor medium, a refused word, place or creator, or no Afro-diaspora subject.
    rightsStatus: blocked ? "blocked" : "reserved",
    objectUrl: f.url,
  };
}

/** The index row for a listed asset, judged on what the listing gives (title, creators); the asset's page is judged again at post time. */
export function indexRowOf(e: GacEntry, partner: GacPartner, profile: FilterProfile, rules: GacRules): IndexRow | null {
  if (!e.title || (e.creators.length === 0 && !partner.anonymous_ok) || !titleIsWork(e.title, partner)) return null;
  if (matchesTerms(e.title, rules.excludeTerms) || NOT_A_WORK.test(e.title) || isExcludedCreator(e.creators, partner)) return null;
  if (!passesAfroGate([e.title, ...e.creators], e.creators, partner, rules)) return null;
  const cls = classifyRecord(null, e.title, profile);
  const weight = classWeight(cls, profile);
  if (weight <= 0) return null;
  return {
    key: `gac:${e.id}`, source: "gac", sourceObjectId: e.id, objectClass: cls, regionGroup: regionOf(partner), culture: null,
    medium: indexMedium(null), score: scoreFor(weight),
  };
}

export class GacAdapter implements MuseumAdapter {
  readonly id = "gac";
  readonly kind = "scrape" as const;
  readonly rightsMode: SourceConfig["rights_mode"];
  readonly enabled: boolean;

  constructor(
    private readonly cfg: GacSourceConfig = loadSourceConfig<GacSourceConfig>("gac"),
    private readonly profile: FilterProfile = loadProfile(),
    private readonly http: HttpClient = new HttpClient({ minIntervalMs: cfg.min_interval_ms, timeoutMs: 45_000, stopOnBlock: true }),
    /** The shared `inhumane_terms` of denylist.yaml, applied at index time too so such records never enter the pool. */
    private readonly inhumaneTerms: string[] = loadDenylist().inhumane_terms ?? [],
  ) {
    this.rightsMode = cfg.rights_mode;
    this.enabled = cfg.enabled;
  }

  private get rules(): GacRules {
    return { excludeTerms: [...this.cfg.exclude_terms, ...this.inhumaneTerms], subjectTerms: this.cfg.diaspora_subject_terms, foreignPlaces: this.cfg.foreign_places };
  }

  /**
   * A partner whose pages list no asset at all throws (the page layout changed, or the partner is gone), so the caller keeps yesterday's index
   * (spec 5.3) instead of publishing a partial one. A story that has been withdrawn (404) is skipped.
   */
  async *buildIndex(): AsyncIterable<IndexRow> {
    const rows = new Map<string, IndexRow>();
    for (const partner of this.cfg.partners) {
      const seen = new Map<string, GacEntry>();
      const stories: string[] = [];
      for (const path of partner.pages) {
        const html = await this.http.getText(`${SITE}${path}`);
        for (const e of parseEntries(html)) seen.set(e.id, e);
        for (const s of parseStoryLinks(html)) if (!stories.includes(s)) stories.push(s);
      }
      if (seen.size === 0) throw new Error(`gac: ${partner.slug} lists no assets; keeping the previous index`);
      for (const story of stories.slice(0, partner.max_stories)) {
        let html: string;
        try {
          html = await this.http.getText(`${SITE}/story/${story}`);
        } catch (e) {
          if (e instanceof HttpError && e.status === 404) continue;
          throw e;
        }
        for (const e of parseEntries(html)) if (e.partner === partner.slug && !seen.has(e.id)) seen.set(e.id, e);
      }
      const series = new Map<string, IndexRow[]>();
      for (const e of seen.values()) {
        const row = indexRowOf(e, partner, this.profile, this.rules);
        if (!row || rows.has(row.key)) continue;
        const key = seriesKey(e.title!);
        (series.get(key) ?? series.set(key, []).get(key)!).push(row);
      }
      for (const list of series.values()) for (const row of spread(list, this.cfg.max_per_series)) rows.set(row.key, row);
    }
    yield* rows.values();
  }

  async fetchArtwork(sourceObjectId: string): Promise<Artwork> {
    const f = parseAssetPage(await this.http.getText(`${SITE}/asset/x/${sourceObjectId}`), this.cfg.image_size);
    if (!f) throw new Error(`gac: ${sourceObjectId} is not an asset page`);
    const partner = partnerOf(this.cfg, f.partnerSlug);
    // An asset of a partner that is not configured is never posted: it is refused by a partner that cannot match.
    return normaliseGac(f, partner ?? { slug: "", name: f.partnerName ?? "Google Arts & Culture", country: "", pages: [], max_stories: 0, afro_gate: true }, this.profile, this.rules);
  }
}

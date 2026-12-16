import { classWeight, matchesTerms } from "../classify.js";
import { loadDenylist, loadProfile, loadSourceConfig, type FilterProfile, type SourceConfig } from "../config.js";
import { HttpClient, HttpError } from "../http.js";
import { decodeEntities, htmlToText } from "../text.js";
import type { Artwork, IndexRow, MuseumAdapter, ObjectClass } from "../types.js";
import { indexMedium, nonEmpty, scoreFor } from "./common.js";

/**
 * Smithsonian American Art Museum, "African American Art" highlights (owner 2026-12-16: "can we add african american artworks",
 * americanart.si.edu/art/highlights/african-american). Two inputs, both public:
 *  1. the highlights page itself: the artworks it shows (a few dozen, mostly 20th century and so in copyright) and the artists it names; each
 *     work's own page is read for its fields. The museum's search pages are barred by robots.txt, so the page is the only list of works;
 *  2. the Smithsonian Open Access bulk copy (CC0, as for the National Museum of African Art): every public-domain work by those artists
 *     (Bannister, Tanner, Duncanson, Edmonia Lewis...), capped per artist so one painter does not fill the pool.
 * All of it was made in the Americas (or by an American artist abroad), so every row is `diaspora`.
 */
const SITE = "https://americanart.si.edu";
const IMAGE_MAX = 2600;

export interface SaamSourceConfig extends SourceConfig {
  highlight_url: string;
  bulk_url: string;
  shards: number;
  /** Gap between the bulk-file requests (S3, not the museum's website), in ms. */
  bulk_interval_ms: number;
  /** At most this many CC0 works per artist; works the highlights page itself shows are exempt. */
  max_per_artist: number;
  /** A title, description or subject naming one of these is never posted (token rules of the classifier). */
  exclude_terms: string[];
  /** Artists whose work is never posted (names as the museum writes them, accents and case ignored). */
  excluded_artists: string[];
  /** Classifications that are not a still picture of an object ("Media Arts": video). */
  excluded_classifications: string[];
}

export interface SaamRules { excludeTerms: string[]; excludedArtists: string[]; excludedClassifications: string[] }

/** What a record gives, whether it came from an artwork page or from the bulk file. */
export interface SaamFields {
  id: string;
  title: string | null;
  artists: string[];
  date: string | null;
  medium: string | null;
  dimensions: string | null;
  credit: string | null;
  description: string | null;
  classifications: string[];
  subjects: string | null;
  objectNumber: string | null;
  imageUrl: string | null;
  longEdge: number | null;
  url: string;
}

const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
/** "Earlie Hudnall, Jr." and the page's "earlie-hudnall-jr" meet at the same key: folded, punctuation gone, "jr" and "sr" dropped, words sorted. */
export function nameKey(name: string): string {
  return fold(name).replace(/[^a-z0-9\s-]/g, " ").split(/[\s-]+/).filter((w) => w && w !== "jr" && w !== "sr").sort().join(" ");
}

// --- the highlights page ------------------------------------------------------------------------------------------------------

export interface Highlights {
  /** `nameKey` -> the artist's name as the page's address spells it. */
  artists: Map<string, string>;
  /** Record ids of the artworks the page shows (the number its address ends in); a link without one is skipped, today only Kara Walker's print, a refused artist. */
  works: string[];
}

export function parseHighlights(html: string): Highlights {
  const artists = new Map<string, string>();
  for (const m of html.matchAll(/href="\/artist\/([^"?#]+?)-\d+"/g)) {
    const name = decodeURIComponent(m[1]!).replace(/-/g, " ");
    artists.set(nameKey(name), name);
  }
  const works = [...new Set([...html.matchAll(/href="\/artwork\/[^"?#]*?-(\d+)"/g)].map((m) => m[1]!))];
  return { artists, works };
}

// --- an artwork page ----------------------------------------------------------------------------------------------------------

/** `<dt>label</dt><dd>value</dd>` pairs of the artwork page, the label folded ("mediums description"). A list value keeps its items apart. */
function pairs(html: string): Map<string, { text: string; items: string[] }> {
  const out = new Map<string, { text: string; items: string[] }>();
  for (const m of html.matchAll(/<dt[^>]*>([\s\S]*?)<\/dt>\s*<dd[^>]*>([\s\S]*?)<\/dd>/g)) {
    const label = fold(htmlToText(m[1]) ?? "");
    if (!label || out.has(label)) continue;
    const items = [...m[2]!.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/g)].map((x) => htmlToText(x[1]) ?? "").filter(Boolean);
    out.set(label, { text: htmlToText(m[2]) ?? "", items });
  }
  return out;
}

export function parseArtworkPage(html: string): SaamFields | null {
  const canonical = /<link[^>]+rel="canonical"[^>]+href="([^"]+)"/.exec(html)?.[1] ?? /<meta[^>]+property="og:url"[^>]+content="([^"]+)"/.exec(html)?.[1];
  const id = canonical ? /-(\d+)$/.exec(canonical)?.[1] : undefined;
  if (!canonical || !id) return null;
  let ld: { name?: string; image?: string; description?: string; creator?: Array<{ name?: string }> } = {};
  for (const m of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
    try {
      const j = JSON.parse(m[1]!) as typeof ld & { "@type"?: string };
      if (j["@type"] === "VisualArtwork") { ld = j; break; }
    } catch { /* a malformed block is skipped */ }
  }
  const p = pairs(html);
  const val = (k: string) => nonEmpty(p.get(k)?.text);
  const artists = (ld.creator ?? []).map((c) => nonEmpty(c.name)).filter((n): n is string => !!n);
  const image = nonEmpty(ld.image ? decodeEntities(ld.image) : null);
  const credit = val("credit line");
  return {
    id,
    title: nonEmpty(htmlToText(ld.name) ?? val("title")),
    artists: artists.length > 0 ? artists : (val("artist") ?? "").split(/\s*,\s*/).filter(Boolean),
    date: val("date"),
    medium: val("mediums description"),
    dimensions: val("dimensions"),
    credit,
    description: nonEmpty(htmlToText(ld.description)),
    classifications: p.get("classifications")?.items ?? [],
    subjects: val("subjects"),
    objectNumber: val("object number"),
    imageUrl: image ? (/[?&]max=\d+/.test(image) ? image.replace(/([?&]max=)\d+/, `$1${IMAGE_MAX}`) : `${image}${image.includes("?") ? "&" : "?"}max=${IMAGE_MAX}`) : null,
    longEdge: null,
    url: canonical,
  };
}

// --- a bulk record ------------------------------------------------------------------------------------------------------------

interface Labelled { label?: string; content?: string }
export interface SaamBulkRecord {
  content: {
    descriptiveNonRepeating: {
      title?: Labelled;
      record_link?: string;
      online_media?: { media?: Array<{ type?: string; content?: string; width?: number; height?: number; usage?: { access?: string } }> };
    };
    freetext: Partial<Record<"date" | "name" | "topic" | "creditLine" | "identifier" | "objectType" | "physicalDescription", Labelled[]>>;
  };
}

const firstOf = (xs: Labelled[] | undefined, label?: RegExp) => nonEmpty((label ? xs?.find((x) => label.test(x.label ?? "")) : xs?.[0])?.content);

/** The artist's name as the bulk file writes it: "Edward Mitchell Bannister, born St. Andrews, ..." -> "Edward Mitchell Bannister". */
export const bulkName = (content: string) => content.split(",")[0]!.trim();

export function fieldsFromBulk(r: SaamBulkRecord): SaamFields | null {
  const d = r.content?.descriptiveNonRepeating;
  if (!d) return null; // a few bulk lines are bare stubs
  const f = r.content.freetext ?? {};
  const id = /[?&]id=(\d+)/.exec(d.record_link ?? "")?.[1];
  if (!id) return null;
  const media = (d.online_media?.media ?? []).find((m) => m.type === "Images" && m.usage?.access === "CC0" && m.content);
  return {
    id,
    title: nonEmpty(htmlToText(d.title?.content)),
    artists: (f.name ?? []).filter((n) => /^artist/i.test(n.label ?? "")).map((n) => bulkName(n.content ?? "")).filter(Boolean),
    date: firstOf(f.date),
    medium: firstOf(f.physicalDescription, /^medium/i),
    dimensions: firstOf(f.physicalDescription, /^dimensions/i),
    credit: firstOf(f.creditLine),
    description: null,
    classifications: [firstOf(f.objectType) ?? ""].filter(Boolean),
    subjects: (f.topic ?? []).map((t) => t.content).filter(Boolean).join(" ") || null,
    objectNumber: firstOf(f.identifier),
    imageUrl: media?.content ? `${media.content}${media.content.includes("?") ? "&" : "?"}max=${IMAGE_MAX}` : null,
    longEdge: media ? Math.max(media.width ?? 0, media.height ?? 0) || null : null,
    url: `${SITE}/collections/search/artwork/?id=${id}`,
  };
}

// --- classification and rules -------------------------------------------------------------------------------------------------

/**
 * Class from the museum's own classification ("Sculpture", "Painting", "Graphic Arts-Print", "Decorative Arts" + "Fiber"). Photographs and video are archive
 * (class weight 0): a photograph may show a real person (owner 2026-10-14). Everything but sculpture is `other`, the class of paintings, drawings and prints.
 */
export function classOf(classifications: string[]): ObjectClass {
  const t = classifications.join(" ").toLowerCase();
  if (/photograph|media arts|video|film/.test(t)) return "archive";
  if (/sculpture/.test(t)) return "sculpture";
  return "other";
}

export function normaliseSaam(f: SaamFields, cc0: boolean, profile: FilterProfile, rules: SaamRules): Artwork {
  const type = f.classifications.find((c) => !/^mixed media$/i.test(c)) ?? null;
  const text = [f.title, f.description, f.subjects].filter(Boolean).join(" \n ");
  const keys = new Set(rules.excludedArtists.map(nameKey));
  const blocked =
    !f.imageUrl ||
    matchesTerms(text, rules.excludeTerms) ||
    f.artists.some((a) => keys.has(nameKey(a))) ||
    f.classifications.some((c) => rules.excludedClassifications.some((x) => x.toLowerCase() === c.toLowerCase()));
  const id = cc0 ? `cc0/${f.id}` : f.id;
  return {
    key: `saam:${id}`,
    source: "saam",
    sourceObjectId: id,
    accessionNumber: f.objectNumber,
    title: f.title,
    objectType: type,
    objectClass: classOf(f.classifications),
    culture: null,
    country: "United States",
    region: null,
    regionGroup: "diaspora",
    dateDisplay: f.date,
    medium: f.medium,
    dimensions: f.dimensions,
    department: null,
    creditLine: [f.artists.length > 0 ? `Artist: ${f.artists.join(", ")}` : null, f.credit].filter(Boolean).join(" · ") || null,
    description: f.description,
    provenanceNote: null,
    onView: false,
    gallery: null,
    imageUrl: f.imageUrl,
    imageLicense: cc0 ? "CC0" : "copyright status not stated by the museum",
    photographer: null,
    // Licensing never blocks (owner 2026-10-08). Blocked: no picture, a refused artist, subject or classification.
    rightsStatus: blocked ? "blocked" : cc0 ? "open" : "reserved",
    objectUrl: f.url,
  };
}

/** The index row for a record, or null when it would never be posted. */
export function indexRowOf(f: SaamFields, cc0: boolean, profile: FilterProfile, rules: SaamRules): IndexRow | null {
  const a = normaliseSaam(f, cc0, profile, rules);
  const weight = classWeight(a.objectClass, profile);
  if (a.rightsStatus === "blocked" || weight <= 0) return null;
  return {
    key: a.key, source: "saam", sourceObjectId: a.sourceObjectId, objectClass: a.objectClass, regionGroup: "diaspora", culture: null,
    medium: indexMedium(a.medium), score: scoreFor(weight, { longEdge: f.longEdge }),
  };
}

/** `n` items spread evenly over `xs` (first to last), so a capped artist keeps a spread of his or her career, not only the lowest ids. */
export function spread<T>(xs: T[], n: number): T[] {
  if (xs.length <= n) return xs;
  return Array.from({ length: n }, (_, i) => xs[Math.floor((i * xs.length) / n)]!);
}

export class SaamAdapter implements MuseumAdapter {
  readonly id = "saam";
  readonly kind = "api" as const;
  readonly rightsMode: SourceConfig["rights_mode"];
  readonly enabled: boolean;

  constructor(
    private readonly cfg: SaamSourceConfig = loadSourceConfig<SaamSourceConfig>("saam"),
    private readonly profile: FilterProfile = loadProfile(),
    private readonly http: HttpClient = new HttpClient({ minIntervalMs: cfg.min_interval_ms, timeoutMs: 30_000, stopOnBlock: true }),
    private readonly bulkHttp: HttpClient = new HttpClient({ minIntervalMs: cfg.bulk_interval_ms, timeoutMs: 60_000, stopOnBlock: true }),
    /** The shared `inhumane_terms` of denylist.yaml, applied at index time too so such records never enter the pool. */
    private readonly inhumaneTerms: string[] = loadDenylist().inhumane_terms ?? [],
  ) {
    this.rightsMode = cfg.rights_mode;
    this.enabled = cfg.enabled;
  }

  private get rules(): SaamRules {
    return { excludeTerms: [...this.cfg.exclude_terms, ...this.inhumaneTerms], excludedArtists: this.cfg.excluded_artists, excludedClassifications: this.cfg.excluded_classifications };
  }

  /** A failure on the highlights page or any bulk file throws, so the caller keeps yesterday's index (spec 5.3) instead of publishing a partial one. */
  async *buildIndex(): AsyncIterable<IndexRow> {
    const page = parseHighlights(await this.http.getText(this.cfg.highlight_url));
    if (page.artists.size === 0 || page.works.length === 0) throw new Error("SAAM highlights page lists no artists or artworks; keeping the previous index");
    const shown = new Set(page.works);
    const rows = new Map<string, IndexRow>();
    const perArtist = new Map<string, IndexRow[]>();

    for (let i = 0; i < this.cfg.shards; i++) {
      const name = i.toString(16).padStart(2, "0");
      const text = await this.bulkHttp.getText(`${this.cfg.bulk_url}/${name}.txt`);
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        const f = fieldsFromBulk(JSON.parse(line) as SaamBulkRecord);
        // The first artist named is the maker; a work that only has the artist as a collaborator is not theirs.
        const artist = f?.artists[0] ? nameKey(f.artists[0]) : null;
        if (!f || !(shown.has(f.id) || (artist && page.artists.has(artist)))) continue;
        const row = indexRowOf(f, true, this.profile, this.rules);
        if (!row || rows.has(row.key)) continue;
        if (shown.has(f.id)) rows.set(row.key, row);
        else (perArtist.get(artist!) ?? perArtist.set(artist!, []).get(artist!)!).push(row);
      }
    }
    for (const list of perArtist.values()) for (const row of spread(list.sort((a, b) => Number(a.sourceObjectId.slice(4)) - Number(b.sourceObjectId.slice(4))), this.cfg.max_per_artist)) rows.set(row.key, row);

    // Highlighted works that are not public domain: the work's own page is the only record.
    const have = new Set([...rows.values()].map((r) => r.sourceObjectId.replace(/^cc0\//, "")));
    for (const id of page.works) {
      if (have.has(id)) continue;
      let html: string;
      try {
        html = await this.http.getText(`${SITE}/collections/search/artwork/?id=${id}`);
      } catch (e) {
        if (e instanceof HttpError && e.status === 404) continue; // withdrawn since the page was written
        throw e;
      }
      const f = parseArtworkPage(html);
      const row = f ? indexRowOf(f, false, this.profile, this.rules) : null;
      if (row) rows.set(row.key, row);
    }
    yield* rows.values();
  }

  async fetchArtwork(sourceObjectId: string): Promise<Artwork> {
    const cc0 = sourceObjectId.startsWith("cc0/");
    const id = sourceObjectId.replace(/^cc0\//, "");
    const f = parseArtworkPage(await this.http.getText(`${SITE}/collections/search/artwork/?id=${id}`));
    if (!f) throw new Error(`saam: ${id} is not an artwork page`);
    return normaliseSaam(f, cc0, this.profile, this.rules);
  }
}

import { classWeight, matchesTerms } from "../classify.js";
import { loadDenylist, loadProfile, loadSourceConfig, type FilterProfile, type SourceConfig } from "../config.js";
import { HttpClient } from "../http.js";
import { htmlToText } from "../text.js";
import type { Artwork, IndexRow, MuseumAdapter, ObjectClass, RegionGroup } from "../types.js";
import { indexMedium, isFlatFragment, isSherd, nonEmpty, regionGroupFromPlace, scoreFor } from "./common.js";
import { nameKey } from "./saam.js";

/**
 * Smithsonian National Museum of African American History and Culture (owner 2026-12-16: "can we add ... nmaahc.si.edu/explore/collection").
 * The museum's own site and the Smithsonian collection search answer a bot with a verification page, so they are not read. The Smithsonian Open Access bulk copy
 * (CC0, public, no key, the same files as the National Museum of African Art and SAAM) is: 40,102 records, 4,842 with a picture. Owner 2026-12-16: everything the museum
 * holds is in (clothing, tools, pins and buttons, instruments, furniture, paintings, quilts...) except documents, photographs, books, archives and video, and the racist
 * memorabilia class. Origin decides (owner 2026-10-09): made in the Americas is diaspora, made in Africa is Africa, made in Europe is out.
 */

export interface NmaahcSourceConfig extends SourceConfig {
  bulk_url: string;
  shards: number;
  /** Museum classifications that are never posted ("Documents and Manuscripts", "Photographs and Still Images", "Racist and Stereotypical Objects"...). A record carries several. */
  excluded_classifications: string[];
  /** A record whose object type names one of these is never posted (token rules of the classifier): a letter or a resolution filed under another class is still a document. */
  excluded_types: string[];
  /** A title, description or type naming one of these is never posted. */
  exclude_terms: string[];
  /** Artists whose work is never posted (names as the museum writes them). */
  excluded_artists: string[];
}

export interface NmaahcRules { excludedClassifications: string[]; excludedTypes: string[]; excludeTerms: string[]; excludedArtists: string[] }

interface Labelled { label?: string; content?: string }
interface NmaahcMedia {
  type?: string;
  content?: string;
  width?: number;
  height?: number;
  usage?: { access?: string };
  resources?: Array<{ label?: string; url?: string; width?: number; height?: number }>;
}

/** One line of the Smithsonian Open Access bulk file `metadata/edan/nmaahc/NN.txt` (EDAN `edanmdm`). */
export interface NmaahcRecord {
  content: {
    descriptiveNonRepeating: {
      record_ID: string;
      record_link?: string;
      title?: Labelled;
      online_media?: { media?: NmaahcMedia[] };
    };
    freetext: Partial<Record<"date" | "name" | "notes" | "place" | "setName" | "creditLine" | "identifier" | "objectType" | "physicalDescription", Labelled[]>>;
  };
}

const first = (xs: Labelled[] | undefined, label?: RegExp) => nonEmpty((label ? xs?.find((x) => label.test(x.label ?? "")) : xs?.[0])?.content);
const all = (xs: Labelled[] | undefined, label?: RegExp) => (xs ?? []).filter((x) => !label || label.test(x.label ?? "")).map((x) => nonEmpty(x.content)).filter((x): x is string => x !== null);

const MAKER_LABEL = /^(created|designed|made|manufactured|printed) by/i;
const UNKNOWN_MAKER = /^(unidentified|unknown)/i;
const EUROPEAN = /\b(english|british|scottish|irish|welsh|french|german|italian|dutch|flemish|spanish|portuguese|swedish|danish|belgian|swiss|austrian|russian|polish)\b/i;
const AMERICAN = /\b(american|canadian|cuban|haitian|jamaican|brazilian|bahamian|trinidadian|mexican|puerto rican|dominican|barbadian)\b/i;

/** The maker's name as the bulk file writes it: "Robert S. Duncanson, American, 1821 - 1872" -> "Robert S. Duncanson". `null` for "Unidentified". */
export function makerName(content: string): string | null {
  const n = content.split(",")[0]!.trim();
  return !n || UNKNOWN_MAKER.test(n) ? null : n;
}

/** The nationality part of a maker line ("American", "German American", "English"), or null. */
function nationality(content: string): string | null {
  const parts = content.split(",").map((s) => s.trim());
  return parts.length > 1 && !/^[\d(c]/.test(parts[1]!) ? parts[1]! : null;
}

/** The country in a place string: "Edgefield County, South Carolina, United States, North and Central America" -> "United States" (the segment before the continent). */
export function countryOf(place: string | null): string | null {
  const parts = (place ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return parts.length >= 2 ? parts[parts.length - 2]! : (parts[0] ?? null);
}

/**
 * Where the work was made, from what the museum gives: "Place made" first (an American maker overrides a place in Europe); a maker with a European nationality is made
 * in Europe; then "Place used". `null` is out: made in Europe or Asia. When the museum states neither (an unidentified maker and, at most, a place collected or depicted)
 * the object is taken to be American-made: the museum collects American history, and the other reading refused a quarter of its pictured objects (owner 2026-12-16 asked for
 * clothing, tools and pins, which mostly carry no maker). A judgement call, not a fact in the record.
 */
export function originOf(r: NmaahcRecord): { group: RegionGroup; place: string | null } | null {
  const f = r.content.freetext;
  const verdict = (place: string | null): { group: RegionGroup; place: string | null } | null => {
    if (!place) return null;
    if (/\b(africa)\b/i.test(place)) return { group: regionGroupFromPlace(place), place };
    if (/\b(america|caribbean)\b/i.test(place)) return { group: "diaspora", place };
    return null;
  };
  const makers = all(f.name, MAKER_LABEL).filter((m) => !UNKNOWN_MAKER.test(m));
  const nats = makers.map(nationality).filter((n): n is string => n !== null);
  const american = nats.some((n) => AMERICAN.test(n));
  const made = first(f.place, /^place made/i);
  // An American artist working abroad (Edmonia Lewis in Rome, Tanner in Paris) is diaspora, as for SAAM (owner 2026-12-16); a European maker is out wherever the place says.
  if (made) return verdict(made) ?? (american ? { group: "diaspora", place: made } : null);
  if (nats.some((n) => EUROPEAN.test(n) && !AMERICAN.test(n))) return null;
  const usedPlace = first(f.place, /^(place used|cultural place)/i);
  if (usedPlace) return verdict(usedPlace) ?? (american ? { group: "diaspora", place: usedPlace } : null);
  return { group: "diaspora", place: null };
}

/** The CC0 image: the high-resolution JPEG when the record lists one, else the museum's delivery service at a fixed size. */
export function nmaahcImage(r: NmaahcRecord): { url: string; longEdge: number | null } | null {
  for (const m of r.content.descriptiveNonRepeating.online_media?.media ?? []) {
    if (m.type !== "Images" || m.usage?.access !== "CC0") continue;
    const res = m.resources?.find((x) => /high-resolution jpeg/i.test(x.label ?? ""));
    if (res?.url) return { url: res.url, longEdge: Math.max(res.width ?? 0, res.height ?? 0) || null };
    if (m.content) return { url: `${m.content}${m.content.includes("?") ? "&" : "?"}max=2600`, longEdge: Math.max(m.width ?? 0, m.height ?? 0) || null };
  }
  return null;
}

/**
 * Only a real sculpture and a real ceramic get the owner's high classes; everything else (clothing, tools, pins, instruments, paintings, quilts...) is `other`. The generic
 * classifier is not used: it reads "damask" and "bustier" as a mask and a bust, and an aluminium pot or a drumstick as pottery or a carved instrument.
 */
export function classOf(types: string[], medium: string | null): ObjectClass {
  if (types.some((t) => /^(sculptures?|bas-reliefs?|figurines?|statues?|carvings?)$/i.test(t.trim()))) return "sculpture";
  // A vessel type AND a ceramic material: the medium alone says "clay" for a brick, a hot comb and a cane.
  if (types.some((t) => /^(jars?|jugs?|pottery|ceramics?|plates?|dishes|bowls?|teapots?|vases?|pitchers?|urns?|cups?|mugs?|crocks?)\b/i.test(t.trim())) && /\b(stoneware|earthenware|porcelain|ceramics?|pottery|terra ?cotta|clay)\b/i.test(medium ?? "")) return "pottery";
  return "other";
}

export function normaliseNmaahc(r: NmaahcRecord, profile: FilterProfile, rules: NmaahcRules): Artwork {
  const d = r.content.descriptiveNonRepeating;
  const f = r.content.freetext;
  const types = all(f.objectType);
  const type = types[0] ?? null;
  const title = nonEmpty(htmlToText(d.title?.content));
  const description = htmlToText(first(f.notes, /^description/i));
  const image = nmaahcImage(r);
  const origin = originOf(r);
  const classifications = all(f.setName, /^classification/i);
  const makers = all(f.name, MAKER_LABEL);
  const artists = makers.map(makerName).filter((n): n is string => n !== null);
  const keys = new Set(rules.excludedArtists.map(nameKey));
  const text = [title, description, ...types].filter(Boolean).join(" \n ");
  const inScope =
    !classifications.some((c) => rules.excludedClassifications.some((x) => x.toLowerCase() === c.toLowerCase())) && !types.some((t) => matchesTerms(t, rules.excludedTypes));
  const blocked = !image || !origin || !inScope || matchesTerms(text, rules.excludeTerms) || artists.some((a) => keys.has(nameKey(a)));
  const place = origin?.place ?? null;
  return {
    key: `nmaahc:${d.record_ID}`,
    source: "nmaahc",
    sourceObjectId: d.record_ID,
    accessionNumber: first(f.identifier),
    title,
    objectType: type,
    objectClass: classOf(types, first(f.physicalDescription, /^medium/i)),
    culture: null,
    country: countryOf(place),
    region: null,
    regionGroup: origin?.group ?? "diaspora",
    dateDisplay: first(f.date),
    medium: first(f.physicalDescription, /^medium/i),
    dimensions: first(f.physicalDescription, /^dimensions/i),
    department: null,
    creditLine: [artists.length > 0 ? `Artist: ${artists.join(", ")}` : null, first(f.creditLine)].filter(Boolean).join(" · ") || null,
    description,
    provenanceNote: null,
    onView: all(f.setName, /^on view/i).length > 0,
    gallery: first(f.setName, /^on view/i),
    imageUrl: image?.url ?? null,
    imageLicense: image ? "CC0" : null,
    photographer: null,
    // Licensing never blocks (owner 2026-10-08). Blocked: no picture, made in Europe or nowhere stated, a document or photograph, an excluded word or artist.
    rightsStatus: blocked ? "blocked" : "open",
    objectUrl: (d.record_link ?? "").replace(/^http:/, "https:") || `https://nmaahc.si.edu/object/${d.record_ID}`,
  };
}

export class NmaahcAdapter implements MuseumAdapter {
  readonly id = "nmaahc";
  readonly kind = "api" as const;
  readonly rightsMode: SourceConfig["rights_mode"];
  readonly enabled: boolean;

  constructor(
    private readonly cfg: NmaahcSourceConfig = loadSourceConfig<NmaahcSourceConfig>("nmaahc"),
    private readonly profile: FilterProfile = loadProfile(),
    private readonly http: HttpClient = new HttpClient({ minIntervalMs: cfg.min_interval_ms, timeoutMs: 60_000, stopOnBlock: true }),
    /** The shared `inhumane_terms` of denylist.yaml, applied at index time too so such records never enter the pool. */
    private readonly inhumaneTerms: string[] = loadDenylist().inhumane_terms ?? [],
  ) {
    this.rightsMode = cfg.rights_mode;
    this.enabled = cfg.enabled;
  }

  private get rules(): NmaahcRules {
    return { excludedClassifications: this.cfg.excluded_classifications, excludedTypes: this.cfg.excluded_types, excludeTerms: [...this.cfg.exclude_terms, ...this.inhumaneTerms], excludedArtists: this.cfg.excluded_artists };
  }

  private async shard(shard: string): Promise<NmaahcRecord[]> {
    const text = await this.http.getText(`${this.cfg.bulk_url}/${shard}.txt`);
    return text.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as NmaahcRecord).filter((r) => r.content?.descriptiveNonRepeating?.record_ID);
  }

  /** Source object ids are `{shard}/{record_ID}`: the museum's own site cannot be read, so a post is rebuilt from its one bulk shard. A failed shard throws, so the caller keeps yesterday's index (spec 5.3). */
  async *buildIndex(): AsyncIterable<IndexRow> {
    for (let i = 0; i < this.cfg.shards; i++) {
      const name = i.toString(16).padStart(2, "0");
      for (const r of await this.shard(name)) {
        const a = normaliseNmaahc(r, this.profile, this.rules);
        if (a.rightsStatus === "blocked") continue;
        const weight = classWeight(a.objectClass, this.profile);
        if (weight <= 0) continue;
        yield {
          key: `nmaahc:${name}/${a.sourceObjectId}`, source: "nmaahc", sourceObjectId: `${name}/${a.sourceObjectId}`, objectClass: a.objectClass, regionGroup: a.regionGroup,
          culture: null, medium: indexMedium(a.medium), score: scoreFor(weight, { longEdge: nmaahcImage(r)?.longEdge, fragment: isFlatFragment(a.objectType, a.title), sherd: isSherd(a.objectClass, a.objectType, a.title) }),
        };
      }
    }
  }

  async fetchArtwork(sourceObjectId: string): Promise<Artwork> {
    const [name, id] = sourceObjectId.split("/");
    const rec = (await this.shard(name!)).find((r) => r.content.descriptiveNonRepeating.record_ID === id);
    if (!rec) throw new Error(`nmaahc: ${id} not in shard ${name}`);
    return { ...normaliseNmaahc(rec, this.profile, this.rules), key: `nmaahc:${sourceObjectId}`, sourceObjectId };
  }
}

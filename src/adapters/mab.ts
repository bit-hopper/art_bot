import { classWeight, hasWholeWord, matchesTerms } from "../classify.js";
import { loadDenylist, loadProfile, loadSourceConfig, type FilterProfile, type SourceConfig } from "../config.js";
import { HttpClient, HttpError } from "../http.js";
import { htmlToText } from "../text.js";
import type { Artwork, IndexRow, MuseumAdapter, ObjectClass, RegionGroup } from "../types.js";
import { classifyRecord, indexKind, indexMedium, nonEmpty, regionGroupFromPlace, scoreFor } from "./common.js";

/**
 * Museu Afro Brasil Emanoel Araújo (São Paulo): the first source for the African diaspora in the Americas (owner 2026-12-15). The site is a
 * Tainacan install, so its collection ("Acervo", id 107, about 3,000 records) is a public REST API: no HTML to scrape, and the whole index
 * is about 30 requests. The museum holds Afro-Brazilian art next to African works (Benin, Nigeria, Angola, Guinea-Bissau...), so a record is
 * sorted by where it was made: Africa keeps the existing region groups, the Americas are `diaspora`, anything else is out.
 */
const API = "https://museuafrobrasil.org.br/wp-json/tainacan/v2";
const PAGE = 100;
const LIST_FIELDS = "id,title,url,thumbnail";
/** Metadata ids of the fields read: registration number, classification, authorship, date, place of production, dimensions, description, materials, image credit, copyright. */
const META = "120,173,205,280,338,1072,112,1579,3174,3138";
/** The subfield of the compound authorship field that holds the person or group (the others are roles: "attributed", "photographer"...). */
const PERSON_SUBFIELD = 1121;

export interface MabSourceConfig extends SourceConfig {
  /** Tainacan collection id of the museum's catalogue. */
  collection_id: number;
  /** Where records with no place of production go: `diaspora` (the museum's scope is Afro-Brazilian) or `blocked` (origin not established). */
  unknown_place: "diaspora" | "blocked";
  /** A title or description naming one of these is never posted (owner 2026-12-15: no instruments of punishment, no violence). Token rules of the classifier. */
  exclude_terms: string[];
  /**
   * Owner 2026-12-16: a painting, drawing or print made in the Americas is kept only when its title or description names an Afro-diaspora subject
   * (Black people, orixás, candomblé, capoeira, samba...). The museum tags no subjects, so these words are the only signal. Single words match whole,
   * plural folded; entries with a space match as phrases. 3D objects and African-made work are not tested.
   */
  diaspora_subject_terms: string[];
  /** Owner 2026-12-16: works by these Afro-Brazilian artists are drawn more often (`taste.afro_artist_boost`). Names as the museum writes them, accents and case ignored, the "(full name)" part optional. */
  afro_brazilian_artists: string[];
  /**
   * Owner 2026-12-16 (no work that depicts or concerns enslavement): the travelling artists whose prints document slave society in Brazil (Debret, Rugendas, Mawe, Nieuhof...).
   * Names as the museum writes them, accents and case ignored, the bracketed full name optional. A work by one of them is never posted.
   */
  excluded_artists: string[];
  /** Owner 2026-12-16: titles that are exempt from `colonial_2d_before` (the unattributed "Ofício de negros" series, c. 1829: Black tradespeople at work). Phrases match as substrings, single words whole. */
  colonial_2d_exempt_terms: string[];
  /** A painting, drawing or print made in the Americas and dated entirely before this year (1889: Brazil abolished slavery in May 1888) is never posted: what survives of that period shows enslaved people through a colonial eye. */
  colonial_2d_before: number;
}

interface Subfield { metadatum_id?: number; value_as_string?: string }
interface Meta { name?: string; value?: unknown; value_as_string?: string }

/** The subset of a Tainacan item this adapter reads. `thumbnail` is `false` when the record has no picture. */
export interface MabItem {
  id: number;
  title?: string | null;
  url?: string | null;
  thumbnail?: { full?: [string, number, number, ...unknown[]] | false } | false | null;
  metadata?: Record<string, Meta>;
}

const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();

/** The record's fields by folded name ("local de producao"), as the museum shows them (multiple values joined by " | "). */
function fieldsOf(item: MabItem): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of Object.values(item.metadata ?? {})) if (m?.name) out[fold(m.name)] = htmlToText(m.value_as_string ?? "") ?? "";
  return out;
}

/** People and groups named in the authorship field, with the role words dropped ("povo Iorubá atribuída" -> "povo Iorubá"). */
export function authorsOf(item: MabItem): string[] {
  const meta = Object.values(item.metadata ?? {}).find((m) => m?.name && fold(m.name).startsWith("autoria"));
  if (!meta) return [];
  const names: string[] = [];
  if (Array.isArray(meta.value)) {
    for (const group of meta.value as unknown[]) {
      const subs = (Array.isArray(group) ? group : []) as Subfield[];
      const person = subs.find((s) => s.metadatum_id === PERSON_SUBFIELD) ?? subs[0];
      const name = nonEmpty(person?.value_as_string);
      if (name) names.push(name);
    }
  }
  return names.filter((n) => !/^(autoria n[ãa]o identificada|n\.?\s?a\.?|an[oô]nimo)$/i.test(n));
}

// --- classification -----------------------------------------------------------------------------------------------------------

interface Leaf { type: string; cls: ObjectClass }
/** The museum's own classification ("Linguagens Visuais > escultura") is structured, so it decides the class; no Portuguese keywords are needed in filters.yaml. */
const LEAVES: Record<string, Leaf> = {
  "máscara": { type: "Mask", cls: "mask" },
  escultura: { type: "Sculpture", cls: "sculpture" },
  relevo: { type: "Relief", cls: "sculpture" },
  talha: { type: "Wood carving", cls: "sculpture" },
  assemblage: { type: "Assemblage", cls: "sculpture" },
  adorno: { type: "Ornament", cls: "other-carved-cast" },
  objeto: { type: "Object", cls: "other-carved-cast" },
  "mobiliário": { type: "Furniture", cls: "other-carved-cast" },
  "instalação": { type: "Installation", cls: "other" },
  "arte têxtil": { type: "Textile", cls: "other" },
  vestimenta: { type: "Garment", cls: "other" },
  pintura: { type: "Painting", cls: "other" },
  desenho: { type: "Drawing", cls: "other" },
  gravura: { type: "Print", cls: "other" },
  litografia: { type: "Lithograph", cls: "other" },
  serigrafia: { type: "Screenprint", cls: "other" },
  colagem: { type: "Collage", cls: "other" },
  "arte decorativa": { type: "Decorative art", cls: "other" },
};
/** Photographs, postcards, cordel pamphlets, newspapers, records and manuscripts are archive material (class weight 0): never posted. */
const ARCHIVE_LEAVES = new Set(["fotografia", "reprodução fotográfica", "cartão postal", "literatura de cordel", "disco", "vinil", "jornal", "manuscrito", "letra de câmbio", "livreto", "pôster", "cartaz", "revista", "caricatura (jornal)", "ilustração (revista)", "livro de artista"]);
const CLASS_ORDER: ObjectClass[] = ["mask", "carved-instrument", "sculpture", "other-carved-cast", "pottery", "other"];
const INSTRUMENT = /\b(?:atabaques?|tambor(?:es)?|berimbaus?|agog[oô]s?|ganz[aá]s?|xequer[eê]s?|afox[eé]s?|pandeiros?|adufes?|cu[ií]cas?|reco-recos?|marimbas?|kora|balafon|sanza|mbira|flautas?|trompas?|zabumba|caix[aã]o)\b/i;
const JEWELRY_PT = /\b(?:colar|colares|brincos?|pulseiras?|braceletes?|an[eé]is|anel|pingentes?|tornozeleiras?|correntes?|fio de contas|mi[cç]angas?|balangand[aã]s?|aliança)\b/i;

export interface Classified { cls: ObjectClass; type: string | null; leaf: string | null }

/** Class and English object type from the classification path(s) and the title; archive leaves win over everything else. */
/** About 80 records with a picture have no classification at all. Their materials then say what they are: a photograph is archive, anything on paper or canvas is a 2D work. */
const PHOTO_MEDIUM = /fotogr[áa]fic|fotografia|ampli[aç][ãa]o|gelatina|anal[óo]gic|cian[óo]tipo|negativo|diapositivo|c-print|jato de tinta/i;
/** Weaker evidence, used only when there is no classification: "Impressão digital em Fine Art" is how the museum describes its inkjet photographic prints (176207, a portrait of a composer). */
const PHOTO_MEDIUM_WEAK = /impress[ãa]o digital|fine ?art|pigmento mineral/i;
const THREE_D = new Set<ObjectClass>(["mask", "sculpture", "other-carved-cast", "carved-instrument"]);
const TWO_D_MEDIUM = /litograf|gravura|xilograf|[áa]gua[- ]?forte|serigraf|aquarela|guache|nanquim|desenho|pintura|[óo]leo|acr[íi]lic|t[êe]mpera|carv[ãa]o|grafite|l[áa]pis|pastel|bico de pena|sobre (?:papel|tela|cart[ãa]o)|colagem/i;

export function classifyMab(classification: string, title: string | null, profile: FilterProfile, medium: string | null = null): Classified {
  const paths = classification.split("|").map((p) => p.split(">").map((s) => s.trim().toLowerCase()).filter(Boolean)).filter((p) => p.length > 0);
  const specific = paths.filter((p) => p.length > 1).map((p) => p[p.length - 1]!);
  if (specific.some((l) => ARCHIVE_LEAVES.has(l)) || (specific.length === 0 && paths.some((p) => p[0] === "documentos e materiais publicados"))) {
    return { cls: "archive", type: null, leaf: specific.find((l) => ARCHIVE_LEAVES.has(l)) ?? null };
  }
  const known = specific.map((l) => ({ l, leaf: LEAVES[l] })).filter((x): x is { l: string; leaf: Leaf } => !!x.leaf);
  known.sort((a, b) => CLASS_ORDER.indexOf(a.leaf.cls) - CLASS_ORDER.indexOf(b.leaf.cls));
  const best = known[0];
  // Owner 2026-12-16: photographs with real people are never posted. A photograph the museum filed under another classification is still caught by its materials, unless the record is 3D (a mixed-media piece that includes a photograph).
  if (medium && PHOTO_MEDIUM.test(medium) && !known.some((k) => THREE_D.has(k.leaf.cls))) return { cls: "archive", type: null, leaf: "fotografia" };
  if (specific.length === 0 && medium) {
    if (PHOTO_MEDIUM_WEAK.test(medium)) return { cls: "archive", type: null, leaf: "fotografia" };
    if (TWO_D_MEDIUM.test(medium)) return { cls: "other", type: "Drawing", leaf: "desenho" };
  }
  if (!best) return { cls: classifyRecord(null, title, profile), type: null, leaf: null };
  let cls = best.leaf.cls;
  if ((cls === "sculpture" || cls === "other-carved-cast") && title && INSTRUMENT.test(title)) cls = "carved-instrument";
  return { cls, type: best.leaf.type, leaf: best.l };
}

// --- places, cultures, dates ------------------------------------------------------------------------------------------------

const PLACES: Record<string, string> = {
  "áfrica": "Africa", "américa do sul": "South America", "américa do norte e central": "North and Central America", "américa central": "Central America", caribe: "Caribbean", europa: "Europe",
  brasil: "Brazil", benim: "Benin", "nigéria": "Nigeria", angola: "Angola", "república democrática do congo": "Democratic Republic of the Congo", congo: "Congo",
  "república dos camarões": "Cameroon", "camarões": "Cameroon", gana: "Ghana", "moçambique": "Mozambique", "guiné-bissau": "Guinea-Bissau", "guiné": "Guinea", "níger": "Niger",
  "gabão": "Gabon", mali: "Mali", senegal: "Senegal", "mauritânia": "Mauritania", "burquina fasso": "Burkina Faso", "costa do marfim": "Côte d'Ivoire", togo: "Togo",
  "etiópia": "Ethiopia", "cabo verde": "Cape Verde", "libéria": "Liberia", "sudão": "Sudan", "vale do rio níger": "Niger River Valley", egito: "Egypt", marrocos: "Morocco",
  "argélia": "Algeria", "tunísia": "Tunisia", "líbia": "Libya", "quênia": "Kenya", "tanzânia": "Tanzania", "áfrica do sul": "South Africa", "zimbábue": "Zimbabwe",
  ruanda: "Rwanda", "zâmbia": "Zambia", "namíbia": "Namibia", chade: "Chad", "somália": "Somalia", "gâmbia": "Gambia", "serra leoa": "Sierra Leone",
  "estados unidos": "United States", cuba: "Cuba", haiti: "Haiti", peru: "Peru", jamaica: "Jamaica", "república dominicana": "Dominican Republic", "méxico": "Mexico",
  "colômbia": "Colombia", argentina: "Argentina", uruguai: "Uruguay", suriname: "Suriname", venezuela: "Venezuela", equador: "Ecuador", "frança": "France", portugal: "Portugal",
  "reino unido": "United Kingdom", holanda: "Netherlands", alemanha: "Germany", "itália": "Italy", espanha: "Spain",
};
const place = (s: string) => PLACES[s.toLowerCase()] ?? s;

const CULTURES: Record<string, string> = {
  "iorubá": "Yoruba", tchokwe: "Chokwe", tuaregue: "Tuareg", maconde: "Makonde", bamileque: "Bamileke", bini: "Edo (Bini)", "bijagó": "Bijagó", ejaghan: "Ejagham",
  peul: "Fulani (Peul)", bwaba: "Bwa", lwena: "Luvale", "kongo": "Kongo",
};
/** "povo Iorubá" -> "Yoruba": the museum files African makers under a people ("povo"). Null for a named person or an unidentified maker. */
export function cultureOf(authors: string[]): string | null {
  const m = authors.map((a) => /^povo\s+(.+)$/i.exec(a)?.[1]?.trim()).find(Boolean);
  return m ? (CULTURES[m.toLowerCase()] ?? m) : null;
}

export type Origin = "africa" | "diaspora" | "elsewhere" | "unknown";
export interface Provenance { origin: Origin; country: string | null; region: string | null }

/**
 * Owner 2026-12-15: the diaspora means made in the Americas. Origin decides, as everywhere else: every place the museum names must be African
 * (-> Africa) or every one American (-> diaspora); Europe, or Africa and the Americas together (origin not established), is out.
 */
export function provenanceOf(placeField: string): Provenance {
  const paths = placeField.split("|").map((p) => p.split(">").map((s) => s.trim()).filter(Boolean)).filter((p) => p.length > 0);
  if (paths.length === 0) return { origin: "unknown", country: null, region: null };
  const kinds = new Set(paths.map((p) => { const c = fold(p[0]!); return c === "africa" ? "africa" : c.startsWith("america") || c === "caribe" ? "diaspora" : "elsewhere"; }));
  if (kinds.size !== 1) return { origin: "elsewhere", country: null, region: null };
  const origin = [...kinds][0] as Origin;
  const detailed = paths.filter((p) => p.length > 1).sort((a, b) => b.length - a.length)[0];
  return { origin, country: detailed ? place(detailed[1]!) : null, region: detailed ? detailed.map(place).join(" > ") : null };
}

const ROMAN: Record<string, number> = { I: 1, V: 5, X: 10, L: 50 };
const roman = (s: string) => [...s.toUpperCase()].reduce((n, c, i, a) => (ROMAN[c]! < (ROMAN[a[i + 1]!] ?? 0) ? n - ROMAN[c]! : n + ROMAN[c]!), 0);
const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th")}`;

/** "século XIX" -> "19th century", "séculos XVIII / XIX" -> "18th/19th century", "década de 2000" -> "2000s"; "data não identificada" -> null. The date rule in denylist.ts reads these. */
export function dateOf(raw: string | null | undefined): string | null {
  const t = nonEmpty(raw);
  if (!t || /n[ãa]o identificada/i.test(t)) return null;
  return t
    .replace(/s[ée]culos?\s+([IVXL]+)(?:\s*(?:\/|-|–|e)\s*([IVXL]+))?/gi, (_m, a: string, b?: string) => (b ? `${ordinal(roman(a))}/${ordinal(roman(b))} century` : `${ordinal(roman(a))} century`))
    .replace(/d[ée]cadas?\s+de\s+(\d{4})/gi, "$1s");
}

export const titleOf = (title: string | null | undefined) => {
  const t = nonEmpty(title);
  return t && /^sem t[ií]tulo$/i.test(t) ? "Untitled" : t;
};

/** Paintings, drawings and prints: the leaves that need an Afro-diaspora subject when made in the Americas. */
const TWO_D = new Set(["pintura", "desenho", "gravura", "litografia", "serigrafia", "colagem"]);

/** Whole-word match for single words (plural folded), substring match for phrases. Both on lower-case text. */
export function subjectMatches(text: string, terms: string[]): boolean {
  const lower = text.toLowerCase();
  const phrases = terms.filter((t) => /\s/.test(t)).map((t) => t.toLowerCase());
  return phrases.some((p) => lower.includes(p)) || hasWholeWord(lower, terms.filter((t) => !/\s/.test(t)));
}

/** The latest year a date text allows: a 4-digit year as written, else the end of a named century ("18th century" -> 1800); null when undated. */
export function latestYear(date: string | null): number | null {
  const years = [...(date ?? "").matchAll(/(?<!\d)(1[0-9]{3}|20[0-9]{2})(?!\d)/g)].map((m) => Number(m[1]));
  if (years.length > 0) return Math.max(...years);
  const c = [...(date ?? "").matchAll(/(\d{1,2})(?:st|nd|rd|th) century/g)].map((m) => Number(m[1]) * 100);
  return c.length > 0 ? Math.max(...c) : null;
}

/** "Mestre Didi (Deoscóredes Maximiliano dos Santos)" -> "mestre didi": the name without its full-name part, accents and case folded. */
const artistKey = (name: string) => fold(name.replace(/\(.*$/, ""));
export function artistInList(authors: string[], list: string[]): boolean {
  const keys = new Set(list.map(artistKey));
  return authors.some((a) => keys.has(artistKey(a)));
}

// --- records ----------------------------------------------------------------------------------------------------------------

export interface MabRules { unknownPlace: "diaspora" | "blocked"; excludeTerms: string[]; subjectTerms: string[]; afroArtists: string[]; excludedArtists: string[]; colonial2dBefore: number; colonialExemptTerms: string[] }

function regionOf(origin: Origin, country: string | null, culture: string | null): RegionGroup {
  return origin === "diaspora" ? "diaspora" : regionGroupFromPlace(country ?? culture ?? "");
}

/** Where the record was made, once the authorship is considered: an African people with no place of production is African, and an unplaced rest follows `unknown_place`. */
function originOf(prov: Provenance, culture: string | null, rules: MabRules): Origin {
  if (prov.origin !== "unknown") return prov.origin;
  if (culture) return "africa";
  return rules.unknownPlace === "diaspora" ? "diaspora" : "elsewhere";
}

export function normaliseMab(item: MabItem, profile: FilterProfile, rules: MabRules): Artwork {
  const f = fieldsOf(item);
  const authors = authorsOf(item);
  const title = titleOf(item.title);
  const culture = cultureOf(authors);
  const c = classifyMab(f["classificacao"] ?? "", title, profile, nonEmpty(f["materiais e tecnicas"]));
  const prov = provenanceOf(f["local de producao"] ?? "");
  const origin = originOf(prov, culture, rules);
  const full = item.thumbnail && item.thumbnail.full ? item.thumbnail.full[0] : null;
  const artists = authors.filter((a) => !/^povo\s/i.test(a));
  const photographers = (f["creditos de imagem"] ?? "").split("|").map((s) => s.trim()).filter((s) => s && !/^museu afro brasil$/i.test(s));
  const description = nonEmpty(f["descricao"]);
  const excluded = matchesTerms([title, description].filter(Boolean).join(" \n "), rules.excludeTerms);
  const twoD = origin === "diaspora" && c.leaf !== null && TWO_D.has(c.leaf);
  const noSubject = twoD && !subjectMatches([title, description].filter(Boolean).join(" \n "), rules.subjectTerms);
  const dateText = dateOf(f["data"]);
  const last = latestYear(dateText);
  const colonial = twoD && last !== null && last < rules.colonial2dBefore && !subjectMatches(title ?? "", rules.colonialExemptTerms);
  const bannedArtist = artistInList(authors, rules.excludedArtists);
  const credit = [artists.length > 0 ? `Artist: ${artists.join(", ")}` : null, photographers.length > 0 ? `Photo: ${photographers.join(", ")}` : null].filter(Boolean).join(" · ");
  return {
    key: `mab:${item.id}`,
    source: "mab",
    sourceObjectId: String(item.id),
    accessionNumber: nonEmpty(f["numero de registro"]),
    title,
    objectType: c.type,
    objectClass: c.cls,
    culture,
    country: prov.country,
    region: prov.region,
    regionGroup: regionOf(origin, prov.country, culture),
    dateDisplay: dateText,
    medium: nonEmpty(f["materiais e tecnicas"]),
    dimensions: nonEmpty(f["dimensoes"]),
    department: null,
    creditLine: nonEmpty(credit),
    description,
    provenanceNote: null,
    onView: false,
    gallery: null,
    imageUrl: full || null,
    imageLicense: nonEmpty(f["tipo de direito autoral"]) ? "protected by copyright" : null,
    photographer: photographers.length > 0 ? photographers.join(", ") : null,
    // Licensing never blocks (owner 2026-10-08): the museum's own statement is shown. Blocked: no picture, made elsewhere, violence, enslavement-era work, or an American painting or print with no Afro-diaspora subject.
    rightsStatus: !full || origin === "elsewhere" || excluded || noSubject || colonial || bannedArtist ? "blocked" : "reserved",
    objectUrl: item.url || `https://museuafrobrasil.org.br/?p=${item.id}`,
  };
}

/** The index row for a record, or null when it would never be posted (no picture, made elsewhere, archive material, violence). */
export function indexRowOf(item: MabItem, profile: FilterProfile, rules: MabRules): IndexRow | null {
  const a = normaliseMab(item, profile, rules);
  const weight = classWeight(a.objectClass, profile);
  if (a.rightsStatus === "blocked" || weight <= 0) return null;
  const long = item.thumbnail && item.thumbnail.full ? Math.max(Number(item.thumbnail.full[1]) || 0, Number(item.thumbnail.full[2]) || 0) : null;
  const jewelry = a.objectClass === "other-carved-cast" && a.objectType === "Ornament" && a.title && JEWELRY_PT.test(a.title) ? "jewelry" : undefined;
  return {
    key: a.key, source: "mab", sourceObjectId: a.sourceObjectId, objectClass: a.objectClass, regionGroup: a.regionGroup, culture: a.culture,
    medium: indexMedium(a.medium), kind: jewelry ?? indexKind(a.objectType, a.title), score: scoreFor(weight, { longEdge: long || null }),
    ...(artistInList(authorsOf(item), rules.afroArtists) ? { afroArtist: true as const } : {}),
  };
}

export class MabAdapter implements MuseumAdapter {
  readonly id = "mab";
  readonly kind = "api" as const;
  readonly rightsMode: SourceConfig["rights_mode"];
  readonly enabled: boolean;

  constructor(
    private readonly cfg: MabSourceConfig = loadSourceConfig<MabSourceConfig>("mab"),
    private readonly profile: FilterProfile = loadProfile(),
    private readonly http: HttpClient = new HttpClient({ minIntervalMs: cfg.min_interval_ms, timeoutMs: 30_000, stopOnBlock: true }),
    /** The shared `inhumane_terms` of denylist.yaml, applied at index time too so such records never enter the pool. */
    private readonly inhumaneTerms: string[] = loadDenylist().inhumane_terms ?? [],
  ) {
    this.rightsMode = cfg.rights_mode;
    this.enabled = cfg.enabled;
  }

  private get rules(): MabRules {
    return { unknownPlace: this.cfg.unknown_place, excludeTerms: [...this.cfg.exclude_terms, ...this.inhumaneTerms], subjectTerms: this.cfg.diaspora_subject_terms, afroArtists: this.cfg.afro_brazilian_artists, excludedArtists: this.cfg.excluded_artists, colonial2dBefore: this.cfg.colonial_2d_before, colonialExemptTerms: this.cfg.colonial_2d_exempt_terms };
  }

  /** A failure on any page throws, so the caller keeps yesterday's index (spec 5.3) instead of publishing a partial one. */
  async *buildIndex(): AsyncIterable<IndexRow> {
    const seen = new Set<number>();
    // A page holds fewer than `perpage` items when the site drops unpublished ones (96 of 100 here), so a short page is not the last one:
    // the page count comes from the X-WP-TotalPages header instead.
    for (let paged = 1, pages = 1; paged <= pages; paged++) {
      const q = new URLSearchParams({ perpage: String(PAGE), paged: String(paged), order: "ASC", orderby: "date", fetch_only: LIST_FIELDS, fetch_only_meta: META });
      const url = `${API}/collection/${this.cfg.collection_id}/items?${q}`;
      const res = await this.http.get(url, { Accept: "application/json" });
      if (!res.ok) throw new HttpError(res.status, url);
      const total = Number(res.headers.get("x-wp-totalpages"));
      if (!Number.isInteger(total) || total < 1) throw new Error(`Museu Afro Brasil page ${paged} has no page count; keeping the previous index`);
      pages = total;
      const body = (await res.json()) as { items?: MabItem[] };
      if (!Array.isArray(body.items)) throw new Error(`Museu Afro Brasil page ${paged} has no items list`);
      for (const item of body.items) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        const row = indexRowOf(item, this.profile, this.rules);
        if (row) yield row;
      }
    }
  }

  async fetchArtwork(sourceObjectId: string): Promise<Artwork> {
    const q = new URLSearchParams({ fetch_only: LIST_FIELDS, fetch_only_meta: META });
    return normaliseMab(await this.http.getJson<MabItem>(`${API}/items/${sourceObjectId}?${q}`), this.profile, this.rules);
  }
}

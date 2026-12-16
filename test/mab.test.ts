import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { authorsOf, artistInList, classifyMab, cultureOf, dateOf, indexRowOf, latestYear, MabAdapter, normaliseMab, provenanceOf, subjectMatches, titleOf, type MabItem, type MabRules, type MabSourceConfig } from "../src/adapters/mab.js";
import { loadDenylist, loadProfile, loadSourceConfig } from "../src/config.js";
import { denyReason, sensitiveLabel } from "../src/denylist.js";
import { HttpClient } from "../src/http.js";
import { hashtagsFor, renderPost } from "../src/render.js";
import { rowWeight } from "../src/selector.js";
import type { IndexRow } from "../src/types.js";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/mab");
const item = (name: string) => JSON.parse(readFileSync(path.join(dir, `${name}.json`), "utf8")) as MabItem;
const profile = loadProfile();
const deny = loadDenylist();
const cfg = loadSourceConfig<MabSourceConfig>("mab");
const rules: MabRules = { unknownPlace: cfg.unknown_place, excludeTerms: [...cfg.exclude_terms, ...(deny.inhumane_terms ?? [])], subjectTerms: cfg.diaspora_subject_terms, afroArtists: cfg.afro_brazilian_artists, excludedArtists: cfg.excluded_artists, colonial2dBefore: cfg.colonial_2d_before, colonialExemptTerms: cfg.colonial_2d_exempt_terms };
const norm = (name: string, r: MabRules = rules) => normaliseMab(item(name), profile, r);

describe("mab records", () => {
  it("normalises a Brazilian sculpture as diaspora, reserved, with the museum's own wording", () => {
    const a = norm("santo-antonio-brazil");
    expect(a).toMatchObject({
      key: "mab:4096", source: "mab", title: "Santo Antônio", objectType: "Sculpture", objectClass: "sculpture", regionGroup: "diaspora", country: "Brazil",
      region: "South America > Brazil > Vale do Paraíba", culture: null, dateDisplay: "19th century", accessionNumber: "MAB_2444", medium: "madeira [nó de pinho]",
      rightsStatus: "reserved", imageLicense: "protected by copyright", photographer: "Isabella Finholdt", objectUrl: "https://museuafrobrasil.org.br/acervo/santo-antonio-2/",
    });
    expect(a.imageUrl).toMatch(/^https:\/\/museuafrobrasil\.org\.br\/wp-content\/uploads\/.+\.jpg$/);
    expect(a.creditLine).toBe("Photo: Isabella Finholdt");
  });

  it("reads an African people in the authorship as the culture, and Africa when no place is given", () => {
    const a = norm("ibeji-no-place");
    expect(a).toMatchObject({ title: "Ibeji", culture: "Yoruba", regionGroup: "sub-saharan", country: null, objectClass: "sculpture", rightsStatus: "reserved" });
  });

  it("keeps African-made work in the Africa region groups with its country in English", () => {
    const a = norm("bijago-ornament");
    expect(a).toMatchObject({ culture: "Bijagó", country: "Guinea-Bissau", regionGroup: "sub-saharan", objectClass: "other-carved-cast", objectType: "Ornament" });
    const n = norm("tuareg-necklace");
    expect(n).toMatchObject({ culture: "Tuareg", country: "Mauritania" });
  });

  it("credits a named maker and the image credit apart", () => {
    const a = norm("haiti-bottle");
    expect(a).toMatchObject({ regionGroup: "diaspora", country: "Haiti", objectClass: "other-carved-cast" });
    expect(a.creditLine).toBe("Artist: Cherisme · Photo: Márcia Gabriel");
  });

  it("files photographs as archive and never indexes them", () => {
    const a = norm("photograph-weidinger");
    expect(a.objectClass).toBe("archive");
    expect(indexRowOf(item("photograph-weidinger"), profile, rules)).toBeNull();
  });

  it("blocks work made in Europe (origin decides)", () => {
    expect(norm("painting-paris").rightsStatus).toBe("blocked");
    expect(indexRowOf(item("painting-paris"), profile, rules)).toBeNull();
  });

  it("blocks instruments of punishment and ex-votos, in the index and at fetch", () => {
    for (const name of ["punishment-mask", "ex-voto-breast", "ex-voto-genital"]) {
      expect(norm(name).rightsStatus, name).toBe("blocked");
      expect(indexRowOf(item(name), profile, rules), name).toBeNull();
    }
  });

  it("follows unknown_place for a record with no place and no African people", () => {
    expect(norm("painting-1969").regionGroup).toBe("diaspora");
    expect(norm("painting-1969", { ...rules, unknownPlace: "blocked" }).rightsStatus).toBe("blocked");
  });

  it("builds an index row with a jewellery kind for a necklace", () => {
    const row = indexRowOf(item("tuareg-necklace"), profile, rules)!;
    expect(row).toMatchObject({ key: "mab:36626", source: "mab", objectClass: "other-carved-cast", regionGroup: "sub-saharan", culture: "Tuareg", kind: "jewelry", medium: "pedra; resina; metal" });
    expect(row.score).toBeGreaterThan(0);
  });

  it("is subject to the sensitive-object rules; the 1956 date rule is relaxed for the diaspora but not for Africa", () => {
    expect(denyReason({ ...norm("painting-1969"), title: "Capoeira" }, deny)).toBeNull(); // diaspora: exempt
    expect(denyReason({ ...norm("bijago-ornament"), dateDisplay: "1980" }, deny)).toMatch(/dated 1980, after 1956/); // Africa: still applies
    expect(denyReason(norm("ex-voto-genital"), deny)).toMatch(/explicit content/);
    expect(denyReason(norm("santo-antonio-brazil"), deny)).toBeNull();
  });

  it("renders the post: place, century, museum, tags, rights and the museum link", () => {
    const { root, reply } = renderPost(norm("santo-antonio-brazil"), "bluesky", { resized: false, provenanceFlags: deny.provenance_flags }) as { root: string; reply: string };
    expect(root).toBe("Santo Antônio\nBrazil · 19th century\nMuseu Afro Brasil\n\n#AfricanaDiaspora #AfroBrasil");
    expect(reply).toContain("Rights: protected by copyright, Museu Afro Brasil");
    expect(reply).toContain("https://museuafrobrasil.org.br/acervo/santo-antonio-2/");
  });
});

describe("inhumane subjects (owner 2026-12-16)", () => {
  const art = (title: string, description: string | null = null, provenanceNote: string | null = null) => ({ ...norm("santo-antonio-brazil"), title, description, provenanceNote });
  it("refuses enslavement, torture and violence to bodies in four languages", () => {
    for (const t of ["Escravo no tronco", "Mercado de Escravos no Rio", "Navio negreiro", "Grilhões", "Slave ship model", "Enslaved woman", "Shackles", "Instrument of torture", "Sklavenhandel in Westafrika", "Esclave au marché"]) {
      expect(denyReason(art(t), deny), t).toMatch(/^inhumane subject/);
    }
    expect(denyReason(art("Santo Antônio", "Figura usada para castigo de escravizados"), deny)).toMatch(/^inhumane subject/);
  });

  it("keeps the museum's own body and violence words to its own index and fetch, not the shared list", () => {
    for (const t of ["Mulher mutilada", "Cadáver no rio", "Massacre"]) {
      expect(norm("santo-antonio-brazil", { ...rules }).rightsStatus).toBe("reserved");
      expect(indexRowOf({ ...item("santo-antonio-brazil"), id: 998, title: t }, profile, rules), t).toBeNull();
      expect(denyReason({ ...norm("santo-antonio-brazil"), title: t }, deny), t).toBeNull();
    }
    expect(denyReason({ ...norm("santo-antonio-brazil"), description: "The coffin holds the corpse of the owner" }, deny)).toBeNull();
  });

  it("leaves ordinary words alone: a tree trunk, a chain necklace, a Slavic icon, and a provenance note", () => {
    for (const t of ["Tronco de madeira", "Colar de corrente", "Slavic icon", "Corrente de prata"]) expect(denyReason(art(t), deny), t).toBeNull();
    expect(denyReason(art("Santo Antônio", null, "Acquired in the slave trade era"), deny)).toBeNull();
  });

  it("keeps such records out of the museum's index", () => {
    const base = item("santo-antonio-brazil");
    const slave = { ...base, id: 999, title: "Escravas à caminho do Batismo" };
    expect(indexRowOf(slave, profile, rules)).toBeNull();
    expect(indexRowOf(base, profile, rules)).not.toBeNull();
  });
});

describe("diaspora subject, artist boost and tags (owner 2026-12-16)", () => {
  const painting = (title: string) => normaliseMab({ ...item("painting-1969"), title }, profile, rules);

  it("keeps an American painting only when its title names an Afro-diaspora subject", () => {
    expect(painting("sem título").rightsStatus).toBe("blocked");
    expect(painting("Mesa Romântica").rightsStatus).toBe("blocked");
    expect(painting("Roda de Capoeira").rightsStatus).toBe("reserved");
    expect(painting("Mãe de santo em Salvador").rightsStatus).toBe("reserved");
    expect(painting("Retrato de uma negra").rightsStatus).toBe("reserved");
    expect(painting("Exuberante paisagem").rightsStatus).toBe("blocked"); // "exu" is a whole word, not a prefix
  });

  it("does not test sculpture, nor African-made work", () => {
    expect(norm("santo-antonio-brazil").rightsStatus).toBe("reserved");
    expect(norm("ibeji-no-place").rightsStatus).toBe("reserved");
  });

  it("matches single words whole and phrases as substrings", () => {
    expect(subjectMatches("Os Orixás", ["orixá"])).toBe(true);
    expect(subjectMatches("Festa de São Benedito", ["são benedito"])).toBe(true);
    expect(subjectMatches("Preto e branco", ["negro", "preto velho"])).toBe(false);
  });

  it("flags a work by a listed Afro-Brazilian artist, whatever the spelling of the name", () => {
    const list = cfg.afro_brazilian_artists;
    expect(artistInList(["Solano Trindade (Francisco Solano Trindade)"], list)).toBe(true);
    expect(artistInList(["Mestre Didi (Deoscóredes Maximiliano dos Santos)"], list)).toBe(true);
    expect(artistInList(["Emanoel Araujo"], list)).toBe(true);
    expect(artistInList(["Heros Lima", "povo Bijagó"], list)).toBe(false);
    const row = indexRowOf({ ...item("painting-1969"), title: "Capoeira" }, profile, rules)!;
    expect(row.afroArtist).toBe(true);
    expect(indexRowOf(item("santo-antonio-brazil"), profile, rules)!.afroArtist).toBeUndefined();
  });

  it("draws a flagged row more often, by the configured factor", () => {
    const row = indexRowOf({ ...item("painting-1969"), title: "Capoeira" }, profile, rules)!;
    const plain = { ...row, afroArtist: undefined };
    const w = (r: typeof row) => rowWeight(r, [], { mab: 1 }, profile.taste);
    expect(profile.taste?.afro_artist_boost).toBeGreaterThan(1);
    expect(w(row) / w(plain)).toBeCloseTo(profile.taste!.afro_artist_boost!, 5);
  });

  it("tags work made in the Americas #AfricanaDiaspora #AfroBrasil, and keeps the African tags for Africa", () => {
    expect(hashtagsFor(norm("santo-antonio-brazil"))).toBe("#AfricanaDiaspora #AfroBrasil");
    expect(hashtagsFor(norm("painting-1969"))).toBe("#AfricanaDiaspora #AfroBrasil"); // no country named
    expect(hashtagsFor(norm("haiti-bottle"))).toBe("#AfricanaDiaspora #CaribbeanArt"); // not Brazil
    expect(hashtagsFor({ regionGroup: "diaspora", country: "Haïti", source: "mab" })).toBe("#AfricanaDiaspora #CaribbeanArt");
    expect(hashtagsFor({ regionGroup: "diaspora", country: "Cuba", source: "nmaahc" })).toBe("#AfricanaDiaspora #CaribbeanArt");
    expect(hashtagsFor({ regionGroup: "diaspora", country: "Trinidad and Tobago", source: "mab" })).toBe("#AfricanaDiaspora #CaribbeanArt");
    expect(hashtagsFor({ regionGroup: "diaspora", country: "Colombia", source: "mab" })).toBe("#AfricanaDiaspora #AfricanaArt"); // the rest of the Americas
    expect(hashtagsFor({ regionGroup: "diaspora", country: "United States", source: "mab" })).toBe("#AfricanaDiaspora #BlackAmericana");
    expect(hashtagsFor(norm("bijago-ornament"))).toBe("#AfricanaArt #Africana");
    expect(renderPost(norm("bijago-ornament"), "bluesky", { resized: false, provenanceFlags: [] }).root).toMatch(/#AfricanaArt #Africana$/);
  });
});

describe("enslavement-era work and records with no classification (owner 2026-12-16)", () => {
  const withMeta = (name: string, name2: string, value: string): MabItem => {
    const it = item(name);
    for (const m of Object.values(it.metadata!)) if (m.name === name2) m.value_as_string = value;
    return it;
  };

  it("files a record with no classification by its materials: photograph = archive, on paper = a 2D work", () => {
    expect(classifyMab("", null, profile, "Ampliação fotográfica sobre papel Fine Art").cls).toBe("archive");
    expect(classifyMab("", null, profile, "ampliação analógica sobre papel Ilford").cls).toBe("archive");
    expect(classifyMab("", null, profile, "Litografia aquarelada sobre papel")).toMatchObject({ cls: "other", leaf: "desenho" });
    expect(classifyMab("", null, profile, "chifon, algodão, jacquard e seda").leaf).toBeNull();
    expect(norm("photo-no-classification").objectClass).toBe("archive");
    expect(indexRowOf(item("photo-no-classification"), profile, rules)).toBeNull();
  });

  it("refuses Rugendas's public punishment, but lets the 'Ofício de negros' series through (owner 2026-12-16)", () => {
    expect(norm("rugendas-punishment").rightsStatus).toBe("blocked");
    expect(indexRowOf(item("rugendas-punishment"), profile, rules)).toBeNull();
    expect(norm("debret-style-sapateiro").rightsStatus).toBe("reserved");
    expect(indexRowOf(item("debret-style-sapateiro"), profile, rules)).not.toBeNull();
    // the exemption is for that title only: the same c. 1829 work under another title is still before 1889
    const other = item("debret-style-sapateiro"); other.title = "Negros no mercado";
    expect(normaliseMab(other, profile, rules).rightsStatus).toBe("blocked");
  });

  it("rejects photographs, however the museum classified them (owner 2026-12-16: photographs with real people are never posted)", () => {
    expect(classifyMab("Linguagens Visuais > gravura", null, profile, "Ampliação fotográfica sobre papel").cls).toBe("archive");
    expect(classifyMab("", null, profile, "Impressão digital em Fine Art, pigmento mineral sobre papel").cls).toBe("archive");
    expect(classifyMab("Linguagens Visuais > escultura", null, profile, "madeira; fotografia; tecido").cls).toBe("sculpture"); // 3D mixed media is not a photograph
    expect(classifyMab("Linguagens Visuais > desenho", null, profile, "grafite sobre papel").cls).toBe("other");
    expect(classifyMab("Indumentária > adorno", null, profile, "prata").cls).toBe("other-carved-cast");
  });

  it("refuses a listed travelling artist whatever the title says", () => {
    const it = item("rugendas-punishment"); it.title = "Capoeira";
    expect(normaliseMab(it, profile, rules).rightsStatus).toBe("blocked");
    expect(artistInList(["Jean Baptiste Debret", "Thierry Frères"], cfg.excluded_artists)).toBe(true);
  });

  it("refuses an American painting, drawing or print dated before 1889, and keeps a later one", () => {
    expect(normaliseMab(withMeta("painting-1969", "Data", "1850"), profile, { ...rules }).rightsStatus).toBe("blocked");
    const later = withMeta("painting-1969", "Data", "1950"); later.title = "Capoeira";
    expect(normaliseMab(later, profile, rules).rightsStatus).toBe("reserved");
    const early = withMeta("painting-1969", "Data", "século XVIII"); early.title = "Capoeira";
    expect(normaliseMab(early, profile, rules).rightsStatus).toBe("blocked");
    const sculpture = withMeta("santo-antonio-brazil", "Data", "século XVIII");
    expect(normaliseMab(sculpture, profile, rules).rightsStatus).toBe("reserved"); // 3D objects are not subject to it
  });

  it("reads the latest year a date allows", () => {
    expect(latestYear("1834 - 1839")).toBe(1839);
    expect(latestYear("c. 1829")).toBe(1829);
    expect(latestYear("18th century")).toBe(1800);
    expect(latestYear("19th/20th century")).toBe(2000);
    expect(latestYear(null)).toBeNull();
  });

  it("still keeps the Jogos de Búzios series: an Afro-Brazilian artist, an orixá subject, 1998", () => {
    expect(norm("jogos-de-buzios").rightsStatus).toBe("reserved");
  });
});

describe("mab parsing", () => {
  it("drops role words and unidentified makers from the authorship", () => {
    expect(authorsOf(item("ibeji-no-place"))).toEqual(["povo Iorubá"]);
    expect(authorsOf(item("haiti-bottle"))).toEqual(["Cherisme"]);
    expect(authorsOf(item("santo-antonio-brazil"))).toEqual([]);
  });

  it("maps a people to an English culture name, and only a people", () => {
    expect(cultureOf(["povo Iorubá"])).toBe("Yoruba");
    expect(cultureOf(["povo Bini"])).toBe("Edo (Bini)");
    expect(cultureOf(["povo Ashanti"])).toBe("Ashanti");
    expect(cultureOf(["Mauro Firmino"])).toBeNull();
  });

  it("sorts places by origin: Africa, the Americas, or out", () => {
    expect(provenanceOf("África > Benim")).toMatchObject({ origin: "africa", country: "Benin" });
    expect(provenanceOf("África | África > Angola")).toMatchObject({ origin: "africa", country: "Angola", region: "Africa > Angola" });
    expect(provenanceOf("América do Norte e Central > Cuba > Sancti-Spíritus")).toMatchObject({ origin: "diaspora", country: "Cuba" });
    expect(provenanceOf("América do Sul | América do Sul > Brasil")).toMatchObject({ origin: "diaspora", country: "Brazil" });
    expect(provenanceOf("Europa > França")).toMatchObject({ origin: "elsewhere" });
    expect(provenanceOf("América do Sul > Brasil | Europa")).toMatchObject({ origin: "elsewhere" });
    expect(provenanceOf("África > Angola | América do Sul > Brasil")).toMatchObject({ origin: "elsewhere" });
    expect(provenanceOf("")).toMatchObject({ origin: "unknown", country: null });
  });

  it("writes centuries and decades the way the date rule reads them", () => {
    expect(dateOf("século XIX")).toBe("19th century");
    expect(dateOf("séculos XVIII / XIX")).toBe("18th/19th century");
    expect(dateOf("século XXI")).toBe("21st century");
    expect(dateOf("década de 2000")).toBe("2000s");
    expect(dateOf("c. 1970-1985")).toBe("c. 1970-1985");
    expect(dateOf("data não identificada")).toBeNull();
    expect(dateOf("")).toBeNull();
  });

  it("calls an untitled record Untitled", () => {
    expect(titleOf("sem título")).toBe("Untitled");
    expect(titleOf("Sem Título")).toBe("Untitled");
    expect(titleOf("Exu")).toBe("Exu");
  });

  it("classifies from the museum's own classification path", () => {
    const c = (s: string, t: string | null = null) => classifyMab(s, t, profile);
    expect(c("Linguagens Visuais > máscara | Indumentária > máscara")).toMatchObject({ cls: "mask", type: "Mask" });
    expect(c("Linguagens Visuais > fotografia | Linguagens Visuais").cls).toBe("archive");
    expect(c("Documentos e Materiais Publicados > cartão postal | Documentos e Materiais Publicados").cls).toBe("archive");
    expect(c("Documentos e Materiais Publicados").cls).toBe("archive");
    expect(c("Linguagens Visuais > escultura | Mobiliário e Equipamentos").cls).toBe("sculpture");
    expect(c("Linguagens Visuais > pintura").cls).toBe("other");
    expect(c("Mobiliário e Equipamentos > objeto", "Atabaque de Xangô").cls).toBe("carved-instrument");
    expect(c("Linguagens Visuais > pintura", "Atabaque").cls).toBe("other");
  });

  it("makes a Portuguese nudity wording a label, not a block", () => {
    expect(sensitiveLabel({ title: "Mulher nua", objectType: "Sculpture", medium: "madeira", description: null }, deny)).toBe("nudity");
    expect(sensitiveLabel({ title: "Numeração", objectType: "Sculpture", medium: "madeira", description: null }, deny)).toBeNull();
  });
});

describe("mab adapter", () => {
  const rows = (names: string[]) => names.map(item);
  const fakeHttp = (pages: Array<{ items: MabItem[]; totalPages?: string }>, seen: string[] = []) =>
    new HttpClient({
      minIntervalMs: 0, sleep: async () => {}, retryDelaysMs: [],
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        seen.push(url.pathname + url.search);
        const page = pages[Number(url.searchParams.get("paged") ?? 1) - 1]!;
        return new Response(JSON.stringify({ items: page.items }), { headers: { "content-type": "application/json", ...(page.totalPages ? { "x-wp-totalpages": page.totalPages } : {}) } });
      }) as typeof fetch,
    });

  it("reads every page the site reports, even though each one holds fewer items than perpage", async () => {
    const seen: string[] = [];
    const adapter = new MabAdapter(cfg, profile, fakeHttp([{ items: rows(["santo-antonio-brazil", "ibeji-no-place"]), totalPages: "2" }, { items: rows(["bijago-ornament", "tuareg-necklace", "ibeji-no-place"]), totalPages: "2" }], seen));
    const out: IndexRow[] = [];
    for await (const r of adapter.buildIndex()) out.push(r);
    expect(seen).toHaveLength(2);
    expect(seen[0]).toContain("/collection/107/items");
    expect(out.map((r) => r.key)).toEqual(["mab:4096", "mab:37816", "mab:31633", "mab:36626"]); // the repeated Ibeji is indexed once
  });

  it("leaves out archive, European, punishment and ex-voto records", async () => {
    const adapter = new MabAdapter(cfg, profile, fakeHttp([{ items: rows(["photograph-weidinger", "painting-paris", "punishment-mask", "ex-voto-breast", "haiti-bottle"]), totalPages: "1" }]));
    const out: IndexRow[] = [];
    for await (const r of adapter.buildIndex()) out.push(r);
    expect(out.map((r) => r.key)).toEqual(["mab:85248"]);
  });

  it("fails the build, keeping the old index, when the page count is missing or a page errors", async () => {
    const noCount = new MabAdapter(cfg, profile, fakeHttp([{ items: rows(["ibeji-no-place"]) }]));
    await expect((async () => { for await (const _ of noCount.buildIndex()); })()).rejects.toThrow(/page count/);
    const broken = new MabAdapter(cfg, profile, new HttpClient({ minIntervalMs: 0, sleep: async () => {}, retryDelaysMs: [], fetchImpl: (async () => new Response("boom", { status: 500 })) as typeof fetch }));
    await expect((async () => { for await (const _ of broken.buildIndex()); })()).rejects.toThrow();
  });

  it("fetches one record by id", async () => {
    const seen: string[] = [];
    const http = new HttpClient({ minIntervalMs: 0, sleep: async () => {}, retryDelaysMs: [], fetchImpl: (async (input: RequestInfo | URL) => { seen.push(String(input)); return new Response(JSON.stringify(item("haiti-bottle")), { headers: { "content-type": "application/json" } }); }) as typeof fetch });
    const a = await new MabAdapter(cfg, profile, http).fetchArtwork("85248");
    expect(seen[0]).toMatch(/\/wp-json\/tainacan\/v2\/items\/85248\?/);
    expect(a.key).toBe("mab:85248");
  });

  it("is configured as a Portuguese API source", () => {
    expect(cfg).toMatchObject({ kind: "api", language: "pt", collection_id: 107, min_interval_ms: 1000 });
    expect(new MabAdapter(cfg, profile, fakeHttp([])).id).toBe("mab");
  });
});

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { classOf, GacAdapter, indexRowOf, normaliseGac, parseAssetPage, parseEntries, parseStoryLinks, readableTitle, seriesKey, titleIsWork, type GacRules, type GacSourceConfig } from "../src/adapters/gac.js";
import { denyReason } from "../src/denylist.js";
import { loadDenylist, loadProfile, loadSourceConfig } from "../src/config.js";
import { HttpClient } from "../src/http.js";
import { hashtagsFor, renderRoot, rightsLine } from "../src/render.js";
import type { IndexRow } from "../src/types.js";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/gac");
const read = (f: string) => readFileSync(path.join(dir, f), "utf8");
const profile = loadProfile();
const deny = loadDenylist();
const cfg = loadSourceConfig<GacSourceConfig>("gac");
const rules: GacRules = { excludeTerms: [...cfg.exclude_terms, ...(deny.inhumane_terms ?? [])], subjectTerms: cfg.diaspora_subject_terms, foreignPlaces: cfg.foreign_places };
const mam = cfg.partners.find((p) => p.slug === "mam-bahia")!;
const haiti = cfg.partners.find((p) => p.slug === "le-centre-d-art-haiti")!;
const asset = (name: string) => parseAssetPage(read(`asset-${name}.html`), cfg.image_size)!;

describe("gac listings", () => {
  it("reads a partner page's assets and the stories it links to", () => {
    const html = read("partner-haiti.html");
    const entries = parseEntries(html);
    expect(entries).toHaveLength(8);
    expect(entries[0]).toMatchObject({ id: "awEKjU1QAiIb9A", title: "Untitled (City)", creators: ["Préfète DUFFAUT"], partner: null });
    expect(parseStoryLinks(html)).toEqual(["0QUhH1qBPhD5Jw", "JQVRPAGghHwcKg"]);
  });

  it("reads a story's assets with their date, creators and partner, once each", () => {
    const entries = parseEntries(read("story.html"));
    expect(entries).toHaveLength(5); // the same asset listed twice counts once
    expect(entries[0]).toMatchObject({ id: "wAGHP_qiRN_2oA", date: "1957", creators: ["Jasmin JOSEPH"], partner: "le-centre-d-art-haiti" });
    expect(entries.find((e) => e.id === "ZZforeignZZ")?.partner).toBe("another-museum");
  });
});

describe("gac asset pages", () => {
  it("reads the details list, the partner and the picture", () => {
    const f = asset("obin");
    expect(f).toMatchObject({
      id: "eAGyoYBHfW85wg", title: "Untitled (Toussaint's Departure)", creators: ["Michel M. OBIN"], type: "Painting", medium: "Oil on agglomerate",
      dimensions: "30x24 in.", partnerSlug: "le-centre-d-art-haiti", places: ["Haïti"],
    });
    expect(f.partnerName).toMatch(/Centre d'Art/);
    expect(f.imageUrl).toMatch(/^https:\/\/lh3\.googleusercontent\.com\/ci\/\S+=s2000$/);
    expect(f.longEdge).toBe(1200);
  });

  it("returns null for a page that is not an asset", () => {
    expect(parseAssetPage("<html><body>Not found</body></html>", 2000)).toBeNull();
  });
});

describe("gac records", () => {
  it("normalises a Haitian painting as diaspora, reserved, credited to the partner, tagged for the Caribbean", () => {
    const a = normaliseGac(asset("obin"), haiti, profile, rules);
    expect(a).toMatchObject({
      key: "gac:eAGyoYBHfW85wg", source: "gac", objectClass: "other", regionGroup: "diaspora", country: "Haïti", rightsStatus: "reserved", creditLine: "Artist: Michel M. OBIN",
    });
    expect(hashtagsFor(a)).toBe("#AfricanaDiaspora #CaribbeanArt");
    expect(rightsLine(a, false)).toBe("Rights: no open licence stated on Google Arts & Culture, Le Centre d'Art, Haiti (Google Arts & Culture)");
    expect(renderRoot(a, "bluesky")).toContain("Le Centre d'Art, Haiti (Google Arts & Culture)");
  });

  it("applies the Afro-diaspora gate to the Museum of Modern Art of Bahia only: a listed artist passes, an untitled-by-subject work does not", () => {
    const valentim = asset("valentim");
    expect(normaliseGac(valentim, mam, profile, rules).rightsStatus).toBe("reserved"); // Rubem Valentim is on the Afro-Brazilian artists list
    expect(hashtagsFor(normaliseGac(valentim, mam, profile, rules))).toBe("#AfricanaDiaspora #AfroBrasil");
    const other = { ...valentim, creators: ["Tarsila do Amaral"], title: "O Touro, Boi na Floresta" };
    expect(normaliseGac(other, mam, profile, rules).rightsStatus).toBe("blocked");
    expect(normaliseGac({ ...other, title: "Orixá Oxum" }, mam, profile, rules).rightsStatus).toBe("reserved"); // an Afro-diaspora word in the title
    expect(normaliseGac(other, haiti, profile, rules).rightsStatus).toBe("blocked"); // wrong partner for the page
  });

  it("refuses an asset of another partner, a work with no maker, an untyped untitled photograph, a photograph, a foreign place and violence", () => {
    const obin = asset("obin");
    expect(normaliseGac({ ...obin, partnerSlug: "another-museum" }, haiti, profile, rules).rightsStatus).toBe("blocked");
    expect(normaliseGac({ ...obin, creators: [] }, haiti, profile, rules).rightsStatus).toBe("blocked");
    const soares = asset("soares"); // MAM Bahia: no type, no medium, a photograph of people
    expect(soares).toMatchObject({ type: null, medium: null });
    expect(normaliseGac(soares, mam, profile, rules).rightsStatus).toBe("blocked");
    expect(normaliseGac({ ...obin, type: "Photograph" }, haiti, profile, rules).rightsStatus).toBe("blocked");
    expect(classOf("Painting", "Fotografia em gelatina de prata", "x", profile)).toBe("archive");
    expect(normaliseGac({ ...obin, places: ["Paris, France"] }, haiti, profile, rules).rightsStatus).toBe("blocked");
    expect(normaliseGac({ ...obin, title: "A lynching" }, haiti, profile, rules).rightsStatus).toBe("blocked");
    expect(normaliseGac({ ...obin, title: "Escravos no porão" }, haiti, profile, rules).rightsStatus).toBe("blocked"); // shared inhumane_terms
    expect(normaliseGac({ ...obin, imageUrl: null }, haiti, profile, rules).rightsStatus).toBe("blocked");
  });

  it("indexes listed work, and drops the partner's own archive, a work with no maker and one the gate refuses", () => {
    const entries = parseEntries(read("partner-haiti.html"));
    const rows = entries.map((e) => indexRowOf(e, haiti, profile, rules));
    expect(rows.filter(Boolean)).toHaveLength(6);
    expect(rows[0]).toMatchObject({ key: "gac:awEKjU1QAiIb9A", source: "gac", objectClass: "other", regionGroup: "diaspora" });
    expect(indexRowOf({ id: "x", title: "Parque das Esculturas", creators: [], date: null, partner: null }, mam, profile, rules)).toBeNull();
    expect(indexRowOf({ id: "y", title: "O Touro, Boi na Floresta", creators: ["Tarsila do Amaral"], date: null, partner: null }, mam, profile, rules)).toBeNull();
    expect(indexRowOf({ id: "z", title: "Emblemágico 78", creators: ["Rubem Valentim"], date: null, partner: null }, mam, profile, rules)).not.toBeNull();
  });
});

describe("gac manual blocks", () => {
  it("keeps the photorealistic Washerwomen painting out (owner 2026-12-17: it shows real people)", () => {
    expect(deny.blocked_keys).toContain("gac:1QGdrYjyQpdrKQ");
    expect(denyReason({ ...normaliseGac(asset("obin"), haiti, profile, rules), key: "gac:1QGdrYjyQpdrKQ" }, deny)).toMatch(/manual override/);
  });
});

describe("gac series", () => {
  it("groups a numbered series under one key and keeps unnumbered titles apart", () => {
    expect(seriesKey("The Owl's Tale #14")).toBe(seriesKey("The Owl's Tale #2"));
    expect(seriesKey("Untitled (City)")).not.toBe(seriesKey("Untitled (Town)"));
  });

  it("caps a numbered series in the index and refuses battle and uprising titles", async () => {
    const owls = Array.from({ length: 10 }, (_, i) => `["gac.oi","The Owl's Tale #${i + 1}","Jasmin JOSEPH","//lh3.googleusercontent.com/ci/x${i}","/asset/owl-${i}/owl${i}AAAA"]`).join(",");
    const html = `<html><script>var d=[[[${owls}]]];</script></html>`;
    const one: GacSourceConfig = { ...cfg, partners: [{ ...haiti, pages: ["/partner/p"], max_stories: 0 }] };
    const rows: IndexRow[] = [];
    const fetchImpl = (async () => new Response(html, { status: 200 })) as typeof fetch;
    for await (const r of new GacAdapter(one, profile, new HttpClient({ fetchImpl, sleep: async () => {} }), []).buildIndex()) rows.push(r);
    expect(rows).toHaveLength(cfg.max_per_series);
    expect(rows.map((r) => r.sourceObjectId)).toEqual(["owl0AAAA", "owl3AAAA", "owl6AAAA"]); // spread over the series, not the first three
    for (const title of ["Arrests after the Vertières Battle", "Uprising on the Quays", "Procession carrying the remains of Dessalines"]) {
      expect(indexRowOf({ id: "a", title, creators: ["Etienne CHAVANNES"], date: null, partner: null }, haiti, profile, rules)).toBeNull();
    }
  });
});

describe("gac adapter", () => {
  function fakeFetch(pages: Record<string, string>): typeof fetch {
    return (async (url: string | URL | Request) => {
      const u = String(url).replace("https://artsandculture.google.com", "");
      const body = pages[u];
      return body === undefined ? new Response("", { status: 404 }) : new Response(body, { status: 200, headers: { "content-type": "text/html" } });
    }) as typeof fetch;
  }
  const oneHaiti: GacSourceConfig = { ...cfg, partners: [{ ...haiti, max_stories: 2 }] };
  const http = (pages: Record<string, string>) => new HttpClient({ fetchImpl: fakeFetch(pages), sleep: async () => {} });

  it("builds the index from the partner page and its stories, keeping only the partner's own assets", async () => {
    const pages = { "/partner/le-centre-d-art-haiti": read("partner-haiti.html"), "/story/0QUhH1qBPhD5Jw": read("story.html"), "/story/JQVRPAGghHwcKg": "" };
    const rows: IndexRow[] = [];
    for await (const r of new GacAdapter(oneHaiti, profile, http(pages), []).buildIndex()) rows.push(r);
    const keys = rows.map((r) => r.key);
    expect(keys).toContain("gac:awEKjU1QAiIb9A"); // from the partner page
    expect(keys).toContain("gac:wAGHP_qiRN_2oA"); // from the story
    expect(keys).not.toContain("gac:ZZforeignZZ"); // another partner's asset in the story
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("throws when a partner's pages list no assets, so yesterday's index is kept", async () => {
    const a = new GacAdapter(oneHaiti, profile, http({ "/partner/le-centre-d-art-haiti": "<html></html>" }), []);
    await expect((async () => { for await (const _ of a.buildIndex()) { /* drain */ } })()).rejects.toThrow(/lists no assets/);
  });

  it("fetches an asset by its id and refuses one whose partner is not configured", async () => {
    const a = new GacAdapter(oneHaiti, profile, http({ "/asset/x/eAGyoYBHfW85wg": read("asset-obin.html"), "/asset/x/lgGaDJocPUAesQ": read("asset-valentim.html") }), []);
    expect((await a.fetchArtwork("eAGyoYBHfW85wg")).rightsStatus).toBe("reserved");
    expect((await a.fetchArtwork("lgGaDJocPUAesQ")).rightsStatus).toBe("blocked"); // MAM Bahia is not in this config
  });
});

describe("gac Timbuktu manuscripts (SAVAMA-DCI)", () => {
  const savama = cfg.partners.find((p) => p.slug === "savama-dci")!;
  const ms = (name: string) => parseAssetPage(read(`asset-${name}.html`), cfg.image_size)!;

  it("reads a story's assets whose date and creators are null", () => {
    const entries = parseEntries(read("story-savama.html"));
    expect(entries).toHaveLength(7); // the repeated page counts once
    expect(entries[0]).toMatchObject({ id: "gQHGIuuHmz9OtA", title: "MS 05839 P012-013 MH", creators: [], date: null, partner: "savama-dci" });
    expect(entries.find((e) => e.id === "qAEK-mE70kHolQ")?.creators).toHaveLength(1);
  });

  it("indexes the manuscript pages and drops the photographs and animation stills of the same partner", () => {
    const keys = parseEntries(read("story-savama.html")).filter((e) => e.partner === "savama-dci").map((e) => [e.title, indexRowOf(e, savama, profile, rules)] as const);
    const kept = keys.filter(([, r]) => r).map(([t]) => t);
    expect(kept).toEqual(["MS 05839 P012-013 MH", "MS 36186 P042 MH", "Quran manuscript close up"]); // the Kashf has no "manuscript" in its title: out by design
    expect(indexRowOf(parseEntries(read("story-savama.html"))[0]!, savama, profile, rules)).toMatchObject({ regionGroup: "sub-saharan", objectClass: "other" });
  });

  it("posts a manuscript page as African, anonymous, with a readable title, no type needed", () => {
    const a = normaliseGac(ms("ms-page"), savama, profile, rules);
    expect(a).toMatchObject({ key: "gac:ggFU06g2LV0wxw", title: "Timbuktu manuscript MS 3844, page 2", objectType: "Manuscript page", regionGroup: "sub-saharan", country: "Mali", rightsStatus: "reserved", creditLine: null });
    expect(hashtagsFor(a)).toBe("#AfricanaArt #Africana");
    expect(renderRoot(a, "bluesky")).toContain("SAVAMA-DCI (Google Arts & Culture)");
  });

  it("turns shelfmarks and the partner's own labels into readable titles, and leaves other partners' titles alone", () => {
    expect(readableTitle("MS 05839 P012-013 MH", savama)).toBe("Timbuktu manuscript MS 5839, pages 12-13");
    expect(readableTitle("IMAGE 22-2 Manuscrit astrologique signes du zodiaque (2)", savama)).toBe("Manuscrit astrologique signes du zodiaque (2)");
    expect(readableTitle("Manuscrit d'astronomie, SAVAMA-DCI", savama)).toBe("Manuscrit d'astronomie");
    expect(readableTitle("MS 05839 P012-013 MH", haiti)).toBe("MS 05839 P012-013 MH");
  });

  it("keeps the Heinrich Barth portrait and the two catalogue-form pages out, by key and by title (owner 2026-12-16)", () => {
    for (const key of ["gac:PwHtBdU6vmZ_9Q", "gac:EgH6AILp6pb0EQ", "gac:9AEf_93O9XWo5w"]) {
      expect(deny.blocked_keys).toContain(key);
      expect(denyReason({ ...normaliseGac(ms("ms-page"), savama, profile, rules), key }, deny)).toMatch(/manual override/);
    }
    expect(titleIsWork("IMAGE 31-4 Portrait ds Heinrich Barth", savama)).toBe(false);
    expect(titleIsWork("Silk Garments in the Assemblies of Al-aḥmadiya Al Qudusiya", savama)).toBe(false);
  });

  it("refuses a thumbnail picture and a photograph of the evacuation, and keeps the no-maker rule for the other partners", () => {
    expect(normaliseGac(ms("ms-thumb"), savama, profile, rules).rightsStatus).toBe("blocked"); // 149 x 200 px
    expect(normaliseGac(ms("ms-photo"), savama, profile, rules).rightsStatus).toBe("blocked");
    expect(normaliseGac({ ...ms("ms-page"), partnerSlug: "le-centre-d-art-haiti" }, haiti, profile, rules).rightsStatus).toBe("blocked"); // no maker, no type
  });
});

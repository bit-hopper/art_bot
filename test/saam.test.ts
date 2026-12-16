import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { classOf, fieldsFromBulk, indexRowOf, nameKey, normaliseSaam, parseArtworkPage, parseHighlights, SaamAdapter, spread, type SaamBulkRecord, type SaamRules, type SaamSourceConfig } from "../src/adapters/saam.js";
import { loadDenylist, loadProfile, loadSourceConfig } from "../src/config.js";
import { denyReason } from "../src/denylist.js";
import { HttpClient } from "../src/http.js";
import { hashtagsFor, MUSEUMS, rightsLine } from "../src/render.js";
import type { IndexRow } from "../src/types.js";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/saam");
const read = (f: string) => readFileSync(path.join(dir, f), "utf8");
const bulk = read("bulk.txt").split("\n").filter(Boolean).map((l) => JSON.parse(l) as SaamBulkRecord);
const profile = loadProfile();
const deny = loadDenylist();
const cfg = loadSourceConfig<SaamSourceConfig>("saam");
const rules: SaamRules = { excludeTerms: [...cfg.exclude_terms, ...(deny.inhumane_terms ?? [])], excludedArtists: cfg.excluded_artists, excludedClassifications: cfg.excluded_classifications };
const page = (name: string) => parseArtworkPage(read(`artwork-${name}.html`))!;

describe("saam artwork pages", () => {
  it("reads the museum's page: JSON-LD for title, artist and picture, the list for the rest", () => {
    const f = page("barthe");
    expect(f).toMatchObject({
      id: "58162", title: "Blackberry Woman", artists: ["Richmond Barthé"], date: "modeled by 1930, cast 1932", medium: "bronze", classifications: ["Sculpture"],
      credit: "Museum purchase through the Luisita L. and Franz H. Denghausen Endowment", objectNumber: "2001.6", url: "https://americanart.si.edu/artwork/blackberry-woman-58162",
    });
    expect(f.dimensions).toBe("35 1⁄2 x 12 1⁄4 x 16 1⁄4 in. (90.1 x 31.1 x 41.3 cm)");
    expect(f.description).toMatch(/^The angular grace/);
    expect(f.imageUrl).toBe("https://ids.si.edu/ids/deliveryService?id=SAAM-2001.6_4&max=2600"); // the page's 960 px picture, asked at 2,600
  });

  it("normalises a work with no open licence as diaspora, reserved, with the museum's credit", () => {
    const a = normaliseSaam(page("barthe"), false, profile, rules);
    expect(a).toMatchObject({
      key: "saam:58162", source: "saam", sourceObjectId: "58162", objectClass: "sculpture", objectType: "Sculpture", regionGroup: "diaspora", country: "United States", rightsStatus: "reserved",
      creditLine: "Artist: Richmond Barthé · Museum purchase through the Luisita L. and Franz H. Denghausen Endowment",
    });
    expect(rightsLine(a, false)).toBe("Rights: copyright status not stated by the museum, Smithsonian American Art Museum");
    expect(hashtagsFor(a)).toBe("#AfricanaDiaspora #BlackAmericana");
  });

  it("refuses a refused artist, a violent subject and the video work, and keeps photographs and video out of the index", () => {
    const barthe = page("barthe");
    expect(normaliseSaam({ ...barthe, artists: ["Kara Walker"] }, false, profile, rules).rightsStatus).toBe("blocked");
    expect(normaliseSaam({ ...barthe, subjects: "African American History \u2014 United States \u2014 Civil War" }, false, profile, rules).rightsStatus).toBe("blocked");
    expect(normaliseSaam({ ...barthe, subjects: "Object \u2014 other \u2014 basket" }, false, profile, rules).rightsStatus).toBe("reserved");
    expect(page("jafa").classifications).toContain("Media Arts");
    expect(indexRowOf(page("jafa"), false, profile, rules)).toBeNull();
    expect(indexRowOf({ ...barthe, classifications: ["Photography", "Photoprint"] }, false, profile, rules)).toBeNull();
    expect(indexRowOf(barthe, false, profile, rules)).toMatchObject({ key: "saam:58162", objectClass: "sculpture", regionGroup: "diaspora", medium: "bronze" });
    expect(MUSEUMS.saam).toBe("Smithsonian American Art Museum");
  });

  it("returns null for a page that is not an artwork", () => {
    expect(parseArtworkPage("<html><body>Not found</body></html>")).toBeNull();
  });
});

describe("saam classes", () => {
  it("sorts the museum's classifications: sculpture, archive (photographs, video), everything else", () => {
    expect(classOf(["Sculpture", "Assemblage"])).toBe("sculpture");
    expect(classOf(["Painting", "Mixed Media"])).toBe("other");
    expect(classOf(["Graphic Arts-Print"])).toBe("other");
    expect(classOf(["Decorative Arts", "Fiber"])).toBe("other");
    expect(classOf(["Photography", "Photoprint"])).toBe("archive");
    expect(classOf(["Photographs"])).toBe("archive");
    expect(classOf(["Media Arts"])).toBe("archive");
  });
});

describe("saam highlights page", () => {
  it("lists the artists and artworks it links, each once", () => {
    const h = parseHighlights(read("highlights.html"));
    expect([...h.artists.values()]).toEqual(["edward mitchell bannister", "earlie hudnall jr", "loïs mailou jones", "robert s duncanson", "henry ossawa tanner", "william h johnson"]);
    // the link with no id at its end (Kara Walker's print, a refused artist) is skipped, the repeated one counted once
    expect(h.works).toEqual(["58162", "23636"]);
  });

  it("meets the bulk file's names half way: accents, suffixes, middle initials", () => {
    expect(nameKey("Earlie Hudnall, Jr.")).toBe(nameKey("earlie hudnall jr"));
    expect(nameKey("Loïs Mailou Jones")).toBe(nameKey("lois mailou jones"));
    expect(nameKey("Thornton Dial")).toBe(nameKey("thornton dial sr"));
    expect(nameKey("Robert S. Duncanson")).toBe(nameKey("robert-s-duncanson"));
  });
});

describe("saam bulk records", () => {
  it("reads a public-domain painting: the maker, the CC0 picture and its size", () => {
    const f = fieldsFromBulk(bulk[0]!)!;
    expect(f).toMatchObject({ id: "1033", artists: ["Edward Mitchell Bannister"], medium: "oil on canvas", date: "1895", classifications: ["Painting"] });
    expect(f.imageUrl).toMatch(/^https:\/\/ids\.si\.edu\/ids\/deliveryService\?id=SAAM-[\d.]+_1&max=2600$/);
    expect(f.longEdge).toBeGreaterThan(1000);
    const a = normaliseSaam(f, true, profile, rules);
    expect(a).toMatchObject({ key: "saam:cc0/1033", sourceObjectId: "cc0/1033", rightsStatus: "open", imageLicense: "CC0", objectClass: "other" });
    expect(rightsLine(a, false)).toBe("Image: CC0, Smithsonian American Art Museum");
  });

  it("names a collaboration by its first artist", () => {
    const f = fieldsFromBulk(bulk[3]!)!;
    expect(f.artists[0]).toMatch(/Voll/);
    expect(f.artists.some((a) => /William H\. Johnson/.test(a))).toBe(true);
  });

  it("skips a bare stub", () => {
    expect(fieldsFromBulk({} as SaamBulkRecord)).toBeNull();
  });

  it("keeps an even spread when an artist has more works than the cap", () => {
    expect(spread([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 5)).toEqual([1, 3, 5, 7, 9]);
    expect(spread([1, 2], 5)).toEqual([1, 2]);
  });
});

describe("saam at post time", () => {
  it("lets modern paint through for the diaspora but still refuses the enslavement wording", () => {
    const acrylic = normaliseSaam({ ...page("barthe"), medium: "acrylic on canvas", title: "April 4" }, false, profile, rules);
    expect(denyReason(acrylic, deny)).toBeNull();
    expect(denyReason({ ...acrylic, regionGroup: "sub-saharan" }, deny)).toMatch(/modern material/);
    // Tanner's drawing of his mother: the record says she was born into slavery
    const mother = normaliseSaam(fieldsFromBulk(bulk[2]!)!, true, profile, rules);
    expect(mother.title).toBe("Abraham's Oak");
    expect(denyReason({ ...mother, description: "Born into slavery" }, deny)).toMatch(/inhumane/);
  });

  it("blocks the noose work by key and leaves Edmonia Lewis's Death of Cleopatra alone", () => {
    expect(deny.blocked_keys).toContain("saam:113632");
    expect(deny.blocked_keys).not.toContain("saam:cc0/33878");
  });
});

type Reply = (url: string) => string;
function fakeHttp(reply: Reply, seen: string[] = []): HttpClient {
  return new HttpClient({
    minIntervalMs: 0, sleep: async () => {}, retryDelaysMs: [],
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = String(input);
      seen.push(url);
      const body = reply(url);
      return body === "404" ? new Response("gone", { status: 404 }) : new Response(body, { status: 200 });
    }) as typeof fetch,
  });
}

describe("saam index", () => {
  const small: SaamSourceConfig = { ...cfg, shards: 2, max_per_artist: 1 };
  const site: Reply = (url) => {
    if (url === cfg.highlight_url) return read("highlights.html");
    if (url.endsWith("id=58162")) return read("artwork-barthe.html");
    if (url.includes("id=")) return "404"; // a work withdrawn since the page was written
    throw new Error(`unexpected ${url}`);
  };
  const shards: Reply = (url) => (url.endsWith("/00.txt") ? read("bulk.txt") : "");

  it("indexes the listed artists' public-domain works (capped) and the page's own works", async () => {
    const adapter = new SaamAdapter(small, profile, fakeHttp(site), fakeHttp(shards), []);
    const out: IndexRow[] = [];
    for await (const r of adapter.buildIndex()) out.push(r);
    const keys = out.map((r) => r.key).sort();
    // Bannister has two works and is capped at one (the lower id); Duncanson's one, and Tanner's "Abraham's Oak" (also on the page), stay; Johnson's work is Voll's; the photograph is nobody's
    expect(keys).toEqual(["saam:58162", "saam:cc0/1004", "saam:cc0/23636", "saam:cc0/7605"].sort());
    expect(out.every((r) => r.regionGroup === "diaspora" && r.source === "saam")).toBe(true);
  });

  it("does not fetch a highlighted work twice when the bulk file has it", async () => {
    const seen: string[] = [];
    const adapter = new SaamAdapter(small, profile, fakeHttp(site, seen), fakeHttp(shards), []);
    for await (const _ of adapter.buildIndex());
    expect(seen.filter((u) => u.includes("id=23636"))).toHaveLength(0);
    expect(seen.filter((u) => u.includes("id=58162"))).toHaveLength(1);
  });

  it("keeps yesterday's index when the highlights page lists nothing or a file fails", async () => {
    const empty = new SaamAdapter(small, profile, fakeHttp(() => "<html></html>"), fakeHttp(shards), []);
    await expect((async () => { for await (const _ of empty.buildIndex()); })()).rejects.toThrow(/highlights page/);
    const broken = new SaamAdapter(small, profile, fakeHttp(site), fakeHttp(() => "404"), []);
    await expect((async () => { for await (const _ of broken.buildIndex()); })()).rejects.toThrow();
  });

  it("fetches one work by id, and tells an open one from the rest by its prefix", async () => {
    const seen: string[] = [];
    const adapter = new SaamAdapter(small, profile, fakeHttp(() => read("artwork-barthe.html"), seen), fakeHttp(shards), []);
    expect(await adapter.fetchArtwork("58162")).toMatchObject({ key: "saam:58162", rightsStatus: "reserved" });
    expect(await adapter.fetchArtwork("cc0/58162")).toMatchObject({ key: "saam:cc0/58162", rightsStatus: "open", imageLicense: "CC0" });
    expect(seen[0]).toBe("https://americanart.si.edu/collections/search/artwork/?id=58162");
  });

  it("is configured as an API source with the museum's pace", () => {
    expect(cfg).toMatchObject({ kind: "api", rights_mode: "attributed", min_interval_ms: 1000, shards: 256 });
    expect(cfg.excluded_artists).toContain("Kara Walker");
    expect(new SaamAdapter(cfg, profile, fakeHttp(() => ""), fakeHttp(() => ""), []).id).toBe("saam");
  });
});

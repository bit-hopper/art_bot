import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { classOf, countryOf, makerName, NmaahcAdapter, nmaahcImage, normaliseNmaahc, originOf, type NmaahcRecord, type NmaahcRules, type NmaahcSourceConfig } from "../src/adapters/nmaahc.js";
import { loadDenylist, loadProfile, loadSourceConfig } from "../src/config.js";
import { uncannyReason, uncannyThresholdFor } from "../src/condition.js";
import { denyReason } from "../src/denylist.js";
import { isPhotograph } from "../src/people.js";
import { HttpClient } from "../src/http.js";
import { hashtagsFor, MUSEUMS, rightsLine } from "../src/render.js";
import type { IndexRow } from "../src/types.js";

const text = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/nmaahc/records.jsonl"), "utf8");
const records = text.split("\n").filter(Boolean).map((l) => JSON.parse(l) as NmaahcRecord);
const byId = (id: string) => records.find((r) => r.content.descriptiveNonRepeating.record_ID === id)!;
const profile = loadProfile();
const deny = loadDenylist();
const cfg = loadSourceConfig<NmaahcSourceConfig>("nmaahc");
const rules: NmaahcRules = { excludedClassifications: cfg.excluded_classifications, excludedTypes: cfg.excluded_types, excludeTerms: [...cfg.exclude_terms, ...(deny.inhumane_terms ?? [])], excludedArtists: cfg.excluded_artists };
const norm = (id: string) => normaliseNmaahc(byId(id), profile, rules);

describe("nmaahc", () => {
  it("normalises a work made in the Americas as open (CC0), diaspora, with the artist and the museum's credit", () => {
    const a = norm("nmaahc_2011.69");
    expect(a).toMatchObject({
      key: "nmaahc:nmaahc_2011.69", source: "nmaahc", title: "Stoneware storage jar by David Drake (Dave the Potter)", objectType: "jars", objectClass: "pottery",
      regionGroup: "diaspora", country: "United States", dateDisplay: "1852", rightsStatus: "open", imageLicense: "CC0", accessionNumber: "2011.69",
      creditLine: "Artist: David Drake · Collection of the Smithsonian National Museum of African American History and Culture",
    });
    expect(a.imageUrl).toMatch(/^https:\/\/ids\.si\.edu\/ids\/download\?id=NMAAHC-2011_69_001\.jpg$/);
    expect(a.objectUrl).toBe("https://nmaahc.si.edu/object/nmaahc_2011.69");
    expect(a.onView).toBe(true);
    expect(rightsLine(a, false)).toContain("Smithsonian National Museum of African American History and Culture");
    expect(MUSEUMS.nmaahc).toBe("Smithsonian National Museum of African American History and Culture");
    expect(hashtagsFor(a)).toBe("#AfricanaDiaspora #BlackAmericana");
    expect(hashtagsFor({ ...a, country: null })).toBe("#AfricanaDiaspora #BlackAmericana"); // a record that names no place is still American, never #AfroBrasil
    expect(hashtagsFor(norm("nmaahc_2018.29"))).toBe("#AfricanaDiaspora #BlackAmericana"); // Edmonia Lewis, made in Rome
    expect(hashtagsFor(norm("nmaahc_2014.96.2"))).toBe("#AfricanaArt #Africana"); // made in Africa: the usual African tags
  });

  it("strips the markup from a title and keeps a painting in class other", () => {
    const a = norm("nmaahc_2009.13ab");
    expect(a.title).toBe("Robbing the Eagle's Nest");
    expect(a.objectClass).toBe("other");
    expect(a.creditLine).toMatch(/^Artist: Robert S\. Duncanson/);
  });

  it("an object made in Africa is Africa, not diaspora", () => {
    const a = norm("nmaahc_2014.96.2");
    expect(a.regionGroup).toBe("sub-saharan");
    expect(a.country).toBe("West Africa");
    expect(a.rightsStatus).toBe("open");
  });

  it("an American artist working in Europe is diaspora (Edmonia Lewis in Rome); a European maker is out", () => {
    const lewis = norm("nmaahc_2018.29");
    expect(lewis).toMatchObject({ regionGroup: "diaspora", country: "Italy", objectClass: "sculpture", rightsStatus: "open" });
    expect(originOf(byId("nmaahc_2020.32.2"))).toBeNull(); // George III silver by an English maker
    expect(norm("nmaahc_2010.21.2ab").rightsStatus).toBe("blocked"); // English watercolour of a slave ship
  });

  it("lets clothing, pins and buttons, tools and instruments in (owner 2026-12-16), as class other", () => {
    const button = norm("nmaahc_2010.69.9");
    expect(button).toMatchObject({ title: "Pinback button featuring \"I Believe Anita Hill\"", objectClass: "other", regionGroup: "diaspora", rightsStatus: "open" });
    expect(norm("nmaahc_2007.3.22")).toMatchObject({ objectClass: "other", rightsStatus: "open", regionGroup: "diaspora" }); // a dress designed by Ann Lowe
    expect(norm("nmaahc_2013.107.2.1-.2")).toMatchObject({ objectClass: "other", rightsStatus: "open" }); // Fred Wesley's trombone: allowed, not boosted as a carved instrument
    expect(norm("nmaahc_2013.104.1")).toMatchObject({ rightsStatus: "open" }); // a hotel's silver coffee pot is no longer refused
    expect(norm("nmaahc_2007.3.626").objectClass).toBe("other"); // "damask" is not a mask, "bustier" is not a bust
  });

  it("only a real sculpture or ceramic gets a high class", () => {
    expect(classOf(["sculpture"], null)).toBe("sculpture");
    expect(classOf(["sculpture components"], null)).toBe("other"); // pyrite from a workshop
    expect(classOf(["jars"], "stoneware")).toBe("pottery");
    expect(classOf(["bricks"], "clay")).toBe("other");
    expect(classOf(["hot combs"], "clay, metal")).toBe("other");
  });

  it("rejects documents, photographs, printed ephemera and what the owner ruled out", () => {
    expect(norm("nmaahc_2011.170.13").rightsStatus).toBe("blocked"); // a price list: Documents and Manuscripts
    expect(norm("nmaahc_2024.73").rightsStatus).toBe("blocked"); // Gordon Parks's photograph: Photographs and Still Images
    expect(norm("nmaahc_2010.55.58.1-.2").rightsStatus).toBe("blocked"); // a pamphlet
    const ticket = records.find((r) => r.content.descriptiveNonRepeating.title?.content?.startsWith("Ticket for boxing"))!;
    expect(normaliseNmaahc(ticket, profile, rules).rightsStatus).toBe("blocked"); // an admission ticket
    const flyer = records.find((r) => r.content.descriptiveNonRepeating.title?.content?.startsWith("Flyer advertising"))!;
    expect(normaliseNmaahc(flyer, profile, rules).rightsStatus).toBe("blocked"); // a flyer
    expect(norm("nmaahc_2014.312.44").rightsStatus).toBe("blocked"); // a manilla: slave-trade currency
    expect(norm("nmaahc_2020.32.2").rightsStatus).toBe("blocked"); // sugar tongs by an English maker
    expect(norm("nmaahc_2011.155.289").rightsStatus).toBe("blocked"); // The Wounded Scout: the text says "enslaved"
    expect(norm("nmaahc_2024.70.10.9").rightsStatus).toBe("blocked"); // Ringgold's portfolio colophon page, not a print
    expect(norm("nmaahc_2017.108.1.3").rightsStatus).toBe("blocked"); // shattered colonoware pot (owner: no damaged objects)
  });

  it("the Rostgaard \"Black Power\" poster is allowed again (owner 2026-12-16)", async () => {
    expect(norm("nmaahc_2012.46.17.1").rightsStatus).toBe("open");
    expect(deny.blocked_keys).not.toContain("nmaahc:5c/nmaahc_2012.46.17.1");
    // Its fanged-mouth picture scores 0.44 on the uncanny check; that check alone is lifted for this one key.
    const img = { bytes: new Uint8Array(), mime: "image/jpeg", width: 1, height: 1, resized: false, originalBytes: 1 };
    expect(await uncannyReason(img, uncannyThresholdFor("nmaahc:5c/nmaahc_2012.46.17.1", deny), async () => 0.44)).toBeNull();
    expect(await uncannyReason(img, uncannyThresholdFor("nmaahc:5c/other", deny), async () => 0.44)).toMatch(/uncanny/);
  });

  it("with no maker and no place the object is taken to be American-made; a European maker or a European place made is still out", () => {
    const bare = structuredClone(byId("nmaahc_2010.69.9"));
    bare.content.freetext.place = [];
    bare.content.freetext.name = [];
    expect(originOf(bare)).toEqual({ group: "diaspora", place: null });
    const german = structuredClone(bare);
    german.content.freetext.place = [{ label: "Place made", content: "Berlin, Germany, Europe" }];
    expect(originOf(german)).toBeNull();
    const made = structuredClone(bare);
    made.content.freetext.name = [{ label: "Manufactured by", content: "Steiff, German, founded 1880" }];
    expect(originOf(made)).toBeNull();
  });

  it("blocks a record with no CC0 picture", () => {
    const r = structuredClone(byId("nmaahc_2011.69"));
    r.content.descriptiveNonRepeating.online_media = { media: [] };
    expect(normaliseNmaahc(r, profile, rules).rightsStatus).toBe("blocked");
    expect(nmaahcImage(r)).toBeNull();
  });

  it("falls back to the delivery service when no high-resolution JPEG is listed", () => {
    const r = structuredClone(byId("nmaahc_2011.69"));
    delete r.content.descriptiveNonRepeating.online_media!.media![0]!.resources;
    expect(nmaahcImage(r)!.url).toBe("https://ids.si.edu/ids/deliveryService?id=NMAAHC-2011_69_001&max=2600");
  });

  it("reads makers and countries", () => {
    expect(makerName("Robert S. Duncanson, American, 1821 - 1872")).toBe("Robert S. Duncanson");
    expect(makerName("Unidentified")).toBeNull();
    expect(countryOf("Edgefield County, South Carolina, United States, North and Central America")).toBe("United States");
    expect(countryOf("Senegal, West Africa, Africa")).toBe("West Africa");
    expect(countryOf(null)).toBeNull();
  });

  it("the shared enslavement rule and the diaspora date exemption apply", () => {
    const a = norm("nmaahc_2011.69");
    expect(denyReason(a, deny)).toBeNull(); // made in 1852 in the Americas: nothing refuses it
    expect(denyReason({ ...a, description: "Made by a man born into slavery" }, deny)).toMatch(/inhumane/);
    expect(deny.nudity_image_sources).toContain("nmaahc");
    expect(deny.person_check_sources).toContain("nmaahc"); // buttons and posters can carry a photo of a real person
    expect(isPhotograph(a, deny)).toBe(false); // ...which `isPhotograph` alone would not catch
  });

  it("the date cutoff is lifted for this source only, so its African baskets get through", () => {
    const basket = norm("nmaahc_2014.96.2");
    expect(basket.regionGroup).toBe("sub-saharan");
    expect(basket.dateDisplay).toBe("2010");
    expect(denyReason(basket, deny)).toBeNull();
    expect(denyReason({ ...basket, source: "smb", key: "smb:x" }, deny)).toMatch(/after 1956/);
  });

  it("indexes by shard, skips blocked rows, and rebuilds one post from its shard", async () => {
    const urls: string[] = [];
    const http = new HttpClient({
      minIntervalMs: 0, sleep: async () => {}, stopOnBlock: true,
      fetchImpl: (async (input: RequestInfo | URL) => {
        urls.push(String(input));
        return new Response(String(input).endsWith("/01.txt") ? text : "");
      }) as typeof fetch,
    });
    const adapter = new NmaahcAdapter({ ...cfg, shards: 3 }, profile, http, deny.inhumane_terms ?? []);
    const rows: IndexRow[] = [];
    for await (const r of adapter.buildIndex()) rows.push(r);
    expect(urls).toHaveLength(3);
    // 21 records in the fixture: the art, the clothing, the button, the pot, the trombone and the African basket are in; documents, a photograph, a ticket, a flyer, a manilla, European silver and the rest are out.
    expect(rows.map((r) => r.key).sort()).toEqual([
      "nmaahc:01/nmaahc_2007.3.22", "nmaahc:01/nmaahc_2007.3.626", "nmaahc:01/nmaahc_2009.13ab", "nmaahc:01/nmaahc_2010.69.9", "nmaahc:01/nmaahc_2011.69", "nmaahc:01/nmaahc_2012.46.17.1",
      "nmaahc:01/nmaahc_2013.104.1", "nmaahc:01/nmaahc_2013.107.2.1-.2", "nmaahc:01/nmaahc_2014.96.2", "nmaahc:01/nmaahc_2018.29",
    ]);
    const jar = rows.find((r) => r.sourceObjectId === "01/nmaahc_2011.69")!;
    expect(jar).toMatchObject({ source: "nmaahc", objectClass: "pottery", regionGroup: "diaspora", culture: null });
    expect(jar.score).toBeGreaterThan(0);
    urls.length = 0;
    const a = await adapter.fetchArtwork("01/nmaahc_2011.69");
    expect(urls).toEqual([`${cfg.bulk_url}/01.txt`]);
    expect(a.key).toBe("nmaahc:01/nmaahc_2011.69");
    expect(a.sourceObjectId).toBe("01/nmaahc_2011.69");
    expect(a.title).toBe("Stoneware storage jar by David Drake (Dave the Potter)");
    await expect(adapter.fetchArtwork("01/nmaahc_nope")).rejects.toThrow(/not in shard 01/);
  });
});

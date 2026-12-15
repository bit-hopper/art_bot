import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CACHE_VERSION, LouvreAdapter, louvreKind, louvreNamed, normaliseLouvreRecord, pickImage, splitCopyright, type LouvreCacheEntry, type LouvreIdsEntry, type LouvreSourceConfig } from "../src/adapters/louvre.js";
import { loadDenylist, loadProfile, loadSourceConfig } from "../src/config.js";
import { denyReason } from "../src/denylist.js";
import { HttpClient } from "../src/http.js";
import { rightsLine } from "../src/render.js";
import { JsonCache } from "../src/state.js";
import type { IndexRow } from "../src/types.js";

const fx = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "louvre");
const json = (f: string) => JSON.parse(readFileSync(path.join(fx, f), "utf8"));
const profile = loadProfile();
const cfg = loadSourceConfig<LouvreSourceConfig>("louvre");
// The fixture is a "serviteur funéraire", which the no-awe title rule (owner 2026-12-15) now keeps out of the index; the index tests
// only need a postable record, so they run without that one rule. The rule itself is tested in adapters.test.ts.
const denyWithoutNoAwe = { ...loadDenylist(), low_awe_title_terms: [] as string[] };
class TestAdapter extends LouvreAdapter {
  constructor(c: LouvreSourceConfig, p: typeof profile, h: HttpClient, o: ConstructorParameters<typeof LouvreAdapter>[3] = {}) {
    // The fixtures are mostly not New Kingdom, so these tests run without that rule too; it is tested in "Louvre New Kingdom rule" below.
    super({ ...c, new_kingdom_only: undefined }, p, h, { deny: denyWithoutNoAwe, ...o });
  }
}

function fake(route: (url: string) => string | Response) {
  const urls: string[] = [];
  const http = new HttpClient({
    minIntervalMs: 0,
    sleep: async () => {},
    stopOnBlock: true,
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      const out = route(url);
      return out instanceof Response ? out : new Response(out, { headers: { "content-type": url.endsWith(".json") ? "application/json" : "application/xml" } });
    }) as typeof fetch,
  });
  return { http, urls };
}

async function collect(it: AsyncIterable<IndexRow>): Promise<IndexRow[]> {
  const rows: IndexRow[] = [];
  for await (const r of it) rows.push(r);
  return rows;
}

const ark = (id: string) => `https://collections.louvre.fr/ark:/53355/${id}`;
const sitemap = (...ids: string[]) =>
  `<urlset>${ids.flatMap((id) => [`<url><loc>${ark(id)}</loc></url>`, `<url><loc>https://collections.louvre.fr/en/ark:/53355/${id}</loc></url>`]).join("")}</urlset>`;

describe("Louvre normalisation", () => {
  it("Egyptian shabti: sculpture, egypt, credited to the Louvre and its photographer, no open licence claimed", () => {
    const a = normaliseLouvreRecord(json("shabti.json"), profile, cfg.exclude_terms);
    expect(a).toMatchObject({
      key: "louvre:cl010026595", objectClass: "sculpture", regionGroup: "egypt", country: "Egypt", rightsStatus: "attributed",
      objectUrl: "https://collections.louvre.fr/ark:/53355/cl010026595",
    });
    expect(a.imageUrl).toMatch(/^https:\/\/collections\.louvre\.fr\/media\/cache\//);
    expect(a.imageLicense).toMatch(/^© \d{4} Musée du Louvre/);
    expect(a.accessionNumber).toBeTruthy();
    expect(rightsLine(a, false)).toMatch(/^Source: Musée du Louvre\. Photo: .+ \(© \d{4} Musée du Louvre/);
  });

  it("maps French fields: gallery room, acquisition, material, dimensions", () => {
    const a = normaliseLouvreRecord(json("kohl-tube.json"), profile, cfg.exclude_terms);
    expect(a).toMatchObject({
      objectClass: "other-carved-cast", gallery: "Room 330", onView: true, creditLine: "Purchase, 1852", medium: "bois",
      department: "Département des Antiquités égyptiennes", accessionNumber: "E 207",
    });
    expect(a.dimensions).toBe("H 9,2 cm, Diam. 3,5 cm");
    expect(a.imageLicense).toBe("© 2002 Musée du Louvre, Dist. GrandPalaisRmn");
    expect(a.photographer).toBe("Christian Décamps");
  });

  it("a fragment is blocked even though its title does not say so (the note is in the denomination)", () => {
    const r = json("amulet-fragment.json");
    expect(r.title).not.toMatch(/fragment/i);
    expect(normaliseLouvreRecord(r, profile, cfg.exclude_terms).rightsStatus).toBe("blocked");
    expect(normaliseLouvreRecord(r, profile, []).rightsStatus).toBe("attributed");
  });

  it("tolerates list fields that arrive as empty strings", () => {
    const r = { ...json("shabti.json"), dimension: "", dateCreated: "", objectNumber: "", acquisitionDetails: "", image: "" };
    expect(normaliseLouvreRecord(r, profile)).toMatchObject({ dimensions: null, accessionNumber: null, creditLine: null, rightsStatus: "blocked" });
  });

  it("an object with no usable image is blocked", () => {
    expect(normaliseLouvreRecord({ ...json("shabti.json"), image: [] }, profile).rightsStatus).toBe("blocked");
  });

  it("splits the credit and photographer, and skips images credited to another institution", () => {
    expect(splitCopyright("© 2017 Musée du Louvre, Dist. GrandPalaisRmn / Christian Décamps")).toEqual({
      credit: "© 2017 Musée du Louvre, Dist. GrandPalaisRmn", photographer: "Christian Décamps",
    });
    expect(splitCopyright("© 2023 Musée du Louvre / Département des Antiquités égyptiennes").photographer).toBeNull();
    const orsay = { urlImage: "https://x/a.jpg", copyright: "© GrandPalaisRmn (Musée d'Orsay) / Foo" };
    const ok = { urlImage: "https://x/b.jpg", copyright: "© 2010 Musée du Louvre" };
    expect(pickImage([orsay, ok])).toBe(ok);
    expect(pickImage([orsay])).toBeNull();
  });
});

describe("Louvre denylist and classifier", () => {
  const deny = denyWithoutNoAwe;
  const base = normaliseLouvreRecord(json("shabti.json"), profile, cfg.exclude_terms);

  it("blocks a mummy or human remains in French, but not 'momiforme' (a shabti's mummy shape)", () => {
    expect(denyReason(base, deny)).toBeNull();
    expect(denyReason({ ...base, objectType: "momie" }, deny)).toMatch(/object type/);
    expect(denyReason({ ...base, objectType: "cercueil", description: "cercueil et momie d'un prêtre" }, deny)).toMatch(/et momie/);
    expect(denyReason({ ...base, description: "animal momifié" }, deny)).toBeNull(); // human remains only (owner 2026-12-15)
    expect(denyReason({ ...base, description: "corps momifié d'un prêtre" }, deny)).toMatch(/corps momifié/);
    expect(denyReason({ ...base, description: "restes humains" }, deny)).toMatch(/restes humains/);
  });

  it("lets a mummy label through (a tag, not a body) but still blocks the mummy itself", () => {
    const label = { ...base, objectType: "étiquette de momie en palette ; étiquette de momie biface", title: "étiquette de momie en palette" };
    expect(denyReason(label, deny)).toBeNull();
    expect(denyReason({ ...label, objectType: "momie" }, deny)).toMatch(/object type/);
    expect(denyReason({ ...label, description: "étiquette de momie ; fixée sur une momie de prêtre" }, deny)).toMatch(/momie/);
  });

  it("classifies French Egyptian types", () => {
    const cls = (t: string) => normaliseLouvreRecord({ ...json("shabti.json"), title: t, denominationTitle: [{ type: "Dénomination", value: t }] }, profile).objectClass;
    expect(cls("masque funéraire")).toBe("mask");
    expect(cls("statuette de Ptah")).toBe("sculpture");
    expect(cls("stèle")).toBe("sculpture");
    expect(cls("tête de roi")).toBe("sculpture");
    expect(cls("amulette")).toBe("other-carved-cast");
    expect(cls("ostracon")).toBe("other");
    expect(cls("papyrus")).toBe("other");
  });
});

describe("Louvre index build", () => {
  const route = (u: string): string | Response => {
    if (u.endsWith("/sitemap.xml")) return `<sitemapindex><sitemap><loc>https://collections.louvre.fr/media/sitemap/sitemap0.xml</loc></sitemap></sitemapindex>`;
    if (u.endsWith("sitemap0.xml")) return sitemap("cl010026595", "cl010064393", "cl010084896", "cl020000001");
    if (u.endsWith("cl010026595.json")) return JSON.stringify(json("shabti.json"));
    if (u.endsWith("cl010064393.json")) return JSON.stringify(json("painting.json"));
    if (u.endsWith("cl010084896.json")) return JSON.stringify(json("amulet-fragment.json"));
    return new Response("{}", { status: 404 });
  };

  it("lists ids from the sitemaps (cl01 only), keeps Egyptian postable objects, drops paintings and fragments", async () => {
    const { http, urls } = fake(route);
    const rows = await collect(new TestAdapter(cfg, profile, http).buildIndex());
    expect(rows.map((r) => r.key)).toEqual(["louvre:cl010026595"]);
    expect(rows[0]).toMatchObject({ regionGroup: "egypt", objectClass: "sculpture", score: 90 });
    const fetched = urls.filter((u) => u.endsWith(".json")).map((u) => u.split("/").pop());
    expect(fetched.sort()).toEqual(["cl010026595.json", "cl010064393.json", "cl010084896.json"]);
    expect(urls.some((u) => u.includes("/en/ark"))).toBe(false);
  });

  it("fetches each object once: a second build reads the cache and the saved id list", async () => {
    const cache = new JsonCache<LouvreCacheEntry>(null);
    const idsCache = new JsonCache<LouvreIdsEntry>(null);
    await collect(new TestAdapter(cfg, profile, fake(route).http, { cache, idsCache }).buildIndex());
    const again = fake(route);
    const rows = await collect(new TestAdapter(cfg, profile, again.http, { cache, idsCache }).buildIndex());
    expect(rows.map((r) => r.key)).toEqual(["louvre:cl010026595"]);
    expect(again.urls).toHaveLength(0);
  });

  it("stops at the per-run cap and, when blocked, keeps what the cache holds", async () => {
    const cache = new JsonCache<LouvreCacheEntry>(null);
    const capped = new TestAdapter({ ...cfg, max_new_per_run: 1 }, profile, fake(route).http, { cache });
    await collect(capped.buildIndex());
    expect(capped.incomplete).toBe(true);

    const blocked = fake((u) => (u.endsWith(".json") ? new Response("", { status: 429 }) : route(u)));
    const b = new TestAdapter(cfg, profile, blocked.http, { cache });
    await collect(b.buildIndex());
    expect(b.incomplete).toBe(true);
  });

  it("probes every Nth id and skips the stretches between two probes of the same unwanted department", async () => {
    const ids = Array.from({ length: 9 }, (_, i) => `cl01000000${i + 1}`);
    const rec = (id: string) => {
      const collection = Number(id.slice(-1)) <= 4 ? "Département des Antiquités égyptiennes" : "Département des Peintures";
      return JSON.stringify({ ...json("shabti.json"), arkId: id, collection });
    };
    const { http, urls } = fake((u) => (u.endsWith("sitemap0.xml") ? sitemap(...ids) : u.endsWith(".json") ? rec(u.split("/").pop()!.replace(".json", "")) : route(u)));
    const rows = await collect(new TestAdapter({ ...cfg, probe_stride: 4 }, profile, http).buildIndex());
    const fetched = urls.filter((u) => u.endsWith(".json")).map((u) => u.split("/").pop()!.slice(-6, -5)).sort();
    // probes 1, 5 and 9; the stretch 1..5 touches Egypt so 2-4 are fetched; 5..9 are both paintings so 6-8 are not
    expect(fetched).toEqual(["1", "2", "3", "4", "5", "9"]);
    expect(rows).toHaveLength(4);
  });

  it("crawls the stretches of an origin-rule department only when crawl_origin_stretches is on", async () => {
    const ids = Array.from({ length: 9 }, (_, i) => `cl01000000${i + 1}`);
    const rec = (id: string) => JSON.stringify({ ...json("shabti.json"), arkId: id, collection: "Département des Antiquités grecques, étrusques et romaines" });
    const fetchedWith = async (on: boolean) => {
      const { http, urls } = fake((u) => (u.endsWith("sitemap0.xml") ? sitemap(...ids) : u.endsWith(".json") ? rec(u.split("/").pop()!.replace(".json", "")) : route(u)));
      await collect(new TestAdapter({ ...cfg, probe_stride: 4, crawl_origin_stretches: on, origin_collections: ["Département des Antiquités grecques, étrusques et romaines"] }, profile, http).buildIndex());
      return urls.filter((u) => u.endsWith(".json")).map((u) => u.split("/").pop()!.slice(-6, -5)).sort();
    };
    expect(await fetchedWith(false)).toEqual(["1", "5", "9"]);
    expect(await fetchedWith(true)).toEqual(["1", "2", "3", "4", "5", "6", "7", "8", "9"]);
  });

  it("keeps the previous id list when the sitemap refresh is refused", async () => {
    const idsCache = new JsonCache<LouvreIdsEntry>(null);
    idsCache.set("ids", { day: 0, ids: ["cl010026595"] });
    const { http } = fake((u) => (u.endsWith(".xml") ? new Response("", { status: 403 }) : route(u)));
    const rows = await collect(new TestAdapter(cfg, profile, http, { idsCache }).buildIndex());
    expect(rows.map((r) => r.key)).toEqual(["louvre:cl010026595"]);
  });

  it("keeps denylist hits out of the index (here: a record that names human remains)", async () => {
    const label = { ...json("shabti.json"), arkId: "cl010001775", description: "restes humains retrouvés à l'intérieur" };
    const { http } = fake((u) => (u.endsWith("sitemap0.xml") ? sitemap("cl010001775", "cl010026595") : u.endsWith("cl010001775.json") ? JSON.stringify(label) : route(u)));
    expect((await collect(new TestAdapter(cfg, profile, http).buildIndex())).map((r) => r.key)).toEqual(["louvre:cl010026595"]);
  });

  it("fetchArtwork returns the normalised record", async () => {
    const { http } = fake(route);
    const a = await new TestAdapter(cfg, profile, http).fetchArtwork("cl010026595");
    expect(a.key).toBe("louvre:cl010026595");
  });
});

describe("Louvre New Kingdom rule (owner 2026-12-15)", () => {
  const rule = cfg.new_kingdom_only!;
  const nkSpan = [{ startYear: -1388, endYear: -1349, text: "Amenhotep III" }];
  // The kohl tube fixture is a postable Egyptian object; each case changes its title and date.
  const rec = (title: string, dateCreated: unknown = nkSpan, extra: object = {}) =>
    ({ ...json("kohl-tube.json"), title, denominationTitle: [{ type: "Dénomination", value: title }], dateCreated, ...extra });
  const status = (r: object) => normaliseLouvreRecord(r as never, profile, cfg.exclude_terms, cfg.egypt_collections, rule).rightsStatus;

  it("is configured", () => {
    expect(rule.from).toBe(-1580);
    expect(rule.to).toBe(-1040);
    expect(rule.excluded_terms.length).toBeGreaterThan(20);
  });

  it("keeps a dated New Kingdom piece of an allowed kind", () => {
    expect(status(rec("statue de Sénousret"))).toBe("attributed");
    expect(status(rec("étui à kohol quintuple"))).toBe("attributed");
    expect(status(rec("herminette ; simulacre", [{ startYear: -1479, endYear: -1458, text: "Hatchepsout" }]))).toBe("attributed");
    expect(status(rec("collier", [{ startYear: -1539, endYear: -1069, text: "Nouvel Empire" }]))).toBe("attributed");
  });

  it("refuses everything that is not wholly New Kingdom: other periods, wide spans, undated", () => {
    expect(status(rec("statue", [{ startYear: -664, endYear: -332, text: "Basse Époque" }]))).toBe("blocked");
    expect(status(rec("statue", [{ startYear: -1680, endYear: -1069, text: "Nouvel Empire ; Deuxième Période intermédiaire" }]))).toBe("blocked");
    expect(status(rec("statue", [{ startYear: -1295, endYear: -1069, text: "ramesside" }, { startYear: -1069, endYear: -945, text: "Troisième Période intermédiaire" }]))).toBe("blocked");
    expect(status(rec("statue", []))).toBe("blocked");
    expect(status(rec("statue", ""))).toBe("blocked");
  });

  it("dates a cast by its model, not by when it was made (the painted moulage of a Hatshepsut temple relief, owner 2026-12-15)", () => {
    const model = { startYear: -1550, endYear: -1069, text: "Nouvel Empire", type: "Date du modèle" };
    const made = { startYear: 1792, endYear: 2025, text: "époque contemporaine", type: "Date de création/fabrication" };
    expect(status(rec("Moulage d'un relief du temple d'Hatchepsout", [model, made]))).toBe("attributed");
    expect(status(rec("Moulage d'une statue", [{ ...model, startYear: -664, endYear: -332, text: "Basse Époque" }, made]))).toBe("blocked");
    expect(status(rec("statue", [made]))).toBe("blocked");   // no model date: every span must fit, as before
  });

  it("tags an Egyptian Antiquities relief or a moulage of one as kind relief, and nothing else", () => {
    const egypt = cfg.egypt_collections;
    expect(louvreKind({ objectType: "moulage ; relief mural", title: "Moulage d'un relief du temple d'Hatchepsout", department: egypt[0]! }, egypt)).toBe("relief");
    expect(louvreKind({ objectType: "relief mural ; bloc de paroi", title: "relief mural", department: egypt[0]! }, egypt)).toBe("relief");
    expect(louvreKind({ objectType: "statue", title: "statue", department: egypt[0]! }, egypt)).toBeUndefined();
    expect(louvreKind({ objectType: "relief", title: "relief", department: "Département des Arts de l'Islam" }, egypt)).toBeUndefined();
    expect(louvreKind({ objectType: "collier", title: "collier", department: egypt[0]! }, egypt)).toBe("jewelry");
  });

  it("falls back to the period wording when the record has no years", () => {
    expect(status(rec("statue", [], { displayDateCreated: "Date de création/fabrication : époque ramesside" }))).toBe("attributed");
    expect(status(rec("statue", [], { displayDateCreated: "Date de création/fabrication : XVIIIe dynastie" }))).toBe("attributed");
    expect(status(rec("statue", [], { displayDateCreated: "Date de création/fabrication : XXVIe dynastie" }))).toBe("blocked");
    expect(status(rec("statue", [], { displayDateCreated: "Date de création/fabrication : époque indéterminée" }))).toBe("blocked");
  });

  it.each([
    "lampe", "vase canope", "jarre à provisions", "coupe à libation", "bol", "gobelet", "plat", "aryballe ; vase plastique", "flacon à parfum",
    "stèle", "stèle cintrée ; stèle à trois registres", "stèle-fausse-porte", "amulette", "scarabée", "amulette oudjat", "statuette de Ptah", "figurine",
    "serviteur funéraire", "oushebti", "chaouabti", "monnaie", "ostracon", "empreinte de sceau", "cône funéraire", "bouchon de vase",
  ])("refuses the New Kingdom kind %s", (title) => {
    expect(status(rec(title))).toBe("blocked");
  });

  it("leaves wanted kinds alone, including words that merely contain an excluded one", () => {
    for (const t of ["statue de Thoutmosis III", "tête de statue royale", "buste", "cercueil", "relief", "sphinx", "masque funéraire", "sceptre", "bague", "collier de perles", "pendentif", "poignard", "couteau", "miroir", "cuiller", "appui-tête", "symbole de vie", "écritoire"]) {
      expect(status(rec(t)), t).toBe("attributed");
    }
  });

  it("refuses any vessel the classifier files as pottery, even when the title names none of the excluded words", () => {
    const r = rec("céramique peinte");
    expect(normaliseLouvreRecord(r as never, profile).objectClass).toBe("pottery");
    expect(status(r)).toBe("blocked");
  });

  it("only touches the Egyptian department", () => {
    const islamic = rec("lampe", [{ startYear: 1250, endYear: 1350, text: "XIVe siècle" }], { collection: "Département des Arts de l'Islam", placeOfCreation: "Egypte" });
    expect(status(islamic)).toBe("attributed");
  });

  it("without the rule nothing changes (existing callers)", () => {
    expect(normaliseLouvreRecord(rec("stèle", []) as never, profile, cfg.exclude_terms).rightsStatus).toBe("attributed");
  });

  it("louvreNamed: a record bearing a name, from namesAndTitles or onomastics", () => {
    expect(louvreNamed(json("shabti.json"))).toBe(true);
    expect(louvreNamed(json("kohl-tube.json"))).toBe(false);
    expect(louvreNamed({ ...json("kohl-tube.json"), namesAndTitles: "  " })).toBe(false);
    expect(louvreNamed({ ...json("kohl-tube.json"), onomastics: "Amenhotep" })).toBe(true);
  });

  describe("index build", () => {
    const sitemapXml = sitemap("cl010000001", "cl010000002", "cl010000003", "cl010000004");
    const records: Record<string, object> = {
      cl010000001: rec("statue de Sénebtifi", nkSpan, { arkId: "cl010000001", namesAndTitles: "Sénebtifi (chancelier)" }),   // named, New Kingdom: kept with `named`
      cl010000002: rec("buste", nkSpan, { arkId: "cl010000002" }),                                                             // New Kingdom, unnamed: kept, no `named`
      cl010000003: rec("stèle", nkSpan, { arkId: "cl010000003", namesAndTitles: "Piiay" }),                                     // a stela: out
      cl010000004: rec("statue", [{ startYear: -664, endYear: -332, text: "Basse Époque" }], { arkId: "cl010000004", namesAndTitles: "Padiamon" }),   // wrong period: out
    };
    const route = (u: string): string | Response =>
      u.endsWith("/sitemap.xml") ? `<sitemapindex><sitemap><loc>https://collections.louvre.fr/media/sitemap/sitemap0.xml</loc></sitemap></sitemapindex>`
        : u.endsWith("sitemap0.xml") ? sitemapXml
        : records[u.split("/").pop()!.replace(".json", "")] ? JSON.stringify(records[u.split("/").pop()!.replace(".json", "")]) : new Response("{}", { status: 404 });

    it("keeps named and unnamed New Kingdom pieces, flags the named ones, drops the rest", async () => {
      const rows = await collect(new LouvreAdapter(cfg, profile, fake(route).http, { deny: denyWithoutNoAwe }).buildIndex());
      expect(rows.map((r) => r.key)).toEqual(["louvre:cl010000001", "louvre:cl010000002"]);
      expect(rows[0]!.named).toBe(true);
      expect("named" in rows[1]!).toBe(false);
    });

    it("re-fetches a row cached before this rule (older MEDIUM_VERSION), which drops the ones the rule refuses", async () => {
      const cache = new JsonCache<LouvreCacheEntry>(null);
      const old: IndexRow = { key: "louvre:cl010000003", source: "louvre", sourceObjectId: "cl010000003", objectClass: "sculpture", regionGroup: "egypt", culture: null, score: 90 };
      // Fresh in every respect (today, current CACHE_VERSION) but its row version
      cache.set("cl010000003", { day: Math.floor(Date.now() / 86_400_000), v: CACHE_VERSION, mv: 2, row: old });
      const rows = await collect(new LouvreAdapter(cfg, profile, fake(route).http, { cache, deny: denyWithoutNoAwe }).buildIndex());
      expect(rows.map((r) => r.key)).not.toContain("louvre:cl010000003");
    });

    it("refuses a stale row's record at pick time (fetchArtwork)", async () => {
      const a = await new LouvreAdapter(cfg, profile, fake(route).http, { deny: denyWithoutNoAwe }).fetchArtwork("cl010000003");
      expect(a.rightsStatus).toBe("blocked");
    });
  });
});

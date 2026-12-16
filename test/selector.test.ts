import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadProfile } from "../src/config.js";
import { claimRow, Ledger, type LedgerRow } from "../src/ledger.js";
import { cappedClasses, cappedRegions, cultureRepeats, exhaustedTiers, keepProbability, rowWeight, selectArtwork, summariseAttempts, weightedPick } from "../src/selector.js";
import type { Artwork, IndexRow, ObjectClass, RegionGroup } from "../src/types.js";

const profile = loadProfile();
const egyptCap = profile.region_share_caps.egypt!;

function rng(seed: number) {
  return () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

const WEIGHT: Record<string, number> = { mask: 100, sculpture: 90, other: 10 };

function row(i: number, source: string, cls: ObjectClass, region: RegionGroup = "sub-saharan", culture: string | null = null): IndexRow {
  return { key: `${source}:${i}`, source, sourceObjectId: String(i), objectClass: cls, regionGroup: region, culture, score: WEIGHT[cls] ?? 10 };
}

function art(r: IndexRow, over: Partial<Artwork> = {}): Artwork {
  return {
    key: r.key, source: r.source, sourceObjectId: r.sourceObjectId, accessionNumber: `ACC-${r.key}`, title: `Title ${r.key}`,
    objectType: "Mask", objectClass: r.objectClass, culture: r.culture, country: null, region: null, regionGroup: r.regionGroup,
    dateDisplay: null, medium: null, dimensions: null, department: null, creditLine: null, description: null, provenanceNote: null,
    onView: false, gallery: null, imageUrl: "https://example.org/i.jpg", imageLicense: "CC0", photographer: null,
    rightsStatus: "open", objectUrl: `https://example.org/${r.key}`, ...over,
  };
}

function posted(r: IndexRow, minute: number, over: Partial<LedgerRow> = {}): LedgerRow {
  const a = art(r);
  return {
    ...claimRow(a, r.objectClass, new Date(Date.UTC(2026, 0, 1, 0, minute))),
    status: "posted_all", postedAt: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(), ...over,
  };
}

describe("ledger", () => {
  it("blocks every status except failed, and tolerates re-appended rows", () => {
    const r = row(1, "met", "mask");
    const l = new Ledger(null, [posted(r, 1, { status: "claimed" })]);
    expect(l.blocks(r.key)).toBe(true);
    l.append(posted(r, 2, { status: "failed" }));
    expect(l.blocks(r.key)).toBe(false);
    l.append(posted(r, 3));
    expect(l.blocks(r.key)).toBe(true);
    expect(l.posts()).toHaveLength(1);
  });

  it("secondary guard: same accession, or same real title, at the same museum; not an SMB fallback title", () => {
    const l = new Ledger(null, [posted(row(1, "met", "mask"), 1)]);
    const other = art(row(2, "met", "mask"));
    expect(l.isDuplicate({ ...other, accessionNumber: "acc-met:1" })).toBe(true);
    expect(l.isDuplicate({ ...other, accessionNumber: null, title: "TITLE   met:1" })).toBe(true);      // same title, no accession to compare
    expect(l.isDuplicate({ ...other, title: "TITLE   met:1" })).toBe(false);                          // same title, different accession: a different object (owner 2026-12-15)
    expect(l.isDuplicate({ ...other, source: "cleveland", accessionNumber: "ACC-met:1", title: "x" })).toBe(false);

    // A posted record with no accession number cannot be told apart by one, so the title still blocks.
    const bare = new Ledger(null, [{ ...posted(row(5, "met", "mask"), 1), title: "Helmet Mask", accessionNumber: null }]);
    expect(bare.isDuplicate(art(row(6, "met", "mask"), { title: "Helmet Mask", accessionNumber: "2011.196" }))).toBe(true);

    const cle = new Ledger(null, [{ ...posted(row(7, "cleveland", "mask"), 1), title: "Helmet Mask", accessionNumber: "1972.336" }]);
    expect(cle.isDuplicate(art(row(8, "cleveland", "mask"), { title: "Helmet Mask", accessionNumber: "2011.196" }))).toBe(false);
    expect(cle.isDuplicate(art(row(9, "cleveland", "mask"), { title: "Helmet Mask", accessionNumber: "1972.336" }))).toBe(true);   // the accession guard still catches a re-ingest

    const smb = new Ledger(null, [{ ...posted(row(3, "smb", "mask"), 1), title: "Maske", accessionNumber: "III C 1" }]);
    const next = art(row(4, "smb", "mask"), { title: "Maske", objectType: "Maske", accessionNumber: "III C 2" });
    expect(smb.isDuplicate(next)).toBe(false);
  });

  it("round-trips through the file", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ledger-"));
    try {
      const f = path.join(dir, "state", "ledger.jsonl");
      const l = Ledger.load(f);
      l.append(posted(row(1, "met", "mask"), 1));
      l.append(posted(row(2, "met", "mask"), 2));
      expect(readFileSync(f, "utf8").trim().split("\n")).toHaveLength(2);
      expect(Ledger.load(f).posts().map((p) => p.key)).toEqual(["met:1", "met:2"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("selector pieces", () => {
  it("halves a source's weight for each of its posts in the last 6", () => {
    const r = row(1, "smb", "mask");
    const recent = [posted(row(2, "smb", "mask"), 1), posted(row(3, "smb", "mask"), 2), posted(row(4, "met", "mask"), 3)];
    expect(rowWeight(r, [], { smb: 2 })).toBe(200);
    expect(rowWeight(r, recent, { smb: 2 })).toBe(50);
  });

  it("caps a region at its share of the last 24", () => {
    const ten = Array.from({ length: 10 }, (_, i) => posted(row(i, "met", "mask", "egypt"), i));
    expect(cappedRegions(ten, { egypt: 0.4 }).has("egypt")).toBe(true);
    expect(cappedRegions(ten.slice(1), { egypt: 0.4 }).has("egypt")).toBe(false);
  });

  it("caps a class at its share of the last 24 and leaves other classes alone (owner 2026-11-29)", () => {
    const pots = Array.from({ length: 4 }, (_, i) => posted(row(i, "met", "pottery"), i));
    expect(cappedClasses(pots, { pottery: 0.15 }).has("pottery")).toBe(true);        // 4 of 24 is the limit (0.15 x 24 = 3.6)
    expect(cappedClasses(pots.slice(1), { pottery: 0.15 }).has("pottery")).toBe(false);
    expect(cappedClasses(pots, { mask: 0.15 }).size).toBe(0);
    expect(cappedClasses(pots, undefined).size).toBe(0);
  });

  it("draws Akan, Asante and Hausa rows at the heritage factor, and Islamic North African rows at their own (owner 2026-12-15)", () => {
    const t = profile.taste!;
    const f = t.heritage_boost!.factor;
    const plain = rowWeight(row(1, "met", "sculpture", "sub-saharan", "Yoruba"), [], {}, t);
    for (const c of ["Akan peoples", "Asante", "Asante-Akan peoples", "Ghana, Asante goldsmith", "Hausa"]) {
      expect(rowWeight(row(2, "aic", "sculpture", "sub-saharan", c), [], {}, t)).toBe(plain * f);
    }
    const ib = t.islamic_boost!;
    const other = (region: "north-africa" | "sub-saharan" | "egypt", culture: string | null) => rowWeight(row(3, "met", "sculpture", region, culture), [], {}, t);
    expect(other("north-africa", null)).toBe(plain * ib.factor);                          // the Met's North African rows have no culture
    expect(other("sub-saharan", "Islamic (culture or style)")).toBe(plain * ib.factor);   // AIC
    expect(other("egypt", "Islamic (culture or style)")).toBe(plain * ib.factor);         // Egypt's Islamic pieces are boosted too (owner 2026-12-15: "etc")
    expect(other("egypt", "Egypt, Mamluk sultanate (1250–1517)")).toBe(plain * ib.factor);
    expect(other("egypt", "Egypt, Fatimid period, Caliphate of al-Mustansir")).toBe(plain * ib.factor);
    expect(other("egypt", "Late period (egyptian)")).toBe(plain);                          // pharaonic Egypt is not
    expect(other("north-africa", "Morocco, Fes")).toBe(plain * f);                       // heritage wins, no stacking
    expect(other("sub-saharan", "Yoruba")).toBe(plain);
    for (const c of ["Mauritania", "Somalia, Mogadishu", "Somali"]) expect(other("sub-saharan", c)).toBe(plain * ib.factor);
    for (const c of ["Swahili", "Tanzania, Zanzibar", "Kenya, Mombasa", "Lamu", "Comoros", "Comorian", "Mozambique, Makonde peoples", "Zimbabwe or Mozambique, Shona-style maker"]) expect(other("sub-saharan", c)).toBe(plain * f);   // owner 2026-12-15: the Swahili Coast
    expect(other("sub-saharan", "Kenya, Masaai style")).toBe(plain);
    const kind = (region: "sub-saharan" | "unspecified-africa", culture: string | null) => rowWeight({ ...row(4, "met", "sculpture", region, culture), kind: "islamic" }, [], {}, t);
    expect(kind("sub-saharan", null)).toBe(plain * ib.factor);              // a Qur'an board with no culture on the record
    expect(kind("unspecified-africa", null)).toBe(plain * ib.factor);
    expect(kind("sub-saharan", "Mali")).toBe(plain * f);                    // still no stacking
  });

  it("draws jewellery and sceptre rows 3 times as often, and Baule rows at the heritage factor (owner 2026-12-15)", () => {
    const t = profile.taste!;
    const plain = row(1, "met", "other-carved-cast", "sub-saharan", "Yoruba");
    expect(t.kind_boost).toEqual({ jewelry: 3, scepter: 3, relief: 3 });
    expect(rowWeight({ ...plain, kind: "jewelry" }, [], {}, t)).toBe(rowWeight(plain, [], {}, t) * 3);
    expect(rowWeight({ ...plain, kind: "scepter" }, [], {}, t)).toBe(rowWeight(plain, [], {}, t) * 3);
    expect(rowWeight({ ...plain, kind: "jewelry" }, [], {}, undefined)).toBe(rowWeight(plain, [], {}, undefined));   // no taste, no boost
    expect(rowWeight(row(2, "mia", "sculpture", "sub-saharan", "Baule peoples"), [], {}, t)).toBe(rowWeight(row(3, "mia", "sculpture", "sub-saharan", "Yoruba"), [], {}, t) * t.heritage_boost!.factor);
  });

  it("draws a named New Kingdom row 5 times as often (owner 2026-12-15)", () => {
    const t = profile.taste!;
    const plain = row(1, "louvre", "sculpture", "egypt", null);
    expect(t.named_boost).toBe(5);
    expect(rowWeight({ ...plain, named: true }, [], {}, t)).toBe(rowWeight(plain, [], {}, t) * 5);
    expect(rowWeight({ ...plain, named: true }, [], {}, undefined)).toBe(rowWeight(plain, [], {}, undefined));   // no taste, no boost
    const jewel = { ...plain, kind: "jewelry" as const };
    expect(rowWeight({ ...jewel, named: true }, [], {}, t)).toBe(rowWeight(jewel, [], {}, t) * 5);   // stacks with the kind boost
  });

  it("draws a heritage-boost row far more often, and a Benin row at its own factor (owner 2026-11-29)", () => {
    const t = profile.taste!;
    const plain = row(1, "met", "sculpture", "sub-saharan", "Yoruba");
    expect(rowWeight(row(2, "met", "sculpture", "sub-saharan", "Kushite, Napatan"), [], {}, t)).toBe(rowWeight(plain, [], {}, t) * t.heritage_boost!.factor);
    expect(rowWeight(row(3, "smb", "sculpture", "sub-saharan", "Nubien"), [], {}, t)).toBe(rowWeight(plain, [], {}, t) * t.heritage_boost!.factor);
    expect(rowWeight(row(4, "mia", "sculpture", "sub-saharan", "Mali"), [], {}, t)).toBe(rowWeight(plain, [], {}, t) * t.heritage_boost!.factor);
    expect(rowWeight(row(5, "mia", "sculpture", "sub-saharan", "Malinke"), [], {}, t)).toBe(rowWeight(plain, [], {}, t));   // whole words only ("Somali" is boosted since 2026-12-15, as Islamic)
    expect(rowWeight(row(6, "met", "sculpture", "egypt", "Late period (egyptian)"), [], {}, t)).toBe(rowWeight(plain, [], {}, t));
  });

  it("flags a culture only when both of the last 2 posts share it", () => {
    const a = posted(row(1, "met", "mask", "sub-saharan", "Yoruba"), 1);
    const b = posted(row(2, "met", "mask", "sub-saharan", "yoruba"), 2);
    const c = posted(row(3, "met", "mask", "sub-saharan", "Bwa"), 3);
    expect(cultureRepeats("Yoruba", [a, b])).toBe(true);
    expect(cultureRepeats("Yoruba", [a, c])).toBe(false);
    expect(cultureRepeats(null, [a, b])).toBe(false);
  });

  it("weightedPick follows the weights and returns null on nothing to pick", () => {
    const r = rng(1);
    const hits = { a: 0, b: 0 };
    for (let i = 0; i < 4000; i++) hits[weightedPick(["a", "b"] as const, (x) => (x === "a" ? 3 : 1), r)!]++;
    expect(hits.a / 4000).toBeGreaterThan(0.7);
    expect(hits.a / 4000).toBeLessThan(0.8);
    expect(weightedPick([], () => 1, r)).toBeNull();
  });

  it("reports a postable tier that has index rows but none left", () => {
    const rows = [row(1, "met", "mask"), row(2, "met", "sculpture")];
    const l = new Ledger(null, [posted(rows[0]!, 1)]);
    expect(exhaustedTiers(rows, l, profile)).toEqual(["mask"]);
  });
});

describe("selectArtwork", () => {
  const rows = [row(1, "met", "mask"), row(2, "met", "sculpture"), row(3, "smb", "mask")];
  const base = { profile, sourceWeights: { met: 1, smb: 2 } };

  it("re-picks after a failed fetch, a duplicate, a missing image and a denylist hit", async () => {
    const pool = Array.from({ length: 6 }, (_, i) => row(i + 10, "met", "mask"));
    const plan: Record<string, (r: IndexRow) => Artwork> = {
      "met:10": () => { throw new Error("HTTP 500"); },
      "met:11": (r) => art(r, { imageUrl: null }),
      "met:12": (r) => art(r, { rightsStatus: "blocked" }),
      "met:13": (r) => art(r, { title: "denied thing" }),
    };
    const sel = await selectArtwork({
      ...base, rows: pool, ledger: new Ledger(null), rng: rng(3),
      fetch: async (r) => (plan[r.key] ? plan[r.key]!(r) : art(r)),
      deny: (a) => (a.title === "denied thing" ? "test" : null),
      maxAttempts: 10,
    });
    expect(sel.ok).toBe(true);
    if (sel.ok) {
      const bad = new Set(["met:10", "met:11", "met:12", "met:13"]);
      expect(bad.has(sel.row.key)).toBe(false);
      for (const a of sel.attempts.slice(0, -1)) expect(a.outcome).not.toBe("picked");
    }
  });

  it("re-picks when the image cannot be fetched, and hands back what prepare produced", async () => {
    const pool = [row(1, "mia", "mask"), row(2, "mia", "mask"), row(3, "mia", "mask")];
    const sel = await selectArtwork<string>({
      ...base, rows: pool, ledger: new Ledger(null), rng: rng(9), fetch: async (r) => art(r),
      prepare: async (a) => {
        if (a.key !== "mia:2") throw new Error("HTTP 403 AccessDenied");
        return `bytes-of-${a.key}`;
      },
    });
    expect(sel.ok && sel.prepared).toBe("bytes-of-mia:2");
    expect(sel.attempts.filter((a) => a.outcome === "image-failed").length).toBe(sel.attempts.length - 1);
  });

  it("gives up after 5 attempts and says so", async () => {
    const pool = Array.from({ length: 9 }, (_, i) => row(i, `s${i}`, "mask"));
    const sel = await selectArtwork({ ...base, rows: pool, ledger: new Ledger(null), fetch: async () => { throw new Error("down"); } });
    expect(sel).toMatchObject({ ok: false, reason: "ATTEMPTS_EXHAUSTED" });
    expect(sel.attempts).toHaveLength(5);
  });

  it("stops drawing from a source that fails twice in a run (2026-12-16: SMB was down and ate four of five attempts)", async () => {
    const smb = Array.from({ length: 30 }, (_, i) => row(i, "smb", "mask"));
    const met = Array.from({ length: 3 }, (_, i) => row(100 + i, "met", "mask"));
    for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
      const sel = await selectArtwork({
        ...base, rows: [...smb, ...met], ledger: new Ledger(null), rng: rng(seed),
        fetch: async (r) => { if (r.source === "smb") throw new Error("HTTP 404"); return art(r); },
      });
      expect(sel.ok).toBe(true);
      expect(sel.attempts.filter((a) => a.key.startsWith("smb:"))).toHaveLength(Math.min(2, sel.attempts.length - 1));
    }
  });

  it("reports POOL_EMPTY when every row is posted, and when only a capped region is left", async () => {
    const l = new Ledger(null, rows.map((r, i) => posted(r, i)));
    expect(await selectArtwork({ ...base, rows, ledger: l, fetch: async (r) => art(r) })).toMatchObject({ ok: false, reason: "POOL_EMPTY" });

    const atCap = Math.ceil(24 * egyptCap);
    const egypt = Array.from({ length: atCap + 1 }, (_, i) => row(100 + i, "met", "mask", "egypt"));
    const l2 = new Ledger(null, egypt.slice(0, atCap).map((r, i) => posted(r, i)));
    const sel = await selectArtwork({ ...base, rows: [egypt[atCap]!], ledger: l2, fetch: async (r) => art(r) });
    expect(sel).toMatchObject({ ok: false, reason: "POOL_EMPTY" });
  });

  it("applies the culture rule after fetch, because SMB index rows have no culture", async () => {
    const smb = [row(1, "smb", "mask"), row(2, "smb", "mask"), row(3, "smb", "mask")];
    const prior = [posted(row(90, "met", "mask", "sub-saharan", "Eket"), 1), posted(row(91, "met", "mask", "sub-saharan", "Eket"), 2)];
    const sel = await selectArtwork({
      ...base, rows: smb, ledger: new Ledger(null, prior), rng: rng(5),
      fetch: async (r) => art(r, { culture: r.key === "smb:3" ? "Bwa" : "Eket" }),
    });
    expect(sel.ok && sel.row.key).toBe("smb:3");
    expect(sel.attempts.filter((a) => a.outcome === "culture-repeat").length).toBe(sel.attempts.length - 1);
  });
});

describe("selector simulation: 1,000 runs on a toy index", () => {
  it("never repeats, draws masks earlier than the rest, honours the Egypt cap and fairness", async () => {
    const toy: IndexRow[] = [];
    let n = 0;
    for (const source of ["a", "b", "c"]) {
      for (let i = 0; i < 80; i++) toy.push(row(n++, source, "mask", i % 3 === 0 ? "egypt" : "sub-saharan"));
      for (let i = 0; i < 160; i++) toy.push(row(n++, source, "sculpture", i % 3 === 0 ? "egypt" : "sub-saharan"));
      for (let i = 0; i < 160; i++) toy.push(row(n++, source, "other", i % 3 === 0 ? "egypt" : "sub-saharan"));
    }
    const ledger = new Ledger(null);
    const r = rng(2026);
    const order: ObjectClass[] = [];
    const sources: string[] = [];
    const seen = new Set<string>();
    const regions: RegionGroup[] = [];

    for (let i = 0; i < 1000; i++) {
      const sel = await selectArtwork({ rows: toy, ledger, profile, sourceWeights: { a: 1, b: 1, c: 3 }, rng: r, fetch: async (x) => art(x) });
      if (!sel.ok) throw new Error(`run ${i}: ${sel.reason}`);
      expect(seen.has(sel.artwork.key)).toBe(false);
      seen.add(sel.artwork.key);
      order.push(sel.row.objectClass);
      sources.push(sel.row.source);
      regions.push(sel.row.regionGroup);
      ledger.append(posted(sel.row, i));
    }

    const meanPos = (c: ObjectClass) => {
      const idx = order.flatMap((x, i) => (x === c ? [i] : []));
      return idx.reduce((s, x) => s + x, 0) / idx.length;
    };
    expect(meanPos("mask")).toBeLessThan(meanPos("sculpture"));
    expect(meanPos("sculpture")).toBeLessThan(meanPos("other"));

    for (let i = 0; i + 24 <= regions.length; i++) {
      expect(regions.slice(i, i + 24).filter((g) => g === "egypt").length).toBeLessThanOrEqual(Math.ceil(24 * egyptCap));
    }
    // Fairness is a soft halving, not a hard cap: the triple-weight source leads, but by less than its raw 3/5 share.
    const share = sources.filter((x) => x === "c").length / sources.length;
    expect(share).toBeGreaterThan(1 / 3);
    expect(share).toBeLessThan(0.6);
  }, 60_000);
});

describe("mask quota", () => {
  const profile24 = { ...profile, force_mask_after_hours: 23 };
  const sculptures = Array.from({ length: 40 }, (_, i) => row(i, "met", "sculpture"));
  const mask = row(900, "smb", "mask");
  const now = new Date(Date.UTC(2026, 0, 2, 0, 0));
  const hoursAgo = (h: number): LedgerRow => ({
    ...posted(row(500, "met", "mask"), 0), postedAt: new Date(now.getTime() - h * 3_600_000).toISOString(),
  });
  const run = (ledger: Ledger, rows: IndexRow[]) =>
    selectArtwork({ profile: profile24, sourceWeights: { met: 1, smb: 0.01 }, rows, ledger, now, rng: rng(5), fetch: async (r) => art(r) });

  it("draws a mask, however rare, when none was published in the last 23 hours", async () => {
    for (const l of [new Ledger(null), new Ledger(null, [hoursAgo(24)])]) {
      const sel = await run(l, [...sculptures, mask]);
      expect(sel.ok && sel.row.key).toBe("smb:900");
      expect(sel.ok && sel.maskDue).toBe(true);
    }
  });

  it("draws normally once a mask went out within 23 hours", async () => {
    const sel = await run(new Ledger(null, [hoursAgo(22)]), [...sculptures, mask]);
    expect(sel.ok && sel.maskDue).toBe(false);
  });

  it("falls back to the normal pool when no postable mask is left", async () => {
    const sel = await run(new Ledger(null), sculptures);
    expect(sel.ok && sel.row.objectClass).toBe("sculpture");
  });

  it("is off when force_mask_after_hours is unset", async () => {
    const sel = await selectArtwork({ profile: { ...profile, force_mask_after_hours: undefined }, sourceWeights: { met: 1, smb: 0.01 }, rows: [...sculptures, mask], ledger: new Ledger(null), now, rng: rng(5), fetch: async (r) => art(r) });
    expect(sel.ok && sel.maskDue).toBe(false);
  });
});

describe("taste (owner 2026-11-05: whole, refined objects over small Egyptian pieces)", () => {
  const taste = profile.taste!;
  const eg = (title: string, over: Partial<Artwork> = {}) => art(row(1, "met", "sculpture", "egypt"), { title, objectType: title, ...over });

  it("boosts pottery and Edo/Benin rows at pick time, and nothing else", () => {
    const w = (r: IndexRow) => rowWeight(r, [], {}, taste);
    expect(w(row(1, "met", "sculpture"))).toBe(90);
    expect(w({ ...row(2, "met", "other"), objectClass: "pottery", score: 60 })).toBe(60 * taste.pottery_boost!.plain);   // plain pottery is not boosted (owner 2026-12-15)
    expect(w({ ...row(2, "met", "other"), objectClass: "pottery", score: 60, decorated: true })).toBe(60 * taste.pottery_boost!.decorated);   // 105: decorated pottery sits just above sculpture
    expect(w(row(3, "met", "sculpture", "sub-saharan", "Edo peoples"))).toBe(90 * 12);
    expect(w(row(4, "cleveland", "sculpture", "sub-saharan", "Nigeria, Benin Kingdom, Ẹdo peoples"))).toBe(90 * 12);
    expect(w(row(5, "mia", "sculpture", "sub-saharan", "Bedouin"))).toBe(90);
    expect(w(row(6, "met", "other"))).toBe(5);   // the catch-all class is halved
  });

  it("weighs the medium an index row carries: worked materials twice, organic catch-all objects a quarter, unknown neutral", () => {
    const w = (cls: ObjectClass, medium?: string) => rowWeight({ ...row(1, "smb", cls), ...(medium ? { medium } : {}) }, [], {}, taste);
    expect(w("sculpture", "Brass, iron")).toBe(90 * 2);
    expect(w("sculpture", "Messing; Leder")).toBe(90 * 2);        // SMB rows carry the German terms they matched
    expect(w("mask", "Ivory, metal")).toBe(100 * 2);
    expect(w("sculpture", "Wood")).toBe(90);
    expect(w("sculpture")).toBe(90);
    expect(w("other", "Wood; leather; fur; raffia")).toBe(10 * 0.5 * 0.25);
    expect(w("other", "Leder; Fell")).toBe(10 * 0.5 * 0.25);
    for (const m of ["Holz, Raphia", "Palmfaser", "Kürbisschale", "Kürbis", "Papyrus (Material); beidseitig, beschriftet (Technik)", "Pergament, Papier"]) expect(w("other", m), m).toBe(10 * 0.5 * 0.25);
    expect(w("sculpture", "Wood; leather")).toBe(90);              // organic only counts down the catch-all class
    expect(w("other", "Stein; Leder")).toBe(10 * 0.5 * 2);         // a worked material wins over an organic one
  });

  it("keeps a catch-all object of fur, leather or raffia 1 time in 5, plain wood or iron 1 in 2, refined materials always", () => {
    const o = (medium: string, over: Partial<Artwork> = {}) => art(row(1, "smb", "other", "sub-saharan"), { title: "Bellows", objectType: "Bellows", medium, ...over });
    expect(keepProbability(o("Wood; leather; fur; raffia"), taste)).toBe(0.2);
    expect(keepProbability(o("Holz; Leder; Fell; Raffia"), taste)).toBe(0.2);
    expect(keepProbability(o("Wood; iron"), taste)).toBe(0.5);        // no refined material named
    expect(keepProbability(o("Ivory, metal"), taste)).toBe(1);
    expect(keepProbability(o("Brass, iron"), taste)).toBe(1);
    expect(keepProbability(o("Quarzit; Stein"), taste)).toBe(1);
    expect(keepProbability(o(null as never), taste)).toBe(1);          // no recorded medium: left alone
    expect(keepProbability(o("Wood; leather", { objectClass: "mask" }), taste)).toBe(1);
    expect(keepProbability(o("Wood; leather", { objectClass: "other-carved-cast" }), taste)).toBe(1);
    expect(keepProbability(o("Brass; leather", { culture: "Edo" }), taste)).toBe(1);
  });

  it("keeps a plaster cast 1 time in 10, even of a Benin mask, and leaves a bronze cast alone (owner 2026-12-15)", () => {
    const m = (title: string, over: Partial<Artwork> = {}) => art(row(1, "smb", "mask", "sub-saharan"), { title, objectType: title, ...over });
    expect(keepProbability(m("Gipsabguss einer Maske", { culture: "thematischer Ortsbezug: Benin" }), taste)).toBe(0.1);
    expect(keepProbability(m("Abguss eines Kopfes"), taste)).toBe(0.1);
    expect(keepProbability(m("Plaster cast of a mask"), taste)).toBe(0.1);
    expect(keepProbability(m("Maske", { culture: "Edo" }), taste)).toBe(1);
    expect(keepProbability(m("Bronze cast of a leopard", { objectClass: "other-carved-cast" }), taste)).toBe(1);
  });

  it("spares an Egyptian moulage of a temple relief from the cast rule, but not a cast of a mask (owner 2026-12-15)", () => {
    const e = (title: string, over: Partial<Artwork> = {}) => art(row(1, "louvre", "sculpture", "egypt"), { title, objectType: title, dateDisplay: "Nouvel Empire", ...over });
    expect(keepProbability(e("Moulage d'un relief du temple d'Hatchepsout à Deir el-Bahari"), taste)).toBe(1);
    expect(keepProbability(e("moulage ; relief mural"), taste)).toBe(1);
    expect(keepProbability(e("Moulage d'un masque"), taste)).toBe(0.1);
    expect(keepProbability(art(row(2, "smb", "sculpture", "sub-saharan"), { title: "Gipsabguss eines Reliefs", objectType: "Gipsabguss" }), taste)).toBe(0.1);   // not Egypt: still a copy
  });

  it("does not thin Egyptian jewellery of any period, but still thins beads and amulets (owner 2026-12-15)", () => {
    const e = (title: string, dateDisplay: string) => art(row(1, "met", "other-carved-cast", "egypt"), { title, objectType: title, dateDisplay });
    expect(keepProbability(e("Crescent-shaped earrings with balls and granulation", "2nd century CE"), taste)).toBe(1);   // met:547943, a benchmark post
    expect(keepProbability(e("Pectoral and necklace", "Late Period, 664-332 BCE"), taste)).toBe(1);
    expect(keepProbability(e("Hairpin", "Ptolemaic Period"), taste)).toBe(1);
    expect(keepProbability(e("Necklace of beads", "Late Period"), taste)).toBe(0.25);
    expect(keepProbability(e("Amulet", "New Kingdom"), taste)).toBe(0.25);
    expect(keepProbability(e("Jar", "Late Period"), taste)).toBe(0.3);   // other objects of another period: still 3 in 5 times 1 in 2
  });

  it("boosts decorated whole pottery and leaves plain pottery alone (owner 2026-12-15)", () => {
    const w = (r: IndexRow) => rowWeight(r, [], {}, taste);
    const pot = { ...row(1, "louvre", "other"), objectClass: "pottery" as const, score: 60 };
    expect(taste.pottery_boost).toEqual({ decorated: 1.75, plain: 1 });
    expect(w(pot)).toBe(60);
    expect(w({ ...pot, decorated: true })).toBe(105);
    expect(w({ ...pot, medium: "Pottery, paint" })).toBe(105);          // a row indexed before the flag: the medium says painted
    expect(w({ ...pot, medium: "Terracotta, slip, incised" })).toBe(105);
    expect(w({ ...pot, medium: "Terracotta" })).toBe(60);
    expect(w({ ...pot, medium: "Terracotta, plain" })).toBe(60);
    expect(w({ ...row(2, "met", "other"), score: 60, medium: "Wood, paint" })).toBe(w({ ...row(2, "met", "other"), score: 60 }) * 1);   // not pottery: the flag is for pots only
  });

  it("keeps Egyptian pieces in ivory, gold or inlay (the Met's whip handle and gazelle), but not their trinket kinds (owner 2026-12-15)", () => {
    const e = (title: string, objectType: string, medium: string, dateDisplay = "ca. 1386–1347 BCE") => art(row(1, "met", "other", "egypt"), { title, objectType, medium, dateDisplay });
    expect(keepProbability(e("Whip Handle in the Shape of a Horse", "Whip handle, horse", "Ivory, garnet, paint"), taste)).toBe(1);   // met:544853
    expect(keepProbability(e("Gazelle", "Figurine, Gazelle", "Ivory (elephant), wood, blue-pigment inlay"), taste)).toBe(1);   // met:544068
    expect(keepProbability(e("Gazelle", "Figurine, Gazelle", "Ivory (elephant), wood, blue-pigment inlay", "Late Period"), taste)).toBe(1);   // not thinned for its period either
    expect(keepProbability(e("Gazelle", "Figurine, Gazelle", "Faience"), taste)).toBe(0.1);   // a common material: the figurine rule stands
    expect(keepProbability(e("Shabti of Seti I", "Shabti", "Gold"), taste)).toBe(0.1);
    expect(keepProbability(e("Amulet of the goddess Isis", "Amulet", "Gold"), taste)).toBe(0.25);
    expect(keepProbability(e("Fragment of an ivory inlay", "Inlay", "Ivory"), taste)).toBe(0.25);
    expect(keepProbability(e("Seal impression", "Sealing", "Silver"), taste)).toBe(0.25);
  });

  it("counts glass for Egyptian vessels and sculpture, not for beads and inlays (the Met's glass pomegranate bottle, owner 2026-12-15)", () => {
    const t = profile.taste!;
    const off = { ...t, precious_egypt: undefined };
    const bottle = { ...row(1, "met", "pottery", "egypt"), medium: "Glass" };
    expect(rowWeight(bottle, [], {}, t)).toBe(rowWeight(bottle, [], {}, off) * 3);
    const bead = { ...bottle, objectClass: "other-carved-cast" as const };
    expect(rowWeight(bead, [], {}, t)).toBe(rowWeight(bead, [], {}, off));
    const e = (title: string, cls: ObjectClass, medium = "Glass") => art(row(1, "met", cls, "egypt"), { title, objectType: title, medium, dateDisplay: "Late Period" });
    expect(keepProbability(e("Bottle in the Shape of a Pomegranate", "pottery"), taste)).toBe(1);
    expect(keepProbability(e("Fish-shaped bottle", "sculpture"), taste)).toBe(1);   // a sculpture, not thinned for its period
    expect(keepProbability(e("Bead", "other-carved-cast"), taste)).toBe(0.125);   // 1 in 4 for a bead, halved again for a Late Period date
  });

  it("draws Egyptian rows in ivory, gold, garnet or inlay 3 times as often, and only Egyptian ones (owner 2026-12-15)", () => {
    const t = profile.taste!;
    const off = { ...t, precious_egypt: undefined };
    expect(t.precious_egypt!.boost).toBe(3);
    const eg = { ...row(1, "met", "other", "egypt"), medium: "Ivory, garnet, paint" };
    expect(rowWeight(eg, [], {}, t)).toBe(rowWeight(eg, [], {}, off) * 3);
    const wood = { ...eg, medium: "Wood, paint" };
    expect(rowWeight(wood, [], {}, t)).toBe(rowWeight(wood, [], {}, off));
    const other = { ...eg, regionGroup: "sub-saharan" as const };
    expect(rowWeight(other, [], {}, t)).toBe(rowWeight(other, [], {}, off));
  });

  it("draws jewellery with gold or another precious material twice as often again, and only jewellery (owner 2026-12-15)", () => {
    const t = profile.taste!;
    const off = { ...t, precious_jewelry_boost: undefined };
    const j = { ...row(1, "mia", "other-carved-cast", "sub-saharan", "Baule"), kind: "jewelry" as const };
    expect(t.precious_jewelry_boost!.factor).toBe(2);
    for (const medium of ["Gold", "Silver, coral, glass", "Gilt bronze", "Carnelian, lapis lazuli"]) expect(rowWeight({ ...j, medium }, [], {}, t), medium).toBe(rowWeight({ ...j, medium }, [], {}, off) * 2);
    expect(rowWeight({ ...j, medium: "Wood, cowrie shells" }, [], {}, t)).toBe(rowWeight({ ...j, medium: "Wood, cowrie shells" }, [], {}, off));
    const knife = { ...j, kind: undefined, medium: "Gold" };
    expect(rowWeight(knife, [], {}, t)).toBe(rowWeight(knife, [], {}, off));
  });

  it("draws Saharan and Maghreb metalwork 3 times as often, only for that medium and region (owner 2026-12-15)", () => {
    const t = profile.taste!;
    const f = t.sahara_metal_boost!.factor;
    const base = row(1, "mia", "other-carved-cast", "sub-saharan", "Tuareg");
    expect(f).toBe(3);
    expect(rowWeight({ ...base, medium: "Iron, brass, copper, silver" }, [], {}, t)).toBe(rowWeight({ ...base, medium: "Iron, brass, copper, silver" }, [], {}, { ...t, sahara_metal_boost: undefined }) * f);
    expect(rowWeight({ ...base, medium: "Wood" }, [], {}, t)).toBe(rowWeight({ ...base, medium: "Wood" }, [], {}, { ...t, sahara_metal_boost: undefined }));
    const yoruba = { ...base, culture: "Yoruba", medium: "Brass" };
    expect(rowWeight(yoruba, [], {}, t)).toBe(rowWeight(yoruba, [], {}, { ...t, sahara_metal_boost: undefined }));
    const maghreb = { ...base, culture: null, regionGroup: "north-africa" as const, medium: "Silver, coral" };
    expect(rowWeight(maghreb, [], {}, t)).toBe(rowWeight(maghreb, [], {}, { ...t, sahara_metal_boost: undefined }) * f);
  });

  it("keeps small Egyptian pieces and fragments 1 time in 4, and whole heads, statues and coffins always", () => {
    expect(keepProbability(eg("amulette oudjat"), taste)).toBe(0.25);
    expect(keepProbability(eg("serviteur funéraire momiforme"), taste)).toBe(0.1);   // shabtis and figurines: 1 in 10 (owner 2026-11-06)
    expect(keepProbability(eg("perle"), taste)).toBe(0.25);
    expect(keepProbability(eg("ostracon"), taste)).toBe(0.25);
    expect(keepProbability(eg("bouchon de jarre ; empreinte de sceau"), taste)).toBe(0.25);
    expect(keepProbability(eg("Relief Fragment from the Tomb of Neferu or Khety"), taste)).toBe(0.25);
    expect(keepProbability(eg("Kopf des Chaemwese, Sohn Ramses` II."), taste)).toBe(1);
    expect(keepProbability(eg("Coffin of Wah"), taste)).toBe(1);
    expect(keepProbability(eg("statue de triade"), taste)).toBe(1);
    expect(keepProbability(eg("Statuette des Hor-chebt"), taste)).toBe(0.6);
  });

  it("favours the New Kingdom: a dated Egyptian record from another period is kept half as often (owner 2026-11-22)", () => {
    const d = (title: string, dateDisplay: string | null, over: Partial<Artwork> = {}) => eg(title, { dateDisplay, ...over });
    for (const nk of ["New Kingdom, Dynasty 18", "Nouvel Empire", "Neues Reich, 19. Dynastie", "XIXe dynastie", "Dynasty 20", "ca. 1390–1353 B.C.", "um 1300 v. Chr.", "Amarna Period", "Ramesside"]) {
      expect(keepProbability(d("Statuette des Hor-chebt", nk), taste), nk).toBe(0.6);
    }
    for (const other of ["Late Period, Dynasty 26", "Ptolemaic Period, 332–30 B.C.", "Moyen Empire", "Third Intermediate Period, Dynasty 22, about 924–889 BCE", "ca. 1850–1700 B.C.", "Dynasty 21", "Old Kingdom, Dynasty 5", "Dynastie 25"]) {
      expect(keepProbability(d("Statuette des Hor-chebt", other), taste), other).toBe(0.3);
    }
    expect(keepProbability(d("Statuette des Hor-chebt", null), taste)).toBe(0.6);                    // undated: left alone
    expect(keepProbability(d("Coffin of Wah", "Middle Kingdom"), taste)).toBe(0.5);                  // heads and coffins are still kept less when not New Kingdom
    expect(keepProbability(d("Coffin of Wah", "Dynasty 18"), taste)).toBe(1);
    expect(keepProbability(d("Funerary Mask", "Ptolemaic Period", { objectClass: "mask" }), taste)).toBe(1);
    expect(keepProbability(d("Female figurine", "Late Period", { regionGroup: "sub-saharan" }), taste)).toBe(1);
  });

  it("spares a Nubian or other heritage-boost record the Egypt-only period and subject rules (owner 2026-11-29)", () => {
    const k = (over: Partial<Artwork>) => eg("Statuette", { dateDisplay: "Late Period", ...over });
    expect(keepProbability(k({}), taste)).toBe(0.3);                                                        // plain Egyptian, other period: 0.6 x 0.5
    expect(keepProbability(k({ culture: "Kushite, Napatan" }), taste)).toBe(1);                              // no period or subject thinning
    expect(keepProbability(k({ culture: "Egypt, Mamluk sultanate (1250–1517)" }), taste)).toBe(1);          // Islamic Egypt: no period or subject thinning either
    expect(keepProbability(k({ culture: "Nubian (Kerma)", title: "Female figurine", objectType: "Female figurine" }), taste)).toBe(0.1);   // the shabti/figurine rule still applies
    expect(keepProbability(eg("Female figurine", { culture: "Nubian" }), taste)).toBe(0.1);
  });

  it("keeps Egyptian shabtis and figurines 1 time in 10, but only in Egypt, and never an Edo/Benin one (owner 2026-11-06)", () => {
    expect(keepProbability(eg("Shabti of Siptah"), taste)).toBe(0.1);
    expect(keepProbability(eg("Ushabti of Seti I"), taste)).toBe(0.1);
    expect(keepProbability(eg("figurine d'Osiris"), taste)).toBe(0.02);   // Osiris figurines: 1 in 50 (owner 2026-12-10)
    expect(keepProbability(eg("figurine d'Osiris à l'obélisque"), taste)).toBe(0.02);
    expect(keepProbability(eg("figurine de chat"), taste)).toBe(0.1);     // other figurines stay at 1 in 10
    expect(keepProbability(eg("statue de Ptah-Sokar-Osiris"), taste)).toBe(1);   // Osiris statues are not thinned
    expect(keepProbability(eg("Female figurine", { regionGroup: "sub-saharan" }), taste)).toBe(1);
    expect(keepProbability(eg("Figurine", { regionGroup: "sub-saharan", culture: "Edo peoples" }), taste)).toBe(1);
    expect(keepProbability(eg("amulette oudjat"), taste)).toBe(0.25);   // other small pieces keep the 1-in-4 rate
  });

  it("never down-weights Edo/Benin works, even a fragment (met:310747, a leopard head fragment)", () => {
    expect(keepProbability(eg("Fragment of a leopard head", { regionGroup: "sub-saharan", culture: "Edo peoples" }), taste)).toBe(1);
    expect(keepProbability(eg("Fragment of a leopard head", { regionGroup: "sub-saharan", culture: "Bedouin" }), taste)).toBe(0.25);
  });

  it("leaves pottery, masks and non-Egyptian figures alone, but still down-weights fragments anywhere", () => {
    expect(keepProbability(eg("Red polish ware jar", { objectClass: "pottery" }), taste)).toBe(1);
    expect(keepProbability(eg("Funerary Mask", { objectClass: "mask" }), taste)).toBe(1);
    expect(keepProbability(eg("Female figurine", { regionGroup: "sub-saharan" }), taste)).toBe(1);
    expect(keepProbability(eg("Power figure (nkisi)", { regionGroup: "sub-saharan" }), taste)).toBe(1);
    expect(keepProbability(eg("Fragment (Gefäß)", { regionGroup: "sub-saharan", objectClass: "pottery" }), taste)).toBe(0.25);
    expect(keepProbability(eg("amulette"), undefined)).toBe(1);
  });

  it("re-picks a rejected record without using up the attempts, and never fails on taste alone", async () => {
    const pool = Array.from({ length: 30 }, (_, i) => row(i, "met", "sculpture", "egypt"));
    const base = { profile, sourceWeights: { met: 1 }, rows: pool, ledger: new Ledger(null) };
    const allMinor = await selectArtwork({ ...base, rng: () => 0.99, fetch: async (r) => art(r, { title: "amulette", regionGroup: "egypt" }) });
    expect(allMinor.ok).toBe(true);
    expect(allMinor.attempts.filter((a) => a.outcome === "low-interest")).toHaveLength(taste.low_interest!.max_rejects);

    const first = pool[0]!.key;
    const mixed = await selectArtwork({ ...base, rng: () => 0.5, fetch: async (r) => art(r, { title: r.key === first ? "Head of a king" : "amulette", regionGroup: "egypt" }) });
    expect(mixed.ok && mixed.artwork.title).toMatch(/Head|amulette/);
    expect(mixed.attempts.filter((a) => a.outcome !== "low-interest")).toHaveLength(1);
  });
});

describe("selection summary (how often a stale index row is picked and refused)", () => {
  it("counts outcomes and splits denials by source and by kind", () => {
    const s = summariseAttempts([
      { key: "louvre:cl1", outcome: "denied", detail: 'explicit content "phallus"' },
      { key: "louvre:cl2", outcome: "denied", detail: "manual override louvre:cl2" },
      { key: "smb:5", outcome: "denied", detail: "image looks corroded, fragmentary or like a catalogue shot (score 0.80)" },
      { key: "smb:6", outcome: "denied", detail: "dated 1985, after 1956" },
      { key: "met:7", outcome: "low-interest", detail: "amulet", objectClass: "other-carved-cast" },
      { key: "met:8", outcome: "picked", objectClass: "pottery" },
      { key: "met:9", outcome: "low-interest", detail: "shabti", objectClass: "sculpture" },
      { key: "met:10", outcome: "low-interest", detail: "figurine", objectClass: "sculpture" },
    ]);
    expect(s.attempts).toBe(8);
    expect(s.outcomes).toEqual({ denied: 4, "low-interest": 3, picked: 1 });
    expect(s.by_class).toEqual({ "other-carved-cast": { "low-interest": 1 }, pottery: { picked: 1 }, sculpture: { "low-interest": 2 } });   // attempts with no class are left out
    expect(s.denied_by_source).toEqual({ louvre: 2, smb: 2 });
    expect(s.denied_by_kind).toEqual({ explicit: 1, "manual-key": 1, "image-check": 1, date: 1 });
    expect(summariseAttempts([])).toEqual({ attempts: 0, outcomes: {}, denied_by_source: {}, denied_by_kind: {}, by_class: {} });
  });
});

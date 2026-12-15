import { describe, expect, it } from "vitest";
import { normaliseMiaRecord } from "../src/adapters/mia.js";
import { loadDenylist, loadProfile } from "../src/config.js";
import { denyReason } from "../src/denylist.js";
import type { PreparedImage } from "../src/image.js";
import { conditionReason, isMetalRecord, metalCheckApplies, metalCorrosionReason, uncannyReason } from "../src/condition.js";
import { isPhotograph, photographPeopleReason } from "../src/people.js";
import { readFileSync } from "node:fs";

const deny = loadDenylist();
const profile = loadProfile();
const base = normaliseMiaRecord(JSON.parse(readFileSync(new URL("./fixtures/mia/sande-mask-1937.json", import.meta.url), "utf8")), profile);
const img: PreparedImage = { bytes: new Uint8Array([1, 2, 3]), mime: "image/jpeg", width: 10, height: 10, resized: false, originalBytes: 3 };

const sees = (...d: Array<[string, number]>) => async () => d.map(([label, score]) => ({ label, score }));

describe("photographs", () => {
  it("recognises a photograph from the museum's type or medium wording, not from the description", () => {
    expect(isPhotograph({ ...base, objectType: "Photograph", medium: "Gelatin silver print" }, deny)).toBe(true);
    expect(isPhotograph({ ...base, objectType: "Fotografie" }, deny)).toBe(true);
    expect(isPhotograph({ ...base, objectType: "Portrait", medium: "Albumen silver print" }, deny)).toBe(true);
    expect(isPhotograph(base, deny)).toBe(false);
    expect(isPhotograph({ ...base, description: "Photographed in 1937 as a gelatin silver print." }, deny)).toBe(false);
  });

  it("is not blocked outright by the denylist: the image decides", () => {
    expect(denyReason({ ...base, objectType: "Photograph", medium: "Gelatin silver print" }, deny)).toBeNull();
  });

  it("allows a photograph only when no person is detected", async () => {
    expect(await photographPeopleReason(img, sees())).toBeNull();
    expect(await photographPeopleReason(img, sees(["umbrella", 0.9], ["person", 0.1]))).toBeNull();
    expect(await photographPeopleReason(img, sees(["umbrella", 0.52], ["person", 1]))).toMatch(/real person/);
    expect(await photographPeopleReason(img, sees(["person", 0.3]))).toMatch(/real person/);
  });

  it("fails closed: a detector that cannot load or run keeps the photograph out", async () => {
    expect(await photographPeopleReason(img, async () => { throw new Error("offline"); })).toMatch(/not checked.*offline/);
  });
});

describe("uncanny, corpse-like objects (image check)", () => {
  it("rejects at or above the threshold, passes below it, is off without one, and fails open", async () => {
    expect(await uncannyReason(img, 0.08, async () => 0.1)).toMatch(/uncanny.*score 0\.10/);
    expect(await uncannyReason(img, 0.08, async () => 0.08)).toMatch(/uncanny/);
    expect(await uncannyReason(img, 0.08, async () => 0.074)).toBeNull();
    expect(await uncannyReason(img, undefined, async () => 1)).toBeNull();
    const errors: unknown[] = [];
    expect(await uncannyReason(img, 0.08, async () => { throw new Error("offline"); }, { onError: (e) => errors.push(e) })).toBeNull();
    expect(errors).toHaveLength(1);
  });

  it("is on in the shipped config", () => {
    expect(deny.uncanny_image_threshold).toBe(0.08);
  });
});

describe("corroded metal objects (metal-only image check)", () => {
  it("rejects a corroded-looking metal image at or above the threshold, and passes one below it", async () => {
    expect(await metalCorrosionReason(img, 0.65, async () => 0.99)).toMatch(/withered metal object \(score 0\.99\)/);
    expect(await metalCorrosionReason(img, 0.65, async () => 0.65)).toMatch(/withered/);
    expect(await metalCorrosionReason(img, 0.65, async () => 0.61)).toBeNull();
    expect(deny.metal_corrosion_threshold).toBe(0.65);
    expect(await metalCorrosionReason(img, undefined, async () => 1)).toBeNull();
  });

  it("fails open, or closed for sources that must not post unchecked", async () => {
    const boom = async () => { throw new Error("offline"); };
    expect(await metalCorrosionReason(img, 0.9, boom)).toBeNull();
    expect(await metalCorrosionReason(img, 0.9, boom, { failClosed: true })).toMatch(/not checked/);
  });

  it("exempts necklaces (the silver and amber Amazigh tasdit) but not bracelets", () => {
    const rec = (o: object) => metalCheckApplies(o, deny);
    expect(rec({ title: "Necklace (tasdit)", objectType: "Necklace", medium: "Silver, amber, glass, coral" })).toBe(false);
    expect(rec({ title: "Halskette", objectType: "Halskette", medium: "Messing, Glas" })).toBe(false);
    expect(rec({ title: "Bracelet", objectType: "Bracelet", medium: "Copper alloy" })).toBe(true);
    expect(rec({ title: "figurine d'Osiris", objectType: "figurine", medium: "alliage cuivreux" })).toBe(true);
    expect(rec({ title: "Vase", objectType: "vase", medium: "terracotta" })).toBe(false);
  });

  it("applies only to records whose medium or type names a metal", () => {
    const terms = deny.metal_medium_terms;
    expect(isMetalRecord("copper alloy", terms)).toBe(true);
    expect(isMetalRecord("alliage cuivreux", terms)).toBe(true);
    expect(isMetalRecord("Bronze, Gelbguss figurine", terms)).toBe(true);
    expect(isMetalRecord("Bronzes", terms)).toBe(true);
    expect(isMetalRecord("terracotta", terms)).toBe(false);
    expect(isMetalRecord("Holz, Leder", terms)).toBe(false);
    expect(isMetalRecord("ferrule of wood", terms)).toBe(false);
    expect(isMetalRecord("copper alloy", undefined)).toBe(false);
  });
});

describe("corroded or encrusted objects (image check)", () => {
  it("rejects an image at or above the threshold, and passes one below it", async () => {
    expect(await conditionReason(img, 0.6, async () => 0.72)).toMatch(/catalogue shot \(score 0\.72\)/);
    expect(await conditionReason(img, 0.6, async () => 0.6)).toMatch(/corroded/);
    expect(await conditionReason(img, 0.6, async () => 0.05)).toBeNull();
  });

  it("is off without a threshold, and fails open when the model cannot run", async () => {
    expect(await conditionReason(img, undefined, async () => 1)).toBeNull();
    expect(await conditionReason(img, 0, async () => 1)).toBeNull();
    expect(await conditionReason(img, 0.6, async () => { throw new Error("offline"); })).toBeNull();
  });

  it("reports a model failure, and refuses the image when the source fails closed", async () => {
    const errors: unknown[] = [];
    const boom = async () => { throw new Error("offline"); };
    expect(await conditionReason(img, 0.6, boom, { onError: (e) => errors.push(e) })).toBeNull();
    expect(errors).toHaveLength(1);
    expect(await conditionReason(img, 0.6, boom, { failClosed: true, onError: (e) => errors.push(e) })).toMatch(/^image not checked for condition \(offline\)/);
    expect(errors).toHaveLength(2);
    expect(await conditionReason(img, 0.6, async () => 0.05, { failClosed: true })).toBeNull();
  });

  it("is on in the shipped config, and blocks the two objects the owner named by key", () => {
    expect(deny.condition_image_threshold).toBe(0.6);
    expect(deny.condition_fail_closed_sources).toEqual(expect.arrayContaining(["louvre", "smb", "met"]));
    expect(deny.blocked_keys).toEqual(expect.arrayContaining(["met:564545", "louvre:cl010374365"]));
    expect(denyReason({ ...base, key: "met:564545" }, deny)).toMatch(/manual override/);
  });
});

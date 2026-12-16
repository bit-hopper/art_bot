import { describe, expect, it } from "vitest";
import { loadDenylist } from "../src/config.js";
import type { PreparedImage } from "../src/image.js";
import { nudityCheckApplies, nudityImageReason } from "../src/nudity.js";

const img: PreparedImage = { bytes: new Uint8Array([1]), mime: "image/jpeg", width: 10, height: 10, resized: false, originalBytes: 1 };

describe("nudity image check (owner 2026-12-16)", () => {
  it("refuses a picture scoring at or over the threshold, and passes one under it", async () => {
    expect(await nudityImageReason(img, 0.5, async () => 0.9)).toMatch(/looks nude \(score 0\.90\)/);
    expect(await nudityImageReason(img, 0.5, async () => 0.5)).toMatch(/looks nude/);
    expect(await nudityImageReason(img, 0.5, async () => 0.49)).toBeNull();
  });

  it("is off with no threshold, and never loads the model then", async () => {
    let called = false;
    expect(await nudityImageReason(img, undefined, async () => { called = true; return 1; })).toBeNull();
    expect(await nudityImageReason(img, 0, async () => { called = true; return 1; })).toBeNull();
    expect(called).toBe(false);
  });

  it("fails closed: a model that cannot run refuses the pick and reports the error", async () => {
    const seen: unknown[] = [];
    const reason = await nudityImageReason(img, 0.5, async () => { throw new Error("model download failed"); }, { onError: (e) => seen.push(e) });
    expect(reason).toMatch(/not checked for nudity \(model download failed\)/);
    expect(seen).toHaveLength(1);
  });

  it("runs only for the configured sources: the Museu Afro Brasil, not the African museums (the model cannot see nude sculpture)", () => {
    const deny = loadDenylist();
    expect(deny.nudity_image_threshold).toBeGreaterThan(0);
    expect(nudityCheckApplies({ source: "mab", objectClass: "other" }, deny)).toBe(true);
    for (const s of ["met", "smb", "louvre", "cleveland", "aic", "mia", "nmafa", "rmca"]) expect(nudityCheckApplies({ source: s, objectClass: "other" }, deny), s).toBe(false);
  });

  it("runs on paintings, drawings and prints only, never on sculpture (it flags a third of carved figures)", () => {
    const deny = loadDenylist();
    for (const c of ["sculpture", "mask", "carved-instrument", "other-carved-cast", "pottery"] as const) expect(nudityCheckApplies({ source: "mab", objectClass: c }, deny), c).toBe(false);
  });
});

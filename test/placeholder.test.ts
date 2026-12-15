import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import type { PreparedImage } from "../src/image.js";
import { placeholderReason } from "../src/placeholder.js";
import { denialKind } from "../src/selector.js";

const prepared = (bytes: Uint8Array): PreparedImage => ({ bytes, mime: "image/jpeg", width: 0, height: 0, resized: false, originalBytes: bytes.length });

/** A w x h picture: `bg` everywhere, then each `[left, top, width, height, grey]` box painted over it. */
async function picture(w: number, h: number, bg: number, boxes: Array<[number, number, number, number, number]> = [], noise = 0): Promise<PreparedImage> {
  const raw = Buffer.alloc(w * h * 3, bg);
  if (noise) { const r = randomBytes(w * h * 3); for (let i = 0; i < raw.length; i++) raw[i] = Math.max(0, Math.min(255, bg + ((r[i]! % (2 * noise + 1)) - noise))); }
  for (const [l, t, bw, bh, g] of boxes) for (let y = t; y < t + bh; y++) for (let x = l; x < l + bw; x++) raw.fill(g, (y * w + x) * 3, (y * w + x) * 3 + 3);
  return prepared(new Uint8Array(await sharp(raw, { raw: { width: w, height: h, channels: 3 } }).jpeg({ quality: 85 }).toBuffer()));
}

describe("placeholderReason", () => {
  it("refuses the Louvre's own 'Oeuvre recherchee' card, as the museum serves it", async () => {
    const card = prepared(new Uint8Array(readFileSync(new URL("./fixtures/louvre/placeholder-card.jpg", import.meta.url))));
    const reason = await placeholderReason(card);
    expect(reason).toMatch(/^image is a placeholder card/);
    expect(denialKind(reason!)).toBe("placeholder-image");
  });

  it("refuses a flat mid-grey card with a line of lettering, however the JPEG noise falls", async () => {
    const text: [number, number, number, number, number] = [180, 285, 450, 20, 255]; // a thin line of lettering, about 2% of the frame
    expect(await placeholderReason(await picture(800, 600, 102, [text]))).toMatch(/placeholder card/);
    expect(await placeholderReason(await picture(800, 600, 102, [text], 1))).toMatch(/placeholder card/);
  });

  it("refuses a picture with nothing in it, at any tone", async () => {
    for (const bg of [0, 128, 255]) {
      const reason = await placeholderReason(await picture(400, 300, bg));
      expect(reason).toMatch(/^image is blank/);
      expect(denialKind(reason!)).toBe("placeholder-image");
    }
  });

  it("keeps a small object on a retouched black or white studio backdrop", async () => {
    const object: [number, number, number, number, number] = [150, 100, 100, 100, 90]; // about 8% of the frame
    expect(await placeholderReason(await picture(400, 300, 0, [object]))).toBeNull();
    expect(await placeholderReason(await picture(400, 300, 255, [object]))).toBeNull();
  });

  it("keeps a small object on a mid-grey backdrop that is shaded, not flat", async () => {
    const img = await sharp({ create: { width: 400, height: 300, channels: 3, background: "#808080" } })
      .composite([{ input: Buffer.from(`<svg width="400" height="300"><defs><radialGradient id="g"><stop offset="0" stop-color="#aaa"/><stop offset="1" stop-color="#555"/></radialGradient></defs><rect width="400" height="300" fill="url(#g)"/><rect x="170" y="110" width="60" height="80" fill="#a33"/></svg>`) }])
      .jpeg().toBuffer();
    expect(await placeholderReason(prepared(new Uint8Array(img)))).toBeNull();
  });

  it("keeps a full photograph", async () => {
    expect(await placeholderReason(await picture(400, 300, 128, [], 60))).toBeNull();
  });

  it("lets the other checks run if the picture cannot be read", async () => {
    const errors: unknown[] = [];
    expect(await placeholderReason(prepared(new TextEncoder().encode("not an image")), { onError: (e) => errors.push(e) })).toBeNull();
    expect(errors).toHaveLength(1);
  });
});

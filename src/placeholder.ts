/**
 * Owner report 2026-12-15: seven Louvre posts went out with no object in them. The museum answers some records with its own
 * stand-in file, a flat grey 800x600 card reading "Oeuvre recherchee" (work sought), as if it were the photograph, and the bot
 * posted it untouched. The file URL is an ordinary per-object one, so only the pixels give it away.
 *
 * Two cases are refused, both from one greyscale histogram of a small copy of the picture:
 *  - blank: practically every pixel is one tone (a white or black frame with nothing in it), at any tone;
 *  - card: nearly every pixel sits in one narrow band of MID tones, with a little lettering over it. Black and white backdrops are
 *    left alone on purpose: retouched black (Berlin) and white (Met, Mia) studio backdrops are 95% one tone and are real objects.
 * Of 1,512 posted pictures only the seven cards pass the card test; the flattest real mid-tone object is about 0.91.
 */
import sharp from "sharp";
import type { PreparedImage } from "./image.js";

/** Long edge of the copy that is measured. Small is enough, and keeps a 6000px scan as cheap as a thumbnail. */
const SAMPLE = 128;
/** Tones within this many levels of the commonest one count as the same tone (JPEG noise around a flat fill). */
const BAND = 2;
/** Share of the picture that must be one tone for it to be called blank, whatever the tone. */
const BLANK_SHARE = 0.995;
/** Share that must be one MID tone for a card with lettering on it (the Louvre card measures 0.956 on the museum's own file). */
const CARD_SHARE = 0.94;
/** The tones a card can have: not near-black and not near-white, where real studio backdrops live. */
const CARD_TONES: [number, number] = [40, 200];

export interface Flatness { share: number; tone: number }

/** The commonest tone (0-255) and the share of pixels within `BAND` levels of it. */
export async function flatness(input: Uint8Array): Promise<Flatness> {
  const { data } = await sharp(input).rotate().resize(SAMPLE, SAMPLE, { fit: "inside" }).flatten({ background: "#ffffff" }).greyscale().raw().toBuffer({ resolveWithObject: true });
  const hist = new Array<number>(256).fill(0);
  for (const v of data) hist[v]!++;
  let share = 0;
  let tone = 0;
  for (let k = 0; k < 256; k++) {
    let n = 0;
    for (let d = -BAND; d <= BAND; d++) n += hist[k + d] ?? 0;
    if (n > share) { share = n; tone = k; }
  }
  return { share: share / data.length, tone };
}

/** The reason to refuse a blank picture or a museum's stand-in card, or null when there is an object to look at. */
export async function placeholderReason(img: PreparedImage, opts: { onError?: (e: unknown) => void } = {}): Promise<string | null> {
  try {
    const { share, tone } = await flatness(img.bytes);
    if (share >= BLANK_SHARE) return `image is blank (${(share * 100).toFixed(1)}% one tone)`;
    if (share >= CARD_SHARE && tone >= CARD_TONES[0] && tone <= CARD_TONES[1]) return `image is a placeholder card, not the object (${(share * 100).toFixed(1)}% flat tone ${tone})`;
    return null;
  } catch (e) {
    // The picture already decoded once in prepareImage, so this is not expected; the other checks still run.
    opts.onError?.(e);
    return null;
  }
}

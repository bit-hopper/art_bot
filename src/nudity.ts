/**
 * Owner 2026-12-16: "we need a nudity filter". Nothing in the pipeline looked at pixels for nudity; the words rule (`sensitive_nudity_terms`) only
 * labels a post when the museum's wording says so. This is the image check for the Museu Afro Brasil, whose paintings and drawings of people can be
 * nude with a title that says nothing ("Untitled"). It asks the bot's own small CLIP model (the one the condition checks use; runs on the runner: no key, no
 * per-call cost) whether the picture is a nude figure, against calm rivals.
 * Calibrated 2026-12-16 on the Museu Afro Brasil's 133 surviving paintings, drawings and textiles plus one known nude: the three nudes scored 0.83 to 0.99, and
 * the highest score of anything else was 0.70 (a clothed woman in a low neckline), then 0.66, then 0.45. 0.6 refuses all three nudes and the two clothed
 * portraits above it. Very little data (three positives), so expect to tune it.
 * It is run on paintings, drawings and prints only (class `other`): on 80 random Museu Afro Brasil sculptures and objects 25 (31%) scored over 0.6, because the nude
 * prompts match any carved figure, so on 3D objects it would refuse a third of the pool, and nude sculpture is not filtered at all (see below).
 * Two models were tried first and do not work: the dedicated NSFW classifier `onnx-community/nsfw_image_detection-ONNX` scored the nude watercolour 0.002, and
 * neither it nor CLIP sees carved or cast figures (eight nude sculptures, v2.md), so the African sources are left out (`nudity_image_sources`) and nude sculpture stays
 * with the museum-wording label. A picture at or over `nudity_image_threshold` is refused (the pick is re-drawn), not labelled. Fails closed for the listed sources:
 * when the model cannot run, the pick is refused and the next hour retries, because this check is the only safeguard against a nude in that pool.
 */
import type { Denylist } from "./config.js";
import type { PreparedImage } from "./image.js";
import type { Artwork } from "./types.js";

const MODEL = "Xenova/clip-vit-base-patch32";
export const NUDE = ["a painting or drawing of a naked person", "a nude woman with bare breasts", "a nude man", "an artistic nude study"];
export const NOT_NUDE = [
  "a painting of a clothed person",
  "a portrait of a person wearing clothes",
  "a landscape or still life painting",
  "a printed illustration or woodcut",
  "a drawing of a building or a street",
  "a photograph of an object or textile",
];

/** Combined probability of the nude prompts among all of them, 0 to 1. */
export type NudityScorer = (img: PreparedImage) => Promise<number>;

let loaded: Promise<(img: unknown, labels: string[]) => Promise<Array<{ label: string; score: number }>>> | null = null;

/** Loads the model on first use (downloaded once from the Hugging Face hub, cached between runs by the workflow), so runs that post nothing from a listed source never pay for it. */
const clip: NudityScorer = async (img) => {
  const { pipeline, RawImage } = await import("@huggingface/transformers");
  loaded ??= pipeline("zero-shot-image-classification", MODEL) as unknown as NonNullable<typeof loaded>;
  const classify = await loaded;
  const raw = await RawImage.fromBlob(new Blob([img.bytes as BlobPart], { type: img.mime }));
  const out = await classify(raw, [...NUDE, ...NOT_NUDE]);
  return out.filter((o) => NUDE.includes(o.label)).reduce((sum, o) => sum + o.score, 0);
};

/** True when the nudity image check applies to this record: its source is listed (`nudity_image_sources`) and so is its class (`nudity_image_classes`: paintings, drawings, prints). */
export function nudityCheckApplies(a: Pick<Artwork, "source" | "objectClass">, deny: Pick<Denylist, "nudity_image_sources" | "nudity_image_classes" | "nudity_image_threshold">): boolean {
  return !!deny.nudity_image_threshold && (deny.nudity_image_sources ?? []).includes(a.source) && (deny.nudity_image_classes ?? []).includes(a.objectClass);
}

/** The reason to refuse a picture that looks nude, or null. A model failure is reported and refuses the pick (fail closed), as the check is the only safeguard. */
export async function nudityImageReason(img: PreparedImage, threshold: number | undefined, score: NudityScorer = clip, opts: { onError?: (e: unknown) => void } = {}): Promise<string | null> {
  if (!threshold) return null;
  try {
    const s = await score(img);
    return s >= threshold ? `image looks nude (score ${s.toFixed(2)})` : null;
  } catch (e) {
    loaded = null;
    opts.onError?.(e);
    return `image not checked for nudity (${e instanceof Error ? e.message : e})`;
  }
}

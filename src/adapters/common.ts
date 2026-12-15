import { classify, hasWholeWord } from "../classify.js";
import type { FilterProfile } from "../config.js";
import type { ObjectClass, RegionGroup } from "../types.js";

const NORTH_AFRICA = /\b(morocco|algeria|tunisia|libya|western sahara|maghreb|north africa|north african|carthage|carthaginian|cyrenaica|numidia|mauretania)\b/i;
// AIC and others give a city or a dynasty instead of "Egypt" ("Thebes", "twenty-second dynasty").
const EGYPT = /\b(egypt|egyptian|thebes|luxor|karnak|saqqara|giza|abydos|amarna|fayum|dynasty|ptolemaic|pharaonic|predynastic|coptic|alexandria|byzantine egypt|cairo|fostat|fustat|memphis|tanis|meir|akhmim)\b/i;

/** Region group from the museum's own place wording (spec 4). `egyptDept` forces `egypt` for Egyptian departments. */
export function regionGroupFromPlace(place: string | null | undefined, opts: { egyptDept?: boolean } = {}): RegionGroup {
  if (opts.egyptDept) return "egypt";
  const p = place ?? "";
  if (EGYPT.test(p)) return "egypt";
  if (NORTH_AFRICA.test(p)) return "north-africa";
  return p.trim() ? "sub-saharan" : "unspecified-africa";
}

// Carved objects the owner ranks as sculpture (2026-10-09) even when the museum files them under a generic type.
const SCULPTURE_TITLE = /\b(coffin|sarcophag\w*|sarkophag\w*|cercueil|stela|stelae|stele|stèle)\b/i;

// Carved or cast furniture and ritual implements whose museum type is generic ("Religious/Ritual Object", "Furniture and woodwork").
// Ornaments (owner 2026-10-09: jewellery, rings and amulets rank at least 40) that AIC files under "Costume and Accessories".
const CARVED_TITLE = /\b(edan|tapper|neckrest|headrest|stool|amulet|scarab|ring|necklace|bracelet|pendant|beads?|earring|anklet|armlet|fibula|brooch|diadem|collar|jewel(?:ry|lery)|jewellery)s?\b/i;

/** Structured object type first (spec 4.1); a title that says "mask" rescues a generically typed object, one that names a coffin or stela is sculpture, and one that names a stool, headrest, neckrest, tapper or edan is a carved object. */
export function classifyRecord(type: string | null | undefined, title: string | null | undefined, profile: FilterProfile, fallback?: string | null): ObjectClass {
  let cls = classify(type, profile);
  if (cls === "other" && fallback) cls = classify(fallback, profile);
  if (cls === "other" && classify(title, profile) === "mask") cls = "mask";
  if (cls === "other" && title && SCULPTURE_TITLE.test(title)) cls = "sculpture";
  if (cls === "other" && title && CARVED_TITLE.test(title)) cls = "other-carved-cast";
  return cls;
}

/** The record's medium as an index row carries it: whitespace folded, capped at 80 characters, absent when empty. */
export function indexMedium(medium: string | null | undefined): string | undefined {
  const t = (medium ?? "").replace(/\s+/g, " ").trim();
  return t ? t.slice(0, 80) : undefined;
}

// Owner 2026-12-15: more jewellery (any culture, as long as it is Africana, which every indexed row is) and more sceptres. Beads, amulets
// and seals are left out on purpose: the Egyptian ones are thinned by the taste rules, and a bare "ring" is too ambiguous ("altar ring").
// German compounds end in the word ("Goldarmring"), so those are matched as suffixes.
const JEWELRY = /\b(?:jewel(?:ry|lery)|necklace|bracelet|bangle|earring|pendant|anklet|armlet|fibula|brooch|diadem|torque|choker|collier|bague|bijou|bijoux|pendentif|parure|boucles? d['’]oreilles?|(?:finger|signet|nose|arm|neck|ear|toe|hair) ring|hair ?pin|hair ornament|head ?band|tiara|ear ?(?:plug|spool|stud)|lip plug|labret|pingle à cheveux|haarnadel|haarschmuck)s?\b|\w*(?:armring|halsring|ohrring|fingerring|siegelring|halskette|armband|armreif|ohrschmuck|schmuck|anhänger|fibel)s?\b/i;
const SCEPTER = /\b(?:scepter|sceptre|szepter|zepter)s?\b/i;
// Owner 2026-12-15: any Islamic art, whatever the museum's culture field says (it is often empty: the Met's North African rows have none).
const ISLAMIC = /\b(?:islamic|islamique|islamisch|quran|qur['’]an|koran|koranic|mosque|moschee|mosquée|mihrab|minbar|kufic|tasbih|prayer (?:beads|mat|rug|board)|mamluk|fatimid|abbasid|ayyubid)s?\b/i;

/** "islamic", "jewelry" or "scepter" when the record's own type or title names one, else undefined (Islamic first, then jewellery, when several do). */
export function indexKind(...texts: Array<string | null | undefined>): "jewelry" | "scepter" | "islamic" | undefined {
  const t = texts.filter(Boolean).join(" ");
  if (ISLAMIC.test(t)) return "islamic";
  if (JEWELRY.test(t)) return "jewelry";
  if (SCEPTER.test(t)) return "scepter";
  return undefined;
}

// Owner 2026-12-15: a decorated vase is awe (the painted Ramesside amphora, the Met's jug with a bull's head), plain pottery is not. Whole words, plural folded.
const DECORATED_TERMS = ["painted", "paint", "polychrome", "pigment", "slip", "glaze", "glazed", "gilt", "gilded", "enamel", "enameled", "enamelled", "inlay", "inlaid", "incised", "engraved", "stamped", "impressed", "decorated", "decoration", "decor", "ornamented", "ornament", "patterned", "applique", "appliqué", "relief", "bemalt", "bemalung", "verziert", "verzierung", "dekor", "dekoriert", "geritzt", "ritzverzierung", "glasiert", "engobe", "ornamentiert", "décor", "décoré", "décorée", "peint", "peinte", "peinture", "incisé", "incisée", "gravé", "gravée", "glaçuré", "glaçurée", "émail", "émaillé", "ornement", "orné", "ornée"];
const PLAIN_TERMS = ["undecorated", "unpainted", "unverziert", "unbemalt", "plain"];
const BROKEN_TERMS = ["fragment", "fragmentary", "sherd", "shard", "bruchstück", "scherbe", "scherben", "tesson", "broken", "brisé", "brisée", "cassé", "cassée"];

/**
 * True when a record is decorated and whole: `head` (object type, title) or `more` (medium, description) names a decoration, none says plain,
 * and the type or title does not call it a fragment or broken. Medium and description are not checked for breakage ("restored from fragments").
 */
export function indexDecorated(head: Array<string | null | undefined>, more: Array<string | null | undefined> = []): boolean {
  const h = head.filter(Boolean).join(" \n ");
  const all = [...head, ...more].filter(Boolean).join(" \n ");
  return hasWholeWord(all, DECORATED_TERMS) && !hasWholeWord(all, PLAIN_TERMS) && !hasWholeWord(h, BROKEN_TERMS);
}

/** `{ decorated: true }` for a pottery row the record calls decorated and whole, else nothing: spread into the index row. */
export function decoratedFlag(cls: ObjectClass, head: Array<string | null | undefined>, more: Array<string | null | undefined> = []): { decorated?: true } {
  return cls === "pottery" && indexDecorated(head, more) ? { decorated: true } : {};
}

const FRAGMENT = /fragment|bruchst/i;
const SHERD = /fragment|bruchst|sherd|scherbe|tesson/i;
const FLAT = /textil|papyr|kelim|gewebe|stoff|tapestry|tunic|tunika|clavus|segment|curtain|vorhang|behang|hanging|linen|leinen|wool|wolle|cloth|garment|kleidung|seide|silk|weav|woven/i;
export const FLAT_FRAGMENT_FACTOR = 0.3;
export const SHERD_FACTOR = 0.5;

/**
 * Owner ruling 2026-10-09: textile and papyrus fragments rank lower; ceramic, wooden and other non-woven fragments keep
 * their class weight. True when the type or title names a fragment of something woven or written on papyrus.
 */
export function isFlatFragment(...texts: Array<string | null | undefined>): boolean {
  const t = texts.filter(Boolean).join(" ");
  return FRAGMENT.test(t) && FLAT.test(t);
}

/** Owner ruling 2026-10-10: pottery fragments (sherds) rank at half the pottery weight (30: below ornaments at 40, above `other` at 10). */
export function isSherd(cls: ObjectClass, ...texts: Array<string | null | undefined>): boolean {
  return cls === "pottery" && SHERD.test(texts.filter(Boolean).join(" "));
}

/** Spec 4.2: class weight x 0.5 if the image's long edge is under 600 px, x 1.2 for a museum highlight. */
export function scoreFor(weight: number, q: { longEdge?: number | null; highlight?: boolean; fragment?: boolean; sherd?: boolean } = {}): number {
  let s = weight;
  if (q.sherd) s *= SHERD_FACTOR;
  if (q.fragment) s *= FLAT_FRAGMENT_FACTOR;
  if (q.longEdge != null && q.longEdge < 600) s *= 0.5;
  if (q.highlight) s *= 1.2;
  return s;
}

/** Runs `fn` over `items` with at most `n` in flight; results come back in input order. */
export async function mapLimit<T, R>(items: T[], n: number, fn: (t: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      for (;;) {
        const i = next++;
        if (i >= items.length) return;
        out[i] = await fn(items[i]!, i);
      }
    }),
  );
  return out;
}

export function nonEmpty(s: string | null | undefined): string | null {
  const t = (s ?? "").trim();
  return t.length > 0 ? t : null;
}

const AFRICAN_PLACE =
  /\b(egypt|egyptian|coptic|nubia|kush|meroitic|alexandria|ethiopia|ethiopian|eritrea|sudan|libya|tunisia|algeria|morocco|maghreb|north africa|north african|carthage|carthaginian|cyrenaica|numidia|mauretania|berber|africa|african)\b/i;

const PERIOD_ONLY = /^(?:(?:early|middle|late|abbasid|aghlabid|fatimid|mamluk|ayyubid|umayyad|ptolemaic|coptic|islamic|period|dynasty|sultanate|centur(?:y|ies)|bce|ce|\d+(?:st|nd|rd|th)?)[\s,-]*)+$/i;

/**
 * Owner ruling 2026-10-08: origin decides, not travel. An object made in Africa stays African whoever ruled the place or
 * wherever it later went (Ptolemaic, Roman, Byzantine, Coptic, Islamic-period Egypt; Carthage; the Maghreb). A field
 * qualifies when every alternative the museum names is African: "Egypt", "probably Morocco" pass, "Egypt or Syria (?)" and
 * "Egyptian or Levantine" do not (origin not established). Any one qualifying field is enough.
 */
export function africanOrigin(...fields: Array<string | null | undefined>): boolean {
  return fields.some((f) => {
    // A ruler or a dynasty on either side of "or" is not a rival place: "reign of Ptolemy V or Ptolemy VI", "Aghlabid or Abbasid".
    const text = (f ?? "").replace(/,?\s*reign of\s.*$/i, "");
    const pieces = text.split(/\s+or\s+/i).map((x) => x.replace(/\(\?\)/g, "").trim()).filter((x) => x && !PERIOD_ONLY.test(x));
    return pieces.length > 0 && pieces.every((x) => AFRICAN_PLACE.test(x));
  });
}

import { describe, expect, it } from "vitest";
import { africanOrigin, classifyRecord, decoratedFlag, indexDecorated, indexKind, isFlatFragment, isSherd, regionGroupFromPlace, scoreFor } from "../src/adapters/common.js";
import { metOriginOk, normaliseMetObject } from "../src/adapters/met.js";
import { loadProfile } from "../src/config.js";

describe("africanOrigin (owner 2026-10-08: origin decides, not travel)", () => {
  it.each([
    [["Egypt", null, null], true],
    [["probably Morocco", null, null], true],
    [[null, "Byzantine (Egypt)", null], true],
    [[null, "Coptic (Egypt)", null], true],
    [[null, "North African (Carthage)", null], true],
    [["Byzantine Egypt", "Coptic", null], true],
    [[null, "Ethiopian", null], true],
    [["North Africa, Aghlabid or Abbasid, 9th century", null, null], true],
    [["Greek, Ptolemaic, minted at Alexandreia (Egypt), reign of Ptolemy V Epiphanes or Ptolemy VI Philometor", null, null], true],
    [["Syria or Egypt, Mamluk Dynasty (1250–1517)", null, null], false],
    [["Byzantium, Egypt or Syria, early Byzantine period", null, null], false],
    [["Egypt or Syria (?)", null, null], false],
    [[null, "Egyptian or Levantine", null], false],
    [[null, "Egyptian or Cypriot", null], false],
    [["Iran", "Sasanian", null], false],
    [[null, null, null], false],
  ] as const)("%j -> %s", (fields, expected) => {
    expect(africanOrigin(...fields)).toBe(expected);
  });

  it("an Egyptian-made piece in Greek and Roman Art passes; a Greek vase there does not", () => {
    expect(metOriginOk({ objectID: 1, department: "Greek and Roman Art", culture: "Egyptian, Ptolemaic" })).toBe(true);
    expect(metOriginOk({ objectID: 2, department: "Greek and Roman Art", culture: "Greek, Attic", country: "Greece" })).toBe(false);
    expect(metOriginOk({ objectID: 3, department: "Egyptian Art" })).toBe(true);
  });

  it("a coffin or stela is sculpture even under a generic type; ornaments, coins and weapons are carved-cast", () => {
    const profile = loadProfile();
    expect(classifyRecord("Funerary Equipment", "Coffin of Senbi", profile)).toBe("sculpture");
    expect(classifyRecord("Architectural fragment", "Stela of Amenemhat and Yatu", profile)).toBe("sculpture");
    expect(classifyRecord("Funerary Equipment", "Book of the Dead vignette", profile)).toBe("other");
    expect(classifyRecord("Funerary Equipment", "Shawabty of Ditamenpaankh", profile)).toBe("other");
    expect(classifyRecord("Religious/Ritual Object", "Pair of Staffs (Edan)", profile)).toBe("other-carved-cast");
    expect(classifyRecord("Furniture and woodwork", "Prestige stool (Kuo fo)", profile)).toBe("other-carved-cast");
    expect(classifyRecord("Tapper", "Ifa Divination Tapper", profile)).toBe("other-carved-cast");
    expect(classifyRecord("Neckrest", "Neckrest", profile)).toBe("other-carved-cast");
    expect(classifyRecord("Stamp seal", "Stamp seal", profile)).toBe("other-carved-cast");
    expect(classifyRecord("Sealing", "Sealing", profile)).toBe("other");
    expect(classifyRecord("Cylinder seal", "Cylinder seal", profile)).toBe("other-carved-cast");
    for (const type of ["Coins", "Münze", "Dagger", "Sword", "Spear", "Shield", "Helmet", "Arms and Armor", "Dolch", "Speer"])
      expect(classifyRecord(type, "x", profile)).toBe("other-carved-cast");
    for (const [type, title] of [["Jewelry", "Finger Ring of Shoshenq I"], ["Amulets", "Son of Horus Amulet"], ["Scarabs", "Scarab"], ["Costume and Accessories", "Ring: Figure of Seated Cat"],
      ["Costume and Accessories", "Amulet of the God Bes"], ["Costume and Accessories", "String of Beads"], ["Armreif", "Armreif"], ["Halsschmuck", "x"]] as const)
      expect(classifyRecord(type, title, profile)).toBe("other-carved-cast");
    expect(classifyRecord("Costume and Accessories", "Curling Iron or Hair Crimper", profile)).toBe("other");
    expect(classifyRecord("Textile", "Fragment of a Clavus", profile)).toBe("other");
  });

  it("textile and papyrus fragments score lower; ceramic and wooden fragments do not", () => {
    expect(isFlatFragment("Textile", "Fragment of a Clavus")).toBe(true);
    expect(isFlatFragment("Fragment (Textilien)", null)).toBe(true);
    expect(isFlatFragment("Papyrus", "Papyrus fragment")).toBe(true);
    expect(isFlatFragment("Fragment (Schale)", "Fragment (Schale)")).toBe(false);
    expect(isFlatFragment("Fragment (Möbel)", null)).toBe(false);
    expect(isFlatFragment("Textile", "Roundel from a Tunic")).toBe(false);
    expect(scoreFor(10, { fragment: true })).toBeCloseTo(3);
    expect(scoreFor(40)).toBe(40);
  });

  it("pottery and other vessels are their own class; short words match whole words only", () => {
    const profile = loadProfile();
    for (const type of ["Ointment jar", "Jar", "Bowls", "Cosmetic dish", "Vessel", "Vase", "Kohl jar", "Water filter", "Juglet", "Lamp", "Gefäß", "Schale", "Jarre", "Ceramic fragment"]) {
      expect(classifyRecord(type, "x", profile)).toBe("pottery");
    }
    expect(classifyRecord("Fragment", "Fragment", profile, "Ceramics")).toBe("pottery");
    expect(classifyRecord("Potential record", "x", profile)).toBe("other");
    expect(classifyRecord("Cupid", "x", profile)).toBe("other");
    expect(classifyRecord("Canopic jar", "x", profile)).toBe("sculpture");
    expect(classifyRecord("Head vessel", "x", profile)).toBe("sculpture"); // sculpture is checked first
    expect(profile.classes.pottery).toBeGreaterThan(profile.classes["other-carved-cast"]);
  });

  it("pottery fragments rank at half the pottery weight, whole vessels and other fragments do not", () => {
    expect(isSherd("pottery", "Vessel fragment", "x")).toBe(true);
    expect(isSherd("pottery", "Ceramic fragment", "Sherd")).toBe(true);
    expect(isSherd("pottery", "Jar", "Jar with lid")).toBe(false);
    expect(isSherd("other-carved-cast", "Ring fragment", "x")).toBe(false);
    expect(scoreFor(60, { sherd: true })).toBe(30);
  });

  it("regional grouping covers Coptic and Carthage wording", () => {
    expect(regionGroupFromPlace("Coptic")).toBe("egypt");
    expect(regionGroupFromPlace("Old Cairo")).toBe("egypt");
    expect(regionGroupFromPlace("Fostat")).toBe("egypt");
    expect(regionGroupFromPlace("North African (Carthage)")).toBe("north-africa");
  });

  it("a curated depiction (Nimrud ivory) takes the configured region group, not a guess from its Assyrian record", () => {
    const o = { objectID: 325089, department: "Ancient West Asian Art", culture: "Assyrian", region: "Mesopotamia", primaryImageSmall: "https://x/y.jpg", isPublicDomain: true };
    expect(normaliseMetObject(o, loadProfile(), false).regionGroup).toBe("sub-saharan");
    expect(normaliseMetObject(o, loadProfile(), false, "unspecified-africa").regionGroup).toBe("unspecified-africa");
  });

  it("a place given only in `region` (Near Eastern records filed under Egypt) still sets the region group", () => {
    const o = { objectID: 326618, department: "Ancient West Asian Art", culture: "Sasanian", region: "Egypt", primaryImageSmall: "https://x/y.jpg", isPublicDomain: true };
    expect(normaliseMetObject(o, loadProfile(), false).regionGroup).toBe("egypt");
    expect(normaliseMetObject({ ...o, region: "Egypt (?)", culture: undefined }, loadProfile(), false).regionGroup).toBe("egypt");
  });
});

describe("index row decorated flag (owner 2026-12-15: decorated, whole pottery is wanted, plain pottery is not)", () => {
  it("is true for a decoration named in type, title, medium or description, and false for plain, fragmentary or undecorated records", () => {
    expect(indexDecorated(["amphore ; bouteille ; jarre"], ["terre cuite", "à deux anses ; Décor : quadrillage ; guirlande végétale"])).toBe(true);   // the painted Ramesside amphora
    expect(indexDecorated(["Jug and lid, ox head", "Jug and Lid with the Head of a Bull or Calf"], ["Limestone, paint"])).toBe(true);
    expect(indexDecorated(["pot ; vase à onguent"], ["ivoire", "tête d'Hathor ; Décor : uraeus ; rosette"])).toBe(true);
    expect(indexDecorated(["Gefäß"], ["Ton, bemalt"])).toBe(true);
    expect(indexDecorated(["vase miniature ; vase-bas"], ["calcaire"])).toBe(false);   // plain
    expect(indexDecorated(["jarre"], ["terre cuite", "percé"])).toBe(false);
    expect(indexDecorated(["Fragment of a painted bowl"], ["Pottery, paint"])).toBe(false);   // broken: never counts as decorated
    expect(indexDecorated(["Sherd", "Painted sherd"], [])).toBe(false);
    expect(indexDecorated(["Bowl"], ["Pottery, undecorated"])).toBe(false);
    expect(indexDecorated(["Bowl"], ["Pottery, restored from fragments, painted"])).toBe(true);   // the medium may mention repair
  });

  it("flags pottery rows only", () => {
    expect(decoratedFlag("pottery", ["Jar"], ["Pottery, paint"])).toEqual({ decorated: true });
    expect(decoratedFlag("mask", ["Mask"], ["Wood, paint"])).toEqual({});
    expect(decoratedFlag("pottery", ["Jar"], ["Pottery"])).toEqual({});
  });
});

describe("index row kind (owner 2026-12-15: more jewellery and sceptres)", () => {
  it("names jewellery in English, French and German compounds, and sceptres", () => {
    expect(indexKind("Necklace", "Necklace (tasdit)")).toBe("jewelry");
    expect(indexKind("Bracelet", null)).toBe("jewelry");
    for (const t of ["Hairpin", "Frontal Headband", "Haarnadel", "Tiara", "épingle à cheveux", "Ear plug"]) expect(indexKind(t, null), t).toBe("jewelry");
    expect(indexKind("Pendant", "Leaf Pendant")).toBe("jewelry");
    expect(indexKind("collier à pendentif", null)).toBe("jewelry");
    expect(indexKind("Armring", null)).toBe("jewelry");
    expect(indexKind("Goldarmring", "Armringe")).toBe("jewelry");
    expect(indexKind("Halskette", null)).toBe("jewelry");
    expect(indexKind("Armband", null)).toBe("jewelry");
    expect(indexKind("Zepter", "Zepter")).toBe("scepter");
    expect(indexKind("Scepter", "Scepter: Kpelie")).toBe("scepter");
    expect(indexKind("sceptre", null)).toBe("scepter");
  });

  it("names Islamic art by its type or title, ahead of jewellery (owner 2026-12-15)", () => {
    expect(indexKind("Qur'an board", null)).toBe("islamic");
    expect(indexKind("Manuscript", "Koran leaf")).toBe("islamic");
    expect(indexKind("Mihrab", null)).toBe("islamic");
    expect(indexKind("Lamp", "Mosque lamp, Mamluk")).toBe("islamic");
    expect(indexKind("Bracelet", "Islamic bracelet")).toBe("islamic");
    expect(indexKind("Mask", "Mask: Islamic Republic")).toBe("islamic");   // a word match, by design: the title says so
  });

  it("leaves other objects alone: beads, amulets, seals, a bare ring, wood and clay", () => {
    expect(indexKind("amulette", "amulette oudjat")).toBeUndefined();
    expect(indexKind("Bead", "tubular bead")).toBeUndefined();
    expect(indexKind("Altar Ring", "Altar Ring, Edo")).toBeUndefined();
    expect(indexKind("Seal", "scarab seal")).toBeUndefined();
    expect(indexKind("Mask", "Mask: Mwana Pwo")).toBeUndefined();
    expect(indexKind(null, undefined)).toBeUndefined();
    expect(indexKind("Frame zither", "Rahmenzither ohne Resonator")).toBeUndefined();
  });
});

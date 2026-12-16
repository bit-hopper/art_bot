export type ObjectClass =
  | "mask"
  | "sculpture"
  | "carved-instrument"
  | "pottery"
  | "other-carved-cast"
  | "other"
  | "specimen"
  | "archive";

/** `diaspora`: made in the Americas by or for the African diaspora (owner 2026-12-15); the other four are Africa. */
export type RegionGroup = "sub-saharan" | "north-africa" | "egypt" | "unspecified-africa" | "diaspora";

/**
 * `reserved`: no open licence (missing, "all rights reserved", in copyright); still posted, with the museum's own
 * rights statement and credit (owner decision 2026-10-08). `blocked` is only for objects with nothing to post
 * (no image), that the sensitive-object denylist rejects, or whose stated place of manufacture is outside Africa (and, for the diaspora sources, outside the Americas).
 */
export type RightsStatus = "open" | "attributed" | "attributed-nc" | "reserved" | "blocked";

export interface Artwork {
  /** `"{source}:{source_object_id}"`: the dedupe key. */
  key: string;
  source: string;
  sourceObjectId: string;
  /** Display only; not unique. */
  accessionNumber: string | null;
  title: string | null;
  /** The museum's own wording, e.g. "Mask". */
  objectType: string | null;
  objectClass: ObjectClass;
  culture: string | null;
  country: string | null;
  region: string | null;
  regionGroup: RegionGroup;
  dateDisplay: string | null;
  medium: string | null;
  dimensions: string | null;
  department: string | null;
  creditLine: string | null;
  description: string | null;
  /** Provenance text taken from the museum record only (spec 7.4). */
  provenanceNote: string | null;
  onView: boolean;
  gallery: string | null;
  imageUrl: string | null;
  /** The museum's own description of what the image shows (AIC supplies one); preferred for alt text. */
  imageAlt?: string | null;
  imageLicense: string | null;
  photographer: string | null;
  rightsStatus: RightsStatus;
  objectUrl: string;
  /** Set when the free-text fields were machine-translated at post time (spec 6.7); the reply then says so. */
  translated?: boolean;
}

/** Cheap row written to `index/<source>.jsonl` by the daily job. */
export interface IndexRow {
  key: string;
  source: string;
  sourceObjectId: string;
  objectClass: ObjectClass;
  regionGroup: RegionGroup;
  culture: string | null;
  /** The medium, up to 80 characters, so the pick can favour worked materials; SMB rows carry the material terms they matched. Absent when unknown. */
  medium?: string;
  /** "jewelry", "scepter", "islamic" or (Louvre New Kingdom rows only) "relief" when the record's type or title says so (owner 2026-12-15: draw more of them); absent otherwise. See `indexKind`. */
  kind?: "jewelry" | "scepter" | "islamic" | "relief";
  /** Set on a whole pottery row that the record itself calls decorated (painted, glazed, incised, inlaid, a "Décor :" line...); see `indexDecorated`. Owner 2026-12-15: decorated pottery is boosted, plain pottery is not. */
  decorated?: true;
  /** Set when the object bears a name (the Louvre's `namesAndTitles`: the person it was made for or dedicated by). Only on New Kingdom rows today; see `TasteConfig.named_boost`. */
  named?: true;
  /** Set when the work is by an Afro-Brazilian artist from the source's own list (Museu Afro Brasil only today); see `TasteConfig.afro_artist_boost`. */
  afroArtist?: true;
  /** class weight x quality factor (spec 4.2). */
  score: number;
}

export interface MuseumAdapter {
  id: string;
  kind: "api" | "scrape";
  rightsMode: "open" | "attributed" | "attributed-nc";
  enabled: boolean;
  buildIndex(): AsyncIterable<IndexRow>;
  fetchArtwork(sourceObjectId: string): Promise<Artwork>;
}

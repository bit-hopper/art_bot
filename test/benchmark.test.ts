/**
 * Regression list: the 20 live posts the owner chose on 2026-12-15 as the target for "awe" (spec section 0, "THE TASTE BENCHMARK").
 * Each is run through the current rules (the Louvre's own rule as recorded in `rightsStatus`, the denylist, the pick-time keep chance,
 * the index-row weight). A filter or weight change that refuses or thins one of them is probably wrong: check it against what the
 * owner loves before shipping (the lesson of 2026-11-05).
 *
 * Offline: it reads test/fixtures/benchmark.json (re-capture with scripts/snapshot-benchmark.ts). It cannot run the CLIP image
 * checks (they need the model download), so a rule in `src/condition.ts` still has to be tried on the 20 images by hand.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { loadDenylist, loadProfile, loadSourceWeights } from "../src/config.js";
import { denyReason } from "../src/denylist.js";
import { keepProbability, rowWeight } from "../src/selector.js";
import type { Artwork, IndexRow } from "../src/types.js";

interface Entry { postId: string; key: string; artwork: Artwork; indexRow: IndexRow | null }
const entries = (JSON.parse(readFileSync(new URL("./fixtures/benchmark.json", import.meta.url), "utf8")) as { entries: Entry[] }).entries;

const taste = loadProfile().taste;
const deny = loadDenylist();
const sourceWeights = loadSourceWeights();

/**
 * Benchmark pieces today's rules DO refuse or thin. Each is a conflict between a rule and the owner's own sample, to be settled by the
 * owner, not worked around in code. The test pins the list: when a conflict is settled, delete its line (the test says so).
 */
const KNOWN_CONFLICTS: Record<string, string> = {
  "louvre:cl010030928": "Ramesside painted amphora: the Louvre New Kingdom rule refuses every vessel",
  "louvre:cl010010821": "Osorkon II wall relief (22nd dynasty): the Louvre New Kingdom rule",
  "louvre:cl010007975": "bronze statue of Karomama (22nd dynasty): the Louvre New Kingdom rule",
  "met:552829": "bronze statuette of Khereduankh (Late Period): kept 3 in 10, the Egypt `other_accept` 0.6 (no head/statue word in the title) times the New Kingdom `other_accept` 0.5",
};

/** Why today's rules would not post this piece as it stands, or null when they would. */
function trouble(e: Entry): string | null {
  const a = e.artwork;
  if (a.rightsStatus === "blocked") return "blocked by the adapter (rightsStatus blocked)";
  const d = denyReason(a, deny);
  if (d) return `denylist: ${d}`;
  const keep = keepProbability(a, taste);
  if (keep < 1) return `pick-time keep chance ${keep}`;
  if (e.indexRow) {
    const plain = rowWeight(e.indexRow, [], sourceWeights);
    const boosted = rowWeight(e.indexRow, [], sourceWeights, taste);
    if (boosted < plain) return `index weight thinned ${plain} -> ${boosted}`;
  }
  return null;
}

describe("benchmark posts (owner's taste sample, 2026-12-15)", () => {
  it("holds all 20 posts, each with its fetched record", () => {
    expect(entries).toHaveLength(20);
    expect(new Set(entries.map((e) => e.key)).size).toBe(20);
    for (const e of entries) expect(e.artwork.key).toBe(e.key);
  });

  const clean = entries.filter((e) => !(e.key in KNOWN_CONFLICTS));
  it.each(clean.map((e) => [e.key, e] as const))("%s passes today's rules unthinned", (_key, e) => {
    expect(trouble(e)).toBeNull();
  });

  it("the known conflicts are exactly the ones still refused (settle one, then delete its line)", () => {
    const stillTroubled = Object.keys(KNOWN_CONFLICTS).filter((k) => trouble(entries.find((e) => e.key === k)!) !== null);
    expect(stillTroubled.sort()).toEqual(Object.keys(KNOWN_CONFLICTS).sort());
  });
});

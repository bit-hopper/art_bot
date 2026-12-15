/**
 * Refresh test/fixtures/benchmark.json: the 20 live posts the owner chose on 2026-12-15 as the target for "awe"
 * (test/benchmark.test.ts runs them through the current rules). Fetches each record from its museum and takes its
 * index row from the `state` branch. Needs the network; run it only to re-capture, the test itself is offline.
 *
 * Usage: STATE_DIR=<empty scratch dir> npx tsx scripts/snapshot-benchmark.ts
 * (a scratch STATE_DIR keeps the Louvre adapter from touching the real caches). Run `git fetch origin state` first.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createAdapter } from "../src/adapters/index.js";
import type { IndexRow } from "../src/types.js";

/** Post id (bsky.app/profile/art.keo.computer/post/<id>) and object key. Order is the owner's list. */
export const BENCHMARK: ReadonlyArray<readonly [string, string]> = [
  ["3mzx4afxvkd2i", "louvre:cl010371936"],
  ["3mzzfynox3e26", "louvre:cl010006305"],
  ["3n2kzbajqqo2g", "louvre:cl010030928"],
  ["3n2ugzdxftj2v", "louvre:cl010010821"],
  ["3n4nudkqzx22o", "cleveland:144709"],
  ["3n4lnwnool32n", "louvre:cl010007975"],
  ["3n4kzs6syzc2o", "met:544823"],
  ["3n4kt3ux7wl2n", "met:559543"],
  ["3n4kizze4r32h", "mia:123414"],
  ["3n4iwqq4ue32b", "mia:5437"],
  ["3n4imomhufa25", "met:552829"],
  ["3n4icn3jywl22", "cleveland:129226"],
  ["3n4hehclsny22", "mia:8242"],
  ["3n4hb42wfcx2g", "cleveland:97094"],
  ["3n4g47wjsnp2r", "smb:766392"],
  ["3n4dlrh2vr22l", "mia:29305"],
  ["3n4a54stni52e", "mia:119348"],
  ["3n45fx25bnm2d", "mia:1358"],
  ["3n4ovu22xxc2b", "met:547943"],
  ["3n4osirsvph2s", "aic:145930"],
];

if (process.argv[1]?.endsWith("snapshot-benchmark.ts")) {
  const indexRows = new Map<string, Map<string, IndexRow>>();
  const rowFor = (source: string, key: string): IndexRow | null => {
    if (!indexRows.has(source)) {
      const text = execFileSync("git", ["show", `origin/state:index/${source}.jsonl`], { encoding: "utf8", maxBuffer: 512 * 1024 * 1024 });
      indexRows.set(source, new Map(text.split("\n").filter(Boolean).map((l) => { const r = JSON.parse(l) as IndexRow; return [r.key, r]; })));
    }
    return indexRows.get(source)!.get(key) ?? null;
  };

  const entries = [];
  for (const [postId, key] of BENCHMARK) {
    const [source, id] = [key.slice(0, key.indexOf(":")), key.slice(key.indexOf(":") + 1)];
    const artwork = await createAdapter(source).fetchArtwork(id);
    const indexRow = rowFor(source, key);
    console.log(`${key}\t${artwork.rightsStatus}\t${artwork.objectClass}\tindex row: ${indexRow ? "yes" : "NO"}\t${artwork.title}`);
    entries.push({ postId, key, artwork, indexRow });
  }
  mkdirSync("test/fixtures", { recursive: true });
  writeFileSync("test/fixtures/benchmark.json", JSON.stringify({ capturedAt: new Date().toISOString(), entries }, null, 1) + "\n");
  console.log(`wrote test/fixtures/benchmark.json (${entries.length} entries)`);
}

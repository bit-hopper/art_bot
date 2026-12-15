import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { IndexRow } from "./types.js";

/** Where `ledger.jsonl` and `index/*.jsonl` live: the checked-out `state` branch in Actions (M2), `./state` locally. */
export const stateDir = () => path.resolve(process.env.STATE_DIR ?? "state");
export const ledgerFile = () => path.join(stateDir(), "ledger.jsonl");
const indexFile = (id: string) => path.join(stateDir(), "index", `${id}.jsonl`);

export function readIndex(id: string): IndexRow[] | null {
  const f = indexFile(id);
  if (!existsSync(f)) return null;
  return readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as IndexRow);
}

/** Written to a temp file and renamed, so a crash mid-write never replaces a good index (spec 5.3). */
export function writeIndex(id: string, rows: IndexRow[]): void {
  const f = indexFile(id);
  mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.tmp`;
  writeFileSync(tmp, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  renameSync(tmp, f);
}

/** A small JSON-file key/value store for per-source crawl caches (e.g. Met object classes), kept on the state branch. */
export class JsonCache<V> {
  private readonly data: Record<string, V>;

  constructor(private readonly file: string | null) {
    this.data = file && existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, V>) : {};
  }

  get(key: string): V | undefined {
    return this.data[key];
  }

  set(key: string, value: V): void {
    this.data[key] = value;
  }

  save(): void {
    if (!this.file) return;
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data));
    renameSync(tmp, this.file);
  }
}

export const rejectionsFile = () => path.join(stateDir(), "rejections.jsonl");

/** One line of `rejections.jsonl`: an object the bot picked and then refused (denylist, date, explicit, image checks). */
export interface RejectionRow {
  key: string;
  source: string;
  objectClass?: string;
  /** Short category (`explicit`, `photograph`, `image-check`, ...), the same ones the run summary counts. */
  kind: string;
  reason: string;
  at: string;
}

/**
 * Appends denied picks to `rejections.jsonl` on the state branch so what the bot refuses can be read later without the
 * Actions logs. One row per key: a stale index row that is refused again on a later run is not written twice (the run
 * logs still count every attempt). Returns the rows added.
 */
export function appendRejections(
  attempts: Array<{ key: string; objectClass?: string; outcome: string; detail?: string }>,
  kindOf: (detail: string) => string,
  now = new Date(),
  file = rejectionsFile(),
): RejectionRow[] {
  const seen = new Set<string>();
  if (existsSync(file)) {
    for (const l of readFileSync(file, "utf8").split("\n")) {
      if (!l.trim()) continue;
      try {
        seen.add((JSON.parse(l) as RejectionRow).key);
      } catch {
        /* a damaged line only means that key may be written again */
      }
    }
  }
  const added: RejectionRow[] = [];
  for (const a of attempts) {
    if (a.outcome !== "denied" || seen.has(a.key)) continue;
    seen.add(a.key);
    const reason = a.detail ?? "";
    added.push({
      key: a.key, source: a.key.slice(0, a.key.indexOf(":")), ...(a.objectClass ? { objectClass: a.objectClass } : {}),
      kind: kindOf(reason), reason, at: now.toISOString(),
    });
  }
  if (added.length > 0) {
    mkdirSync(path.dirname(file), { recursive: true });
    appendFileSync(file, added.map((r) => JSON.stringify(r)).join("\n") + "\n");
  }
  return added;
}

export const louvreCacheFile = () => path.join(stateDir(), "index", "louvre.cache.json");
export const louvreIdsFile = () => path.join(stateDir(), "index", "louvre.ids.json");
export const metCacheFile = () => path.join(stateDir(), "index", "met.cache.json");

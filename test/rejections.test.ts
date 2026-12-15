import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { denialKind } from "../src/selector.js";
import { appendRejections } from "../src/state.js";

const at = new Date("2026-12-15T10:00:00Z");
const tmpFile = () => path.join(mkdtempSync(path.join(tmpdir(), "rej-")), "state", "rejections.jsonl");
const lines = (f: string) => readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l));

describe("appendRejections", () => {
  it("writes only denied attempts, with source, kind and reason", () => {
    const f = tmpFile();
    const added = appendRejections([
      { key: "met:1", objectClass: "mask", outcome: "denied", detail: "explicit: nude figure" },
      { key: "met:2", outcome: "duplicate" },
      { key: "louvre:3", objectClass: "pottery", outcome: "denied", detail: "photograph with a person" },
      { key: "met:4", outcome: "low-interest", detail: "bead" },
    ], denialKind, at, f);
    expect(added.map((r) => r.key)).toEqual(["met:1", "louvre:3"]);
    expect(lines(f)).toEqual([
      { key: "met:1", source: "met", objectClass: "mask", kind: "explicit", reason: "explicit: nude figure", at: at.toISOString() },
      { key: "louvre:3", source: "louvre", objectClass: "pottery", kind: "photograph", reason: "photograph with a person", at: at.toISOString() },
    ]);
  });

  it("does not write a key twice, within a run or across runs", () => {
    const f = tmpFile();
    const d = { key: "met:1", outcome: "denied", detail: "dated 1950" };
    expect(appendRejections([d, d], denialKind, at, f)).toHaveLength(1);
    expect(appendRejections([d, { key: "met:9", outcome: "denied", detail: "dated 1960" }], denialKind, at, f).map((r) => r.key)).toEqual(["met:9"]);
    expect(lines(f).map((r) => r.key)).toEqual(["met:1", "met:9"]);
  });

  it("creates no file when nothing was denied", () => {
    const f = tmpFile();
    expect(appendRejections([{ key: "met:1", outcome: "picked" }], denialKind, at, f)).toEqual([]);
    expect(() => readFileSync(f)).toThrow();
  });
});

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logQuietWatch, quietWatchCounts } from "../src/watch-quiet-log";

test("quiet watch lines append one row each to the UTC day's file; an empty list writes nothing", () => {
  const root = mkdtempSync(join(tmpdir(), "desk-watch-quiet-"));
  try {
    logQuietWatch(root, "stress", [], Date.UTC(2031, 0, 2, 23, 59));
    expect(readdirSync(root)).toEqual([]);
    logQuietWatch(root, "stress", ["One.", "Two."], Date.UTC(2031, 0, 2, 23, 59));
    logQuietWatch(root, "old-coin", ["Three."], Date.UTC(2031, 0, 3, 0, 1));
    logQuietWatch(root, "old-coin", ["Four."], Date.UTC(2031, 0, 3, 0, 2));
    const first = join(root, "watch-quiet", "2031-01-02.jsonl"), second = join(root, "watch-quiet", "2031-01-03.jsonl");
    const rows = (file: string) => readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(rows(first)).toEqual([{ at: "2031-01-02T23:59:00.000Z", watch: "stress", text: "One." },
      { at: "2031-01-02T23:59:00.000Z", watch: "stress", text: "Two." }]);
    expect(rows(second)).toEqual([{ at: "2031-01-03T00:01:00.000Z", watch: "old-coin", text: "Three." },
      { at: "2031-01-03T00:02:00.000Z", watch: "old-coin", text: "Four." }]);
    expect(statSync(first).mode & 0o777).toBe(0o600);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the last 24 hours are counted per watch across two day files, with paths and no row text", () => {
  const root = mkdtempSync(join(tmpdir(), "desk-watch-quiet-"));
  try {
    logQuietWatch(root, "stress", ["Too old."], Date.UTC(2031, 0, 2, 11, 59));
    logQuietWatch(root, "stress", ["One.", "Two."], Date.UTC(2031, 0, 2, 23, 59));
    logQuietWatch(root, "old-coin", ["Three."], Date.UTC(2031, 0, 3, 0, 1));
    writeFileSync(join(root, "watch-quiet", "2031-01-01.jsonl"), JSON.stringify({ at: "2031-01-01T23:00:00.000Z", watch: "stress", text: "Day before." }) + "\n");
    const files = ["2031-01-02.jsonl", "2031-01-03.jsonl"].map(f => join(root, "watch-quiet", f));
    const result = quietWatchCounts(root, Date.UTC(2031, 0, 3, 12, 0));
    expect(result).toEqual({ hours: 24, counts: { stress: 2, "old-coin": 1 }, files });
    expect(JSON.stringify(result)).not.toMatch(/One\.|Two\.|Three\.|Too old/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("broken lines, rows of the wrong shape, an unreadable file and a missing folder are skipped", () => {
  const root = mkdtempSync(join(tmpdir(), "desk-watch-quiet-"));
  try {
    const now = Date.UTC(2031, 0, 3, 12, 0);
    expect(quietWatchCounts(root, now)).toEqual({ hours: 24, counts: {}, files: [] });
    mkdirSync(join(root, "watch-quiet"));
    // A folder where a day file should be cannot be read as text.
    mkdirSync(join(root, "watch-quiet", "2031-01-02.jsonl"));
    writeFileSync(join(root, "watch-quiet", "2031-01-03.jsonl"), ["{broken", "null", "7", JSON.stringify({ at: "not a time", watch: "stress" }),
      JSON.stringify({ at: "2031-01-03T11:00:00.000Z", watch: 7 }), JSON.stringify({ at: "2031-01-03T13:00:00.000Z", watch: "stress" }),
      JSON.stringify({ at: "2031-01-03T11:00:00.000Z", watch: "stress", text: "Counted." }), ""].join("\n"));
    const result = quietWatchCounts(root, now);
    expect(result.counts).toEqual({ stress: 1 });
    expect(result.files.at(-1)).toBe(join(root, "watch-quiet", "2031-01-03.jsonl"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a log that cannot be written never throws", () => {
  const root = mkdtempSync(join(tmpdir(), "desk-watch-quiet-"));
  try {
    writeFileSync(join(root, "watch-quiet"), "not a folder");
    expect(() => logQuietWatch(root, "stress", ["One."], 0)).not.toThrow();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

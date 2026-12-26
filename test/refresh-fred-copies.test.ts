import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("retired copy jobs refuse to run and leave existing files intact", () => {
  const root = mkdtempSync(join(tmpdir(), "desk-retired-fred-"));
  const dir = join(root, "cache", "fred");
  mkdirSync(dir, { recursive: true });
  const old = join(dir, "DGS10.json");
  writeFileSync(old, "untouched");
  for (const cmd of [[process.execPath, "scripts/refresh-fred-copies.ts"], ["bash", "scripts/refresh-fred-copies.sh"]]) {
    const run = Bun.spawnSync(cmd, { env: { TMPDIR: process.env.TMPDIR!, PATH: process.env.PATH, HOME: root, DESK_DATA_DIR: root } });
    expect(run.exitCode).toBe(2);
    expect(run.stderr.toString()).toContain("retired");
    expect(readFileSync(old, "utf8")).toBe("untouched");
    expect(readdirSync(dir)).toEqual(["DGS10.json"]);
    expect(readdirSync(root)).toEqual(["cache"]);
  }
});

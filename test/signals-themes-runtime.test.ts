import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Public themeView interface, isolated real file/cache path; no broker or provider mock.
test("dated theme membership is retained and used by themeView after a universe edit", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-theme-history-"));
  const history = join(dir, "oml", "data", "market-history");
  const universes = join(dir, "universes.json");
  const desk = join(dir, "desk");
  mkdirSync(history, { recursive: true });
  mkdirSync(desk, { recursive: true });
  writeFileSync(join(desk, "desk.config.json"), JSON.stringify({ benchmark: "SYNBENCH", omlDir: "../oml", universesFile: "../universes.json" }));
  const dates = Array.from({ length: 300 }, (_, i) => new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10));
  const put = (s: string, count: number, fn: (i: number) => number) => writeFileSync(join(history, `${s.toLowerCase()}.json`), JSON.stringify({ series: { TRADES: dates.slice(0, count).map((date, i) => ({ date, close: fn(i), open: fn(i), high: fn(i), low: fn(i), volume: 1000 })) } }));
  const run = () => {
    const result = Bun.spawnSync({ cmd: ["bun", "-e", `import {themeView} from './src/calc/themes'; console.log(JSON.stringify(themeView()));`], cwd: join(import.meta.dir, ".."), env: { ...process.env, DESK_DATA_DIR: desk, OML_DIR: join(dir, "oml") } });
    expect(result.exitCode).toBe(0);
    return JSON.parse(result.stdout.toString());
  };
  try {
    put("SYNBENCH", 295, () => 100);
    put("TSTA", 295, () => 100);
    put("TSTSTALE", 295, () => 80);
    writeFileSync(universes, JSON.stringify({ universes: { synthetic: ["TSTA", "TSTSTALE", "TSTREMOVED"] } }));
    expect(run().asOf).toBe("2025-10-22");
    const oldFile = join(dir, "desk", "cache", "themes", "2025-10-22.json");
    expect(JSON.parse(readFileSync(oldFile, "utf8")).memberships).toEqual({ synthetic: ["TSTA", "TSTREMOVED", "TSTSTALE"] });
    put("SYNBENCH", 300, () => 100);
    put("TSTA", 300, () => 100);
    put("TSTNEW", 300, (i) => 100 + i);
    writeFileSync(universes, JSON.stringify({ universes: { synthetic: ["TSTA", "TSTSTALE", "TSTNEW"] } }));
    const r = run();
    expect(r.themes[0].changes1w).toMatchObject({ membershipBasis: "intersection with observed prior membership", addedMembers: ["TSTNEW"], removedMembers: ["TSTREMOVED"], above50d: { denominator: 1, changePp: 0, constituents: ["TSTA"], excluded: ["TSTSTALE"] } });
    expect(r.themes[0].changes4w.membershipBasis).toBe("current basket restated; prior membership unobserved");
    expect(r.excludedStale).toBe(1);
    expect(r.themes[0].changes1w.benchmarkReturnPct).toBe(0);
    expect(r.themes[0].changes1w.medianExcessBenchmarkPp).toBe(0);
    // A second edit during the same session must not rewrite its first observed basket.
    writeFileSync(universes, JSON.stringify({ universes: { synthetic: ["TSTA"] } }));
    run();
    expect(JSON.parse(readFileSync(join(dir, "desk", "cache", "themes", "2025-10-27.json"), "utf8")).memberships).toEqual({ synthetic: ["TSTA", "TSTNEW", "TSTSTALE"] });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

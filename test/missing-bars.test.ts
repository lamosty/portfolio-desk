import { useScoringConfig } from "./fixtures/scoring-settings";
import { writeScoringConfig } from "./fixtures/scoring-config";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { atr, levels, snapshot } from "../src/calc/indicators";
import { grade, summarize } from "../src/grade";
import type { Bar } from "../src/data/bars";
import type { Idea } from "../src/store";

const rows = (n = 30): Bar[] => Array.from({ length: n }, (_, i) => ({ date: new Date(Date.UTC(2026, 7, 1 + i)).toISOString().slice(0, 10), open: 100, high: 105, low: 95, close: 100, volume: 1000 }));
const idea: Idea = { id: "test", symbol: "TESTCO", source: "interactive", action: "buy", direction: "long", horizonDays: 30, thesis: "Synthetic missing-bar proof", createdAt: "2026-08-01T18:00:00Z", observationBasis: "next_common_close" };


test("missing ranges leave ATR, levels, and high/low pullbacks unavailable while close returns survive", () => {
  const b = rows();
  b[12]!.high = undefined;
  b[12]!.low = undefined;
  const s = snapshot(b)!;
  expect(atr(b)).toBeUndefined();
  expect(levels(b)).toBeUndefined();
  expect(s.from52wHigh).toBeUndefined();
  expect(s.from52wLow).toBeUndefined();
  expect(s.pullbackFromHigh).toBeUndefined();
  expect(s.chg20d).toBe(0);
  expect(s.rvol20).toBe(1);
});

test("missing entry extremes leave a condition unknown, even before a later observed crossing", () => {
  const b = rows();
  b[1] = { date: b[1]!.date, close: 80 };
  b[2]!.low = 85;
  const below = grade({ ...idea, entryMax: 90 }, (s) => s === "SPY" ? rows() : b);
  expect(below.fill).toBe("unknown");
  expect(below.fillDate).toBeUndefined();
  expect(summarize([below]).all).toEqual({ ideas: 1, unknownFill: 1, ungraded: 1 });
  const above = grade({ ...idea, entryMin: 110 }, (s) => s === "SPY" ? rows() : b);
  expect(above.fill).toBe("unknown");
});

test("missing exit extremes mean unknown; an observed crossing without an open cannot invent a gap", () => {
  const b = rows();
  b[2] = { date: b[2]!.date, close: 80 };
  const g = grade({ ...idea, exitPrice: 90 }, (s) => s === "SPY" ? rows() : b);
  expect(g.plan?.exitStatus).toBe("unknown");
  expect(g.plan?.exitObservation).toBeUndefined();
  expect(g.nowPct).toBe(0);
  const short = grade({ ...idea, direction: "short", exitPrice: 110 }, (s) => s === "SPY" ? rows() : b);
  expect(short.plan?.exitStatus).toBe("unknown");
  b[2]!.low = 80;
  const observed = grade({ ...idea, exitPrice: 90 }, (s) => s === "SPY" ? rows() : b);
  expect(observed.plan?.exitStatus).toBe("observed");
  expect(observed.plan?.exitObservation).toMatchObject({ date: "2026-08-03", levelPct: -10 });
  expect(observed.plan?.exitObservation?.openPct).toBeUndefined();
  expect(observed.plan?.exitObservation?.gapBeyond).toBeUndefined();
});

async function fixture(script: string, setup: (dir: string) => void = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), "desk-missing-bars-"));
  try {
    writeScoringConfig(join(dir, "desk"));
    const history = join(dir, "oml", "data", "market-history");
    mkdirSync(history, { recursive: true });
    const source = rows(70);
    writeFileSync(join(history, "spy.json"), JSON.stringify({ series: { TRADES: source } }));
    writeFileSync(join(history, "fullco.json"), JSON.stringify({ series: { TRADES: source } }));
    writeFileSync(join(history, "testco.json"), JSON.stringify({ series: { TRADES: source.map(({ date, close }) => ({ date, close })) } }));
    setup(dir);
    const child = Bun.spawn([process.execPath, "-e", script], { cwd: join(import.meta.dir, ".."),
      env: { ...process.env, DESK_DATA_DIR: join(dir, "desk"), OML_DIR: join(dir, "oml"), DESK_IBKR_CLIENT_ID: "95", IBKR_TWS_HOST: "127.0.0.1", IBKR_TWS_PORT: "1" }, stdout: "pipe", stderr: "pipe" });
    const out = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    return JSON.parse(out);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("reader rejects synthetic legacy cache; close-only data cannot fill a buy-below call", async () => {
  const result = await fixture(`import {bars} from './src/data/bars'; import {grade} from './src/grade';
    const b=bars('TESTCO'); const g=grade({id:'test',symbol:'TESTCO',source:'interactive',action:'buy',direction:'long',horizonDays:30,thesis:'Synthetic entry',createdAt:'2026-08-01T18:00:00Z',observationBasis:'next_common_close',entryMax:110});
    console.log(JSON.stringify({first:b[0],fill:g.fill,return:g.nowPct??null}));`, (dir) => {
    mkdirSync(join(dir, "desk", "cache", "bars"), { recursive: true });
    writeFileSync(join(dir, "desk", "cache", "bars", "testco.json"), JSON.stringify({ mtimeMs: statSync(join(dir, "oml", "data", "market-history", "testco.json")).mtimeMs,
      rows: rows(70).map((b) => [b.date, b.close, b.close, b.close, b.close, 0]) }));
  });
  expect(result).toEqual({ first: { date: "2026-08-01", close: 100, complete: true, volumeComplete: false, provenance: { source: "local-history-unknown", adjustment: "unknown", session: "unknown" } }, fill: "unknown", return: null });
});

test("source volume missing in the RVOL window is unavailable, not a synthesized 1.0", async () => {
  const b = rows();
  b[10]!.volume = undefined;
  expect(snapshot(b)?.rvol20).toBeUndefined();
  b[10]!.volume = 1000;
  b[29]!.volume = undefined;
  expect(snapshot(b)?.rvol20).toBeUndefined();
  b[29]!.volume = 0;
  b[0]!.volume = undefined;
  expect(snapshot(b)?.rvol20).toBe(0);
  const result = await fixture(`import {bars} from './src/data/bars';import {snapshot} from './src/calc/indicators';console.log(JSON.stringify({rvol:snapshot(bars('TESTCO')).rvol20??null}));`, (dir) => {
    const b = rows(21);
    b[0]!.volume = undefined;
    b[1]!.volume = 2000;
    writeFileSync(join(dir, "oml", "data", "market-history", "testco.json"), JSON.stringify({ series: { TRADES: b } }));
  });
  expect(result).toEqual({ rvol: null });
});

test("high-RVOL scan excludes unavailable volume and reports missing range/volume coverage", async () => {
  const result = await fixture(`import {scan} from './src/tools';import {config} from './src/config';config().ibkr.timeoutMs=25;const r=await scan({preset:'high_rvol',universe:'all'});console.log(JSON.stringify({scanned:r.scanned,matches:r.matches,unavailable:r.unavailable,symbols:r.rows.map(x=>x.symbol).sort()}));`);
  expect(result).toEqual({ scanned: 3, matches: 2, unavailable: { rvol20: 1, from52wHigh: 1 }, symbols: ["FULLCO", "SPY"] });
});

test("legacy retained evidence keeps closes but discards synthetic extremes and volume", async () => {
  const result = await fixture(`import {retainGradeHistory} from './src/store';const h=retainGradeHistory({id:'legacy',symbol:'TESTCO',source:'interactive',action:'buy',direction:'long',horizonDays:30,thesis:'Synthetic retention',createdAt:'2026-08-01T18:00:00Z'},[],[]);console.log(JSON.stringify({version:h.version,first:h.stock[0]}));`, (dir) => {
    mkdirSync(join(dir, "desk", "grades"), { recursive: true });
    writeFileSync(join(dir, "desk", "grades", "legacy.json"), JSON.stringify({ stock: rows(3), benchmark: rows(3) }));
  });
  expect(result).toEqual({ version: 2, first: { date: "2026-08-01", close: 100 } });
});

useScoringConfig();

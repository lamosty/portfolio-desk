import { tmpdir } from "node:os";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../src/config";
import type { Candle } from "../src/calc/chart-range";
import { WILLIAMS_LIVE_FROM, williamsOutcomes, williamsR, williamsReading, williamsStats } from "../src/calc/williams-r";
import { LONG_ADJUSTMENT } from "../src/data/long-bars";
import { fetchWeeklyHistory, parseWeeklyHistory, weeklyCandles, williamsR14w, williamsScoreboard } from "../src/data/weekly-history";
import { withCachedData } from "../src/data/access";
import { withPoliteHttp } from "../src/data/polite-http";

const candles = (n: number): Candle[] => Array.from({ length: n }, (_, i) => ({ date: new Date(Date.UTC(2026, 0, 2 + i * 7)).toISOString().slice(0, 10), open: 100, close: 100, high: 110, low: 90, partial: false }));
test("14-week range top, bottom, middle, flat and incomplete highs", () => {
  const rows = candles(14);
  expect(williamsReading(rows).value).toBe(-50);
  rows[13]!.close = 110; expect(williamsReading(rows).value).toBe(0);
  rows[13]!.close = 90; expect(williamsReading(rows).value).toBe(-100);
  expect(williamsReading(rows.slice(1)).value).toBeNull();
  expect(williamsReading(rows.map(r => ({ ...r, high: 100, low: 100, close: 100 }))).value).toBeNull();
  rows[1]!.high = undefined; expect(williamsReading(rows).value).toBeNull();
});
test("events require 26 non-null prior readings and exclude any prior low reading, even a non-event", () => {
  const rows = candles(100);
  rows[38]!.close = 91;
  expect(williamsR(rows).record.events.count).toBe(0);
  rows[38]!.close = 100; rows[39]!.close = 91; rows[65]!.close = 91; rows[66]!.close = 91;
  expect(williamsR(rows).record.table.map(r => r.date)).toEqual([rows[39]!.date]);
  rows[20]!.high = undefined;
  expect(williamsR(rows).record.events.count).toBe(0);
  const near = candles(45); near[39]!.close = 92.08;
  expect(williamsR(near).record.events.count).toBe(0);
});
test("outcomes use future closes and lows, with separate complete horizons", () => {
  const rows = candles(40); rows[13]!.close = 120; rows[26]!.close = 80; rows[5]!.low = 70;
  const out = williamsOutcomes(rows, 0);
  expect(out.r13).toBeCloseTo(20); expect(out.r26).toBeCloseTo(-20);
  expect(out.drop13).toBeCloseTo(30); expect(out.up13).toBe(true); expect(out.up26).toBe(false);
  expect(williamsOutcomes(rows.slice(0, 14), 0).r26).toBeNull();
  rows[13]!.partial = true;
  expect(williamsOutcomes(rows, 0)).toEqual({ r13: null, r26: null, up13: null, up26: null, drop13: null });
  expect(williamsStats([out, { r13: null, r26: null, up13: null, up26: null, drop13: null }])).toMatchObject({ count: 2, complete13: 1, complete26: 1, medianR13: 20, medianR26: -20, shareUp13: 100, shareUp26: 0, medianDrop13: 30 });
});
test("losers use the raw nonpositive return and historical and live weeks split on the fixed date", () => {
  const rows = candles(110); rows[39]!.close = 91; rows[52]!.close = 90; rows[80]!.close = 91;
  const r = williamsR(rows);
  expect(r.record.losers).toEqual([rows[39]!.date]); expect(r.record.events.count).toBe(1);
  expect(r.live.events.count).toBe(1); expect(r.live.table[0]!.date).toBe(rows[80]!.date);
  expect(r.live.allWeeks.count).toBe(rows.filter(c => c.date >= WILLIAMS_LIVE_FROM).length);
  const boundary = candles(40); boundary[39]!.date = WILLIAMS_LIVE_FROM; boundary[39]!.close = 91;
  expect(williamsR(boundary).live.table[0]).toMatchObject({ date: WILLIAMS_LIVE_FROM, r13: null, r26: null, drop13: null });
  rows.at(-1)!.partial = true; rows.at(-1)!.close = 110;
  expect(williamsR(rows).current.value).toBe(0);
});

const payload = (symbol = "FICX") => ({ chart: { result: [{ meta: { symbol }, timestamp: ["2026-01-12", "2026-01-19", "2026-01-26", "2026-02-02"].map(d => Date.parse(`${d}T14:30:00Z`) / 1000), indicators: { quote: [{ open: [100, null, 100, 100], high: [110, 110, 110, 110], low: [90, 90, 90, 90], close: [100, 100, 100, 100] }] } }] } });
test("Yahoo monthly rows are refused instead of treated as weekly history", () => {
  const monthly = payload(); monthly.chart.result[0]!.timestamp = ["2026-01-01", "2026-02-01", "2026-03-01", "2026-04-01"].map(d => Date.parse(`${d}T14:30:00Z`) / 1000);
  monthly.chart.result[0]!.indicators.quote[0]!.open[1] = 100;
  expect(() => parseWeeklyHistory(monthly, "FICX", "2026-05-01")).toThrow("non-weekly");
});
test("Yahoo dates weeks by the last session, skips null/nonpositive rows, drops the current period and refuses wrong symbols or OHLC", () => {
  expect(parseWeeklyHistory(payload(), "FICX", "2026-02-04").map(c => c.date)).toEqual(["2026-01-16", "2026-01-30"]);
  expect(() => parseWeeklyHistory(payload("FICY"), "FICX", "2026-02-04")).toThrow("symbol");
  const bad = payload(); bad.chart.result[0]!.indicators.quote[0]!.high[0] = 95;
  expect(() => parseWeeklyHistory(bad, "FICX", "2026-02-04")).toThrow("OHLC");
  const zero = payload(); zero.chart.result[0]!.indicators.quote[0]!.close[0] = 0;
  expect(parseWeeklyHistory(zero, "FICX", "2026-02-04")).toHaveLength(1);
  const holiday = payload(); holiday.chart.result[0]!.timestamp = [Date.parse("2026-04-03T13:30:00Z") / 1000];
  expect(parseWeeklyHistory(holiday, "FICX", "2026-04-06")[0]!.date).toBe("2026-04-02");
});
test("weekly storage is private and atomic; splice replaces the first partial daily week and refuses a price-basis mismatch", async () => {
  mkdirSync(join(tmpdir(), "desk-williams/tmp"), { recursive: true });
  const dir = mkdtempSync(join(tmpdir(), "desk-williams/fixture-")), cfg = config(), previous = { dataDir: cfg.dataDir, omlDir: cfg.omlDir, ownTermsSources: cfg.ownTermsSources }, oldFetch = globalThis.fetch;
  cfg.ownTermsSources = ["yahoo"];
  cfg.dataDir = dir; cfg.omlDir = join(dir, "sources");
  try {
    const barsDir = join(dir, "market-history"); mkdirSync(barsDir);
    const daily = ["2026-01-14", "2026-01-16", "2026-01-20", "2026-01-23", "2026-01-26", "2026-01-30"].map(date => ({ date, open: 100, high: 105, low: 95, close: 100 }));
    writeFileSync(join(barsDir, "ficx.json"), JSON.stringify({ series: { TRADES: daily } }));
    expect(weeklyCandles("FICX", "2026-02-04").note).toContain("History from 2026-01-16 only");
    const full = payload(); full.chart.result[0]!.indicators.quote[0]!.open[1] = 100;
    globalThis.fetch = (async () => Response.json(full)) as unknown as typeof fetch;
    await expect(withCachedData(() => fetchWeeklyHistory("FICX", new AbortController().signal))).rejects.toThrow("page reads");
    await withPoliteHttp({ stateDir: join(dir, "http") }, () => fetchWeeklyHistory("FICX", new AbortController().signal));
    expect(statSync(join(dir, "weekly-history")).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, "weekly-history/FICX.json")).mode & 0o777).toBe(0o600);
    const weekly = weeklyCandles("FICX", "2026-02-04");
    expect(weekly.source).toContain("Yahoo"); expect(weekly.candles[0]!.high).toBe(110); expect(weekly.candles[1]!.high).toBe(105);
    expect(weekly.candles.map(c => c.date)).toEqual(["2026-01-16", "2026-01-23", "2026-01-30"]);
    writeFileSync(join(dir, "weekly-history/FICX.json"), JSON.stringify({ version: 1, symbol: "FICX", source: "Yahoo", fetchedAt: new Date().toISOString(), adjustment: LONG_ADJUSTMENT, weekly: parseWeeklyHistory(full, "FICX", "2026-02-04").map(c => ({ ...c, close: 102 })) }));
    expect(weeklyCandles("FICX", "2026-02-04").note).toContain("splice refused");
    expect(weeklyCandles("FICY", "2026-02-04").candles).toEqual([]);
    expect(williamsR14w().funds.every(f => "unavailable" in f)).toBe(true);
    expect(williamsScoreboard().funds.every(f => f.liveEvents === null)).toBe(true);
  } finally { globalThis.fetch = oldFetch; Object.assign(cfg, previous); }
});

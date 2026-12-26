import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { floorOutcome, historicalFloorEvents, summarizeFloorEvents, thinFloorEvents } from "../src/calc/floor-study";
import { floorRecord, floorStudySchema, readFloorRecord, writeFloorStudy } from "../src/data/floor-study";
import { renderChartSvg, CHART_NOTE } from "../src/chart-svg";
import type { FloorEvent } from "../src/floor-watch";
import type { Candle } from "../src/calc/chart-range";

const weeks = (n: number): Candle[] => Array.from({ length: n }, (_, i) => ({ date: new Date(Date.UTC(2020, 0, 3 + 7 * i)).toISOString().slice(0, 10), close: 100 + i, low: 99 + i, high: 101 + i, partial: false }));
const event = (week = "2020-01-03", kind: "near" | "broke" = "near"): FloorEvent => ({ symbol: "AAA", week, kind, zonePrice: 100, touches: 2, weeklyClose: 100, isHolding: false });
test("historical floors use each prefix only, with future floor formation unable to invent an earlier hit", () => {
  const history = weeks(130).map((c, i) => ({ ...c, close: i < 15 ? 150 : i < 19 ? 120 : 102, low: i === 15 || i === 19 ? 100 : i < 15 ? 145 : i < 19 ? 110 : 101, high: i < 15 ? 155 : i < 19 ? 125 : 104 }));
  const early = historicalFloorEvents("AAA", history.slice(0, 67)), all = historicalFloorEvents("AAA", history);
  expect(early).toHaveLength(0); expect(all.length).toBeGreaterThan(0);
  expect(all.filter(e => e.week <= history[66]!.date)).toEqual(early);
  const changedFuture = history.map((c, i) => i > 100 ? { ...c, low: 30, close: 40, high: 50 } : c);
  expect(historicalFloorEvents("AAA", changedFuture).filter(e => e.week <= history[100]!.date)).toEqual(all.filter(e => e.week <= history[100]!.date));
});
test("eight-week grouping crosses event kinds and price drift, while distinct zones and symbols remain", () => {
  const candles = weeks(10), first = event(candles[0]!.date);
  const grouped = thinFloorEvents([first, { ...event(candles[1]!.date, "broke"), zonePrice: 101 }, { ...event(candles[2]!.date), zonePrice: 80 },
    { ...event(candles[3]!.date), symbol: "BBB" }, event(candles[7]!.date), event(candles[8]!.date)]);
  expect(grouped.map(e => [e.symbol, e.zonePrice, e.week])).toEqual([["AAA", 100, candles[0]!.date], ["AAA", 80, candles[2]!.date], ["BBB", 100, candles[3]!.date], ["AAA", 100, candles[8]!.date]]);
});
test("returns, benchmark excess, holds and reclaims require complete weekly calendar windows", () => {
  const history = weeks(28), qqq = history.map(c => ({ ...c, close: 100 }));
  const outcome = floorOutcome(event(), history, qqq, 4)!;
  expect(outcome.rawPct).toBeCloseTo(4); expect(outcome.qqqExcessPp).toBeCloseTo(4); expect(outcome).toMatchObject({ held: true, reclaimed: true });
  expect(floorOutcome(event(), history.slice(0, 4), qqq, 4)).toBeNull();
  expect(floorOutcome(event(), history.filter((_, i) => i !== 2), qqq, 4)).toBeNull();
  expect(floorOutcome(event(), history, qqq.filter((_, i) => i !== 2), 4)).toBeNull();
  expect(floorOutcome(event(), history.map((c, i) => i === 4 ? { ...c, partial: true } : c), qqq, 4)).toBeNull();
  const broken = history.map((c, i) => ({ ...c, close: i === 1 ? 99 : c.close }));
  expect(floorOutcome(event(), broken, qqq, 4)?.held).toBe(false);
  expect(floorOutcome(event(undefined, "broke"), history.map(c => ({ ...c, close: 99 })), qqq, 4)?.reclaimed).toBe(false);
});
test("each horizon has its own full-window count and seeded matched random-week baseline", () => {
  const history = weeks(110), qqq = history.map(c => ({ ...c, close: 100 })), histories = new Map([["AAA", history]]);
  const events = [event(history[52]!.date), event(history[90]!.date), event(history[104]!.date)];
  const summary = summarizeFloorEvents(events, histories, qqq), near = summary.near!;
  expect([near.horizons[4]!.cases, near.horizons[13]!.cases, near.horizons[26]!.cases]).toEqual([3, 2, 1]);
  expect(near.horizons[13]!.random.cases).toBe(2); expect(near.horizons[13]!.random.repetitions).toBe(1000);
  expect(near.horizons[13]!.random.qqqExcessPp).not.toBeNull();
  expect(summarizeFloorEvents(events, histories, qqq)).toEqual(summary);
  expect(summarizeFloorEvents(events, histories, history.map(c => ({ ...c, date: `${Number(c.date.slice(0, 4)) - 10}${c.date.slice(4)}` }))).near!.horizons[4]!.cases).toBe(0);
});
function savedSummary() {
  const history = weeks(110), qqq = history.map(c => ({ ...c, close: 100 })), histories = new Map([["AAA", history]]);
  return floorStudySchema.parse({ version: 1, studyDate: "2020-12-31", descriptive: true, survivorshipBias: true, universeSymbols: 1, horizonWeeks: [4, 13, 26], eventSpacingWeeks: 8, method: "Fictional saved prefixes, matched random weeks.",
    historical: summarizeFloorEvents([event(history[52]!.date)], histories, qqq), live: summarizeFloorEvents([event(history[52]!.date, "broke"), event(history[107]!.date)], histories, qqq) });
}
test("live grading is separate, excludes immature windows, and summary storage is private and validated", () => {
  const root = mkdtempSync(join(tmpdir(), "floor-study-"));
  try {
    const file = join(root, "summary.json"), summary = writeFloorStudy(savedSummary(), file);
    expect(summary.live.broke.horizons[26].cases).toBe(1); expect(summary.live.near.horizons[4].cases).toBe(0);
    expect(summary.historical.broke.events).toBe(0); expect(summary.live.near.events).toBe(1);
    expect(floorStudySchema.parse(JSON.parse(readFileSync(file, "utf8")))).toEqual(summary);
    expect(statSync(file).mode & 0o777).toBe(0o600); expect(readFloorRecord(file)).toContain("no tested edge"); expect(readFloorRecord(join(root, "absent"))).toBeUndefined();
    expect(() => writeFloorStudy({ ...summary, survivorshipBias: false }, file)).toThrow();
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("caption keeps the pattern caveat and only qualifies floor results with 100 positive cases at both longer horizons", () => {
  const summary = savedSummary(), plain = floorRecord(summary), candles = weeks(30);
  expect(plain).toContain("random weeks ");
  const render = (floorRecord?: string) => renderChartSvg({ symbol: "AAA", timeframe: "weekly", candles, floorRecord });
  expect(plain).toContain("no tested edge"); expect(plain).toContain("of 1"); expect(render()).not.toContain("data-floor-record");
  const svg = render(plain).replace(/<[^>]*>/g, "").replaceAll("\n", " ").replaceAll("&apos;", "'"); expect(svg).toContain(CHART_NOTE); expect(svg).toContain(plain);
  for (const h of [13, 26] as const) { summary.historical.near.horizons[h].cases = 100; summary.historical.near.horizons[h].excessOverRandomPp = .1; }
  expect(floorRecord(summary)).toContain("measured, not proven"); expect(floorRecord(summary)).toContain("(100)");
  summary.historical.near.horizons[26].cases = 99; expect(floorRecord(summary)).toContain("no tested edge");
  summary.historical.near.horizons[26].cases = 100; summary.historical.near.horizons[26].excessOverRandomPp = 0;
  expect(floorRecord(summary)).toContain("no tested edge");
});

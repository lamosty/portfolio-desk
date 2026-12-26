import { expect, test } from "bun:test";
import { deskUpVolumeDays, fundDirectionDays, marketDirectionOutcomes, marketDirectionReading } from "../src/calc/market-direction";
import type { Bar } from "../src/data/bars";

const calendar = Array.from({ length: 480 }, (_, index) => new Date(Date.UTC(2023, 0, index + 1)).toISOString().slice(0, 10));
const bars = (closes: readonly number[], volume = (index: number) => 100 + index): Bar[] =>
  closes.map((close, index) => ({ date: calendar[index]!, close, low: close - .5, volume: volume(index) }));

test("follow-through thresholds first fire independently from day 4 and restart after an intraday undercut", () => {
  const history = bars([...Array(252).fill(100), 75, 76, 78, 80, 80.8, 82, 84, 86, 86, 87, 87, 86, 88, 100, 90, 91]);
  history[259]!.low = 73;
  const days = fundDirectionDays(calendar.slice(0, history.length), history);
  expect(days[251]!.followThrough).toEqual({ 1: null, 1.25: null, 1.7: null });
  expect(days[252]).toMatchObject({ correctionLow: 74.5, rallyDay: null });
  expect(days[254]).toMatchObject({ rallyDay: 2, followThrough: { 1: false, 1.25: false, 1.7: false } });
  expect(days[256]).toMatchObject({ rallyDay: 4, followThrough: { 1: true, 1.25: false, 1.7: false } });
  expect(days[257]!.followThrough).toEqual({ 1: false, 1.25: true, 1.7: false });
  expect(days[258]!.followThrough).toEqual({ 1: false, 1.25: false, 1.7: true });
  expect(days[259]).toMatchObject({ correctionLow: 73, rallyDay: null, followThrough: { 1: false, 1.25: false, 1.7: false } });
  expect(days[260]!.rallyDay).toBeNull();
  expect(days[261]!.rallyDay).toBe(1);
  expect(days[264]).toMatchObject({ rallyDay: 4, followThrough: { 1: true, 1.25: true, 1.7: true } });
  expect(days[266]).toMatchObject({ correctionLow: 89.5, rallyDay: null });
  expect(days[267]!.rallyDay).toBe(1);
});

test("a missing volume comparison leaves the first follow-through uncertain", () => {
  const history = bars([...Array(252).fill(100), 75, 76, 78, 80, 82, 82, 84, 86]);
  history[256]!.volume = undefined;
  const days = fundDirectionDays(calendar.slice(0, history.length), history);
  expect(days.slice(256).map(day => day.followThrough[1.25])).toEqual([null, false, null, false]);
  const gapped = history.filter((_, index) => index !== 255);
  const gapDays = fundDirectionDays(calendar.slice(0, history.length), gapped);
  expect(gapDays[258]).toMatchObject({ rallyDay: null, followThrough: { 1: null, 1.25: null, 1.7: null } });
  history[255]!.low = undefined;
  const missingLow = fundDirectionDays(calendar.slice(0, history.length), history);
  expect(missingLow[258]).toMatchObject({ rallyDay: null, followThrough: { 1: null, 1.25: null, 1.7: null } });
});

test("distribution clusters trigger only on a crossing within a trailing 25-session window", () => {
  const declines = new Set([2, 3, 4, 5, 26, 30, 31, 32, 33]);
  let close = 100;
  const history = bars(Array.from({ length: 36 }, (_, index) => declines.has(index) ? close *= .998 : close));
  const days = fundDirectionDays(calendar.slice(0, history.length), history);
  expect(days[24]!.distributionCount).toBeNull();
  expect(days[25]!.distributionCount).toBe(4);
  expect(days[26]).toMatchObject({ distributionCount: 5, distributionCluster: true });
  expect(days[27]).toMatchObject({ distributionCount: 4, distributionCluster: false });
  expect(days[33]).toMatchObject({ distributionCount: 5, distributionCluster: true });
  expect(days[34]).toMatchObject({ distributionCount: 5, distributionCluster: false });
  history[33]!.volume = history[32]!.volume;
  expect(fundDirectionDays(calendar.slice(0, history.length), history)[33]).toMatchObject({ distributionDay: false, distributionCount: 4 });
});

test("desk volume needs 1,000 paired closes and uses current share volume", () => {
  const dates = ["2025-12-30", "2025-12-31", "2026-01-02", "2026-01-05"];
  const history = (closes: number[], volumes: (number | undefined)[]) =>
    dates.flatMap((date, i) => closes[i] ? [{ date, close: closes[i]!, volume: volumes[i] }] : []);
  const up = history([10, 11, 0, 20], [70, 100, 0, 1000]);
  const down = history([8, 7, 7, 7], [30, 10, 300, 300]);
  const flat = history([20, 20, 21, 21], [500, 500, 20, 500]);
  const missing = history([5, 4, 6, 7], [60, undefined, undefined, undefined]);
  const moves = [up, down, flat, missing];
  const unchanged = history([30, 30, 30, 30], [50, 50, 50, 50]);
  const fillers = Array.from({ length: 997 }, () => unchanged);
  expect(deskUpVolumeDays(dates, moves).days[1]).toMatchObject({ pairedSymbols: 4, tenToOne: null });
  const belowFloor = deskUpVolumeDays(dates, [...moves, ...fillers.slice(1)]);
  expect(belowFloor.days[2]).toMatchObject({ pairedSymbols: 999, tenToOne: null });
  const { days, pairedByYear } = deskUpVolumeDays(dates, [...moves, ...fillers]);
  expect(days[1]).toMatchObject({ pairedSymbols: 1001, volumeSymbols: 1000, upVolume: 100, downVolume: 10, tenToOne: true });
  expect(days[2]).toMatchObject({ pairedSymbols: 1000, volumeSymbols: 999, upVolume: 20, downVolume: 0, tenToOne: true });
  expect(days[3]).toMatchObject({ pairedSymbols: 1000, upVolume: 0, downVolume: 0, tenToOne: null });
  expect(pairedByYear).toEqual({ "2025": 1001, "2026": 1000 });
  expect(marketDirectionReading(new Map([["FICX", fundDirectionDays(dates, flat)]]), days)).toMatchObject({
    asOf: dates[3], funds: [{ symbol: "FICX", latest: { date: dates[3] } }], upVolume: days[3],
  });
});

test("20- and 60-session cohorts thin separately and require complete forward closes", () => {
  const benchmark = bars(Array.from({ length: 150 }, () => 100));
  const own = benchmark.filter((_, index) => index !== 45);
  const signal = new Set([0, 19, 20, 40, 60, 80, 120, 144].map(index => calendar[index]!));
  const flags = new Map([...signal].map(date => [date, true]));
  const { horizons } = marketDirectionOutcomes("FICX", own, benchmark, calendar[0]!, {
    1: flags, 1.25: new Map(), 1.7: new Map(), deskUpVolume: new Map(), distributionCluster: new Map(),
  }, signal);
  const [short, long] = horizons.map(row => row.full);
  expect(short!.signals[0]).toMatchObject({ detected: 8, completeBeforeThinning: 6, count: 5, matchedCount: 0 });
  expect(short!.signals[0]!.cases.map(row => row.date)).toEqual([0, 20, 60, 80, 120].map(index => calendar[index]!));
  expect(long!.signals[0]!.cases.map(row => row.date)).toEqual([calendar[60]!]);
  expect(long!.breadthWashout.cases.map(row => row.date)).toEqual([calendar[60]!]);
});

test("matching uses only known non-signal controls in the market bucket and period", () => {
  const history = bars(Array.from({ length: 480 }, (_, i) => 100 * 1.01 ** i));
  history[275]!.close *= .75;
  history[320]!.close *= .98;
  history[411]!.close *= 1.10;
  const flags = new Map<number, boolean | null>([[100, true], [255, true], [391, true], [250, false], [276, false], [300, false], [435, false], [440, null]]);
  const dated = new Map([...flags].map(([i, flag]) => [calendar[i]!, flag]));
  const { horizons } = marketDirectionOutcomes("FICY", history, history, calendar[0]!, {
    1: dated, 1.25: new Map(), 1.7: new Map(), deskUpVolume: new Map(), distributionCluster: dated,
  }, new Set([calendar[391]!]));
  const full = horizons[0]!.full.signals[0]!, recent = horizons[0]!.recent.signals[0]!;
  const forward = (index: number) => 100 * (history[index + 20]!.close / history[index]!.close - 1);
  const baseline = (forward(300) + forward(435)) / 2;
  expect(full).toMatchObject({ count: 3, matchedCount: 2, falseAlarms: 1, falseAlarmRatePct: 33.3333 });
  expect(full.cases.map(row => row.controls)).toEqual([0, 2, 2]);
  expect(full.controlMeanPct).toBeCloseTo(baseline, 4);
  expect(full.excessMeanPctPoints).toBeCloseTo((forward(255) + forward(391)) / 2 - baseline, 4);
  expect(full.interval95!.lowerPctPoints).toBeCloseTo(forward(255) - baseline, 4);
  expect(full.interval95!.upperPctPoints).toBeCloseTo(forward(391) - baseline, 4);
  expect(horizons[0]!.full.signals.at(-1)!.falseAlarms).toBe(2);
  expect(recent).toMatchObject({ count: 1, matchedCount: 1, falseAlarms: 0, interval95: null, versusWashout: "about the same" });
  expect(recent.cases.map(row => row.controls)).toEqual([1]);
  expect(recent.controlMeanPct).toBeCloseTo(forward(435), 4);
});

test("worst tenth averages exactly a tenth of the cases and zero returns do not count as positive", () => {
  const closes = Array<number>(221).fill(100);
  [.8, .9, 1, ...Array(8).fill(1.01)].forEach((factor, i) => { closes[(i + 1) * 20] = closes[i * 20]! * factor; });
  const history = bars(closes);
  const flags = new Map(history.filter((_, i) => i < 220 && i % 20 === 0).map(bar => [bar.date, true]));
  const { horizons } = marketDirectionOutcomes("FICY", history, history, calendar[0]!, {
    1: flags, 1.25: new Map(), 1.7: new Map(), deskUpVolume: new Map(), distributionCluster: new Map(),
  }, new Set());
  expect(horizons[0]!.full.signals[0]).toMatchObject({ count: 11, hitRatePct: 72.7273, worstTenthMeanPct: -19.0909, falseAlarmRatePct: 18.1818 });
  expect(horizons[0]!.full.signals[1]!.worstTenthMeanPct).toBeNull();
});

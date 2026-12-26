import { expect, test } from "bun:test";
import type { Bar } from "../src/data/bars";
import { scoreTimeFlagSample, summarizeTimeFlagSamples } from "../src/calc/time-flag-study";

const windowFor = (start: string, count = 60) => Array.from({ length: count }, (_, i) => ({
  date: new Date(Date.parse(start) + i * 864e5).toISOString().slice(0, 10), open: 100, close: 100,
}));
const indexBars = (bars: Bar[]) => new Map(bars.map(bar => [bar.date, { ...bar, close: 100 }]));
const entry = (index = 0) => ({ index, price: 100, benchmarkPhase: "close" as const });

test("counts the fill session, excludes +3%, and reports the prior-stop and tight bands separately", () => {
  const almost = windowFor("2032-01-01");
  almost[18]!.close = 93;
  almost[19]!.close = 97;
  almost[20]!.close = 104;
  const threshold = windowFor("2032-04-01");
  threshold[19]!.close = 103;
  const down = windowFor("2032-07-01");
  down[19]!.close = 92;
  const samples = [almost, threshold, down].map(bars => scoreTimeFlagSample(bars, [entry()], indexBars(bars)));
  const { action, forward, passes } = summarizeTimeFlagSamples(samples);
  expect(forward.flagged.count).toBe(2);
  expect(forward.unflagged.count).toBe(1);
  expect(action.inBand.count).toBe(1);
  expect(action.noPriorStop.count).toBe(1);
  expect(action.full.months).toBe(2);
  expect(action.full.mean95Pp?.[0]).toBeGreaterThan(0);
  expect(passes).toBe(false);
});

test("uses the next open, includes both cost sides, and falls back to the available Treasury fund", () => {
  const bars = windowFor("2032-01-01");
  bars[20]!.open = 95;
  bars[59]!.close = 110;
  const bil = new Map([[bars[20]!.date, { ...bars[20]!, open: 100 }], [bars[59]!.date, { ...bars[59]!, close: 101 }]]);
  const sample = scoreTimeFlagSample(bars, [entry()], indexBars(bars), { BIL: bil });
  const result = summarizeTimeFlagSamples([sample]);
  expect(result.action.full.meanSellAdvantagePp).toBeCloseTo((95 * 1.01 - 110) * 0.999 / 1.001, 3);
  expect(result.action.full.cashSources).toEqual({ SGOV: 0, BIL: 1, flat4Pct: 0 });
  expect(result.action.full.mean95Pp).toBeNull();
  expect(result.forward.flagged.meanExcessPp).toBeCloseTo(10);
});

test("counts a later entry when an earlier window is incomplete, then reserves the complete window", () => {
  const bars = windowFor("2032-01-01", 130);
  const damaged = [...bars] as (Bar | undefined)[];
  damaged[0] = undefined;
  const sample = scoreTimeFlagSample(damaged, [entry(0), entry(1), entry(60), entry(61), entry(95)], indexBars(bars));
  expect(sample.cases.map(c => c.date)).toEqual([bars[1]!.date, bars[61]!.date]);
  expect(sample.dropped).toEqual({ overlap: 2, beyondLastBar: 0, missingSession: 1, missingPrice: 0, missingBenchmark: 0 });
});

test("splits flagged entries at their median entry date and keeps same-day flags together", () => {
  const samples = ["2032-01-01", "2034-01-01", "2034-02-01", "2034-02-01", "2034-03-01", "2034-04-01"]
    .map(day => {
      const bars = windowFor(day);
      return scoreTimeFlagSample(bars, [entry()], indexBars(bars));
    });
  const unflagged = windowFor("2031-01-01");
  unflagged[19]!.close = 103;
  const result = summarizeTimeFlagSamples([...samples, scoreTimeFlagSample(unflagged, [entry()], indexBars(unflagged))]);
  expect(result.midpoint).toBe("2034-02-01");
  expect([result.action.earlier.count, result.action.recent.count]).toEqual([4, 2]);
});

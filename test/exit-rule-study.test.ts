import { expect, test } from "bun:test";
import { alignExitBars, breakoutEntries, openingBuys, scoreExitSample, summarizeExitSamples,
  type ExitEntry, type ExitMarket, type ExitStudyCase, type HoldingEvent } from "../src/calc/exit-rule-study";
import type { Bar } from "../src/data/bars";

const bars = (n: number, start = 0): Bar[] => Array.from({ length: n }, (_, i) => ({
  date: new Date(Date.UTC(2020, 0, i + start + 1)).toISOString().slice(0, 10), open: 100, close: 100,
}));
const byDate = (rows: Bar[]) => new Map(rows.map(bar => [bar.date, bar]));
const entry = (index = 0, benchmarkPhase: ExitEntry["benchmarkPhase"] = "open"): ExitEntry => ({ index, price: 100, benchmarkPhase });

test("a 252-close tie signals using only the last 251 preceding closes and enters at the next open", () => {
  const history = bars(256);
  history[0]!.close = 200;
  history[253]!.open = 116;
  expect(breakoutEntries(history)[0]).toEqual({ index: 253, price: 116, benchmarkPhase: "open" });
  expect(breakoutEntries(bars(252))).toEqual([{ index: 252, price: undefined, benchmarkPhase: "open" }]);
  const sessions = history.map(bar => bar.date);
  expect(breakoutEntries(alignExitBars(history.filter((_, index) => index !== 6), sessions))).toEqual([]);
});

const markets = (rows: Bar[]): ExitMarket => ({ sp500: byDate(rows), nasdaq100: byDate(rows.map(bar => ({ ...bar }))) });
const soldAt = (open: number) => (open * 0.999 / 100.1 - 1) * 100;

test("inclusive close lines, day 20 and holds all fill at their specified next open", () => {
  const history = bars(121), market = markets(bars(121));
  history[1]!.close = 93;
  history[2]!.open = 86;
  history[2]!.close = 90;
  history[3]!.open = 81;
  history[19]!.close = 99;
  history[20]!.open = 97;
  history[59]!.close = 125;
  history[60]!.open = 111;
  market.sp500.get(history[60]!.date)!.open = 105;
  market.nasdaq100.get(history[60]!.date)!.open = 108;
  const comparison = scoreExitSample("FICX", history, [entry()], market).cases[0]!.outcomes[60]!;
  expect(comparison.outcomes.line7.stockGainPct).toBeCloseTo(soldAt(86));
  expect(comparison.outcomes.line10.stockGainPct).toBeCloseTo(soldAt(81));
  expect(comparison.outcomes.timeStop.stockGainPct).toBeCloseTo(soldAt(97));
  expect(comparison.outcomes.hold.returnPct).toBeCloseTo(soldAt(111));
  expect(comparison.benchmarks.sp500).toBeCloseTo(5);
  expect(comparison.benchmarks.nasdaq100).toBeCloseTo(8);
});

test("a 20% close arms only the dynamic lines for the following close", () => {
  const history = bars(121), market = markets(bars(121));
  history[3]!.close = 119.99;
  history[4]!.close = 98;
  history[5]!.open = 95;
  history[6]!.close = 120;
  history[7]!.close = 100;
  history[8]!.open = 90;
  history[59]!.close = 85;
  history[60]!.open = 80;
  const [grade] = scoreExitSample("FICX", history, [entry()], market).cases;
  for (const rule of ["breakEven7", "breakEven10"] as const) {
    expect(grade?.outcomes[60]?.outcomes[rule].stockGainPct).toBeCloseTo(soldAt(90));
  }
  expect(grade?.outcomes[60]?.outcomes.line7.stockGainPct).toBeCloseTo(soldAt(80));
  expect(grade?.outcomes[120]?.outcomes.line7.stockGainPct).toBeCloseTo(soldAt(80));
});

test("static lines retain their thresholds and proceeds carry to the shared end", () => {
  const history = bars(121), market = markets(bars(121));
  history[0]!.close = 125;
  history[1]!.close = 100;
  history[2]!.close = 85;
  history[3]!.open = 82;
  history[3]!.close = 80;
  history[4]!.open = 72;
  history[4]!.close = 75;
  history[5]!.open = 74;
  market.BIL = byDate([{ ...history[3]!, open: 100 }, { ...history[60]!, open: 101 }]);
  const { outcomes } = scoreExitSample("FICY", history, [entry()], market).cases[0]!.outcomes[60]!;
  expect(outcomes.line15.stockGainPct).toBeCloseTo(soldAt(82));
  expect(outcomes.line15.returnPct).toBeCloseTo((100 + soldAt(82)) * 1.01 - 100);
  expect(outcomes.line15.cashSource).toBe("BIL");
  expect(outcomes.line20.stockGainPct).toBeCloseTo(soldAt(72));
  expect(outcomes.line20.returnPct).toBeCloseTo((100 + soldAt(72)) * 1.04 ** (56 / 365) - 100);
  expect(outcomes.line20.cashSource).toBe("flat4Pct");
  expect(outcomes.line25.stockGainPct).toBeCloseTo(soldAt(74));
});

test("annual rules share one end strictly after 366 days and tax short sales inside it", () => {
  const history = bars(521), market = markets(bars(521));
  history[1]!.close = 90;
  history[2]!.open = 105;
  history[366]!.open = 70;
  history[367]!.open = 130;
  history[367]!.close = 166;
  market.sp500.get(history[367]!.date)!.open = 110;
  const sample = scoreExitSample("FICX", history, [entry(), entry(120), entry(400)], market);
  expect(sample.cases).toHaveLength(3);
  const annual = sample.cases[0]!.outcomes.over366Days!;
  expect(annual.benchmarks.sp500).toBeCloseTo(10);
  expect(annual.outcomes.hold.returnPct).toBeCloseTo(soldAt(130));
  expect(annual.outcomes.hold.taxableSaleYear).toBeNull();
  expect(annual.outcomes.line7.stockGainPct).toBeCloseTo(soldAt(105));
  expect(annual.outcomes.line7.taxableSaleYear).toBe(2020);
  expect(sample.yearDropped).toMatchObject({ overlap: 1, beyondLastBar: 1 });
});

test("a broker date is a signal and the next entry open starts the day-20 count", () => {
  const history = bars(122), market = markets(bars(122));
  history[0]!.close = 90;
  history[1]!.open = 90;
  history[19]!.close = 110;
  history[20]!.close = 89;
  history[21]!.open = 98;
  const [dateSignal, nextOpen] = [entry(0, "close"), entry(1)];
  expect(scoreExitSample("FICX", history, [dateSignal!], market).dropped.missingEntryPrice).toBe(1);
  const [simulation] = scoreExitSample("FICX", history, [nextOpen!], market).cases;
  expect(simulation?.date).toBe(history[1]!.date);
  expect(simulation?.outcomes[60]?.outcomes.timeStop.stockGainPct).toBeCloseTo((98 * 0.999 / (90 * 1.001) - 1) * 100);
});

test("the short horizons share complete 120-session windows, allowing a shared end and entry open", () => {
  const history = bars(361), market = markets(bars(361));
  const sample = scoreExitSample("FICX", history, [0, 119, 120, 240, 242].map(index => entry(index)), market);
  expect(sample.cases.map(c => c.date)).toEqual([history[0]!.date, history[120]!.date, history[240]!.date]);
  expect(sample.dropped.overlap).toBe(2);
  expect(scoreExitSample("FICX", history, [entry(241)], market).dropped.beyondLastBar).toBe(1);
  delete market.nasdaq100.get(history[60]!.date)!.open;
  expect(scoreExitSample("FICY", history, [entry()], market).dropped.missingBenchmarkPrice).toBe(1);
  history[59]!.close = 90;
  delete history[60]!.open;
  expect(scoreExitSample("FICX", history, [entry()], markets(bars(361))).dropped.missingExitOpen).toBe(1);
});

test("annual tax netting uses the sale year, floors a loss year at zero and preserves per-case tails", () => {
  const sample = (symbol: string, offset: number, open: number) => {
    const history = bars(121, offset), market = markets(bars(121, offset));
    history[60]!.open = open;
    return scoreExitSample(symbol, history, [entry()], market);
  };
  const gain = sample("FICX", 0, 130), offset = sample("FICY", 25, 90), nextYear = sample("FICY", 366, 80);
  const hold = summarizeExitSamples([gain, offset, nextYear], false).rows[0]!.hold.returns;
  const aggregate = soldAt(130) + soldAt(90) + soldAt(80);
  expect(hold.beforeTax.meanPct).toBeCloseTo(aggregate / 3);
  expect(hold.afterTax33.meanPct).toBeCloseTo((aggregate - 0.33 * (soldAt(130) + soldAt(90))) / 3);
  expect(hold.afterTax40.meanPct).toBeCloseTo((aggregate - 0.40 * (soldAt(130) + soldAt(90))) / 3);
  expect(hold.afterTax33.approximate.medianPct).toBeCloseTo(soldAt(90));
  expect(hold.afterTax40.approximate.worstTenthPct).toBeCloseTo(soldAt(80));
});

test("inference reports both cluster intervals and requires a positive held-out after-tax result", () => {
  const history = bars(121), market = markets(bars(121));
  history[19]!.close = 95;
  history[20]!.open = 110;
  history[60]!.open = 90;
  const winning = scoreExitSample("FICX", history, [entry()], market);
  const base = winning.cases[0]!;
  const cases: ExitStudyCase[] = Array.from({ length: 10 }, (_, index) => ({
    ...base, symbol: index % 2 === 0 ? "FICX" : "FICY",
    date: `2022-${String(1 + Math.floor(index / 2)).padStart(2, "0")}-03`,
  }));
  const winningSummary = summarizeExitSamples([{ ...winning, cases }], true);
  expect(winningSummary.inferenceTest?.variants).toBe(24);
  const row = winningSummary.rows[0]!;
  const stop = row.alternatives.find(rule => rule.rule === "timeStop")!;
  expect([row.trainingCount, row.heldOutCount]).toEqual([6, 4]);
  expect(stop.inference?.symbol.count).toBe(2);
  expect(stop.inference?.month.count).toBe(3);
  expect(stop.inference?.adjusted?.low).toBeGreaterThan(0);
  expect(stop.inference?.passes).toBe(true);

  history[60]!.open = 130;
  const losing = scoreExitSample("FICX", history, [entry()], market).cases[0]!;
  const mixed = cases.map((item, index) => index < 6 ? item : { ...item, outcomes: losing.outcomes });
  const rejected = summarizeExitSamples([{ ...winning, cases: mixed }], true).rows[0]!.alternatives.find(rule => rule.rule === "timeStop")!;
  expect(rejected.inference?.adjusted?.low).toBeGreaterThan(0);
  expect(rejected.inference?.heldOutPp).toBeLessThan(0);
  expect(rejected.inference?.passes).toBe(false);
});

test("broker holding episodes use opening-order average fills and account for transfers and splits", () => {
  const fill = (day: number, attributes: Partial<Extract<HoldingEvent, { kind: "fill" }>> = {}): HoldingEvent => ({
    kind: "fill", key: "FICX", symbol: "FICX", date: bars(10)[day]!.date, currency: "USD", side: "BUY", quantity: 1, price: 100, ...attributes,
  });
  const openingOrder = "fictional-order";
  const events: HoldingEvent[] = [fill(0, { openClose: "C" }), fill(1, { order: openingOrder }),
    fill(1, { order: openingOrder, price: 106, quantity: 2 }), fill(1, { order: "another-order", price: 70 }),
    { kind: "split", key: "FICX", symbol: "FICX", date: bars(10)[2]!.date, quantity: 2 },
    fill(3, { side: "SELL", quantity: 8 }), { kind: "transfer", key: "FICX", symbol: "FICX", date: bars(10)[4]!.date, quantity: 1 },
    fill(5), fill(6, { side: "SELL", quantity: 2 }), fill(7, { price: 90 })];
  expect(openingBuys(events).map(buy => [buy.date, buy.price])).toEqual([[bars(10)[1]!.date, 104], [bars(10)[7]!.date, 90]]);
});

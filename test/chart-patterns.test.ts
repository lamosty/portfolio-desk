import { expect, test } from "bun:test";
import { chartPatterns, zigzag, type Pattern } from "../src/calc/chart-patterns";
import { levelReactions } from "../src/calc/level-reactions";
import { eventWindows, statistics, eventCohorts } from "../src/calc/event-study";
import type { Bar } from "../src/data/bars";

function series(values: number[]): Bar[] {
  return values.map((close, i) => ({ date: new Date(Date.UTC(2020, 0, 1 + i)).toISOString().slice(0, 10), open: close, high: close + .2, low: close - .2, close, volume: 1000, complete: true }));
}
function knots(points: number[], sessions = 6) {
  const values: number[] = Array(20).fill(points[0]);
  for (let p = 1; p < points.length; p++) for (let j = 1; j <= sessions; j++) values.push(points[p - 1]! + (points[p]! - points[p - 1]!) * j / sessions);
  return values;
}
const mirror = (v: number[]) => v.map(x => 200 - x);
const double = knots([110, 90, 105, 91, 108]);
const head = knots([120, 100, 110, 90, 110, 100, 116]);
const fib = knots([110, 90, 120, 107, 113]);
const macd = [...Array.from({ length: 50 }, (_, i) => 120 - i), ...Array.from({ length: 30 }, (_, i) => 71 + i * .1)];
const squeeze = [...Array.from({ length: 145 }, (_, i) => 100 + Math.sin(i) * Math.max(.1, 10 - i * .08)), 100, 100, 100, 110];
const cross = [...Array(205).fill(100), ...Array(60).fill(90), ...Array(60).fill(120)];
const vwap = knots([110, 90, 120, 100, 110, 106, 114]);
const flat = Array(330).fill(100);
const fixtures: { pattern: Pattern; shape: number[]; miss: number[] }[] = [
  { pattern: "double_bottom", shape: double, miss: knots([110, 90, 105, 97, 108]) },
  { pattern: "double_top", shape: mirror(double), miss: mirror(knots([110, 90, 105, 97, 108])) },
  { pattern: "inverse_head_shoulders", shape: head, miss: knots([120, 100, 110, 102, 110, 100, 116]) },
  { pattern: "head_shoulders", shape: mirror(head), miss: mirror(knots([120, 100, 110, 102, 110, 100, 116])) },
  { pattern: "fibonacci_bull", shape: fib, miss: knots([110, 90, 120, 99, 113]) },
  { pattern: "fibonacci_bear", shape: mirror(fib), miss: mirror(knots([110, 90, 120, 99, 113])) },
  { pattern: "ichimoku_bull", shape: [...Array(100).fill(100), 99, 101], miss: [...Array(100).fill(100), 99, 100] },
  { pattern: "ichimoku_bear", shape: [...Array(100).fill(100), 101, 99], miss: [...Array(100).fill(100), 101, 100] },
  { pattern: "macd_bull", shape: macd, miss: Array.from({ length: 80 }, (_, i) => 120 - i) },
  { pattern: "macd_bear", shape: mirror(macd), miss: mirror(Array.from({ length: 80 }, (_, i) => 120 - i)) },
  { pattern: "bollinger_bull", shape: squeeze, miss: [...squeeze.slice(0, -1), 100] },
  { pattern: "bollinger_bear", shape: mirror(squeeze), miss: mirror([...squeeze.slice(0, -1), 100]) },
  { pattern: "golden_cross", shape: cross, miss: [...Array(205).fill(100), ...Array(120).fill(90)] },
  { pattern: "death_cross", shape: mirror(cross), miss: mirror([...Array(205).fill(100), ...Array(120).fill(90)]) },
  { pattern: "anchored_vwap_bull", shape: vwap, miss: knots([110, 90, 120, 100, 110, 106, 106]) },
  { pattern: "anchored_vwap_bear", shape: mirror(vwap), miss: mirror(knots([110, 90, 120, 100, 110, 106, 106])) },
  { pattern: "rsi_recovery", shape: [...Array(20).fill(100), ...Array.from({ length: 20 }, (_, i) => 99 - i), 82, 85, 90], miss: [...Array(20).fill(100), ...Array.from({ length: 20 }, (_, i) => 99 - i), 80, 80, 80] },
];
for (const { pattern, shape, miss } of fixtures) {
  test(`${pattern}: textbook confirmation and near miss`, () => {
    expect(chartPatterns(series(shape)).some(s => s.pattern === pattern)).toBe(true);
    expect(chartPatterns(series(miss)).some(s => s.pattern === pattern)).toBe(false);
    expect(chartPatterns(series(flat)).some(s => s.pattern === pattern)).toBe(false);
  });
  test(`${pattern}: every prefix equals the full run through that date`, () => {
    const bars = series(shape), full = chartPatterns(bars);
    // Every prefix, including dates BEFORE a future swing is confirmed. This catches
    // endpoint repainting as well as future bars being used to date a breakout earlier.
    for (let end = 1; end <= bars.length; end++) expect(chartPatterns(bars.slice(0, end))).toEqual(full.filter(s => s.index < end));
    for (const s of full.filter(s => s.pattern === pattern)) {
      const poisonedFuture = [...bars.slice(0, s.index + 1), ...series([5, 195, 5, 195]).map((b, j) => ({ ...b, date: new Date(Date.parse(s.date) + (j + 1) * 864e5).toISOString().slice(0, 10) }))];
      expect(chartPatterns(poisonedFuture).filter(x => x.index <= s.index)).toEqual(full.filter(x => x.index <= s.index));
    }
  });
}
test("zigzag publishes only confirmed pivots and ignores partial candles", () => {
  const bars = series(double), pivots = zigzag(bars);
  expect(pivots.length).toBeGreaterThan(2);
  for (const p of pivots) { expect(p.confirmed).toBeGreaterThan(p.index); expect(zigzag(bars.slice(0, p.confirmed))).not.toContainEqual(p); expect(zigzag(bars.slice(0, p.confirmed + 1))).toContainEqual(p); }
  expect(chartPatterns([...bars, { ...series([150])[0]!, date: "2021-01-01", complete: false }])).toEqual(chartPatterns(bars));
});
test("neckline crossing, not the second low, dates a double bottom", () => {
  const bars = series(double), signal = chartPatterns(bars).find(s => s.pattern === "double_bottom")!;
  expect(signal.index).toBe(42); expect(bars[signal.index]!.close).toBeGreaterThan(105); expect(bars[signal.index - 1]!.close).toBeLessThanOrEqual(105);
  expect(chartPatterns(series(knots([110, 90, 105, 91, 104]))).some(s => s.pattern === "double_bottom")).toBe(false);
});
test("Ichimoku uses displaced historical spans, not today's unshifted cloud", () => {
  const values = [...Array(100).fill(100), ...Array(26).fill(150), 151];
  const signals = chartPatterns(series(values)).filter(s => s.pattern === "ichimoku_bull");
  expect(signals.map(s => s.index)).toEqual([100]);
});
test("VWAP requires actual volume for every anchored candle", () => {
  const bars = series(vwap); bars[45]!.volume = undefined;
  expect(chartPatterns(bars).some(s => s.pattern === "anchored_vwap_bull")).toBe(false);
  const zeros = series(vwap).map(b => ({ ...b, volume: 0 })); expect(chartPatterns(zeros).some(s => s.pattern.startsWith("anchored_vwap"))).toBe(false);
});
test("shared event windows retain calendar gaps and exclude incomplete horizons", () => {
  const benchmark = series([100, 101, 102, 103, 104, 105, 106]);
  const own = series([100, 102, 104, 106, 108, 110, 112]);
  const w = eventWindows(own, benchmark);
  expect(w.outcome(w.baseIndex(own[0]!.date), 5)).toEqual({ through: own[5]!.date, rawPct: expect.closeTo(10), benchmarkPct: expect.closeTo(5), relativePct: expect.closeTo(5) });
  expect(w.outcome(2, 5).unavailable).toBe("insufficient_forward_sessions");
  expect(eventWindows(own.filter((_, i) => i !== 3), benchmark).outcome(0, 5).unavailable).toBe("missing_symbol_session");
  expect(statistics([-10, 0, 10]).p10Pct).toBe(-8);
});
test("a squeeze needs six months of width history and an actual breakout", () => {
  expect(chartPatterns(series([...Array(100).fill(100), 120])).some(s => s.pattern.startsWith("bollinger"))).toBe(false);
  const confirmed = chartPatterns(series(squeeze)).find(s => s.pattern === "bollinger_bull")!;
  expect(confirmed.index).toBe(148); expect(confirmed.evidence.squeezeDate).toBe("2020-05-27");
});
test("the 20-session deadline rejects a late Fibonacci recovery", () => {
  const late = [...knots([110, 90, 120]), ...Array(21).fill(120), ...knots([120, 107, 113]).slice(20)];
  expect(chartPatterns(series(late)).some(s => s.pattern === "fibonacci_bull")).toBe(false);
});
test("OHLC absence cannot manufacture swing or cloud signals; invalid dates are rejected", () => {
  const bars = series(head).map(({ high, low, ...b }) => b);
  expect(chartPatterns(bars).some(s => ["double_bottom", "inverse_head_shoulders", "fibonacci_bull", "ichimoku_bull", "anchored_vwap_bull"].includes(s.pattern))).toBe(false);
  expect(() => chartPatterns([series([100])[0]!, series([101])[0]!])).toThrow("strictly ascending");
});

test("all signal levels are causal, labelled and finite; classic measured moves are explicit", () => {
  for (const { shape } of fixtures) for (const signal of chartPatterns(series(shape))) {
    expect(Number.isFinite(signal.levels.trigger)).toBe(true);
    expect(signal.levels.invalidation === null || Number.isFinite(signal.levels.invalidation)).toBe(true);
    expect(signal.levels.target === null || Number.isFinite(signal.levels.target)).toBe(true);
    expect(signal.levels.triggerBasis.length).toBeGreaterThan(0);
  }
  const bottom = chartPatterns(series(double)).find(s => s.pattern === "double_bottom")!;
  expect(bottom.levels).toMatchObject({ trigger: 105, invalidation: 90, target: 120 });
  const shoulders = chartPatterns(series(head)).find(s => s.pattern === "inverse_head_shoulders")!;
  expect(shoulders.levels).toMatchObject({ trigger: 110, invalidation: 100, target: 130 });
});
function reactionShape(resolution: "turn" | "break" | "flat") {
  const approach = knots([110, 90, 150, 150 - .382 * 60], 12);
  const level = 150 - .382 * 60;
  return series([...approach, ...Array.from({ length: 8 }, (_, i) => level + (resolution === "turn" ? 2 : resolution === "break" ? -2 : 0) * (i + 1))]);
}
test("first-touch reactions distinguish turns, breaks and unresolved levels with the same swing", () => {
  for (const [shape, expected] of [["turn", "turn"], ["break", "break"], ["flat", "unresolved"]] as const) {
    const records = levelReactions(reactionShape(shape));
    const row = records.find(r => r.family === "fibonacci" && r.label === "38.2%" && r.direction === 1)!;
    expect(row).toBeDefined(); expect(row.status).toBe(expected); expect(row.touchDate! > row.knownDate).toBe(true);
  }
});
test("first-touch outcomes require five forward bars and ignore all bars after that window", () => {
  const bars = reactionShape("turn"), full = levelReactions(bars), row = full.find(r => r.family === "fibonacci" && r.label === "38.2%" && r.direction === 1)!;
  const identify = (r: typeof row) => r.swing === row.swing && r.family === row.family && r.label === row.label;
  expect(levelReactions(bars.slice(0, row.touchIndex! + 5)).find(identify)!.status).toBe("incomplete");
  expect(levelReactions(bars.slice(0, row.touchIndex! + 6)).find(identify)).toEqual(row);
  const later = bars.map((b, i) => i <= row.touchIndex! + 5 ? b : { ...b, close: 5, high: 6, low: 4 });
  expect(levelReactions(later).find(identify)).toEqual(row);
});
test("levels touched before swing confirmation are censored, never moved to a later retest", () => {
  const bars = series(knots([110, 90, 120, 105, 115], 6));
  const rows = levelReactions(bars).filter(r => r.family === "fibonacci");
  expect(rows.some(r => r.status === "left_censored")).toBe(true);
  for (const r of rows.filter(r => r.status === "left_censored")) expect(r.touchDate).toBeUndefined();
});
test("prior closing-price pivots have symmetric one-ATR placebos fixed when known", () => {
  const rows = levelReactions(reactionShape("turn"));
  const real = rows.find(r => r.family === "resistance" && r.kind === "real")!;
  const places = rows.filter(r => r.family === real.family && r.swing === real.swing && r.kind === "placebo");
  expect(places.length).toBe(2); expect((places[0]!.level + places[1]!.level) / 2).toBeCloseTo(real.level, 10);
});

test("Fibonacci and placebo labels use exact decimal names for paired matching", () => {
  const labels = levelReactions(reactionShape("turn")).filter(r => r.family === "fibonacci").map(r => r.label);
  for (const label of ["38.2%", "50%", "61.8%", "30%", "45%", "55%", "70%"]) expect(labels).toContain(label);
});

test("year partitions retain December cooldowns and reconcile for every horizon", () => {
  const events = [
    { symbol: "AAA", index: 0, date: "2025-12-19" },
    { symbol: "BBB", index: 3, date: "2025-12-24" },
    { symbol: "AAA", index: 8, date: "2026-01-02" },
    { symbol: "BBB", index: 10, date: "2026-01-06" },
    { symbol: "AAA", index: 20, date: "2026-01-20" },
    { symbol: "BBB", index: 25, date: "2026-01-27" },
    { symbol: "AAA", index: 60, date: "2026-03-17" },
  ];
  const twenty = eventCohorts(events, 20);
  expect(twenty.byYear.get("2026")!.map(c => c.index)).toEqual([20, 25, 60]);
  expect(twenty.retained.map(c => c.index)).toEqual([0, 3, 20, 25, 60]);
  for (const horizon of [5, 20, 60]) {
    const cohort = eventCohorts(events, horizon);
    expect([...cohort.byYear.values()].flat()).toEqual(cohort.retained);
    expect([...cohort.byYear.values()].reduce((n, group) => n + group.length, 0)).toBe(cohort.retained.length);
  }
});
test("crossed VWAP anchors remain evidence but cannot become non-protective invalidations", () => {
  const values = [...knots([110, 90, 120, 85]), 85.5];
  for (const [prices, direction] of [[values, 1], [mirror(values), -1]] as const) {
    const bars = series(prices); bars[bars.length - 2]!.volume = 1_000_000;
    const signal = chartPatterns(bars).find(s => s.index === bars.length - 1 && s.pattern === (direction === 1 ? "anchored_vwap_bull" : "anchored_vwap_bear"))!;
    expect(signal).toBeDefined(); expect(signal.levels.invalidation).toBeNull();
    expect(signal.levels.structuralInvalidation).toBe(Number(signal.evidence.anchorPrice));
    expect(direction * (bars[signal.index]!.close - signal.levels.structuralInvalidation!)).toBeLessThan(0);
    expect(signal.levels.invalidationBasis).toContain("Unavailable");
  }
});
test("zero-distance candle fallback is unavailable while flat-cloud references can be protective", () => {
  const shape = fixtures.find(f => f.pattern === "rsi_recovery")!.shape;
  const bars = series(shape).map(b => ({ ...b, high: undefined as number | undefined, low: undefined as number | undefined }));
  bars[41]!.high = bars[41]!.close; bars[41]!.low = bars[41]!.close;
  const rsi = chartPatterns(bars).find(s => s.pattern === "rsi_recovery")!;
  expect(rsi.levels.structuralInvalidation).toBe(bars[41]!.close); expect(rsi.levels.invalidation).toBeNull();
  expect(rsi.levels.invalidationBasis).toContain("Unavailable");
  const cloud = chartPatterns(series([...Array(100).fill(100), 99, 101])).find(s => s.pattern === "ichimoku_bull")!;
  expect(cloud.levels.structuralInvalidation).toBe(cloud.levels.trigger);
  expect(cloud.levels.invalidation).toBe(100);
});
test("every returned usable invalidation is strictly protective against the signal close", () => {
  for (const { shape } of fixtures) {
    const bars = series(shape);
    for (const s of chartPatterns(bars)) if (s.levels.invalidation !== null) expect(s.direction * (bars[s.index]!.close - s.levels.invalidation)).toBeGreaterThan(0);
  }
});

test("opening through a level and retesting it is a gap, never a valid first touch", () => {
  for (const direction of [1, -1] as const) {
    const original = reactionShape("turn"), bars = direction === 1 ? original : series(mirror(original.map(b => b.close)));
    const row = levelReactions(bars).find(r => r.family === "fibonacci" && r.label === "38.2%" && r.direction === direction)!;
    const candle = bars[row.touchIndex!]!;
    candle.open = row.level - direction;
    candle.high = Math.max(candle.high!, row.level + 2); candle.low = Math.min(candle.low!, row.level - 2);
    const revised = levelReactions(bars).find(r => r.swing === row.swing && r.family === row.family && r.label === row.label)!;
    expect(revised.status).toBe("gap_through"); expect(revised.touchDate).toBeUndefined();
  }
});
test("a missing opening price cannot certify a first-touch approach", () => {
  const bars = reactionShape("turn"), row = levelReactions(bars).find(r => r.family === "fibonacci" && r.label === "38.2%" && r.direction === 1)!;
  bars[row.touchIndex!]!.open = undefined;
  const revised = levelReactions(bars).find(r => r.swing === row.swing && r.family === row.family && r.label === row.label)!;
  expect(revised.status).toBe("missing_ohlc"); expect(revised.touchDate).toBeUndefined();
});

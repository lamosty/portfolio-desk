import { expect, test } from "bun:test";
import { belowRange, clusterZones, countTouches, floorMap, movingAverage, pivotTrend, rangeZones, recentZoneBreak, selectZones, zoneTolerancePct, type Pivot, type Zone } from "../src/calc/floor-map";
import { markFloorRows, lastCompletedWeek } from "../src/data/floor-map";
import { renderChartSvg } from "../src/chart-svg";
import type { Candle } from "../src/calc/chart-range";

const weeks = (n: number): Candle[] => Array.from({ length: n }, (_, i) => ({ date: new Date(Date.UTC(2020, 0, 3 + i * 7)).toISOString().slice(0, 10), close: 100 + i, open: 100 + i, high: 101 + i, low: 99 + i, partial: false }));
const pivots = (values: number[], kind: "high" | "low" = "low"): Pivot[] => values.map((price, i) => ({ kind, price, date: `2020-01-${String(i + 1).padStart(2, "0")}` }));
test("clustering uses the supplied volatility tolerance without chaining", () => {
  expect(clusterZones(pivots([104, 100, 102, 101, 110]))).toEqual([{ price: 101 }, { price: 104 }, { price: 110 }]);
  expect(clusterZones(pivots([100, 105, 110]), 6)).toEqual([{ price: 102.5 }, { price: 110 }]);
});
test("selection requires two visits, respects roles and returns nearest levels with both distances", () => {
  const zones: Zone[] = [80.5, 90.5, 99, 110.5, 120.5].map(price => ({ price, role: price < 100 ? "floor" : "ceiling", touches: price === 99 ? 1 : 2, firstTouch: "2020-01-03", lastTouch: "2020-02-07" }));
  const result = selectZones(zones, 100, { date: "2020-02-10", close: 95 });
  expect(result.floor?.price).toBe(90.5); expect(result.nextFloor?.price).toBe(80.5); expect(result.ceiling?.price).toBe(110.5);
  expect(result.floor?.distancePct).toBeCloseTo(-9.5); expect(result.floor?.dailyDistancePct).toBeCloseTo((90.5 / 95 - 1) * 100);
  expect(result.ceiling?.distancePct).toBeCloseTo(10.5);
  expect(selectZones([], 100)).toEqual({ floor: null, nextFloor: null, ceiling: null });
});
test("trend requires three successive highs and lows; monotonic pairs determine up and down", () => {
  expect(pivotTrend([...pivots([100, 110, 120], "high"), ...pivots([80, 90, 100])])).toMatchObject({ direction: "up", highDirection: "higher", lowDirection: "higher" });
  expect(pivotTrend([...pivots([120, 110, 100], "high"), ...pivots([100, 90, 80])]).direction).toBe("down");
  expect(pivotTrend([...pivots([100, 110, 120], "high"), ...pivots([100, 90, 80])]).direction).toBe("mixed");
  expect(pivotTrend(pivots([80, 90])).lowDirection).toBe("insufficient");
});
test("short histories return explicit null averages and slope reasons", () => {
  expect(movingAverage(weeks(49), 50)).toMatchObject({ value: null, direction: null });
  expect(movingAverage(weeks(50), 50)).toMatchObject({ value: 124.5, direction: null });
  expect(movingAverage(weeks(50), 50).reason).toContain("60");
  expect(movingAverage(weeks(210), 200)).toMatchObject({ value: 209.5, direction: "rising" });
  expect(movingAverage(weeks(210).map(c => ({ ...c, close: 400 - c.close })), 200).direction).toBe("falling");
});
test("open candles cannot change pivots, ranges, close, averages or as-of date", () => {
  const completed = weeks(220), open = { ...completed.at(-1)!, date: "2030-01-01", close: 99999, partial: true };
  expect(floorMap([...completed, open])).toEqual(floorMap(completed));
  expect(floorMap(completed).asOfWeek).toBe(completed.at(-1)!.date);
  expect(floorMap([])).toMatchObject({ close: null, floor: null, asOfWeek: null });
  expect(floorMap(completed, "monthly").averages.map(a => a.periods)).toEqual([10, 40]);
});
test("floor maps use confirmed zigzag pivots and retain last three dated turns", () => {
  const candles = weeks(220).map((c, i) => { const close = 100 + Math.sin(i * Math.PI / 12) * 20; return { ...c, close, open: close, high: close + .1, low: close - .1 }; });
  const map = floorMap(candles);
  expect(map.trend.highs).toHaveLength(3); expect(map.trend.lows).toHaveLength(3);
  expect(map.floor!.touches).toBeGreaterThan(2); expect(map.ceiling!.touches).toBeGreaterThan(2);
  expect(map.floor!.firstTouch < map.floor!.lastTouch).toBe(true);
});
test("saved rows filter and sort without reads, and older or missing weeks are stale", () => {
  const map = floorMap(weeks(220)), row = (symbol: string, asOfWeek: string | null, distance: number) => ({ ...map, symbol, asOfWeek, floor: { price: 99, role: "floor" as const, dailyDistancePct: null, touches: 2, firstTouch: "2020-01-01", lastTouch: "2020-02-01", distancePct: distance } });
  const rows = markFloorRows([row("FAR", "2025-03-07", -20), row("NEAR", "2025-03-14", -1), row("NONE", null, -3)], undefined, "2025-03-17T12:00:00Z");
  expect(rows.map(r => [r.symbol, r.stale])).toEqual([["NEAR", false], ["NONE", true], ["FAR", true]]);
  expect(markFloorRows(rows, [" near "], "2025-03-17T12:00:00Z").map(r => r.symbol)).toEqual(["NEAR"]);
  expect(lastCompletedWeek("2025-03-14T20:00:00Z")).toBe("2025-03-07");
  expect(lastCompletedWeek("2025-03-14T22:00:00Z")).toBe("2025-03-14");
  expect(lastCompletedWeek("2026-04-02T22:00:00Z")).toBe("2026-04-03");
});
test("floor zones and moving averages share the collision-free right labels", () => {
  const candles = weeks(220), map = floorMap(candles);
  map.floor = { price: 300, role: "floor", dailyDistancePct: null, touches: 4, firstTouch: candles[20]!.date, lastTouch: candles[50]!.date, distancePct: -1 };
  const svg = renderChartSvg({ symbol: "AAA", timeframe: "weekly", candles, floorMap: map, extended: true });
  expect(svg).toContain('data-floor-zone="floor"');
  const start = Number(svg.match(/data-floor-zone="floor" x="([^"]+)"/)![1]); expect(start).toBeGreaterThan(58); expect(svg).toContain("$300 floor · 4 touches"); expect(svg).toContain('data-average="200"');
  const ys = [...svg.matchAll(/<text x="[^"]+" y="([^"]+)" data-axis-label=/g)].map(m => Number(m[1])).sort((a, b) => a - b);
  expect(ys.slice(1).every((v, i) => v - ys[i]! >= 14 - 1e-8)).toBe(true);
  expect(renderChartSvg({ symbol: "AAA", timeframe: "monthly", candles: candles.map(c => ({ ...c, approximated: true })), floorMap: floorMap(candles, "monthly"), extended: true })).toContain("early months approximated from weekly");
});

test("tolerance is the greater of three percent and half the last 52 completed weekly ranges", () => {
  const candles = weeks(60).map((c, i) => ({ ...c, close: 100, high: i < 8 ? 200 : 108, low: i < 8 ? 1 : 92 }));
  expect(zoneTolerancePct(candles)).toBe(8);
  expect(zoneTolerancePct([...candles, { ...candles[0]!, partial: true }])).toBe(8);
  expect(zoneTolerancePct(weeks(52))).toBe(3); expect(zoneTolerancePct([])).toBe(3);
  const monthly = floorMap(weeks(3), "monthly", { weeklyCandles: candles }); expect(monthly.tolerancePct).toBe(8);
});
test("touches count candle visits three weeks apart and require the relevant wick and closing edge", () => {
  const candles = weeks(10).map(c => ({ ...c, close: 101, high: 102, low: 99 }));
  const floor = countTouches(100, "floor", candles, 3)!;
  expect(floor).toMatchObject({ touches: 4, firstTouch: candles[0]!.date, lastTouch: candles[9]!.date });
  expect(countTouches(100, "floor", candles.slice(0, 3), 3)?.touches).toBe(1);
  expect(countTouches(100, "floor", [{ ...candles[0]!, close: 96 }], 3)).toBeUndefined();
  expect(countTouches(100, "floor", [{ ...candles[0]!, low: 95 }], 3)).toBeUndefined();
  expect(countTouches(100, "ceiling", [{ ...candles[0]!, close: 104, high: 105 }], 3)).toBeUndefined();
  expect(countTouches(100, "ceiling", [{ ...candles[0]!, close: 100, high: 104 }], 3)).toBeUndefined();
  expect(countTouches(100, "ceiling", candles, 3)?.touches).toBe(4);
  expect(countTouches(100, "floor", [{ ...candles[0]!, low: 95, close: 100 }], 6)?.touches).toBe(1);
  expect(countTouches(100, "floor", candles.map(c => ({ ...c, partial: true })), 3)).toBeUndefined();
  const holiday = [{ ...candles[0]!, date: "2026-04-02" }, { ...candles[0]!, date: "2026-04-24" }];
  expect(countTouches(100, "floor", holiday, 3)?.touches).toBe(2);
});
const band = () => weeks(52).map((c, i) => { const close = i % 2 ? 120 : 100; return { ...c, open: close, close, high: close + 2, low: close - 2 }; });
test("range edges qualify without zigzag pivots and flip after either break", () => {
  const candles = band(), next = weeks(53).at(-1)!;
  const down = floorMap([...candles, { ...next, open: 95, close: 95, high: 96, low: 94 }]);
  expect(down.trend.highs).toHaveLength(0);
  expect(down.ceiling).toMatchObject({ price: 100, role: "ceiling", label: "old floor, now overhead" });
  expect(down.ceiling!.touches).toBeGreaterThanOrEqual(2);
  const up = floorMap([...candles, { ...next, open: 125, close: 125, high: 126, low: 124 }]);
  expect(up.floor).toMatchObject({ price: 120, role: "floor", label: "old ceiling, now floor" });
  expect(up.nextFloor?.price).toBe(100);
  const inside = floorMap(candles);
  expect(inside.rangeZones.map(z => [z.price, z.role])).toEqual([[100, "floor"], [120, "ceiling"]]);
});
test("range-edge visits are counted only over range dates using the original role", () => {
  const candles = band(), range = { bottom: 100, top: 120, start: candles[10]!.date, end: candles[30]!.date, break: { direction: "down" as const, date: candles[31]!.date, close: 95 } };
  const zones = rangeZones(range, candles, 3), expected = countTouches(100, "floor", candles.slice(10, 31), 3)!;
  expect(zones[0]).toMatchObject({ touches: expected.touches, firstTouch: expected.firstTouch, lastTouch: expected.lastTouch, label: "old floor, now overhead" });
  expect(zones[0]!.firstTouch >= range.start && zones[0]!.lastTouch <= range.end).toBe(true);
});
test("daily close and date remain separate from the completed week and every zone retains both distances", () => {
  const candles = band(), next = weeks(53).at(-1)!, daily = { date: "2021-01-05", close: 90 };
  const map = floorMap([...candles, { ...next, open: 95, close: 95, high: 96, low: 94 }], "weekly", { dailyClose: daily });
  expect(map.dailyClose).toEqual(daily); expect(map.close).toBe(95); expect(map.asOfWeek).toBe(next.date);
  expect(map.ceiling!.distancePct).toBeCloseTo((100 / 95 - 1) * 100);
  expect(map.ceiling!.dailyDistancePct).toBeCloseTo((100 / 90 - 1) * 100);
  expect(map.rangeZones[0]!.dailyDistancePct).toBe(map.ceiling!.dailyDistancePct);
  expect(floorMap(candles).dailyClose).toBeNull(); expect(floorMap(candles).rangeZones[0]!.dailyDistancePct).toBeNull();
});
test("picture drops a year tick within 40 pixels of its successor and labels flipped edges", () => {
  const candles = weeks(260).map((c, i) => ({ ...c, date: new Date(Date.UTC(2020, 11, 18 + 7 * i)).toISOString().slice(0, 10) }));
  const map = floorMap(candles);
  map.ceiling = { price: 300, role: "ceiling", label: "old floor, now overhead", touches: 6, firstTouch: candles[20]!.date, lastTouch: candles[50]!.date, distancePct: 1, dailyDistancePct: 2 };
  const svg = renderChartSvg({ symbol: "AAA", timeframe: "weekly", candles, floorMap: map });
  expect(svg).not.toContain(">2020<"); expect(svg).toContain(">2021<");
  expect(svg).toContain("$300 old floor, now overhead · 6 touches");
});

test("wick turns seed repeatedly visited floors even when closes have no confirmed low there", () => {
  const candles = weeks(20).map((c, i) => ({ ...c, close: 120, high: 125, low: i % 4 === 1 ? 100 : 115 }));
  const map = floorMap(candles);
  expect(map.trend.lows).toHaveLength(0);
  expect(map.floor).toMatchObject({ price: 100, touches: 5 });
});
test("zone breaks use completed weekly closes, the original role and the latest eight weeks", () => {
  const zone: Zone = { price: 100, role: "floor", touches: 2, firstTouch: "2019-01-01", lastTouch: "2019-12-01" };
  const candles = weeks(20).map((c, i) => ({ ...c, close: i < 12 ? 110 : 90 }));
  expect(recentZoneBreak(zone, candles).brokenAt).toBe(candles[12]!.date);
  expect(recentZoneBreak({ ...zone, role: "ceiling", label: "old floor, now overhead" }, candles).brokenAt).toBe(candles[12]!.date);
  expect(recentZoneBreak({ ...zone, role: "ceiling" }, candles).brokenAt).toBeUndefined();
  expect(recentZoneBreak(zone, [...candles, { ...candles.at(-1)!, date: "2021-01-01", partial: true }]).brokenAt).toBe(candles[12]!.date);
  expect(recentZoneBreak(zone, [...candles, { ...weeks(21).at(-1)!, close: 90 }]).brokenAt).toBeUndefined();
  const up = candles.map(c => ({ ...c, close: 200 - c.close }));
  expect(recentZoneBreak({ ...zone, role: "ceiling" }, up).brokenAt).toBe(candles[12]!.date);
  expect(recentZoneBreak({ ...zone, label: "old ceiling, now floor" }, up).brokenAt).toBe(candles[12]!.date);
  expect(recentZoneBreak(zone, [...weeks(19).map(c => ({ ...c, close: 110 })), { ...weeks(20).at(-1)!, close: 90, partial: true }]).brokenAt).toBeUndefined();
});
test("daily-side crossing annotates each zone without changing its completed-week role", () => {
  const zone: Zone = { price: 100, role: "floor", touches: 2, firstTouch: "2020-01-03", lastTouch: "2020-02-07" };
  const below = selectZones([zone], 110, { date: "2020-03-02", close: 90 }).floor!;
  expect(below.dailySide).toBe("below"); expect(below.role).toBe("floor");
  const above = selectZones([{ ...zone, role: "ceiling" }], 90, { date: "2020-03-02", close: 110 }).ceiling!;
  expect(above.dailySide).toBe("above"); expect(above.role).toBe("ceiling");
  expect(selectZones([zone], 110, { date: "2020-03-02", close: 105 }).floor!.dailySide).toBeUndefined();
  expect(selectZones([zone], 110, { date: "2020-03-02", close: 100 }).floor!.dailySide).toBeUndefined();
  const candles = weeks(20), map = floorMap(candles); map.floor = { ...below, brokenAt: candles[17]!.date };
  map.ceiling = above;
  const svg = renderChartSvg({ symbol: "AAA", timeframe: "weekly", candles, floorMap: map });
  expect(svg).toContain("· below this week"); expect(svg).toContain("· above this week");
  expect(svg).toContain("· broke May 2020"); expect(svg).toContain(`data-zone-break="${candles[17]!.date}"`);
});
test("nearby range edges yield their line and label to the zone, with a faint range box", () => {
  const candles = band(), map = floorMap(candles);
  map.floor = { price: 100, role: "floor", label: "old ceiling, now floor", touches: 4, firstTouch: candles[5]!.date, lastTouch: candles[40]!.date, distancePct: -10, dailyDistancePct: null };
  map.rangeZones = []; map.ceiling = null; map.nextFloor = null;
  const range = { top: 101, bottom: 80, start: candles[0]!.date, end: candles.at(-1)!.date };
  const svg = renderChartSvg({ symbol: "AAA", timeframe: "weekly", candles, floorMap: map, range });
  expect(svg).not.toContain("Range top"); expect(svg).not.toContain('data-range-edge="top"');
  expect(svg).toContain("Range bottom"); expect(svg.match(/data-floor-zone=/g)).toHaveLength(1);
  expect(svg).toContain("$100 old ceiling, now floor · 4 touches");
  const bandOpacity = Number(svg.match(/data-range="band"[^>]+opacity="([^"]+)"/)![1]);
  const zoneOpacity = Number(svg.match(/data-floor-zone="floor"[^>]+opacity="([^"]+)"/)![1]);
  expect(bandOpacity).toBeLessThan(zoneOpacity);
});

test("traded context chooses the highest earlier consecutive stretch, never a watched floor", () => {
  const candles = weeks(12).map((c, i) => ({ ...c, close: [50, 51, 50, 70, 71, 70, 90, 91, 90, 110, 111, 110][i]!, low: 40, high: 120 }));
  const range = { top: 120, bottom: 100, start: candles[9]!.date, end: candles.at(-1)!.date };
  const traded = belowRange(candles, range, [], 3)!;
  expect(traded).toEqual({ low: 90, high: 91, firstWeek: candles[6]!.date, lastWeek: candles[8]!.date, weeks: 3 });
  expect(belowRange(candles, range, [{ price: 80, role: "floor", touches: 2, firstTouch: candles[0]!.date, lastTouch: candles[5]!.date }], 3)).toBeNull();
  expect(belowRange(candles.slice(0, 2), range, [], 3)).toBeNull();
  expect(belowRange(candles.map((c, i) => i === 7 ? { ...c, partial: true } : c), range, [], 3)?.high).toBe(71);
  const bands = weeks(8).map((c, i) => ({ ...c, close: [63, 72, 70, 90, 65, 68, 71, 110][i]! }));
  expect(belowRange(bands, { ...range, start: bands[7]!.date }, [], 7)).toMatchObject({ low: 65, high: 71, firstWeek: bands[4]!.date });
  const map = floorMap(candles); map.belowRange = traded;
  const svg = renderChartSvg({ symbol: "AAA", timeframe: "weekly", candles, range, floorMap: map });
  expect(svg).toContain('data-below-range="traded"'); expect(svg).toContain("$90–91 traded Feb 2020 · 3 weeks");
});
test("dense averages, zone labels and both range edges share fourteen pixels, with inside text attached to an edge", () => {
  const candles = weeks(220), map = floorMap(candles);
  map.floor = { price: 300, role: "floor", touches: 4, firstTouch: candles[10]!.date, lastTouch: candles[90]!.date, distancePct: -1, dailyDistancePct: null };
  map.averages = [50, 200].map(periods => ({ periods, value: 300.1 + periods / 10000, distancePct: 1, dailyDistancePct: null, direction: "flat" }));
  const range = { top: 300.3, bottom: 280, start: candles[20]!.date, end: candles.at(-1)!.date };
  const svg = renderChartSvg({ symbol: "AAA", timeframe: "weekly", candles, range, floorMap: map });
  expect(svg.match(/data-axis-label="average"/g)).toHaveLength(2);
  expect(svg).toContain("· range top, still inside"); expect(svg).not.toContain('>still inside</text>');
  const ys = [...svg.matchAll(/<text x="[^"]+" y="([^"]+)" data-axis-label=/g)].map(m => Number(m[1])).sort((a, b) => a - b);
  expect(ys.slice(1).every((y, i) => y - ys[i]! >= 14 - 1e-8)).toBe(true);
  expect(svg).toContain('data-axis-leader="average"');
});

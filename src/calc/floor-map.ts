import { zigzag } from "./chart-patterns";
import { candlePeriod, findRange, type Candle, type ChartRange } from "./chart-range";
import { sma } from "./indicators";
import { CHART_NOTE } from "../chart-svg";

export const ZONE_TOLERANCE = { minimumPct: 3, weeklyRangeFraction: .5, lookbackWeeks: 52 } as const;
export const TOUCH_SEPARATION_WEEKS = 3;
export type Pivot = { kind: "low" | "high"; date: string; price: number };
export type Zone = { price: number; role: "floor" | "ceiling"; touches: number; firstTouch: string; lastTouch: string; brokenAt?: string;
  label?: "old floor, now overhead" | "old ceiling, now floor" };
export type DailyClose = { date: string; close: number };
const weekTimes = new WeakMap<Candle, number>();
function weekTime(candle: Candle) {
  let time = weekTimes.get(candle);
  if (time === undefined) { time = Date.parse(candlePeriod(candle.date, false)); weekTimes.set(candle, time); }
  return time;
}
export const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b), middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};
export function zoneTolerancePct(weekly: Candle[]) {
  const ranges = weekly.filter(c => !c.partial).slice(-ZONE_TOLERANCE.lookbackWeeks)
    .flatMap(c => c.high !== undefined && c.low !== undefined ? [(c.high - c.low) / c.close * 100] : []);
  return Math.max(ZONE_TOLERANCE.minimumPct, ranges.length ? median(ranges) * ZONE_TOLERANCE.weeklyRangeFraction : 0);
}
export function clusterZones(pivots: Pivot[], tolerancePct: number = ZONE_TOLERANCE.minimumPct): { price: number }[] {
  const groups: Pivot[][] = [];
  for (const p of [...pivots].sort((a, b) => a.price - b.price)) {
    const group = groups.at(-1);
    if (group && (p.price / group[0]!.price - 1) * 100 <= tolerancePct) group.push(p);
    else groups.push([p]);
  }
  return groups.map(group => ({ price: median(group.map(p => p.price)) }));
}
export function countTouches(price: number, role: Zone["role"], candles: Candle[], tolerancePct: number): Zone | undefined {
  const low = price * (1 - tolerancePct / 100), high = price * (1 + tolerancePct / 100);
  const visits: string[] = [];
  let lastWeek = -Infinity;
  for (const c of candles) {
    if (c.partial) continue;
    const edge = role === "floor" ? c.low : c.high, week = weekTime(c);
    if (edge === undefined || edge < low || edge > high || (role === "floor" ? c.close < low : c.close > high)) continue;
    if (week - lastWeek < TOUCH_SEPARATION_WEEKS * 7 * 864e5) continue;
    visits.push(c.date); lastWeek = week;
  }
  return visits.length ? { price, role, touches: visits.length, firstTouch: visits[0]!, lastTouch: visits.at(-1)! } : undefined;
}
export function rangeZones(range: ChartRange | null, candles: Candle[], tolerancePct: number): Zone[] {
  if (!range) return [];
  const within = candles.filter(c => c.date >= range.start && c.date <= range.end);
  return (["floor", "ceiling"] as const).flatMap(original => {
    const zone = countTouches(original === "floor" ? range.bottom : range.top, original, within, tolerancePct);
    if (!zone) return [];
    if (original === "floor" && range.break?.direction === "down") return [{ ...zone, role: "ceiling" as const, label: "old floor, now overhead" as const }];
    if (original === "ceiling" && range.break?.direction === "up") return [{ ...zone, role: "floor" as const, label: "old ceiling, now floor" as const }];
    return [zone];
  });
}
export function recentZoneBreak(zone: Zone, weekly: Candle[]): Zone {
  const completed = weekly.filter(c => !c.partial);
  let brokenAt: string | undefined;
  for (let i = 1; i < completed.length; i++) {
    const before = completed[i - 1]!, candle = completed[i]!;
    if (candle.date <= zone.firstTouch) continue;
    const down = before.close >= zone.price && candle.close < zone.price;
    const up = before.close <= zone.price && candle.close > zone.price;
    const originalFloor = zone.label === "old floor, now overhead" || (!zone.label && zone.role === "floor");
    if (originalFloor ? down : up) brokenAt = i >= completed.length - 8 ? candle.date : undefined;
  }
  return { ...zone, ...(brokenAt ? { brokenAt } : {}) };
}
export function pivotTrend(pivots: Pivot[]) {
  const highs = pivots.filter(p => p.kind === "high").slice(-3), lows = pivots.filter(p => p.kind === "low").slice(-3);
  const direction = (points: Pivot[]) => points.length < 3 ? "insufficient" : points.slice(1).every((p, i) => p.price > points[i]!.price) ? "higher" : points.slice(1).every((p, i) => p.price < points[i]!.price) ? "lower" : "mixed";
  const highDirection = direction(highs), lowDirection = direction(lows);
  return { direction: highDirection === "higher" && lowDirection === "higher" ? "up" : highDirection === "lower" && lowDirection === "lower" ? "down" : "mixed",
    highs, lows, highDirection, lowDirection };
}
export function selectZones(zones: Zone[], close: number, dailyClose?: DailyClose) {
  const eligible = zones.filter(z => z.touches >= 2), below = eligible.filter(z => z.role === "floor" && z.price <= close).sort((a, b) => b.price - a.price);
  const above = eligible.filter(z => z.role === "ceiling" && z.price > close).sort((a, b) => a.price - b.price);
  const at = (z?: Zone) => z ? zoneDistances(z, close, dailyClose) : null;
  return { floor: at(below[0]), nextFloor: at(below[1]), ceiling: at(above[0]) };
}
function zoneDistances(zone: Zone, close: number, dailyClose?: DailyClose) {
  const dailySide = dailyClose && (dailyClose.close - zone.price) * (close - zone.price) < 0 ? dailyClose.close < zone.price ? "below" as const : "above" as const : undefined;
  return { ...zone, ...(dailySide ? { dailySide } : {}), distancePct: (zone.price / close - 1) * 100, dailyDistancePct: dailyClose ? (zone.price / dailyClose.close - 1) * 100 : null };
}
export function movingAverage(candles: Candle[], periods: number) {
  const closes = candles.map(c => c.close), value = sma(closes, periods);
  if (value === undefined) return { periods, value: null, distancePct: null, direction: null, reason: `Needs ${periods} completed candles; ${closes.length} available.` };
  const before = sma(closes.slice(0, -10), periods);
  return { periods, value, distancePct: (closes.at(-1)! / value - 1) * 100,
    direction: before === undefined ? null : value > before ? "rising" : value < before ? "falling" : "flat",
    ...(before === undefined ? { reason: `Needs ${periods + 10} completed candles for the ten-period slope.` } : {}) };
}
export function belowRange(candles: Candle[], range: ChartRange | null, zones: Zone[], tolerancePct: number) {
  if (!range || !candles.length) return null;
  const low = Math.min(...candles.map(c => c.low ?? c.close)), close = candles.at(-1)!.close;
  if (zones.some(z => z.role === "floor" && z.touches >= 2 && z.price < range.bottom && z.price >= low)) return null;
  let best: { low: number; high: number; firstWeek: string; lastWeek: string; weeks: number } | null = null;
  const earlier = candles.filter(c => !c.partial && c.date < range.start);
  for (let start = 0; start < earlier.length; start++) {
    let bottom = Infinity, top = -Infinity;
    for (let end = start; end < earlier.length; end++) {
      const candle = earlier[end]!;
      if (end > start && weekTime(candle) - weekTime(earlier[end - 1]!) !== 7 * 864e5) break;
      bottom = Math.min(bottom, candle.close); top = Math.max(top, candle.close);
      if (top >= Math.min(range.bottom, close) || (top - bottom) / ((top + bottom) / 2) * 100 > 2 * tolerancePct) break;
      const weeks = end - start + 1;
      if (weeks >= 3 && (!best || bottom > best.low || bottom === best.low && (top > best.high || top === best.high && weeks >= best.weeks))) best = { low: bottom, high: top, firstWeek: earlier[start]!.date, lastWeek: candle.date, weeks };
    }
  }
  return best;
}
export function floorMap(candles: Candle[], timeframe: "weekly" | "monthly" = "weekly", options: { dailyClose?: DailyClose; weeklyCandles?: Candle[] } = {}) {
  const completed = candles.filter(c => !c.partial), last = completed.at(-1), weekly = options.weeklyCandles ?? completed;
  const tolerancePct = zoneTolerancePct(weekly), dailyClose = options.dailyClose;
  const pivots: Pivot[] = zigzag(completed).map(p => ({ kind: p.kind, price: p.price, date: completed[p.index]!.date }));
  const range = findRange(completed, { minLength: timeframe === "monthly" ? 12 : 52 }) ?? null;
  const edges = rangeZones(range, weekly, tolerancePct);
  const wickPivots: Pivot[] = weekly.flatMap((c, i) => {
    const before = weekly[i - 1], after = weekly[i + 1];
    if (c.partial || !before || !after || after.partial) return [];
    return (["low", "high"] as const).flatMap(kind => {
      const value = c[kind], previous = before[kind], next = after[kind];
      return value !== undefined && previous !== undefined && next !== undefined && (kind === "low" ? value < previous && value <= next : value > previous && value >= next)
        ? [{ kind, price: value, date: c.date }] : [];
    });
  });
  const zones = clusterZones([...pivots, ...wickPivots], tolerancePct).flatMap(({ price }) => {
    const role = price <= (last?.close ?? NaN) ? "floor" : "ceiling";
    if (edges.some(z => z.touches >= 2 && z.role === role && Math.abs(price / z.price - 1) * 100 <= tolerancePct)) return [];
    const zone = countTouches(price, role, weekly, tolerancePct); return zone ? [zone] : [];
  });
  const selected = selectZones([...edges, ...zones].map(z => recentZoneBreak(z, weekly)), last?.close ?? NaN, dailyClose);
  return { timeframe, asOfWeek: last?.date ?? null, historyStart: completed[0]?.date ?? null, close: last?.close ?? null, dailyClose: dailyClose ? { date: dailyClose.date, close: dailyClose.close } : null, tolerancePct,
    ...selected, rangeZones: edges.filter(z => z.touches >= 2).map(z => zoneDistances(recentZoneBreak(z, weekly), last?.close ?? NaN, dailyClose)), trend: pivotTrend(pivots),
    averages: (timeframe === "monthly" ? [10, 40] : [50, 200]).map(n => { const average = movingAverage(completed, n); return { ...average,
      dailyDistancePct: dailyClose && average.value !== null ? (dailyClose.close / average.value - 1) * 100 : null }; }),
    range, belowRange: belowRange(weekly.filter(c => !c.partial), range, [selected.floor, selected.nextFloor, ...edges].filter((z): z is NonNullable<typeof z> => !!z), tolerancePct), ...(completed.some(c => c.approximated) ? { approximated: true } : {}), note: CHART_NOTE };
}
export type FloorMap = ReturnType<typeof floorMap>;
export function compactFloorMap(map: FloorMap) {
  const { note, trend: { highs, lows, ...trend }, ...compact } = map;
  return { ...compact, trend };
}

import { candlePeriod, type Candle } from "./chart-range";
import { floorMap, median } from "./floor-map";
import { floorHits, type FloorEvent } from "../floor-watch";

export const FLOOR_HORIZONS = [4, 13, 26] as const;
export const FLOOR_EVENT_SPACING_WEEKS = 8;
export const FLOOR_BASELINE_REPETITIONS = 1000;
export const FLOOR_STUDY_WARMUP = 52;
const WEEK = 7 * 864e5;
export type FloorStudyEvent = FloorEvent & { tolerancePct?: number };
export function thinFloorEvents(events: FloorStudyEvent[]) {
  const retained: FloorStudyEvent[] = [];
  for (const event of [...events].sort((a, b) => a.week.localeCompare(b.week) || a.symbol.localeCompare(b.symbol))) {
    if (retained.some(p => p.symbol === event.symbol && Math.abs(event.zonePrice / p.zonePrice - 1) * 100 <= (event.tolerancePct ?? 3)
      && Date.parse(candlePeriod(event.week, false)) - Date.parse(candlePeriod(p.week, false)) < FLOOR_EVENT_SPACING_WEEKS * WEEK)) continue;
    retained.push(event);
  }
  return retained;
}
export function historicalFloorEvents(symbol: string, history: Candle[]) {
  const candles = history.filter(c => !c.partial), events: FloorStudyEvent[] = [];
  let prior: ReturnType<typeof floorMap> | undefined;
  for (let i = 0; i < candles.length; i++) {
    const map = floorMap(candles.slice(0, i + 1)), week = candles[i]!.date;
    events.push(...floorHits({ symbol, ...map }, prior && { symbol, ...prior }, week).map(h => ({ ...h, tolerancePct: map.tolerancePct })));
    prior = map;
  }
  return thinFloorEvents(events);
}
export function floorOutcome(event: FloorEvent, history: Candle[], qqq: Candle[], weeks: number) {
  const byWeek = new Map(history.filter(c => !c.partial).map(c => [candlePeriod(c.date, false), c.close]));
  const benchmark = new Map(qqq.filter(c => !c.partial).map(c => [candlePeriod(c.date, false), c.close]));
  return outcomeAt(event, byWeek, benchmark, weeks);
}
function outcomeAt(event: FloorEvent, byWeek: Map<string, number>, benchmark: Map<string, number>, weeks: number) {
  const start = Date.parse(candlePeriod(event.week, false));
  const keys = Array.from({ length: weeks + 1 }, (_, i) => new Date(start + i * WEEK).toISOString().slice(0, 10));
  if (keys.some(k => !byWeek.has(k) || !benchmark.has(k))) return null;
  const close = byWeek.get(keys[0]!)!, future = byWeek.get(keys.at(-1)!)!, bench = benchmark.get(keys[0]!)!;
  const rawPct = (future / close - 1) * 100, qqqExcessPp = rawPct - (benchmark.get(keys.at(-1)!)! / bench - 1) * 100;
  const four = keys.slice(1, 5).map(k => byWeek.get(k)!);
  return { rawPct, qqqExcessPp, held: four.length === 4 ? four.every(c => c >= event.zonePrice) : null,
    reclaimed: four.length === 4 ? four.some(c => c > event.zonePrice) : null };
}
type Outcome = NonNullable<ReturnType<typeof floorOutcome>>;
const med = (xs: number[]) => xs.length ? Math.round(median(xs) * 10000) / 10000 : null;
function statistics(outcomes: Outcome[]) {
  return { cases: outcomes.length, medianReturnPct: med(outcomes.map(o => o.rawPct)), qqqExcessPp: med(outcomes.map(o => o.qqqExcessPp)),
    hitRatePct: outcomes.length ? outcomes.filter(o => o.rawPct > 0).length / outcomes.length * 100 : null,
    excessHitRatePct: outcomes.length ? outcomes.filter(o => o.qqqExcessPp > 0).length / outcomes.length * 100 : null };
}
export function summarizeFloorEvents(events: FloorEvent[], histories: Map<string, Candle[]>, qqq: Candle[]) {
  let state = 20261019;
  const rng = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296; };
  const outcomes = new Map<string, { date: string; outcome: Outcome }[]>();
  const benchmark = new Map(qqq.filter(c => !c.partial).map(c => [candlePeriod(c.date, false), c.close]));
  const indexes = new Map([...histories].map(([symbol, history]) => [symbol, new Map(history.filter(c => !c.partial).map(c => [candlePeriod(c.date, false), c.close]))]));
  const needed = new Set(events.map(e => `${e.symbol}:${e.week.slice(0, 4)}`));
  for (const [symbol, history] of histories) for (const weeks of FLOOR_HORIZONS) {
    // Match the chart study's seeded, with-replacement symbol/year pools and full windows.
    for (const candle of history.filter(c => !c.partial && Date.parse(candlePeriod(c.date, false)) - Date.parse(candlePeriod(history[0]!.date, false)) >= FLOOR_STUDY_WARMUP * WEEK)) {
      if (!needed.has(`${symbol}:${candle.date.slice(0, 4)}`)) continue;
      const event: FloorEvent = { symbol, week: candle.date, kind: "near", zonePrice: candle.close, touches: 2, weeklyClose: candle.close, isHolding: false };
      const outcome = outcomeAt(event, indexes.get(symbol)!, benchmark, weeks);
      if (!outcome) continue;
      const key = `${symbol}:${candle.date.slice(0, 4)}:${weeks}`, pool = outcomes.get(key) ?? [];
      pool.push({ date: candle.date, outcome }); outcomes.set(key, pool);
    }
  }
  return Object.fromEntries((["near", "broke"] as const).map(kind => {
    const sample = events.filter(e => e.kind === kind);
    const horizons = Object.fromEntries(FLOOR_HORIZONS.map(weeks => {
      const full = sample.flatMap(event => {
        const outcome = outcomeAt(event, indexes.get(event.symbol) ?? new Map(), benchmark, weeks);
        const pool = outcomes.get(`${event.symbol}:${event.week.slice(0, 4)}:${weeks}`) ?? [];
        return outcome && pool.length ? [{ outcome, pool }] : [];
      });
      const randomRaw: number[] = [], randomExcess: number[] = [], randomHits: number[] = [], randomExcessHits: number[] = [];
      for (let repeat = 0; repeat < FLOOR_BASELINE_REPETITIONS && full.length; repeat++) {
        const draw = full.map(({ pool }) => pool[Math.floor(rng() * pool.length)]!.outcome), stats = statistics(draw);
        randomRaw.push(stats.medianReturnPct!); randomExcess.push(stats.qqqExcessPp!); randomHits.push(stats.hitRatePct!); randomExcessHits.push(stats.excessHitRatePct!);
      }
      const stats = statistics(full.map(f => f.outcome)), randomQqqExcessPp = med(randomExcess);
      return [weeks, { ...stats, random: { cases: full.length, repetitions: FLOOR_BASELINE_REPETITIONS, medianReturnPct: med(randomRaw), qqqExcessPp: randomQqqExcessPp, hitRatePct: med(randomHits), excessHitRatePct: med(randomExcessHits) },
        excessOverRandomPp: stats.qqqExcessPp === null || randomQqqExcessPp === null ? null : stats.qqqExcessPp - randomQqqExcessPp }];
    }));
    const four = sample.flatMap(e => { const o = outcomeAt(e, indexes.get(e.symbol) ?? new Map(), benchmark, 4); return o ? [o] : []; });
    return [kind, { events: sample.length, fourWeekCases: four.length, heldRatePct: kind === "near" && four.length ? four.filter(o => o.held).length / four.length * 100 : null,
      reclaimedRatePct: kind === "broke" && four.length ? four.filter(o => o.reclaimed).length / four.length * 100 : null, horizons }];
  }));
}

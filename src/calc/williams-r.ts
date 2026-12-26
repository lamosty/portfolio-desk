import type { Candle } from "./chart-range";

// The rule was fixed on this date; later events are out of sample.
export const WILLIAMS_LIVE_FROM = "2026-11-26";
export const WILLIAMS_LABEL = "Context, not a trigger. The washout breadth alert is a separate signal.";
export const WILLIAMS_RULE = "The reading places the close in its 14-week high-to-low range: 0 is the top and −100 the bottom. An event is a completed week at −90 or lower with no such reading in the previous 26 completed weeks, all of which must have readings.";
const rounded = (n: number, digits = 1) => Number(n.toFixed(digits));
const median = (xs: number[]) => {
  const sorted = [...xs].sort((a, b) => a - b), m = Math.floor(sorted.length / 2);
  return sorted.length ? rounded(sorted.length % 2 ? sorted[m]! : (sorted[m - 1]! + sorted[m]!) / 2) : null;
};

export function williamsReading(candles: Candle[], i = candles.length - 1) {
  const current = candles[i], window = candles.slice(Math.max(0, i - 13), i + 1);
  if (!current || window.length !== 14 || window.some(c => !Number.isFinite(c.high) || !Number.isFinite(c.low))) return { asOf: current?.date ?? null, value: null, high14w: null, low14w: null, close: current?.close ?? null };
  const high14w = Math.max(...window.map(c => c.high!)), low14w = Math.min(...window.map(c => c.low!));
  return { asOf: current.date, value: high14w === low14w ? null : (current.close - high14w) / (high14w - low14w) * 100, high14w, low14w, close: current.close };
}

export function williamsOutcomes(candles: Candle[], i: number) {
  const close = candles[i]!.close;
  const forward = (n: number) => candles.length > i + n && candles.slice(i + 1, i + n + 1).every(c => !c.partial);
  const r13 = forward(13) ? (candles[i + 13]!.close / close - 1) * 100 : null;
  const r26 = forward(26) ? (candles[i + 26]!.close / close - 1) * 100 : null;
  const lows = candles.slice(i + 1, i + 14).map(c => c.low);
  const drop13 = forward(13) && lows.every(n => Number.isFinite(n)) ? Math.max(0, 1 - Math.min(...lows as number[]) / close) * 100 : null;
  return { r13, r26, up13: r13 === null ? null : r13 > 0, up26: r26 === null ? null : r26 > 0, drop13 };
}
type Outcome = ReturnType<typeof williamsOutcomes>;
export function williamsStats(rows: Outcome[]) {
  const r13 = rows.flatMap(r => r.r13 === null ? [] : [r.r13]), r26 = rows.flatMap(r => r.r26 === null ? [] : [r.r26]);
  return { count: rows.length, complete13: r13.length, complete26: r26.length, medianR13: median(r13), medianR26: median(r26),
    up13: rows.filter(r => r.up13 === true).length, up26: rows.filter(r => r.up26 === true).length,
    shareUp13: r13.length ? rounded(rows.filter(r => r.up13 === true).length / r13.length * 100) : null,
    shareUp26: r26.length ? rounded(rows.filter(r => r.up26 === true).length / r26.length * 100) : null,
    medianDrop13: median(rows.flatMap(r => r.drop13 === null ? [] : [r.drop13])) };
}
export function williamsR(candles: Candle[]) {
  const completed = candles.filter(c => !c.partial), readings = completed.map((_, i) => williamsReading(completed, i).value);
  const rows = completed.flatMap((c, i) => readings[i] === null ? [] : [{ date: c.date, reading: readings[i]!, close: c.close, ...williamsOutcomes(completed, i) }]);
  const events = rows.filter(r => {
    const i = completed.findIndex(c => c.date === r.date), gate = readings.slice(Math.max(0, i - 26), i);
    return r.reading <= -90 && gate.length === 26 && gate.every(v => v !== null && v > -90);
  });
  const table = (rs: typeof rows) => rs.map(r => ({ date: r.date, reading: rounded(r.reading, 0), close: r.close, r13: r.r13 === null ? null : rounded(r.r13), r26: r.r26 === null ? null : rounded(r.r26), drop13: r.drop13 === null ? null : rounded(r.drop13) }));
  const record = (live: boolean) => {
    const own = events.filter(r => (r.date >= WILLIAMS_LIVE_FROM) === live), baseline = rows.filter(r => (r.date >= WILLIAMS_LIVE_FROM) === live);
    return { events: williamsStats(own), allWeeks: williamsStats(baseline), losers: own.filter(r => r.r13 !== null && r.r13 <= 0).map(r => r.date), table: table(own) };
  };
  const current = williamsReading(candles);
  return { current: { ...current, value: current.value === null ? null : rounded(current.value, 0) }, record: record(false), live: record(true) };
}

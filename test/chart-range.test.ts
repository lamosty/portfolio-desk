import { expect, test } from "bun:test";
import { findRange, toMonthly, toWeekly, type Candle } from "../src/calc/chart-range";
import type { Bar } from "../src/data/bars";

const daily = (date: string, open = 10, close = 12, volume = 100): Bar => ({ date, open, high: Math.max(open, close) + 1, low: Math.min(open, close) - 1, close, volume });
const weeks = (values: number[]): Candle[] => values.map((close, i) => ({ ...daily(new Date(Date.UTC(2018, 0, 5 + 7 * i)).toISOString().slice(0, 10), close, close), partial: false }));

test("weekly OHLC and volume retain the partial current week and do not mutate input", () => {
  const bars = [daily("2025-03-03", 10, 12, 200), daily("2025-03-04", 12, 11, 300)];
  expect(toWeekly(bars)).toEqual([{ date: "2025-03-04", open: 10, high: 13, low: 9, close: 11, volume: 500, partial: true }]);
  expect(bars[0]!.date).toBe("2025-03-03");
});

test("holiday-shortened and year-crossing weeks use the final actual session", () => {
  const result = toWeekly([daily("2024-12-30"), daily("2025-01-02"), daily("2025-01-03"), daily("2025-04-17"), daily("2025-04-21")]);
  expect(result.map(c => [c.date, c.partial])).toEqual([["2025-01-03", false], ["2025-04-17", false], ["2025-04-21", true]]);
  expect(toWeekly([daily("2025-04-17")], "2025-04-21")[0]!.partial).toBe(false);
  expect(toWeekly([daily("2026-04-02")], "2026-04-03")[0]!.partial).toBe(false);
});

test("monthly aggregation handles leap days and partial month edges", () => {
  const result = toMonthly([daily("2024-02-28", 8, 10), daily("2024-02-29", 10, 11), daily("2024-03-01", 11, 12)]);
  expect(result).toEqual([{ date: "2024-02-29", open: 8, high: 12, low: 7, close: 11, volume: 200, partial: false }, { date: "2024-03-01", open: 11, high: 13, low: 10, close: 12, volume: 100, partial: true }]);
});

test("aggregation excludes unfinished daily bars and never invents missing OHLC or volume", () => {
  const result = toWeekly([{ date: "2025-03-03", close: 10 }, { ...daily("2025-03-04"), complete: false }]);
  expect(result[0]).toMatchObject({ date: "2025-03-03", close: 10, partial: true });
  expect(result[0]!.open).toBeUndefined(); expect(result[0]!.high).toBeUndefined(); expect(result[0]!.volume).toBeUndefined();
  expect(toWeekly([])).toEqual([]); expect(toMonthly([])).toEqual([]);
});

test("range freezes its closing band and marks the first upward close outside it", () => {
  const candles = weeks([...Array.from({ length: 52 }, (_, i) => i % 2 ? 20 : 10), 21, 22]);
  expect(findRange(candles, { minLength: 52 })).toEqual({ top: 20, bottom: 10, start: candles[0]!.date, end: candles[51]!.date, break: { date: candles[52]!.date, direction: "up", close: 21 } });
});

test("range detects downward break, ignoring wick prices and equality", () => {
  const candles = weeks([...Array.from({ length: 52 }, (_, i) => i % 2 ? 20 : 10), 20, 10, 9]);
  candles[52]!.high = 90; candles[53]!.low = 1;
  expect(findRange(candles, { minLength: 52 })!.break).toEqual({ date: candles[54]!.date, direction: "down", close: 9 });
  expect(findRange(candles, { minLength: 52 })!.end).toBe(candles[53]!.date);
});

test("still-inside runs require enough candles and a closing ratio at most 2.5", () => {
  expect(findRange(weeks(Array(51).fill(10)), { minLength: 52 })).toBeUndefined();
  const inside = findRange(weeks([...Array(51).fill(10), 25, 20]), { minLength: 52 });
  expect(inside).toMatchObject({ top: 25, bottom: 10 }); expect(inside!.break).toBeUndefined();
  expect(findRange(weeks(Array.from({ length: 80 }, (_, i) => i % 2 ? 30 : 10)), { minLength: 52 })).toBeUndefined();
});

test("a long-enough current run wins over a broken box, even when its break is recent", () => {
  const recent = weeks([...Array(52).fill(10), ...Array(105).fill(20)]);
  expect(findRange(recent, { minLength: 52 })).toEqual({ top: 20, bottom: 20, start: recent[52]!.date, end: recent.at(-1)!.date });
  const old = weeks([...Array(52).fill(10), ...Array(106).fill(20)]);
  const fallback = findRange(old, { minLength: 52 })!;
  expect(fallback.break).toBeUndefined(); expect(fallback.start).toBe(old[52]!.date);
});

test("latest qualifying break wins and expired breaks without a new range return none", () => {
  const bars = weeks([...Array(52).fill(10), ...Array(52).fill(20), 30]);
  expect(findRange(bars, { minLength: 52 })!.break?.date).toBe(bars[104]!.date);
  const expired = weeks([...Array(52).fill(10), ...Array.from({ length: 106 }, (_, i) => i % 2 ? 1000 : 30)]);
  expect(findRange(expired, { minLength: 52 })).toBeUndefined();
});

test("monthly current runs also beat older broken boxes", () => {
  const monthly = (n: number) => Array.from({ length: n }, (_, i): Candle => ({ date: new Date(Date.UTC(2020, i + 1, 0)).toISOString().slice(0, 10), close: i < 12 ? 10 : 20, partial: false }));
  expect(findRange(monthly(37), { minLength: 12 })!).toMatchObject({ start: "2021-01-31", end: "2023-01-31", top: 20, bottom: 20 });
  expect(findRange(monthly(38), { minLength: 12 })!.break).toBeUndefined();
});

test("an unfinished candle cannot break or extend the chosen range", () => {
  const bars = weeks([...Array(52).fill(10), 11]); bars.at(-1)!.partial = true;
  expect(findRange(bars, { minLength: 52 })).toEqual(findRange(bars.slice(0, -1), { minLength: 52 }));
});

test("an in-progress run must finish the minimum length before displacing the latest break", () => {
  const bars = weeks([...Array(52).fill(10), ...Array(51).fill(20)]);
  expect(findRange(bars, { minLength: 52 })!.break?.date).toBe(bars[52]!.date);
  const enough = [...bars, weeks([...Array(104).fill(20)]).at(-1)!];
  expect(findRange(enough, { minLength: 52 })).toEqual({ top: 20, bottom: 20, start: bars[52]!.date, end: enough.at(-1)!.date });
});

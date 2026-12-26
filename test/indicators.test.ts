import { describe, expect, test } from "bun:test";
import { ema, levels, ret, rsi, sma, snapshot } from "../src/calc/indicators";
import type { Bar } from "../src/data/bars";
import { usMarketOpen } from "../src/data/marketdata";

const series = (closes: number[]): Bar[] =>
  closes.map((c, i) => ({ date: new Date(Date.UTC(2025, 0, 1) + i * 864e5).toISOString().slice(0, 10), open: c, high: c * 1.01, low: c * 0.99, close: c, volume: 1000 }));

describe("indicators", () => {
  test("sma, ema, return", () => {
    expect(sma([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 5)).toBe(8);
    expect(ema(Array(50).fill(7), 20)).toBeCloseTo(7, 10);
    expect(ret([100, 110], 1)).toBeCloseTo(10, 10);
    expect(sma([1, 2], 5)).toBeUndefined();
  });

  test("rsi extremes", () => {
    expect(rsi(Array.from({ length: 30 }, (_, i) => 100 + i))).toBe(100);
    expect(rsi(Array.from({ length: 30 }, (_, i) => 100 - i))).toBeCloseTo(0, 5);
  });

  test("snapshot classifies a steady uptrend", () => {
    const s = snapshot(series(Array.from({ length: 260 }, (_, i) => 100 * 1.002 ** i)))!;
    expect(s.trend).toBe("up");
    expect(s.vsSma200).toBeGreaterThan(0);
    expect(s.from52wHigh).toBeLessThanOrEqual(0);
  });

  test("pullback from the high reports the deepest low after the peak, not the latest close", () => {
    const up = Array.from({ length: 100 }, (_, i) => 100 + i); // peak close 199
    const down = Array.from({ length: 40 }, (_, i) => 199 - i * 2); // low close 121
    const rebound = Array.from({ length: 30 }, (_, i) => 121 + i); // back to 150
    const p = snapshot(series([...up, ...down, ...rebound]))!.pullbackFromHigh!;
    expect(p.high).toBeCloseTo(199 * 1.01, 1);
    expect(p.low).toBeCloseTo(121 * 0.99, 1);
    expect(p.deepestPct).toBeCloseTo(((121 * 0.99) / (199 * 1.01) - 1) * 100, 1);
    expect(p.lowDate < snapshot(series([...up, ...down, ...rebound]))!.asOf).toBe(true);
  });

  test("levels find the repeated floor and ceiling of a range", () => {
    const zig = Array.from({ length: 200 }, (_, i) => 100 + 10 * Math.sin(i / 6));
    const lv = levels(series([...zig, 101]))!;
    expect(lv.some((l) => l.kind === "support" && Math.abs(l.price - 89) < 2)).toBe(true);
    expect(lv.some((l) => l.kind === "resistance" && Math.abs(l.price - 111) < 2)).toBe(true);
  });

  test("US session window", () => {
    expect(usMarketOpen(new Date("2026-09-28T15:00:00Z"))).toBe(true); // Monday, during the US session
    expect(usMarketOpen(new Date("2026-09-27T15:00:00Z"))).toBe(false); // Sunday
    expect(usMarketOpen(new Date("2026-09-28T08:00:00Z"))).toBe(false); // before the open
  });
});

import { useScoringConfig } from "./fixtures/scoring-settings";
import "./fixtures/scoring-config";
import { describe, expect, test } from "bun:test";
import { expiryPnl, riskBasis } from "../src/calc/options";
import type { Bar } from "../src/data/bars";
import { grade, summarize } from "../src/grade";
import { callDirection, type Idea } from "../src/store";
import { inferDirection } from "../src/tools";

// Synthetic daily bars: one per calendar day from 2026-09-01, open = previous close.
const series = (closes: number[], lows?: number[]): Bar[] =>
  closes.map((c, i) => ({ date: new Date(Date.UTC(2026, 8, 1 + i)).toISOString().slice(0, 10), open: i ? closes[i - 1]! : c, high: Math.max(c, i ? closes[i - 1]! : c), low: lows?.[i] ?? Math.min(c, i ? closes[i - 1]! : c), close: c, volume: 1 }));
const spy = series(Array.from({ length: 30 }, () => 500));
const barsOf = (stock: Bar[]) => (s: string) => (s === "SPY" ? spy : stock);
const idea = (over: Partial<Idea>): Idea => ({ id: "t", createdAt: "2026-09-01T12:00:00Z", source: "interactive", symbol: "TESTCO", action: "buy", direction: "long", horizonDays: 30, thesis: "test idea", entryDate: "2026-09-01", entryPrice: 100, benchEntry: 500, ...over });

describe("option settlement", () => {
  test("a bought call that ends out of the money loses its whole premium, even if the stock rose", () => {
    const legs = [{ action: "buy" as const, right: "call" as const, strike: 120, price: 2 }];
    expect(expiryPnl(legs, 110)).toBe(-2);
    expect(riskBasis(legs, 100)).toBe(2);
  });
  test("sold put: keeps the premium above the strike; risk is strike minus premium", () => {
    const legs = [{ action: "sell" as const, right: "put" as const, strike: 95, price: 2 }];
    expect(expiryPnl(legs, 110)).toBe(2);
    expect(expiryPnl(legs, 90)).toBe(-3);
    expect(riskBasis(legs, 100)).toBe(93);
  });
  test("a cheap call that expires worthless is -100%, not capped by a floor", () => {
    const legs = [{ action: "buy" as const, right: "call" as const, strike: 130, price: 0.05 }];
    expect(expiryPnl(legs, 100) / riskBasis(legs, 100)).toBe(-1);
  });
  test("credit spread risk is width minus credit; a covered call's short call is measured against the shares", () => {
    expect(riskBasis([{ action: "sell", right: "put", strike: 95, price: 2 }, { action: "buy", right: "put", strike: 90, price: 0.8 }], 100)).toBeCloseTo(3.8, 6);
    expect(riskBasis([{ action: "sell", right: "call", strike: 110, price: 1.5 }], 100)).toBe(100);
  });
});

describe("direction", () => {
  test("selling puts is bullish; buying puts and selling shares are bearish", () => {
    expect(inferDirection("sell cash-secured put")).toBe("long");
    expect(inferDirection("short_put")).toBe("long");
    expect(inferDirection("put_credit_spread")).toBe("long");
    expect(inferDirection("covered_call")).toBe("long");
    expect(inferDirection("buy put")).toBe("short");
    expect(inferDirection("call_credit_spread")).toBe("short");
    expect(inferDirection("sell")).toBe("short");
    expect(inferDirection("trim")).toBe("short");
    expect(inferDirection("hold")).toBe("long");
    expect(inferDirection("write call")).toBe("short");
    expect(inferDirection("sell covered call")).toBe("long");
    expect(inferDirection("bear call spread")).toBe("short");
    expect(inferDirection("bear put spread")).toBe("short");
    expect(inferDirection("bull put spread")).toBe("long");
    expect(inferDirection("protective put")).toBe("short");
  });
});

describe("grading", () => {
  const rising = series(Array.from({ length: 30 }, (_, i) => 100 + i)); // 100 -> 129
  test("an option idea is graded at expiry on its own result, not on the stock's move", () => {
    const g = grade(idea({ action: "long_call", legs: [{ action: "buy", right: "call", strike: 140, price: 2 }], expiry: "2026-09-20" }), barsOf(rising));
    expect(g.kind).toBe("option");
    expect(g.option).toMatchObject({ status: "settled", returnOnRiskPct: -100 });
    expect(g.nowPct).toBeUndefined();
  });
  test("an option idea logged without legs is not graded on the underlying", () => {
    const g = grade(idea({ action: "put_debit_spread", direction: "short" }), barsOf(rising));
    expect(g.ungraded).toContain("without legs");
    expect(g.nowPct).toBeUndefined();
  });
  test("sell, trim and don't-buy share calls lose when the stock rises, even when logged long", () => {
    const up = grade(idea({ action: "buy" }), barsOf(rising)).nowPct!;
    expect(up).toBeGreaterThan(0);
    for (const action of ["sell", "trim", "dont_buy", "don't buy today", "avoid"])
      expect(grade(idea({ action, direction: "long" }), barsOf(rising)).nowPct).toBe(-up);
    expect(callDirection(idea({ action: "sell put", direction: "long" }))).toBe("long");
    expect(callDirection(idea({ action: "sell", direction: "long", legs: [{ action: "sell", right: "put", strike: 95, price: 2 }] }))).toBe("long");
  });
  test("a sold put is credited when the stock rises", () => {
    const g = grade(idea({ action: "short_put", legs: [{ action: "sell", right: "put", strike: 95, price: 2 }], expiry: "2026-09-20" }), barsOf(rising));
    expect(g.option!.returnOnRiskPct).toBeCloseTo((2 / 93) * 100, 0);
  });
  test("buy-below-90 that never trades there is not filled, not a gain", () => {
    const g = grade(idea({ entryMax: 90 }), barsOf(rising));
    expect(g.fill).toBe("not_filled");
    expect(g.nowPct).toBeUndefined();
  });
  test("an expiry before any stored price is ungraded instead of crashing the board", () => {
    const g = grade(idea({ action: "long_call", entryDate: "2026-09-01", legs: [{ action: "buy", right: "call", strike: 140, price: 2 }], expiry: "2026-08-15" }), barsOf(rising));
    expect(g.ungraded).toBeDefined();
  });
  test("a covered call says what it measures, and a model-priced leg is flagged", () => {
    const g = grade(idea({ action: "covered_call", legs: [{ action: "sell", right: "call", strike: 150, price: 2, priceSource: "model" }], expiry: "2026-09-20" }), barsOf(rising));
    expect(g.option!.measures).toContain("shares already held");
    expect(g.option!.modelPriced).toBe(true);
  });
  test("an owner's hold entry is intent, kept out of the averages", () => {
    const g = grade(idea({ origin: "owner", action: "hold" }), barsOf(rising));
    expect(g.kind).toBe("intent");
    expect(summarize([g]).all.now).toBeUndefined();
    expect(summarize([g]).all.intents).toBe(1);
  });
  test("a dip on the day the idea was logged can't fill it in hindsight", () => {
    const early = series([100, 95, 99, 101, 103], [100, 88, 97, 99, 101]);
    const g = grade(idea({ createdAt: "2026-09-02T18:00:00Z", entryDate: "2026-09-01", entryMax: 90 }), barsOf(early));
    expect(g.fill).not.toBe("filled");
  });
  test("a breakout buy (enter at or above) fills only once the price trades up there, at the common closing basis", () => {
    const up = series([100, 101, 102, 104, 106, 108, 110, 112], [100, 99, 100, 101, 103, 105, 107, 109]);
    const g = grade(idea({ entryMin: 105 }), barsOf(up));
    expect(g).toMatchObject({ fill: "filled", fillDate: "2026-09-05", entryPrice: 106 });
    expect(g.nowPct).toBe(5.7);
  });
  test("an idea logged in the New York evening can fill in the next session", () => {
    const dip = series([100, 95, 99, 101], [100, 89, 97, 99]);
    // 01:00 UTC on 09-02 is 21:00 on 09-01 in New York: the 09-02 session comes after it.
    const g = grade(idea({ createdAt: "2026-09-02T01:00:00Z", entryDate: "2026-09-01", entryMax: 90 }), barsOf(dip));
    expect(g).toMatchObject({ fill: "filled", fillDate: "2026-09-02", entryPrice: 95 });
  });
  test("an option isn't settled on an older close when only its own expiry-day bar is missing", () => {
    const gap = series(Array.from({ length: 30 }, (_, i) => 100 + i)).filter((b) => b.date !== "2026-09-20");
    const call = idea({ action: "long_call", legs: [{ action: "buy", right: "call", strike: 110, price: 2 }], expiry: "2026-09-20" });
    const g = grade(call, barsOf(gap));
    expect(g.ungraded).toContain("no TESTCO close on the expiry date");
    expect(summarize([g]).all.options?.settled ?? 0).toBe(0);
    // When the whole market was shut that day (no benchmark bar either), the prior close settles it.
    const shut = (s: string) => (s === "TESTCO" ? gap : spy.filter((b) => b.date !== "2026-09-20"));
    expect(grade(call, shut).option).toMatchObject({ status: "settled", settledOn: "2026-09-19" });
  });
  test("an entry dated before the last session preceding the idea isn't graded or averaged", () => {
    const rising = series(Array.from({ length: 30 }, (_, i) => 100 + i));
    // Logged before the 09-10 open while this symbol's bars still ended 09-08 (the market's on 09-09).
    const g = grade(idea({ createdAt: "2026-09-10T07:45:00Z", entryDate: "2026-09-08", entryPrice: 107, entryMax: 110 }), barsOf(rising));
    expect(g.ungraded).toContain("before 2026-09-09");
    expect(g.fill).toBeUndefined();
    expect(g.nowPct).toBeUndefined();
    const s = summarize([g, grade(idea({ createdAt: "2026-09-10T07:45:00Z", entryDate: "2026-09-09", entryPrice: 108 }), barsOf(rising))]);
    expect(s.all.now!.n).toBe(1);
    expect(s.all.ungraded).toBe(1);
  });
  test("a conditional buy fills on the first dip to its level, at the common closing basis", () => {
    const dip = series([100, 98, 95, 99, 104, 108, 110, 112, 115, 117, 118, 119], [100, 97, 89.5, 95, 99, 104, 108, 110, 112, 115, 117, 118]);
    const g = grade(idea({ entryMax: 90 }), barsOf(dip));
    expect(g).toMatchObject({ fill: "filled", fillDate: "2026-09-03", entryPrice: 95 });
    expect(g.nowPct).toBe(25.3);
  });
});

useScoringConfig();

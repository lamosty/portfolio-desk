import { describe, expect, test } from "bun:test";
import * as optionMath from "../src/calc/options";
const { bsPrice, conservativeEvaluation, evaluate, impliedVol, normCdf, probAbove } = optionMath;

describe("black-scholes", () => {
  test("textbook values (S=K=100, T=1, r=5%, vol=20%)", () => {
    expect(bsPrice(100, 100, 1, 0.05, 0.2, "call")).toBeCloseTo(10.4506, 3);
    expect(bsPrice(100, 100, 1, 0.05, 0.2, "put")).toBeCloseTo(5.5735, 3);
  });

  test("put-call parity", () => {
    const [S, K, T, r, v] = [120, 110, 0.4, 0.04, 0.35];
    expect(bsPrice(S, K, T, r, v, "call") - bsPrice(S, K, T, r, v, "put")).toBeCloseTo(S - K * Math.exp(-r * T), 6);
  });

  test("implied vol round-trips", () => {
    const price = bsPrice(250, 230, 45 / 365, 0.04, 0.42, "put");
    expect(impliedVol(price, 250, 230, 45 / 365, 0.04, "put")!).toBeCloseTo(0.42, 4);
  });

  test("normCdf symmetry and risk-neutral odds", () => {
    expect(normCdf(0)).toBeCloseTo(0.5, 7);
    expect(normCdf(1.96)).toBeCloseTo(0.975, 3);
    expect(probAbove(100, 100, 0.25, 0, 0.3)).toBeLessThan(0.5);
    expect(probAbove(100, 80, 0.25, 0, 0.3)).toBeGreaterThan(0.9);
  });
});

describe("structures", () => {
  const leg = (action: "buy" | "sell", right: "call" | "put", strike: number, price: number) => ({ action, right, strike, price, iv: 0.3 });

  test("short put: credit, breakeven, collateral", () => {
    const e = evaluate("short_put", 100, 30, 0.04, [leg("sell", "put", 95, 2)]);
    expect(e.netPremium).toBe(200);
    expect(e.breakeven).toBe(93);
    expect(e.maxLoss).toBe(9300);
    expect(e.capital).toBe(9500);
    expect(e.probProfitPct).toBeGreaterThan(e.probMaxProfitPct!);
  });

  test("put credit spread: max loss is width minus credit", () => {
    const e = evaluate("put_credit_spread", 100, 30, 0.04, [leg("sell", "put", 95, 2), leg("buy", "put", 90, 0.8)]);
    expect(e.netPremium).toBe(120);
    expect(e.maxLoss).toBe(380);
    expect(e.breakeven).toBe(93.8);
    expect(e.returnOnCapitalPct).toBeCloseTo(31.6, 1);
  });

  test("call debit spread: max profit is width minus debit", () => {
    const e = evaluate("call_debit_spread", 100, 45, 0.04, [leg("buy", "call", 100, 4), leg("sell", "call", 110, 1.5)]);
    expect(e.netPremium).toBe(-250);
    expect(e.maxProfit).toBe(750);
    expect(e.maxLoss).toBe(250);
    expect(e.breakeven).toBe(102.5);
  });
});

describe("contract units and executable-side illustrations", () => {
  const now = Date.parse("2026-09-30T15:00:00Z");
  const quoted = (action: "buy" | "sell", right: "call" | "put", strike: number, bid: number, ask: number) => ({ action, right, strike, price: (bid + ask) / 2, bid, ask, iv: 0.3, updated: "2026-09-30T15:00:00.000Z", multiplier: 100 });

  test("a stated multiplier scales cash and share delivery rather than assuming 100", () => {
    const e = evaluate("short_put", 100, 30, 0.04, [{ ...quoted("sell", "put", 95, 1.8, 2.2), multiplier: 10 }]);
    expect(e.multiplier).toBe(10);
    expect(e.netPremium).toBe(20);
    expect(e.maxLoss).toBe(930);
    expect(e.capital).toBe(950);
    expect(e.notes[0]).toBe("If assigned you own 10 shares at an effective 93 (-7% vs now).");
  });

  test("mismatched units cannot produce a spread payoff", () => {
    expect(() => evaluate("call_debit_spread", 100, 30, 0.04, [quoted("buy", "call", 100, 3, 5), { ...quoted("sell", "call", 110, 1, 2), multiplier: 10 }])).toThrow("same positive contract multiplier");
  });

  test("cash-secured put and covered call receive bid; debit and credit spreads pay asks", () => {
    const put = conservativeEvaluation("short_put", 100, 30, 0.04, [quoted("sell", "put", 95, 1.8, 2.2)], now);
    expect(put).toMatchObject({ executable: true, evaluation: { netPremium: 180, maxProfit: 180, maxLoss: 9320, breakeven: 93.2, capital: 9500 } });
    const call = conservativeEvaluation("covered_call", 100, 30, 0.04, [quoted("sell", "call", 105, 1.8, 2.2)], now);
    expect(call.evaluation).toMatchObject({ netPremium: 180, maxProfit: 680, maxLoss: 9820, breakeven: 98.2, capital: 10000 });
    const debit = conservativeEvaluation("call_debit_spread", 100, 30, 0.04, [quoted("buy", "call", 100, 3, 5), quoted("sell", "call", 110, 1, 2)], now);
    expect(debit.evaluation).toMatchObject({ netPremium: -400, maxProfit: 600, maxLoss: 400, capital: 400, breakeven: 104 });
    const credit = conservativeEvaluation("put_credit_spread", 100, 30, 0.04, [quoted("sell", "put", 95, 1.8, 2.2), quoted("buy", "put", 90, 0.6, 1)], now);
    expect(credit.evaluation).toMatchObject({ netPremium: 80, maxProfit: 80, maxLoss: 420, capital: 420, breakeven: 94.2 });
  });

  test("crossed quotes have no executable payoff; stale quotes keep an explicitly non-executable illustration", () => {
    const crossed = conservativeEvaluation("long_call", 100, 30, 0.04, [quoted("buy", "call", 100, 5, 3)], now);
    expect(crossed.executable).toBe(false);
    expect(crossed.evaluation).toBeUndefined();
    expect(crossed.reasons).toEqual(["call 100: crossed bid/ask."]);
    const stale = conservativeEvaluation("long_call", 100, 30, 0.04, [{ ...quoted("buy", "call", 100, 3, 5), updated: "2026-09-30T14:54:59.000Z" }], now);
    expect(stale.executable).toBe(false);
    expect(stale.evaluation!.netPremium).toBe(-500);
    expect(stale.reasons).toEqual(["call 100: stale quote (2026-09-30T14:54:59.000Z)."]);
  });

  test("missing quote time and an impossible spread are not executable", () => {
    const noTime = conservativeEvaluation("long_call", 100, 30, 0.04, [{ ...quoted("buy", "call", 100, 3, 5), updated: undefined }], now);
    expect(noTime.executable).toBe(false);
    expect(noTime.reasons).toEqual(["call 100: quote time unavailable."]);
    const impossible = conservativeEvaluation("call_debit_spread", 100, 30, 0.04, [quoted("buy", "call", 100, 0.5, 1), quoted("sell", "call", 110, 2, 3)], now);
    expect(impossible.executable).toBe(false);
    expect(impossible.reasons).toEqual(["Premium implies an impossible or inverted structure for the stated strategy."]);
  });
});

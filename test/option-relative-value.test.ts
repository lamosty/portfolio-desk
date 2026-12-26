import { expect, test } from "bun:test";
import * as calculations from "../src/calc/options";
import type { VolatilityContract } from "../src/calc/options";
const { volatilitySurface, constantTenorIV, realizedVolatility, ivHistoryComparison } = calculations;
const dateAfter = (date: string, days: number) => new Date(Date.parse(date) + days * 864e5).toISOString().slice(0, 10);
const contract = (side: "call" | "put", strike: number, iv: number, delta: number, extra = {}): VolatilityContract => ({ optionSymbol: `AAA-${side}-${strike}`, expiration: "2026-10-21", side, strike, iv, delta, underlyingPrice: 100, updated: "2026-10-01T15:00:00.000Z", ...extra });
const smile = () => [contract("call", 100, .2, .5), contract("call", 110, .26, .3), contract("call", 120, .3, .2), contract("put", 100, .24, -.5), contract("put", 90, .36, -.3), contract("put", 80, .4, -.2)];
function surface(day: string, iv: number, time = "20:00:00", days = [20, 40]) {
  const rows = days.flatMap((d) => ["call", "put"].map((side) => contract(side as "call" | "put", 100, iv, side === "call" ? .5 : -.5, { optionSymbol: `${day}-${d}-${side}`, expiration: dateAfter(day, d), updated: `${day}T${time}.000Z` })));
  return volatilitySurface(rows, `${day}T${time}.000Z`);
}
function closes() {
  const dates: string[] = [];
  for (let day = "2026-09-30"; dates.length < 61; day = dateAfter(day, -1)) {
    const weekday = new Date(day).getUTCDay(); if (weekday > 0 && weekday < 6) dates.unshift(day);
  }
  return dates.map((date, i) => ({ date, close: i === 0 ? 100 : 100 * Math.exp(.1) }));
}

test("ATM IV and 25-delta put/call skew are interpolated from dated observations", () => {
  const s = volatilitySurface(smile(), "2026-10-01T15:00:00Z");
  expect(s.asOf).toBe("2026-10-01T15:00:00.000Z");
  expect(s.termStructure).toEqual([{ expiration: "2026-10-21", dte: 20, atmIVPct: 22, callAtmIVPct: 20, putAtmIVPct: 24, call25DeltaIVPct: 28, put25DeltaIVPct: 38, putMinusCall25DeltaPp: 10 }]);
});

test("constant-tenor IV interpolates total variance rather than arithmetic IV", () => {
  const low = surface("2026-10-01", .2, "20:00:00", [20]);
  const high = surface("2026-10-01", .4, "20:00:00", [40]);
  const s = { ...low, termStructure: [...low.termStructure, ...high.termStructure] };
  expect(constantTenorIV(s, 30)).toBe(34.641);
  expect(constantTenorIV(s, 10)).toBeNull();
  expect(constantTenorIV(s, 50)).toBeNull();
});

test("IV percentile/rank use dated same-tenor observations, deduplicate sessions and exclude future/incomparable history", () => {
  const current = surface("2026-10-01", .2);
  const h = [surface("2026-09-25", .1), surface("2026-09-28", .9, "19:00:00"), surface("2026-09-28", .2), surface("2026-09-29", .3), surface("2026-09-30", .5, "20:00:00", [20]), surface("2026-10-02", 1), surface("2025-09-30", 1)];
  expect(ivHistoryComparison(current, h)).toEqual({ tenorDays: 30, asOf: "2026-10-01T20:00:00.000Z", ivPct: 20, priorObservations: 3, from: "2026-09-25", through: "2026-09-29", excludedMissingTenor: 1, minIVPct: 10, maxIVPct: 30, percentilePct: 33.333, rankPct: 50 });
});

test("a constant IV range has an unavailable rank; no history is not a zero percentile", () => {
  expect(ivHistoryComparison(surface("2026-10-01", .2), [surface("2026-09-30", .2)])).toMatchObject({ percentilePct: 0, rankPct: null, rankUnavailable: "Constant observed IV range." });
  expect(ivHistoryComparison(surface("2026-10-01", .2), [])).toMatchObject({ percentilePct: null, rankPct: null, priorObservations: 0 });
});

test("missing ATM/25-delta endpoints are absent; nearest strikes are not extrapolated", () => {
  const s = volatilitySurface([contract("call", 110, .2, .2), contract("call", 120, .3, .1), contract("put", 90, .3, -.3)], "2026-10-01T15:00:00Z");
  expect(s.termStructure[0]).toMatchObject({ atmIVPct: null, callAtmIVPct: null, putAtmIVPct: null, call25DeltaIVPct: null, put25DeltaIVPct: null, putMinusCall25DeltaPp: null });
  expect(constantTenorIV(s, 20)).toBeNull();
});

test("quote-minute alignment, freshest-contract deduplication and invalid IVs prevent synthetic relative values", () => {
  const rows = [contract("call", 100, .99, .5, { updated: "2026-10-01T14:00:00Z" }), ...smile(),
    contract("call", 130, .9, .1, { updated: "2026-10-01T14:59:00Z" }), contract("call", 140, .9, .1, { updated: "2026-10-01T15:01:00Z" }), contract("call", 150, 0, .1), contract("call", 160, .9, .1, { bid: 5, ask: 4 })];
  const s = volatilitySurface(rows, "2026-10-01T15:00:00Z");
  expect(s.coverage).toEqual({ received: 11, duplicatesRemoved: 1, dated: 9, excludedOtherMinutes: 1, usableIV: 6 });
  expect(s.termStructure[0]!.atmIVPct).toBe(22);
  const newerInvalid = volatilitySurface([...smile(), contract("put", 100, 0, -.5, { updated: "2026-10-01T15:00:01Z" })], "2026-10-01T15:00:02Z");
  expect(newerInvalid.termStructure[0]!.atmIVPct).toBeNull();
});

test("20/60-session RV is sample log-return volatility annualized with 252 sessions", () => {
  const b = closes();
  expect(realizedVolatility(b, 20).pct).toBe(0);
  expect(realizedVolatility(b, 60).pct).toBe(20.494);
  expect(realizedVolatility(b, 60).asOf).toBe("2026-09-30");
});

test("a missing current-session close cannot roll RV backward or turn a multi-session move into a daily return", () => {
  const b = closes();
  expect(realizedVolatility(b.slice(0, -1), 20, b)).toMatchObject({ pct: null, asOf: "2026-09-30", missingDates: ["2026-09-30"] });
  expect(realizedVolatility(b.slice(-20), 20)).toMatchObject({ pct: null, unavailable: "Need 21 closes for 20 returns." });
});

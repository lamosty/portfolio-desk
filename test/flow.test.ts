import { expect, test } from "bun:test";
import { flowFlags, flowResultsInside, nextFlowSessions } from "../src/calc/flow";
import type { OptionRow } from "../src/data/marketdata";

const at = "2026-10-30T21:05:00Z", date = "2026-10-30";
const row = (patch: Partial<OptionRow> = {}): OptionRow => ({ optionSymbol: "SYN-C115", expiration: "2026-11-06", dte: 7, side: "call", strike: 115,
  underlyingPrice: 100, multiplier: 100, multiplierSource: "standard_contract_filter", volume: 100, openInterest: 20, bid: .8, ask: 1.2, updated: "2026-10-30T20:00:00Z", ...patch });

test("fixed v1 flag includes each exact boundary and zero OI without inferring trade side", () => {
  const flags = flowFlags("SYN", date, [row(), row({ optionSymbol: "SYN-P85", side: "put", strike: 85, openInterest: 0 })], [], at, true).flags;
  expect(flags).toHaveLength(2);
  expect(flags[0]).toMatchObject({ volume: 100, openInterest: 20, mid: 1, spot: 100, daysToExpiry: 7, sessionsToExpiry: 5, ruleVersion: 1, zeroOpenInterest: false });
  expect(flags[1]).toMatchObject({ side: "put", zeroOpenInterest: true });
  expect(flags[0]).not.toHaveProperty("aggressor"); expect(flags[0]).not.toHaveProperty("buy");
});
test("each conjunct is necessary; invalid, crossed, missing and stale inputs do not become zero", () => {
  for (const patch of [{ volume: 99 }, { openInterest: 21 }, { strike: 114.99 }, { bid: .79, ask: 1.2 }, { expiration: "2026-11-17" },
    { side: "put", strike: 115 }, { volume: undefined }, { openInterest: undefined }, { openInterest: -1 }, { volume: 100.5 }, { bid: 2, ask: 1 },
    { ask: NaN }, { underlyingPrice: 0 }, { updated: "2026-10-29T20:00:00Z" }, { multiplier: 10 }] as Partial<OptionRow>[]) {
    try { expect(flowFlags("SYN", date, [row(patch)], [], at).flags).toHaveLength(0); }
    catch (e) { if (!/Missing or inconsistent chain spot/.test(String(e))) throw e; }
  }
});
test("0DTE and tenth session are included; holidays do not count; contracts retain calendar and session DTE", () => {
  const sessions = nextFlowSessions("2026-11-25", 10);
  expect(sessions[0]).toBe("2026-11-27");
  const end = nextFlowSessions(date, 10).at(-1)!;
  const measured = flowFlags("SYN", date, [row({ optionSymbol: "SYN-ZERO", expiration: date }), row({ optionSymbol: "SYN-TENTH", expiration: end })], [], at, true);
  expect(measured.flags.map(f => f.sessionsToExpiry)).toEqual([0, 10]);
  expect(measured.flags[0]).toMatchObject({ daysToExpiry: 0, resultsInsideExpiry: false });
  expect(() => nextFlowSessions("2028-12-01", 60)).toThrow("exhausted");
});
test("results interval is time-aware, with missing coverage and boundary timing unknown", () => {
  const report = (date: string, timing?: string) => ({ date, timing, status: "estimated" });
  expect(flowResultsInside([report(date, "before market open")], at, "2026-11-06", true)).toBe(false);
  expect(flowResultsInside([report(date, "after market close")], at, "2026-11-06", true)).toBeNull();
  expect(flowResultsInside([report("2026-11-06", "before market open")], at, "2026-11-06", true)).toBe(true);
  expect(flowResultsInside([report("2026-11-06", "after market close")], at, "2026-11-06", true)).toBe(false);
  expect(flowResultsInside([report("2026-11-06")], at, "2026-11-06", true)).toBeNull();
  expect(flowResultsInside([report("2026-11-04")], at, "2026-11-06", true)).toBe(true);
  expect(flowResultsInside([], at, "2026-11-06", false)).toBeNull();
  expect(flowResultsInside([{ ...report(date), releaseAt: "2026-10-30T22:00:00Z" }], at, "2026-11-06", true)).toBe(true);
});
test("one flagged side excludes all that direction's control contracts across results strata", () => {
  const measured = flowFlags("SYN", date, [row(), row({ optionSymbol: "SYN-ATM", strike: 100 }), row({ optionSymbol: "SYN-PUT", side: "put", strike: 100 })], [], at, true);
  expect(measured.controlContracts.map(c => c.side)).toEqual(["put"]);
  expect(measured.flags).toHaveLength(1);
});

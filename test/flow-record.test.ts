import { expect, test } from "bun:test";
import { flowFlags, nextFlowSessions, type FlowSweep } from "../src/calc/flow";
import { flowObservations, flowRecord } from "../src/calc/flow-record";
import type { OptionRow } from "../src/data/marketdata";

const date = "2026-10-30", at = "2026-10-30T21:05:00Z", dates = [date, ...nextFlowSessions(date, 100)];
const contract = (patch: Partial<OptionRow> = {}): OptionRow => ({ optionSymbol: "SYN-OPTION", expiration: "2026-11-06", dte: 7, side: "call", strike: 115, underlyingPrice: 100,
  volume: 100, openInterest: 20, bid: .8, ask: 1.2, updated: "2026-10-30T20:00:00Z", multiplier: 100, multiplierSource: "standard_contract_filter", ...patch });
const sweep = (symbol: string, rows: OptionRow[]): FlowSweep => {
  const measured = flowFlags(symbol, date, rows, [], at, true);
  return { type: "sweep", runId: "synthetic", at, date, symbol, ruleVersion: 1, chainFetchedAt: at, snapshotAt: "2026-10-30T20:00:00Z", reports: [], calendarComplete: true, ...measured, control: measured.flags.length === 0 };
};
const prices = (symbol: string) => dates.map((date, i) => ({ date, close: symbol === "SPY" ? 100 + i / 2 : 100 + i, complete: true }));
const cohort = (record: ReturnType<typeof flowRecord>, side = "call", results = "all", expiry = "all") => record.cohorts.find(c => c.side === side && c.resultsInsideExpiry === results && c.expiry === expiry)!;

test("stock grading dedupes contracts and runs; directional controls exclude all flagged-name strata", () => {
  const flagged = sweep("SYN", [contract(), contract({ optionSymbol: "SYN-SECOND", strike: 120 })]);
  const earlierControl = sweep("SYN", [contract({ strike: 100 })]), control = sweep("CTRL", [contract({ strike: 100 }), contract({ optionSymbol: "CTRL-PUT", side: "put", strike: 100 })]);
  const sweeps = [earlierControl, flagged, flagged, control];
  expect(flowObservations(sweeps).flagged).toHaveLength(1);
  expect(flowObservations(sweeps).controls.map(c => `${c.symbol}:${c.side}`)).toEqual(["CTRL:call", "CTRL:put"]);
  const record = flowRecord(sweeps, prices, dates[60]!);
  expect(cohort(record).windows[0]!.flagged).toMatchObject({ n: 1, distinctNames: 1, hitRatePct: 100, meanPct: 1, medianPct: 1, thin: true, spyDirectional: { meanPct: .5 } });
  expect(cohort(record).windows.map(w => w.flagged.meanPct)).toEqual([1, 5, 20, 60]);
  expect(cohort(record, "put").windows[0]!.control).toMatchObject({ n: 1, hitRatePct: 0, meanPct: -1, spyDirectional: { meanPct: -.5 } });
});
test("results and 0DTE splits dedupe independently while overall totals remain unsummed", () => {
  const s = sweep("SYN", [contract({ optionSymbol: "SYN-ZERO", expiration: date }), contract()]);
  s.flags[1]!.resultsInsideExpiry = true;
  const record = flowRecord([s], prices, dates[60]!);
  expect(cohort(record).windows[0]!.flagged.n).toBe(1);
  expect(cohort(record, "call", "inside").windows[0]!.flagged.n).toBe(1);
  expect(cohort(record, "call", "outside").windows[0]!.flagged.n).toBe(1);
  expect(cohort(record, "call", "all", "same_day").windows[0]!.flagged.n).toBe(1);
  expect(cohort(record, "call", "all", "later").windows[0]!.flagged.n).toBe(1);
});
test("only full stock+SPY windows count, with exact dates and no future observations", () => {
  const s = sweep("SYN", [contract()]);
  const young = flowRecord([s], prices, dates[4]!);
  expect(cohort(young).windows.map(w => w.flagged.n)).toEqual([1, 0, 0, 0]);
  const missing = flowRecord([s], symbol => prices(symbol).filter(b => symbol !== "SPY" || b.date !== dates[2]), dates[60]!);
  expect(cohort(missing).windows.map(w => w.flagged.n)).toEqual([1, 0, 0, 0]);
  const partial = flowRecord([s], symbol => prices(symbol).map(b => ({ ...b, complete: b.date !== dates[1] })), dates[60]!);
  expect(cohort(partial).windows[0]!.flagged.n).toBe(0);
});
test("thin depends on distinct symbol-date observations, not contract count or distinct names", () => {
  const original = sweep("SYN", [contract()]);
  const sweeps = dates.slice(0, 30).map(date => ({ ...original, date }));
  const record = flowRecord(sweeps, prices, dates[90]!);
  expect(cohort(record).windows[0]!.flagged).toMatchObject({ n: 30, distinctNames: 1, distinctSymbolDates: 30, thin: false });
});

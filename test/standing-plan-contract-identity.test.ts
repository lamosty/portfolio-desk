import { expect, test } from "bun:test";
import { standingPlanPurchaseFacts, type EvidencePlan, type OriginalExecution, type UnverifiedExecution } from "../src/calc/standing-plan-evidence";

const plan: EvidencePlan = { planId: "synthetic-rule", name: "Synthetic rule", confirmedOn: "2031-12-01", firstWeek: "2032-01-05",
  instruments: [{ symbol: "SYNTH", currency: "EUR", conId: 42 }], scoreSymbol: "SYNTH", weeklyBaseAmount: 75,
  currency: "EUR", timeZone: "Europe/Berlin", doneBand: [96, 104] };
const row = (patch: Partial<OriginalExecution> = {}): OriginalExecution => ({ account: "synthetic-book", symbol: "ALIAS", currency: "EUR", assetClass: "STK", conId: 42,
  execId: null, date: "2032-01-06", side: "BUY", quantity: 5, price: 15, fxRateToBase: null, ...patch });
function facts(rows: OriginalExecution[], unverifiedExecutions: UnverifiedExecution[] = [], configured = plan) {
  return standingPlanPurchaseFacts(configured, { week: "2032-01-05", through: "2032-01-07", scheduled: 75 }, {
    account: "synthetic-book", now: "2032-01-08T12:00:00Z", readingAsOf: null, unverifiedExecutions,
    reports: [{ account: "synthetic-book", from: "2032-01-05", through: "2032-01-07", baseCurrency: "EUR",
      generatedAt: "2032-01-08T06:00:00Z", observationAt: "2032-01-08T06:00:00Z", valid: true, executions: rows }],
  });
}
test("the configured contract bought under an alternate local symbol completes the plan", () => {
  expect(facts([row()])).toMatchObject({ coverage: { allRequiredDaysCovered: true }, hasObservedGrossBuys: true,
    confirmedDoneBandReached: true, canConfirmGrossBuyAbsence: false, observedNetUnitsState: "positive_some" });
});
test("aliases of one contract share native-unit totals for a full reversal", () => {
  expect(facts([row({ symbol: "SYNTH" }), row({ side: "SELL", price: 16 })])).toMatchObject({
    hasObservedGrossBuys: true, hasObservedSales: true, observedNetUnitsState: "zero", confirmedNetAdditionsPositive: false,
    confirmedDoneBandReached: false, observedBuysWithoutPositiveNetUnits: true,
  });
});
test("undated and unverified aliases block a confirmed absence", () => {
  expect(facts([row({ date: null })])).toMatchObject({ hasObservedUndatedBuys: true, canConfirmGrossBuyAbsence: false });
  expect(facts([], [row()])).toMatchObject({ hasUnverifiedMatchingExecutions: true, canConfirmGrossBuyAbsence: false });
});
test("a missing contract or currency keeps an unresolved alias visible as uncertain", () => {
  for (const patch of [{ conId: null }, { currency: "" }, { conId: null, symbol: "UNRESOLVED" }]) {
    expect(facts([row(patch)])).toMatchObject({ hasObservedGrossBuys: false, hasUnverifiedMatchingExecutions: true,
      canConfirmGrossBuyAbsence: false, confirmedDoneBandReached: null });
  }
});
test("currency and known contract mismatches do not count as this plan's purchase", () => {
  for (const patch of [{ conId: 43 }, { currency: "USD" }, { assetClass: "OPT" }]) {
    expect(facts([row({ symbol: "SYNTH", ...patch })])).toMatchObject({ hasObservedGrossBuys: false, canConfirmGrossBuyAbsence: true });
  }
});
test("without a configured contract only the local symbol and currency match", () => {
  const configured = { ...plan, instruments: [{ symbol: "SYNTH", currency: "EUR" }] };
  expect(facts([row({ symbol: "SYNTH", conId: null })], [], configured).confirmedDoneBandReached).toBe(true);
  expect(facts([row()], [], configured).canConfirmGrossBuyAbsence).toBe(true);
});
test("the same original execution and saved fill can use different aliases", () => {
  const original = row({ execId: "synthetic-buy" });
  expect(facts([original], [{ ...original, symbol: "SYNTH" }])).toMatchObject({
    hasUnverifiedMatchingExecutions: false, confirmedDoneBandReached: true,
  });
  expect(facts([original, { ...original, symbol: "SYNTH" }])).toMatchObject({
    hasUnverifiedMatchingExecutions: false, confirmedDoneBandReached: true,
  });
});

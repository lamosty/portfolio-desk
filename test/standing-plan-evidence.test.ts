import { expect, test } from "bun:test";
import { standingPlanBasePct, standingPlanIdentity, standingPlanPurchaseFacts, reportObservationAt, type EvidencePlan, type OriginalExecution, type OriginalReport } from "../src/calc/standing-plan-evidence";
import { standingPlanLedger, type StandingPlan, type PlanEvidence } from "../src/standing-plans";
import type { LiveSnapshot } from "../src/data/ibkr";

const plan: EvidencePlan = { name: "Synthetic rule", confirmedOn: "2031-12-01", firstWeek: "2032-01-05", scoreSymbol: "SYNTH", instruments: [{ symbol: "SYNTH", currency: "EUR", conId: 42 }, { symbol: "OTHER", currency: "USD" }],
  weeklyBaseAmount: 75, currency: "EUR", timeZone: "Europe/Berlin", doneBand: [96, 104] };
const window = { week: "2032-01-05", through: "2032-01-07", scheduled: 75 };
const execution = (patch: Partial<OriginalExecution> = {}): OriginalExecution => ({ account: "synthetic-book", symbol: "SYNTH", currency: "EUR", assetClass: "STK", conId: 42, execId: null,
  date: "2032-01-06", side: "BUY", quantity: 5, price: 15, fxRateToBase: null, ...patch });
const report = (executions: OriginalExecution[] = [], patch: Partial<OriginalReport> = {}): OriginalReport => ({ account: "synthetic-book", from: window.week, through: window.through, baseCurrency: "EUR",
  generatedAt: "2032-01-08T06:00:00Z", observationAt: "2032-01-08T06:00:00Z", valid: true, executions, ...patch });
const facts = (reports = [report()], unverifiedExecutions: Parameters<typeof standingPlanPurchaseFacts>[2]["unverifiedExecutions"] = []) => standingPlanPurchaseFacts(plan, window,
  { account: "synthetic-book", now: "2032-01-08T12:00:00Z", reports, unverifiedExecutions, readingAsOf: null });
const reading: LiveSnapshot = { account: "synthetic-book", fetchedAt: "2032-01-08T11:00:00Z", accounts: 1, baseCurrency: "EUR", netLiquidation: 10000,
  totalCash: 400, fx: { USD: .8 }, positions: [], fills: [] };
test("plan identity ignores array order, amounts, goal and score rows; explicit identity survives rename", () => {
  expect(standingPlanIdentity(plan)).toEqual(standingPlanIdentity({ ...plan, instruments: plan.instruments.toReversed(), weeklyBaseAmount: 0 }));
  expect(standingPlanIdentity({ ...plan, planId: "stable", name: "Renamed" })).toEqual({ planId: "stable", origin: "configured" });
  expect(standingPlanIdentity({ ...plan, name: "Different" }).planId).not.toBe(standingPlanIdentity(plan).planId);
});
test("base percentage is independent of pause/review and uses one scoped saved NAV/FX", () => {
  expect(standingPlanBasePct(plan, reading, reading.account, "2032-01-08T12:00:00Z")).toMatchObject({ weeklyBasePctPortfolio: .75,
    weeklyBasePctEvidence: { available: true, asOf: reading.fetchedAt } });
  expect(standingPlanBasePct({ ...plan, currency: "USD" }, reading, reading.account, "2032-01-08T12:00:00Z").weeklyBasePctPortfolio).toBe(.6);
  for (const bad of [{ ...reading, netLiquidation: 0 }, { ...reading, netLiquidation: Infinity }, { ...reading, netLiquidationAvailable: false },
    { ...reading, account: "other-book" }, { ...reading, fetchedAt: "2032-01-09T00:00:00Z" }]) {
    expect(standingPlanBasePct(plan, bad, reading.account, "2032-01-08T12:00:00Z").weeklyBasePctPortfolio).toBeNull();
  }
  expect(standingPlanBasePct({ ...plan, currency: "USD" }, { ...reading, fx: {} }, reading.account, "2032-01-08T12:00:00Z").weeklyBasePctPortfolio).toBeNull();
});
test("full zero report certifies absence, but an empty old execution reading cannot", () => {
  expect(facts()).toMatchObject({ hasObservedGrossBuys: false, hasObservedSales: false, canConfirmGrossBuyAbsence: true, canConfirmSalesAbsence: true,
    confirmedNetAdditionsPositive: false, coverage: { allRequiredDaysCovered: true, contiguousThroughDay: window.through } });
  expect(facts([])).toMatchObject({ canConfirmGrossBuyAbsence: false, confirmedNetAdditionsPositive: null, coverage: { coveredDayCount: 0 } });
  expect(facts([report([], { valid: false })]).canConfirmGrossBuyAbsence).toBe(false);
  expect(facts([report([], { account: "other-book" })]).canConfirmGrossBuyAbsence).toBe(false);
});
test("dated net buying, full reversals and sales preserve gross presence and separate product units", () => {
  expect(facts([report([execution()])])).toMatchObject({ hasObservedGrossBuys: true, hasObservedPositiveNetUnits: true, confirmedDoneBandReached: true });
  expect(facts([report([execution({ quantity: 2 })])]).confirmedDoneBandReached).toBe(false);
  const reverse = facts([report([execution(), execution({ side: "SELL", price: 14 })])]);
  expect(reverse).toMatchObject({ hasObservedGrossBuys: true, hasObservedSales: true, observedNetUnitsState: "zero", observedNetFlowSign: "positive",
    observedBuysWithoutPositiveNetUnits: true, confirmedNetAdditionsPositive: false, canConfirmGrossBuyAbsence: false });
  const sale = facts([report([execution({ side: "SELL" })])]);
  expect(sale).toMatchObject({ hasObservedGrossBuys: false, hasObservedSales: true, hasObservedNegativeNetUnits: true, canConfirmGrossBuyAbsence: true });
  const mixed = facts([report([execution(), execution({ side: "SELL", symbol: "OTHER", currency: "USD", conId: null, fxRateToBase: .8 })])]);
  expect(mixed.observedNetUnitsState).toBe("mixed"); expect(mixed.hasObservedPositiveNetUnits).toBe(true); expect(mixed.hasObservedNegativeNetUnits).toBe(true);
});
test("known-side undated BUY and SALE stay separate from dated totals and unknown-side blockers", () => {
  const buy = facts([report([execution({ date: null })])]);
  expect(buy).toMatchObject({ hasObservedUndatedBuys: true, hasObservedUndatedSales: false, hasObservedGrossBuys: false,
    hasUndatedUnknownSideBlockers: false, hasUnresolvedMatchingUndatableFills: true, confirmedDoneBandReached: null, canConfirmGrossBuyAbsence: false });
  const sale = facts([report([execution({ date: null, side: "SELL" })])]);
  expect(sale).toMatchObject({ hasObservedUndatedBuys: false, hasObservedUndatedSales: true, hasObservedSales: false });
  const unknown = facts([report([execution({ date: null, side: null })])]);
  expect(unknown).toMatchObject({ hasObservedUndatedBuys: false, hasObservedUndatedSales: false, hasUndatedUnknownSideBlockers: true,
    hasUnresolvedMatchingUndatableFills: true, hasUnverifiedMatchingExecutions: true, canConfirmGrossBuyAbsence: false });
  for (const patch of [{ quantity: 0 }, { price: NaN }, { conId: null }]) expect(facts([report([execution({ date: null, ...patch })])]).hasObservedUndatedBuys).toBe(false);
  expect(facts([report([execution({ date: null, account: "other-book" })])]).hasObservedUndatedBuys).toBe(false);
});
test("native dated identity resolves only its compatible undated record", () => {
  const undated = execution({ date: null, execId: "native-a" }), dated = execution({ execId: "native-a" });
  expect(facts([report([undated, dated])])).toMatchObject({ hasObservedGrossBuys: true, hasObservedUndatedBuys: false, hasUnresolvedMatchingUndatableFills: false });
  expect(facts([report([undated, { ...dated, execId: "native-b" }])]).hasObservedUndatedBuys).toBe(true);
  expect(facts([report([undated, { ...dated, side: "SELL" }])])).toMatchObject({ hasUnverifiedMatchingExecutions: true, hasUnresolvedMatchingUndatableFills: true });
  expect(facts([report([dated])], [{ ...dated, symbol: "OTHER", currency: "USD", date: null }]).hasUndatedUnknownSideBlockers).toBe(true);
});
test("conflicting saved native dates block both directions even across a week boundary", () => {
  const dated = execution({ execId: "native-conflict" });
  const saved = (date: string | null) => ({ ...dated, conId: null, date });
  for (const [originalDate, savedDate] of [["2032-01-01", "2032-01-06"], ["2032-01-06", "2032-01-01"], ["2032-01-06", "2032-01-07"]] as const) {
    const f = facts([report([{ ...dated, date: originalDate }], { from: "2032-01-01" })], [saved(savedDate)]);
    expect(f).toMatchObject({ hasUnverifiedMatchingExecutions: true, canConfirmGrossBuyAbsence: false,
      canConfirmSalesAbsence: false, confirmedDoneBandReached: null, confirmedNetAdditionsPositive: null });
  }
  for (const date of [dated.date, null]) expect(facts([report([dated])], [saved(date)]).hasUnverifiedMatchingExecutions).toBe(false);
  expect(facts([report([dated])], [{ ...saved(dated.date), conId: 43 }])).toMatchObject({ hasUnverifiedMatchingExecutions: true, confirmedDoneBandReached: null });
});
test("native-unit precision removes full-reversal dust while retaining supported tiny additions", () => {
  const run = (rows: OriginalExecution[]) => standingPlanPurchaseFacts(plan, { ...window, scheduled: 0 },
    { account: "synthetic-book", now: "2032-01-08T12:00:00Z", reports: [report(rows)], unverifiedExecutions: [], readingAsOf: null });
  const reversal = run([execution({ quantity: .1, price: 10 }), execution({ quantity: .2, price: 10 }), execution({ quantity: .3, price: 9, side: "SELL" })]);
  expect(reversal).toMatchObject({ hasObservedGrossBuys: true, hasObservedSales: true, observedNetUnitsState: "zero", observedNetFlowSign: "positive",
    confirmedNetAdditionsPositive: false, confirmedDoneBandReached: false });
  expect(run([execution({ quantity: 1e-8, price: 1e8 })])).toMatchObject({ hasObservedPositiveNetUnits: true, confirmedNetAdditionsPositive: true, confirmedDoneBandReached: true });
  expect(run([execution({ quantity: 1e-9, price: 1e9 })]).confirmedDoneBandReached).toBe(false);
});
test("fifty fractional cash prices match the unchanged ledger cents at the done boundary", () => {
  const ledgerPlan: StandingPlan = { ...plan, averageBars: 2, rankBars: 30, weekStartDay: 1, goalValue: 12000, table: [{ min: 0, max: 100.0000001, multiplier: 1 }] };
  const prices = Array.from({ length: 50 }, (_, i) => ({ date: new Date(Date.UTC(2031, 10, 19 + i)).toISOString().slice(0, 10), close: 100 }));
  for (const [price, bought] of [[1.4398, false], [1.44, true], [1.4402, true]] as const) {
    const rows = Array.from({ length: 50 }, () => execution({ quantity: 1, price }));
    const e: PlanEvidence = { now: "2032-01-12T12:00:00Z", readings: [], historyBaseCurrency: "EUR", history: { account: "synthetic-book", coveredFrom: window.week, coveredUntil: "2032-01-11",
      asOf: "2032-01-12T06:00:00Z", firstTradeDate: "2032-01-06", closedLots: [], trades: rows.map(r => ({ ...r, date: r.date!, side: r.side!, quantity: r.quantity!, price: r.price!,
        account: r.account!, conId: r.conId!, execId: undefined, fxRateToBase: undefined, underlying: r.symbol, description: "Synthetic", realizedBase: 0 })) } };
    const actual = standingPlanLedger(ledgerPlan, prices, e)[0]!;
    const f = standingPlanPurchaseFacts(plan, actual, { account: "synthetic-book", now: e.now, unverifiedExecutions: [], readingAsOf: null,
      reports: [report(rows, { through: "2032-01-11", generatedAt: "2032-01-12T06:00:00Z", observationAt: "2032-01-12T06:00:00Z" })] });
    expect(actual.status === "bought").toBe(bought); expect(f.confirmedDoneBandReached).toBe(bought);
  }
});
test("rounded cash and native arithmetic overflow stays unavailable instead of false zero", () => {
  const huge = facts([report([execution({ quantity: 1e154, price: 1e153 }), execution({ quantity: 1e153, price: 5e153, side: "SELL" })])]);
  expect(huge).toMatchObject({ hasObservedGrossBuys: true, hasObservedSales: true, observedGrossBuyValueAvailable: false,
    observedSaleValueAvailable: false, observedNetFlowValueAvailable: false, observedNetFlowSign: null,
    confirmedNetAdditionsPositive: null, confirmedDoneBandReached: null });
  for (const side of ["BUY", "SELL"] as const) {
    const native = facts([report([execution({ quantity: 1e301, price: 1e-300, side })])]);
    expect(native).toMatchObject({ hasObservedGrossBuys: side === "BUY", hasObservedSales: side === "SELL",
      observedNetUnitsState: "unknown", hasObservedPositiveNetUnits: false, hasObservedNegativeNetUnits: false,
      observedBuysWithoutPositiveNetUnits: false, observedNetFlowValueAvailable: false, observedNetFlowSign: null,
      confirmedNetAdditionsPositive: null, confirmedDoneBandReached: null });
  }
  for (const [scheduled, band] of [[1e307, 98], [1e306, 1e307]] as const) {
    const f = standingPlanPurchaseFacts({ ...plan, doneBand: [band, band] }, { ...window, scheduled },
      { account: "synthetic-book", now: "2032-01-08T12:00:00Z", reports: [report([execution()])], unverifiedExecutions: [], readingAsOf: null });
    expect(f.confirmedDoneBandReached).toBeNull(); expect(f.confirmedNetAdditionsPositive).toBe(true);
  }
  expect(facts([report([execution({ quantity: 1e150, price: 1e150 })])])).toMatchObject({ hasObservedGrossBuys: true,
    observedNetUnitsState: "positive_some", observedNetFlowValueAvailable: true, observedNetFlowSign: "positive", confirmedDoneBandReached: true });
});
test("legacy normalized BUY is unverified, never original-side purchase evidence", () => {
  const saved = { ...execution(), date: null, conId: null };
  expect(facts([], [saved])).toMatchObject({ hasObservedGrossBuys: false, hasObservedUndatedBuys: false, hasUndatedUnknownSideBlockers: true, canConfirmGrossBuyAbsence: false });
  expect(facts([report([execution({ side: null })])])).toMatchObject({ hasObservedGrossBuys: false, hasUnverifiedMatchingExecutions: true, canConfirmGrossBuyAbsence: false });
});
test("conversion failure preserves presence and does not sum only convertible executions", () => {
  const result = facts([report([execution(), execution({ symbol: "OTHER", currency: "USD", conId: null })])]);
  expect(result).toMatchObject({ hasObservedGrossBuys: true, grossBuyConversionMissing: true, observedGrossBuyValueAvailable: false,
    observedNetFlowValueAvailable: false, confirmedNetAdditionsPositive: null });
  const saleGap = facts([report([execution(), execution({ symbol: "OTHER", currency: "USD", conId: null, side: "SELL" })])]);
  expect(saleGap.observedGrossBuyValueAvailable).toBe(true); expect(saleGap.observedSaleValueAvailable).toBe(false);
});
test("disjoint report days retain missing interval and contiguous versus latest coverage", () => {
  const result = facts([report([], { through: window.week }), report([], { from: window.through })]);
  expect(result.coverage).toMatchObject({ missingDays: ["2032-01-06"], coveredDayCount: 2, contiguousThroughDay: "2032-01-05",
    latestCoveredDay: "2032-01-07", hasNoncontiguousCoveredDays: true });
  expect(result.canConfirmGrossBuyAbsence).toBe(false);
  expect(facts([report([execution({ date: "2032-01-09" })])]).canConfirmGrossBuyAbsence).toBe(false);
});
test("an intraday report date cannot certify the rest of its day, including opposite clock midnight", () => {
  const read = (now: string, generatedAt = "2032-01-07T06:00:00Z") => standingPlanPurchaseFacts(plan, window,
    { account: "synthetic-book", now, reports: [report([], { generatedAt, observationAt: generatedAt })], unverifiedExecutions: [], readingAsOf: null });
  for (const now of ["2032-01-07T12:00:00Z", "2032-01-07T23:30:00Z"]) {
    expect(read(now).coverage.missingDays).toEqual(["2032-01-07"]); expect(read(now).canConfirmGrossBuyAbsence).toBe(false);
  }
  expect(read("2032-01-08T06:00:00Z").canConfirmGrossBuyAbsence).toBe(false);
  expect(read("2032-01-08T06:00:00Z", "2032-01-08T06:00:00Z").canConfirmGrossBuyAbsence).toBe(true);
});
test("missing, unzoned, future and contradictory original report clocks cannot certify absence or undated buys", () => {
  expect(reportObservationAt("20320108;060000 UTC")).toBe("2032-01-08T06:00:00.000Z");
  expect(reportObservationAt("20320108;060000")).toBeNull(); expect(reportObservationAt("2032-02-31T06:00:00Z")).toBeNull();
  for (const raw of [null, "20320108;060000", "2033-01-01T12:00:00Z", "2032-01-06T06:00:00Z"]) {
    for (const rows of [[], [execution({ date: null })]]) {
      const f = facts([report(rows, { generatedAt: raw, observationAt: reportObservationAt(raw) })]);
      expect(f.canConfirmGrossBuyAbsence).toBe(false); expect(f.hasObservedUndatedBuys).toBe(false);
    }
  }
});
test("strict DTO contains no money, native quantity, execution/account identity or source note", () => {
  const json = JSON.stringify(facts([report([execution()])]));
  for (const forbidden of ["synthetic-book", '"quantity"', '"price"', '"bought"', '"sold"', '"netLiquidation"', '"fxRateToBase"', '"activityNote"']) expect(json).not.toContain(forbidden);
});

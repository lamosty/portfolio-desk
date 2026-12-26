import { expect, setSystemTime, test } from "bun:test";
import { config } from "../src/config";
import { bandAction, bandPercentiles, bandSteps, oldestBandSlice, reconcileBandLedger, splitBandSlice, type BandLedger, type BandLedgerEntry, type BandProduct } from "../src/calc/btc-band-rule";
import type { BtcBandFit } from "../src/calc/btc-bands";
import { btcBandNotice } from "../src/btc-band-notice";
import { bandSourceFresh, bandTradingDates, latestFitSunday, runBtcBandWeek, type BandCurrent, type BandRunInputs } from "../src/btc-band-runner";
import { btcBandAccount, btcBandProducts, parseBtcBandListings, parseBtcBandLots, reconcileBtcBandLots, savedBtcBandLots, withStatementListings } from "../src/data/btc-band-holdings";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { bandRunLock, readBandLedger, saveBandFit, writeBandPrivate } from "../src/data/btc-band-state";
import { readBtcBandRuleView } from "../src/data/btc-band-view";
import { parseFlexPositions, type FlexPositions } from "../src/data/flex";
import type { LiveSnapshot } from "../src/data/ibkr";
import type { StandingPlan } from "../src/standing-plans";

const fit = (price = 100): BtcBandFit => ({ fitSunday: "2026-10-25", sundayCloseUSD: price, fittedAt: "2026-10-26T07:00:00Z", weighted: false,
  bands: [5, 25, 75, 95].map((percentile, i) => ({ percentile, priceUSD: [80, 90, 110, 130][i]!, slope: 1, interceptCentered: 1, logDaysCenter: 1, observations: 2000, objective: 1, dualityGap: 0 })) });
const steps = bandSteps({ sales: [{ percentile: 75, fraction: .05 }, { percentile: 95, fraction: .1 }], buybacks: [{ percentile: 25, fraction: .25 }, { percentile: 5, fraction: .5 }] });
const products: BandProduct[] = [{ symbol: "AAA", currency: "EUR", conId: 1, name: "Fictional fund", listing: "VENUE-A", quantity: 100, unitValueBase: 10, unitStep: 1 },
  { symbol: "BBB", currency: "EUR", conId: 2, name: "Fictional fund", listing: "VENUE-B", quantity: 100, unitValueBase: 10, unitStep: 1 }];
const lots = [{ symbol: "AAA", currency: "EUR", conId: 1, listing: "VENUE-A", opened: "2024-01-01", quantity: 100 }, { symbol: "BBB", currency: "EUR", conId: 2, listing: "VENUE-B", opened: "2026-02-01", quantity: 100 }];
const displayNames = { products: { AAA: "the fictional fund (AAA)", BBB: "the fictional fund (AAA)" }, listings: { "VENUE-A": "First Exchange", "VENUE-B": "Second Exchange" } };
const freshLedger = (): BandLedger => ({ version: 1, startsOn: "2025-02-03", baseCurrency: "EUR", saleCashBase: 0, entries: [] });
const entry = (kind: "sale" | "buyback" = "sale"): BandLedgerEntry => ({ fitSunday: "2026-10-25", noticeAt: "2026-10-26T07:00:00Z", action: kind === "sale" ? { kind, percentile: 75, fraction: .05 } : { kind, percentile: 25, fraction: .25 },
  sliceBase: 200, products: splitBandSlice(products, 200), tradingDates: bandTradingDates("2026-10-26"), scheduledByWeek: [{ week: "2026-10-26", through: "2026-11-01", amountBase: 100 }], delivery: "sent", status: "pending", appliedBase: 0 });
const inputs = (price = 140): BandRunInputs => ({ now: "2026-10-26T07:00:00Z", planId: "fictional-plan", fit: fit(price), readingAt: "2026-10-26T06:00:00Z", baseCurrency: "EUR", navBase: 10000,
  products, displayNames, steps, lots, ledger: freshLedger(), trades: [], coveredThrough: "2026-10-25", coveredFrom: "2026-10-01", scheduledByWeek: entry().scheduledByWeek });
const SOURCE_STOP = "Bitcoin band rule: no saved account reading within three days and no end-of-day statement within four days; no notice sent.";
// An invented end-of-day statement dated Friday 2032-03-05: two fictional funds in dollars, a euro base.
const statementXml = (toDate = "20320305") => `<FlexQueryResponse><FlexStatements count="1"><FlexStatement accountId="fixture" toDate="${toDate}" whenGenerated="20320306;010000">`
  + `<AccountInformation accountId="fixture" currency="EUR" /><OpenPositions>`
  + `<OpenPosition levelOfDetail="SUMMARY" assetCategory="STK" accountId="fixture" symbol="FICX" currency="USD" conid="11" position="100" markPrice="20" positionValue="2000" fxRateToBase="0.9" listingExchange="VENUE-X" description="Fictional fund X" />`
  + `<OpenPosition levelOfDetail="LOT" assetCategory="STK" accountId="fixture" symbol="FICX" currency="USD" conid="11" position="100" openDateTime="20310101;120000" holdingPeriodDateTime="20300101;120000" listingExchange="VENUE-X" />`
  + `<OpenPosition levelOfDetail="SUMMARY" assetCategory="STK" accountId="fixture" symbol="FICY" currency="USD" conid="12" position="50" markPrice="20" positionValue="1000" fxRateToBase="0.9" listingExchange="VENUE-Y" description="Fictional fund Y" />`
  + `<OpenPosition levelOfDetail="LOT" assetCategory="STK" accountId="fixture" symbol="FICY" currency="USD" conid="12" position="50" openDateTime="20320101;120000" listingExchange="VENUE-Y" />`
  + `</OpenPositions><CashReport><CashReportCurrency accountId="fixture" currency="BASE_SUMMARY" endingCash="7300" /></CashReport></FlexStatement></FlexStatements></FlexQueryResponse>`;
const statementOf = (asOf: string): FlexPositions => ({ account: "fixture", asOf, generatedAt: "20320306;010000", baseCurrency: "EUR", positions: [], cashBase: 100, navBase: 100 });
const readingAt = (fetchedAt: string): LiveSnapshot => ({ account: "fixture", fetchedAt, accounts: 1, baseCurrency: "EUR", netLiquidation: 100, totalCash: 100, fx: {}, positions: [], fills: [] });
const ficPlan = { instruments: [{ symbol: "FICX", currency: "USD", conId: 11 }, { symbol: "FICY", currency: "USD", conId: 12 }] } as unknown as StandingPlan;
const ficNames = { products: { FICX: "the fictional fund (FICX)", FICY: "the fictional fund (FICX)" }, listings: { "VENUE-X": "First Exchange", "VENUE-Y": "Second Exchange" } };
function fakeIO() {
  let ledger = freshLedger(), sends = 0, notes = 0, writes = 0;
  return { get ledger() { return ledger; }, get sends() { return sends; }, get notes() { return notes; }, get writes() { return writes; },
    io: { saveLedger(l: BandLedger) { ledger = structuredClone(l); writes++; }, saveCurrent() { writes++; }, saveNote() { notes++; return "synthetic-note.md"; }, async send() { sends++; } } };
}

test("highest strictly crossed sale band wins, with a log equality tolerance", () => {
  for (const [price, expected] of [[110, "none"], [111, 75], [130, 75], [131, 95]] as const) {
    const action = bandAction(fit(price), 0, steps); expect(action.kind === "sale" ? action.percentile : action.kind).toBe(expected);
  }
  expect(bandAction(fit(110 * 10 ** 5e-10), 0, steps)).toEqual({ kind: "none" });
  expect(bandAction(fit(110 * 10 ** 2e-9), 0, steps)).toEqual({ kind: "sale", percentile: 75, fraction: .05 });
});

test("a buyback starts strictly below its line, takes the larger step below the lower one and needs sale cash", () => {
  expect(bandAction(fit(80), 120, steps)).toEqual({ kind: "buyback", percentile: 25, fraction: .25 });
  expect(bandAction(fit(79), 120, steps)).toEqual({ kind: "buyback", percentile: 5, fraction: .5 });
  expect(bandAction(fit(90), 120, steps)).toEqual({ kind: "none" });
  expect(bandAction(fit(79), 0, steps)).toEqual({ kind: "none" });
  expect(bandAction(fit(80 * 10 ** -5e-10), 120, steps)).toMatchObject({ percentile: 25 });
});

test("steps come only from the installation's settings, in any order, and a wrong set stops the run", () => {
  expect(bandPercentiles(steps)).toEqual([5, 25, 75, 95]);
  expect(steps.sales.map(s => s.percentile)).toEqual([95, 75]); expect(steps.buybacks.map(s => s.percentile)).toEqual([5, 25]);
  expect(bandSteps({ sales: [{ percentile: 60, fraction: 1 }] })).toEqual({ sales: [{ percentile: 60, fraction: 1 }], buybacks: [] });
  for (const missing of [undefined, {}, { buybacks: [{ percentile: 25, fraction: .25 }] }]) expect(() => bandSteps(missing)).toThrow("btcBandRule.sales is missing");
  const sale = { percentile: 75, fraction: .05 };
  for (const sales of [[{ percentile: 0, fraction: .05 }], [{ percentile: 72.5, fraction: .05 }], [{ percentile: 75, fraction: 0 }], [{ percentile: 75, fraction: 1.1 }], [sale, sale]])
    expect(() => bandSteps({ sales })).toThrow("each step needs its own whole percentile");
  expect(() => bandSteps({ sales: [sale], buybacks: [{ percentile: 80, fraction: .5 }] })).toThrow("every buyback line below every sale line");
});

test("a plan with one product or three splits a slice over what it holds", () => {
  expect(splitBandSlice(products.slice(0, 1), 100).map(p => p.units)).toEqual([10]);
  expect(splitBandSlice([...products, { ...products[1]!, symbol: "CCC", conId: 3 }], 300).map(p => p.units)).toEqual([10, 10, 10]);
  expect(() => splitBandSlice([], 100)).toThrow("valid product holdings");
});

test("oldest lots win across products; equal-date lots split proportionally; rounding cannot oversell", () => {
  const sale = oldestBandSlice(products, lots, 160, "2026-10-26");
  expect(sale).toHaveLength(1); expect(sale[0]).toMatchObject({ symbol: "AAA", units: 16, overOneYearUnits: 16 });
  const tied = oldestBandSlice(products, lots.map(l => ({ ...l, opened: "2024-01-01" })), 155, "2026-10-26");
  expect(tied.map(s => s.units)).toEqual([7, 7]); expect(tied.reduce((n, s) => n + s.valueBase, 0)).toBeLessThanOrEqual(155);
  const younger = oldestBandSlice(products, lots.map(l => ({ ...l, opened: "2025-10-26" })), 160, "2026-10-26");
  expect(younger.reduce((n, s) => n + s.overOneYearUnits!, 0)).toBe(0);
});

test("an absent configured product contributes zero; all allocation goes to the held product", () => {
  const one = [products[0]!, { ...products[1]!, quantity: 0, unitValueBase: 0 }];
  expect(splitBandSlice(one, 100).map(s => s.units)).toEqual([10, 0]);
  expect(oldestBandSlice(one, lots.slice(0, 1), 100, "2026-10-26").map(s => s.units)).toEqual([10]);
});

test("Flex lots keep the holding-period date and actual listing; account scope cannot leak", () => {
  const xml = `<FlexQueryResponse><FlexStatements count="1"><FlexStatement accountId="fixture" toDate="20261021"><OpenPositions><OpenPosition levelOfDetail="LOT" assetCategory="STK" accountId="fixture" symbol="AAA" currency="EUR" conid="1" position="100" openDateTime="20260101;120000" holdingPeriodDateTime="20230101;120000" listingExchange="ORIGINAL" /></OpenPositions></FlexStatement></FlexStatements></FlexQueryResponse>`;
  expect(parseBtcBandLots(xml, "fixture", products).lots[0]).toMatchObject({ opened: "2023-01-01", listing: "ORIGINAL", quantity: 100 });
  expect(() => parseBtcBandLots(xml, "different", products)).toThrow("account or date");
});

test("approved small lot gaps add newest units or reduce oldest lots; over 10% fails", () => {
  const extra = products.map(p => ({ ...p, quantity: 105 }));
  const a = reconcileBtcBandLots(extra, lots, "2026-10-26");
  expect(a.lots.filter(l => l.opened === "2026-10-26").map(l => l.quantity)).toEqual([5, 5]);
  expect(a.reconciliation.every(r => r.method === "newest-at-reading-date")).toBe(true);
  const b = reconcileBtcBandLots(products.map(p => ({ ...p, quantity: 95 })), lots, "2026-10-26");
  expect(b.lots.map(l => l.quantity)).toEqual([95, 95]);
  expect(b.reconciliation.every(r => r.method === "oldest-first-reduction")).toBe(true);
  expect(() => reconcileBtcBandLots(products.map(p => ({ ...p, quantity: 120 })), lots, "2026-10-26")).toThrow("more than 10%");
});

test("sale cash credits only executed in-window sells, caps at the slice and does not double-count", () => {
  const ledger = { ...freshLedger(), entries: [entry()] };
  const trade = { id: "one", date: "2026-10-26", symbol: "AAA", currency: "EUR", conId: 1, side: "SELL" as const, valueBase: 120 };
  const partial = reconcileBandLedger(ledger, [trade], "2026-10-27", "2026-10-01");
  expect(partial.saleCashBase).toBe(120); expect(partial.entries[0]!.status).toBe("pending");
  expect(reconcileBandLedger(ledger, [trade, trade], "2026-10-27", "2026-10-01").saleCashBase).toBe(120);
  expect(() => reconcileBandLedger(ledger, [trade, { ...trade, valueBase: 130 }], "2026-10-27", "2026-10-01")).toThrow("conflicting copies");
  expect(reconcileBandLedger(partial, [trade], "2026-10-27", "2026-10-01").saleCashBase).toBe(120);
  expect(reconcileBandLedger(partial, [], null).saleCashBase).toBe(120);
  const complete = reconcileBandLedger(partial, [trade, { ...trade, id: "two", valueBase: 300, date: "2026-10-30" }, { ...trade, id: "late", valueBase: 900, date: "2026-11-02" }], "2026-10-30", "2026-10-01");
  expect(complete.saleCashBase).toBe(200); expect(complete.entries[0]!.status).toBe("matched");
  expect(reconcileBandLedger(complete, [], null).saleCashBase).toBe(200);
  const lapsed = reconcileBandLedger(ledger, [{ ...trade, date: "2026-11-02" }], "2026-11-02", "2026-10-01");
  expect(lapsed.saleCashBase).toBe(0); expect(lapsed.entries[0]!.status).toBe("lapsed");
});

test("buybacks debit only net additions beyond normal standing-plan buying", () => {
  const ledger = { ...freshLedger(), saleCashBase: 1000, entries: [entry("buyback")] };
  const trade = { date: "2026-10-26", symbol: "AAA", currency: "EUR", conId: 1, side: "BUY" as const, valueBase: 150 };
  const a = reconcileBandLedger(ledger, [trade], "2026-10-30", "2026-10-01");
  expect(a.saleCashBase).toBe(950); expect(a.entries[0]!.appliedBase).toBe(50);
  const b = reconcileBandLedger(ledger, [trade, { ...trade, side: "SELL", valueBase: 80 }], "2026-10-30", "2026-10-01");
  expect(b.saleCashBase).toBe(1000);
  expect(reconcileBandLedger(ledger, [{ ...trade, valueBase: 500 }], "2026-10-30", "2026-10-01").saleCashBase).toBe(800);
});

test("overlapping delayed notices cannot use the same execution twice", () => {
  const first = entry(), second = { ...entry(), fitSunday: "2026-11-01", noticeAt: "2026-11-02T07:00:00Z", tradingDates: bandTradingDates("2026-11-02") };
  first.tradingDates = bandTradingDates("2026-10-28");
  const ledger = { ...freshLedger(), entries: [first, second] };
  const trade = { id: "shared", date: "2026-11-02", symbol: "AAA", currency: "EUR", conId: 1, side: "SELL" as const, valueBase: 250 };
  const a = reconcileBandLedger(ledger, [trade], "2026-11-06", "2026-10-01");
  expect(a.saleCashBase).toBe(250); expect(a.entries.map(e => e.appliedBase)).toEqual([200, 50]);
  const partial = reconcileBandLedger({ ...freshLedger(), entries: [first] }, [trade], "2026-11-02", "2026-10-01");
  partial.entries.push(second);
  expect(reconcileBandLedger(partial, [trade], "2026-11-06", "2026-11-02").saleCashBase).toBe(250);
});

test("runner saves one pending notice and note; repeated Sunday never sends twice", async () => {
  const fake = fakeIO(); const first = await runBtcBandWeek(inputs(), fake.io);
  expect(first.notice).toContain("sell 10%"); expect(fake.sends).toBe(1); expect(fake.notes).toBe(1);
  expect(fake.ledger.entries[0]!.status).toBe("pending"); expect(fake.ledger.saleCashBase).toBe(0);
  const repeated = await runBtcBandWeek({ ...inputs(), ledger: fake.ledger }, fake.io);
  expect(repeated.duplicate).toBe(true); expect(fake.sends).toBe(1); expect(fake.notes).toBe(1);
});

test("missing or stale accounts and live simulations cannot send; exactly three days is permitted", async () => {
  const fake = fakeIO();
  await expect(runBtcBandWeek({ ...inputs(), readingAt: null }, fake.io)).rejects.toThrow(SOURCE_STOP);
  await expect(runBtcBandWeek({ ...inputs(), readingAt: "2026-10-23T06:59:59Z" }, fake.io)).rejects.toThrow(SOURCE_STOP);
  await expect(runBtcBandWeek({ ...inputs(), simulateClose: 160 }, fake.io)).rejects.toThrow("dry-run");
  expect(fake.sends).toBe(0); expect(fake.writes).toBe(0);
  await runBtcBandWeek({ ...inputs(), readingAt: "2026-10-23T07:00:00Z" }, fake.io); expect(fake.sends).toBe(1);
});

test("the rule reads a fresh reading the statement does not cover, else a fresh end-of-day statement, else nothing", () => {
  const monday = "2032-03-08T07:00:00Z";
  expect(btcBandAccount(statementOf("20320305"), undefined, monday)).toMatchObject({ kind: "statement", account: { fetchedAt: "2032-03-05" } });
  // A reading newer than the statement but more than three days old never blocks a fresh statement.
  expect(btcBandAccount(statementOf("20320304"), readingAt("2032-03-05T20:00:00Z"), "2032-03-08T21:00:00Z")?.kind).toBe("statement");
  expect(btcBandAccount(statementOf("20320305"), readingAt("2032-03-08T15:00:00Z"), "2032-03-08T16:00:00Z")).toMatchObject({ kind: "reading", account: { fetchedAt: "2032-03-08T15:00:00Z" } });
  expect(btcBandAccount(statementOf("20320305"), readingAt("2032-03-05T20:00:00Z"), monday)?.kind).toBe("statement");
  expect(btcBandAccount(statementOf("20320303"), readingAt("2032-03-04T20:00:00Z"), monday)).toBeUndefined();
  expect(btcBandAccount(statementOf("20320309"), undefined, monday)).toBeUndefined();
  expect(btcBandAccount(statementOf(""), undefined, monday)).toBeUndefined();
  expect(btcBandAccount(undefined, undefined, monday)).toBeUndefined();
});

test("a statement date is fresh for four calendar days; a reading instant for exactly three days", () => {
  expect(bandSourceFresh("2032-03-05", "2032-03-08T07:00:00Z")).toBe(true);
  expect(bandSourceFresh("2032-03-05", "2032-03-09T23:59:59Z")).toBe(true);
  expect(bandSourceFresh("2032-03-05", "2032-03-10T00:00:00Z")).toBe(false);
  expect(bandSourceFresh("2032-03-09", "2032-03-08T07:00:00Z")).toBe(false);
  expect(bandSourceFresh("undated", "2032-03-08T07:00:00Z")).toBe(false);
  expect(bandSourceFresh("2032-03-05T07:00:00Z", "2032-03-08T07:00:00Z")).toBe(true);
  expect(bandSourceFresh("2032-03-05T06:59:59Z", "2032-03-08T07:00:00Z")).toBe(false);
  expect(bandSourceFresh("2032-03-08T07:00:01Z", "2032-03-08T07:00:00Z")).toBe(false);
  expect(bandSourceFresh(null, "2032-03-08T07:00:00Z")).toBe(false);
});

test("a statement source carries holdings, marks, rate, portfolio value and each row's own listing into the run", async () => {
  const chosen = btcBandAccount(parseFlexPositions(statementXml()), undefined, "2032-03-08T07:00:00Z")!;
  expect(chosen.kind).toBe("statement");
  const account = withStatementListings(chosen.account, parseBtcBandListings(statementXml(), "fixture"));
  expect(account.fx.USD).toBe(0.9); expect(account.netLiquidation).toBeCloseTo(10000, 6);
  const own = btcBandProducts(ficPlan, account);
  expect(own.map(p => [p.symbol, p.listing, p.quantity])).toEqual([["FICX", "VENUE-X", 100], ["FICY", "VENUE-Y", 50]]);
  expect(own.every(p => Math.abs(p.unitValueBase - 18) < 1e-9)).toBe(true);
  let saved: BandCurrent | undefined;
  const fake = fakeIO(), ficLots = [{ symbol: "FICX", currency: "USD", conId: 11, listing: "VENUE-X", opened: "2030-01-01", quantity: 100 }, { symbol: "FICY", currency: "USD", conId: 12, listing: "VENUE-Y", opened: "2032-01-01", quantity: 50 }];
  const result = await runBtcBandWeek({ ...inputs(), now: "2032-03-08T07:00:00Z", readingAt: account.fetchedAt, navBase: account.netLiquidation, baseCurrency: account.baseCurrency,
    products: own, lots: ficLots, displayNames: ficNames, source: chosen.kind }, { ...fake.io, saveCurrent(value) { saved = structuredClone(value); } });
  expect(result.notice).toMatch(/\d+ units of the fictional fund \(FICX\) on First Exchange/);
  expect(result.current.source).toBe("statement"); expect(saved?.source).toBe("statement"); expect(saved?.readingAt).toBe("2032-03-05");
});

test("the runner accepts a statement date within four days, refuses it at five, and old current records still read", async () => {
  const fake = fakeIO();
  await runBtcBandWeek({ ...inputs(), now: "2032-03-09T07:00:00Z", readingAt: "2032-03-05", source: "statement" }, fake.io); expect(fake.sends).toBe(1);
  const later = fakeIO();
  await expect(runBtcBandWeek({ ...inputs(), now: "2032-03-10T07:00:00Z", readingAt: "2032-03-05", source: "statement" }, later.io)).rejects.toThrow(SOURCE_STOP);
  expect(later.sends + later.writes).toBe(0);
  const dir = mkdtempSync(join(tmpdir(), "desk-band-current-"));
  try {
    const { current } = await runBtcBandWeek({ ...inputs(), dryRun: true, readingAt: "2026-10-23", source: "statement" }, fakeIO().io);
    expect(current.source).toBe("statement");
    const older: Partial<BandCurrent> = { ...current }; delete older.source;
    mkdirSync(join(dir, "btc-band-rule")); writeBandPrivate(join(dir, "btc-band-rule", "fit.json"), fit());
    for (const record of [current, older]) {
      writeBandPrivate(join(dir, "btc-band-rule", "current.json"), record);
      expect(readBtcBandRuleView("fictional-plan", { baseCurrency: "EUR", navBase: 10000, readingAt: "2026-10-23" }, dir)?.latestAction).toMatchObject({ kind: "sale", fitSunday: "2026-10-25" });
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a sale on a statement source takes the statement's lot rows and never opens a reading file", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-band-lots-")), cfg = config(), previous = cfg.dataDir;
  try {
    mkdirSync(join(dir, "flex")); writeFileSync(join(dir, "flex", "latest.xml"), statementXml());
    cfg.dataDir = dir;
    const chosen = btcBandAccount(parseFlexPositions(statementXml()), undefined, "2032-03-08T07:00:00Z")!;
    const account = withStatementListings(chosen.account, parseBtcBandListings(statementXml(), "fixture"));
    const evidence = savedBtcBandLots(account, btcBandProducts(ficPlan, account), chosen.kind);
    expect(evidence.source).toBe("Flex original open-position lots"); expect(evidence.asOf).toBe("2032-03-05");
    expect(evidence.lots).toEqual([{ symbol: "FICX", currency: "USD", conId: 11, listing: "VENUE-X", opened: "2030-01-01", quantity: 100 },
      { symbol: "FICY", currency: "USD", conId: 12, listing: "VENUE-Y", opened: "2032-01-01", quantity: 50 }]);
  } finally { cfg.dataDir = previous; rmSync(dir, { recursive: true, force: true }); }
});

test("statement listings come from SUMMARY stock rows of the scoped account, matched on contract id, else symbol and currency", () => {
  const listings = parseBtcBandListings(statementXml(), "fixture");
  expect(listings).toEqual([{ symbol: "FICX", currency: "USD", conId: 11, listing: "VENUE-X" }, { symbol: "FICY", currency: "USD", conId: 12, listing: "VENUE-Y" }]);
  expect(parseBtcBandListings(statementXml().replaceAll(' levelOfDetail="SUMMARY"', "").replace(/<OpenPosition levelOfDetail="LOT"[^>]*\/>/g, ""), "fixture")).toEqual(listings);
  expect(() => parseBtcBandListings(statementXml(), "different")).toThrow("account");
  const bare = { symbol: "FICY", secType: "STK", currency: "USD", quantity: 1, marketPrice: 1, marketValue: 1, avgCost: 1, unrealizedPnl: 0 };
  // A known contract id decides; a different id never borrows the symbol's listing, and no listing is invented.
  const snapshot: LiveSnapshot = { ...readingAt("2032-03-05"), positions: [{ ...bare, conId: 99 }, bare, { ...bare, symbol: "FICZ" }, { ...bare, conId: 12, secType: "OPT" }] };
  expect(withStatementListings(snapshot, listings).positions.map(p => p.primaryExchange ?? "")).toEqual(["", "VENUE-Y", "", ""]);
});

test("dry runs write nothing; no-action or pre-agreement Sundays send nothing", async () => {
  const fake = fakeIO(); const result = await runBtcBandWeek({ ...inputs(), dryRun: true }, fake.io);
  expect(result.notice).toContain("First Exchange"); expect(fake.writes + fake.sends + fake.notes).toBe(0);
  await runBtcBandWeek(inputs(100), fake.io); expect(fake.sends).toBe(0);
  await runBtcBandWeek({ ...inputs(), fit: { ...fit(140), fitSunday: "2025-02-02" } }, fake.io); expect(fake.sends).toBe(0);
  expect(latestFitSunday("2026-10-25T23:59:59Z")).toBe("2026-10-18");
  expect(latestFitSunday("2026-10-26T00:00:00Z")).toBe("2026-10-25");
  expect(bandTradingDates("2026-10-26")).toEqual(["2026-10-26", "2026-10-27", "2026-10-28", "2026-10-29", "2026-10-30"]);
});

test("failed or uncertain sender attempts are reserved permanently and fail visibly on rerun", async () => {
  const fake = fakeIO(); let attempted = 0;
  await expect(runBtcBandWeek(inputs(), { ...fake.io, async send() { attempted++; throw new Error("synthetic outage"); } })).rejects.toThrow("delivery is uncertain");
  expect(fake.ledger.entries[0]!.delivery).toBe("failed");
  await expect(runBtcBandWeek({ ...inputs(), ledger: fake.ledger }, fake.io)).rejects.toThrow("no repeat"); expect(attempted).toBe(1); expect(fake.sends).toBe(0);
});

test("sender observes a durable reservation and the same body as the background note", async () => {
  const fake = fakeIO(); let noteBody = "";
  await runBtcBandWeek(inputs(), { ...fake.io, saveNote(body) { noteBody = body; expect(fake.ledger.entries[0]!.delivery).toBe("reserved"); return "synthetic-note.md"; },
    async send(body) { expect(fake.ledger.entries[0]!.delivery).toBe("reserved"); expect(fake.ledger.entries[0]!.noteFile).toBe("synthetic-note.md"); expect(body).toBe(noteBody); } });
  expect(fake.ledger.entries[0]!.delivery).toBe("sent");
});

test("private state starts at zero, retains one fit row per Sunday, locks concurrent runs and rejects corrupt ledgers", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-oss-b4-state-"));
  const cfg = config(), previous = cfg.btcBandRule;
  try {
    cfg.btcBandRule = { startsOn: "2025-02-03" };
    expect(readBandLedger(dir, "EUR")).toEqual(freshLedger());
    saveBandFit(dir, fit()); saveBandFit(dir, fit(), { changes: [] });
    expect(JSON.parse(readFileSync(join(dir, "history.json"), "utf8"))).toHaveLength(1);
    expect(statSync(join(dir, "fit.json")).mode & 0o777).toBe(0o600);
    const ledger = { ...freshLedger(), entries: [entry()] };
    writeBandPrivate(join(dir, "ledger.json"), ledger);
    cfg.btcBandRule = { startsOn: "2027-01-01" };
    const loaded = readBandLedger(dir, "EUR");
    expect(loaded).toEqual(ledger);
    const reconciled = reconcileBandLedger(loaded, [{ date: "2026-10-26", symbol: "AAA", currency: "EUR", conId: 1, side: "SELL", valueBase: 120 }], "2026-10-30", "2026-10-01");
    expect(reconciled.startsOn).toBe("2025-02-03");
    expect(reconciled.saleCashBase).toBe(120);
    const unlock = bandRunLock(dir); expect(() => bandRunLock(dir)).toThrow("another run"); unlock(); bandRunLock(dir)();
    writeFileSync(join(dir, "ledger.json"), "invalid"); expect(() => readBandLedger(dir, "EUR")).toThrow("ledger is invalid");
  } finally { cfg.btcBandRule = previous; rmSync(dir, { recursive: true, force: true }); }
});

test.each([
  ["2026-11-16T00:30:00Z", "Europe/Berlin"],
  ["2026-11-16T00:30:00Z", "America/New_York"],
  ["2026-11-18T12:00:00Z", "Europe/Berlin"],
  ["2026-11-18T12:00:00Z", "America/New_York"],
])("a new ledger acts on its Sunday fit at %s in %s", async (now, timeZone) => {
  const dir = mkdtempSync(join(tmpdir(), "desk-oss-b5-start-"));
  const cfg = config(), previousRule = cfg.btcBandRule, previousZone = cfg.timeZone;
  try {
    setSystemTime(new Date(now!)); cfg.timeZone = timeZone; cfg.btcBandRule = undefined;
    const ledger = readBandLedger(dir, "EUR"), fake = fakeIO();
    const result = await runBtcBandWeek({ ...inputs(), now: now!, readingAt: now!, ledger,
      fit: { ...fit(140), fitSunday: latestFitSunday(now!) } }, fake.io);
    expect(ledger.startsOn).toBe("2026-11-15");
    expect(result.action).toEqual({ kind: "sale", percentile: 95, fraction: .1 });
    expect(fake.sends).toBe(1);
    expect(fake.ledger.entries[0]?.fitSunday).toBe("2026-11-15");
  } finally {
    setSystemTime(); cfg.btcBandRule = previousRule; cfg.timeZone = previousZone;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a configured ledger start and existing ledger dates are retained and validated", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-oss-b4-start-"));
  const cfg = config(), previousRule = cfg.btcBandRule, previousZone = cfg.timeZone;
  try {
    setSystemTime(new Date("2026-11-16T23:30:00Z"));
    cfg.timeZone = "Europe/Berlin";
    cfg.btcBandRule = undefined;
    expect(readBandLedger(dir, "EUR")).toEqual({ ...freshLedger(), startsOn: "2026-11-15" });
    cfg.btcBandRule = { startsOn: "2025-01-02" };
    expect(readBandLedger(dir, "EUR").startsOn).toBe("2025-01-02");
    cfg.btcBandRule = { startsOn: "2026-02-30" };
    expect(() => readBandLedger(dir, "EUR")).toThrow("ledger is invalid");
    writeBandPrivate(join(dir, "ledger.json"), { ...freshLedger(), startsOn: "2026-02-30" });
    expect(() => readBandLedger(dir, "EUR")).toThrow("ledger is invalid");
    writeBandPrivate(join(dir, "ledger.json"), { ...freshLedger(), startsOn: "2025-01-02" });
    expect(readBandLedger(dir, "EUR").startsOn).toBe("2025-01-02");
  } finally {
    setSystemTime(); cfg.btcBandRule = previousRule; cfg.timeZone = previousZone;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("notice uses listings, drops zero groups, counts old units and rounds dollars/shares", () => {
  const sale = oldestBandSlice(products, lots, 160, "2026-10-26");
  const text = btcBandNotice(fit(140), { kind: "sale", percentile: 95, fraction: .1 }, sale, 10000, 0, displayNames, {});
  expect(text).toContain("16 units of the fictional fund (AAA) on First Exchange, about 1.6% of your portfolio. Sell at the next open and tell me when it's done. 16 of them are past the one-year mark."); expect(text).not.toContain("VENUE"); expect(text).toContain("refitted Sunday 25 October");
  const young = sale.map(s => ({ ...s, overOneYearUnits: 0 }));
  expect(btcBandNotice(fit(140), { kind: "sale", percentile: 95, fraction: .1 }, young, 10000, 0, displayNames, {})).toContain("Sell at the next open and tell me when it's done. None of them is past the one-year mark yet. The money");
  // An installation's own open time and young-lot sentence come from configuration, word for word.
  const wording = { openLine: "Tuesday's open (10:30)", youngLotLine: "None of them is past two years yet, so the sample rule applies." };
  expect(btcBandNotice(fit(140), { kind: "sale", percentile: 95, fraction: .1 }, young, 10000, 0, displayNames, wording)).toContain("Sell at Tuesday's open (10:30) and tell me when it's done. None of them is past two years yet, so the sample rule applies. The money");
  const buy = btcBandNotice(fit(85), { kind: "buyback", percentile: 25, fraction: .25 }, splitBandSlice(products, 120), 10000, 1440, { ...displayNames, listings: {} }, {});
  expect(buy).toContain("12 units of the fictional fund (AAA), about 1.2% of your portfolio. Buy at the next open and tell me when it's done. Sale cash left afterwards:"); expect(buy).not.toContain("Exchange"); expect(buy).toContain("13.2% of your portfolio");
  const tied = oldestBandSlice(products, lots.map(l => ({ ...l, opened: "2024-01-01" })), 160, "2026-10-26");
  expect(btcBandNotice(fit(140), { kind: "sale", percentile: 95, fraction: .1 }, tied, 10000, 0, displayNames)).toContain("8 units of the fictional fund (AAA) on First Exchange and 8 on Second Exchange");
  expect(btcBandNotice(fit(140), { kind: "sale", percentile: 95, fraction: .1 }, [{ ...sale[0]!, overOneYearUnits: 1 }], 10000, 0, displayNames)).toContain("1 of them is past the one-year mark.");
  expect(() => btcBandNotice(fit(140), { kind: "sale", percentile: 95, fraction: .1 }, sale, 10000, 0, { ...displayNames, listings: {} })).toThrow("readable listing name");
});

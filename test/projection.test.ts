import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyAgreementsStore, type AgreementsStore } from "../src/agreements";
import {
  BOOK_STATE_FILE,
  addOneCalendarYear,
  buildBookState,
  nySessionDateOf,
  readBookDetail,
  readBookState,
  readWithConsistentSources,
  reconcileBookState,
  type BookStateInputs,
} from "../src/book-state";
import { readDeskView, writeDeskView, type DeskView } from "../src/desk-view";
import {
  PROJECTION_MAX_BYTES,
  ProjectionFloorOverflowError,
  RESULT_PLACEHOLDER,
  buildProjection,
  isProjectionFresh,
  isProjectionPaired,
  readProjection,
  wallClockToUtcMs,
  writeProjection,
  type ProjectionBuildInputs,
} from "../src/projection";
import { useTimeZone } from "./fixtures/time-zone";

// The alarm window and lot dates follow the desk's configured zone; pin it so the expected instants hold on any machine.
useTimeZone("Europe/Berlin");

function withTemp(fn: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "desk-proj-"));
  try { fn(root); } finally { rmSync(root, { recursive: true, force: true }); }
}

const BASE_NOW = "2028-06-15T15:00:00.000Z"; // Thu 11:00 NY, 17:00 Berlin

function sampleAgreements(): AgreementsStore {
  return {
    ...emptyAgreementsStore(BASE_NOW),
    revision: 1,
    pots: [{ pot: "play", tag: "owner", capPct: 12, moveAbovePct: 20 }],
    bets: [
      { id: "tech", name: "Fic makers", tag: "owner", symbols: ["FICX"], capPct: 35, mode: "new-money-only" },
      { id: "core-idx", name: "Core index", tag: "owner", symbols: ["FICETF"] },
    ],
    labels: [
      { symbol: "FICX", tag: "owner", label: "core", call: "Hold" },
      { symbol: "FICETF", tag: "owner", label: "core", call: "Hold" },
    ],
    levels: [
      { id: "lvl-active", tag: "owner", kind: "alert", symbol: "FICX", op: "below", level: 90, basis: "touch", note: "Watch 90", until: "2028-12-31" },
      { id: "lvl-expired", tag: "owner", kind: "alert", symbol: "FICX", op: "below", level: 80, basis: "touch", note: "Expired watch", until: "2028-06-01" },
    ],
    fundMap: [
      { symbol: "FICETF", currency: "EUR", tag: "desk", name: "Fic Global", split: { USD: 65, EUR: 35 }, source: "https://example.invalid/etf", read: "2028-06-01" },
    ],
    rules: [{ id: "r1", tag: "owner", kind: "cash_cap", date: "2028-06-01", summary: "Keep cash <= 7%." }],
  };
}

function sampleDeskView(): DeskView {
  return {
    version: 1,
    updatedAt: BASE_NOW,
    view: { asOf: "2028-06-14", risk: "Standard risk", fact: "Breadth stable", nextEuro: "Core index fund" },
    holdings: [
      { symbol: "FICX", stance: "hold", test: "Operating margin above 20%", testDate: "2028-08-01" },
      { symbol: "FICETF", stance: "add" },
    ],
    signs: [{ id: "sign-1", on: true, summary: "Watch credit spreads", symbols: ["FICX"], updatedAt: "2028-06-14" }],
    outside: [
      { id: "out-res", kind: "results", symbol: "FICPEER", title: "Peer quarterly results", bears: ["FICX"], source: "https://example.invalid/ir", read: "2028-06-14" },
      { id: "out-win", from: "2028-06-10", to: "2028-06-20", title: "Central bank window", bet: "tech", source: "https://example.invalid/cb", read: "2028-06-14" },
      { id: "out-future", date: "2028-07-05", title: "Future conference", bears: ["FICX"], source: "https://example.invalid/conf", read: "2028-06-14" },
    ],
  };
}

function baseBookInputs(overrides: Partial<BookStateInputs> = {}): BookStateInputs {
  return {
    now: BASE_NOW,
    account: { src: "statement", asOf: "2028-06-14", stmtAsOf: "2028-06-14", base: "EUR", navBase: 100_000, excessLiquidityBase: 40_000 },
    cashByCurrency: [
      { currency: "EUR", endingCash: 5_000, settledCash: 5_000, fxToBase: 1, fxDate: "2028-06-14" },
      { currency: "USD", endingCash: 10_000, settledCash: 10_000, fxToBase: 0.9, fxDate: "2028-06-14" },
    ],
    positions: [
      { symbol: "FICX", assetCategory: "STK", currency: "USD", qty: 100, markPrice: 100, valueBase: 9_000, fxToBase: 0.9 },
      { symbol: "FICETF", assetCategory: "ETF", currency: "EUR", qty: 500, markPrice: 100, valueBase: 50_000, fxToBase: 1 },
    ],
    lots: [
      { symbol: "FICX", qty: 100, openDate: "2027-01-10", holdingPeriodDate: "2027-01-10", costBasisBase: 7_000, unrealizedPnlBase: 2_000 },
      { symbol: "FICETF", qty: 500, openDate: "2028-01-15", holdingPeriodDate: "2028-01-15", costBasisBase: 45_000, unrealizedPnlBase: 5_000 },
    ],
    closedLotsYtd: [{ symbol: "FICOLD", openedDate: "2028-01-10", closedDate: "2028-04-10", realizedBase: 1_500 }],
    options: [],
    fills: [],
    restingOrders: [{ orderId: "IB-8812", permId: "99001", symbol: "FICX", side: "BUY", qty: 5, limitPrice: 90, placedAt: "2028-06-15T14:00:00Z" }],
    splits: [],
    assignments: [],
    wealthHigh: { highNavBase: 110_000, highDate: "2028-05-01", latestAsOf: "2028-06-14" },
    fundMap: sampleAgreements().fundMap,
    ...overrides,
  };
}

function baseProjInputs(book = reconcileBookState(baseBookInputs()), overrides: Partial<ProjectionBuildInputs> = {}): ProjectionBuildInputs {
  return {
    now: BASE_NOW,
    trigger: "test",
    bookState: book,
    agreements: sampleAgreements(),
    deskView: { ok: true, data: sampleDeskView(), generation: "invented-generation" },
    alarmRuntime: { pollAsOf: "2028-06-15T14:55:00Z", levels: {} },
    earnings: { asOf: "2028-06-15T12:00:00Z", resultsDatesAsOf: "2028-06-15T12:00:00Z", nextBySymbol: { FICX: "2028-07-20", FICPEER: "2028-06-22" } },
    watchers: {
      standingPlansAsOf: "2028-06-15T08:00:00Z",
      standingPlans: [{ id: "fic-weekly", scheduled: "2028-06-15", bought: true }],
      btcBandAsOf: "2028-06-14T20:00:00Z",
      btcBandStatus: "ok",
      btcBandSummary: "Hold inside band",
      oldCoinAsOf: "2028-06-15T14:50:00Z",
      oldCoinSummary: "0 moves",
    },
    recentFilings: [],
    ...overrides,
  };
}

// R4: separate execution ledger from snapshot deltas, bust of included trade, dedupe, native orderId
test("R4: covered executions stay in recent[], duplicate execIds apply once, and busts of included fills reverse delta", () => {
  const readingInputs = baseBookInputs({
    account: { src: "reading", asOf: "2028-06-15T14:30:00Z", stmtAsOf: "2028-06-14", base: "EUR", navBase: 100_000 },
    fills: [
      // Covered by reading (executed at 14:00 <= 14:30): must stay in executions/recent[] with deltaApplied:false!
      { execId: "EX-1", symbol: "FICX", side: "SELL", qty: 10, price: 100, currency: "USD", fxToBase: 0.9, executedAt: "2028-06-15T14:00:00Z", account: "acct-1", secType: "STK", multiplier: 1, conId: "12345" },
      // Duplicate execId of uncovered fill: must apply ONLY once!
      { execId: "EX-2", symbol: "FICX", side: "BUY", qty: 5, price: 100, currency: "USD", fxToBase: 0.9, executedAt: "2028-06-15T14:40:00Z" },
      { execId: "EX-2", symbol: "FICX", side: "BUY", qty: 5, price: 100, currency: "USD", fxToBase: 0.9, executedAt: "2028-06-15T14:40:00Z" },
      // Bust of ALREADY-INCLUDED EX-1 (at 14:45 > 14:30): must reverse EX-1 (-10 sell -> +10 shares back, -1000 USD cash)!
      { execId: "EX-1-BUST", symbol: "FICX", side: "BUY", qty: 10, price: 100, currency: "USD", fxToBase: 0.9, executedAt: "2028-06-15T14:45:00Z", action: "bust", cancelsExecId: "EX-1" },
    ],
  });
  const book = reconcileBookState(readingInputs);
  const ficx = book.positions.find(p => p.symbol === "FICX")!;
  // Starting 100 + 5 (EX-2 once) + 10 (bust reversal of EX-1) = 115!
  expect(ficx.qty).toBe(115);
  expect(book.executions.find(e => e.execId === "EX-1")?.deltaApplied).toBe(false);
  expect(book.executions.find(e => e.execId === "EX-1")?.conId).toBe("12345");
  expect(book.executions.filter(e => e.execId === "EX-2")).toHaveLength(1);
  expect(book.restingOrders[0]!.orderId).toBe("IB-8812");
  expect(book.restingOrders[0]!.permId).toBe("99001");

  const proj = buildProjection(baseProjInputs(book));
  // Covered same-day fill EX-1 is STILL visible in recent[]!
  expect(proj.recent.some(r => r.kind === "fill" && r.text.includes("SELL 10 FICX"))).toBe(true);

  // Unknown bust cancelsExecId marks reconciliation & tax unproven.
  const unknownBust = reconcileBookState(baseBookInputs({
    fills: [{ execId: "B-UNK", symbol: "FICX", side: "BUY", qty: 5, price: 100, currency: "USD", fxToBase: 0.9, executedAt: "2028-06-15T14:45:00Z", action: "bust", cancelsExecId: "NEVER-SEEN" }],
  }));
  expect(unknownBust.positions.find(p => p.symbol === "FICX")!.reconciliation).toBe("unproven");
  expect(unknownBust.tax.status).toBe("unproven");
});

// R5: chronological split + post-split buy (100 -> 2:1 -> +10 = 210, NOT 220!), partial assignment, put assignment creating absent underlying & share dedupe
test("R5: chronological split replay produces 210 shares (not 220), partial assignment keeps remaining contracts, and put assignment creates absent underlying", () => {
  const book = reconcileBookState(baseBookInputs({
    splits: [{ symbol: "FICX", date: "2028-06-15", effectiveAt: "2028-06-15T12:00:00Z", ratio: 2 }],
    fills: [
      // Buy 10 AFTER the 2:1 split at 12:00Z -> 100*2 + 10 = 210!
      { execId: "POST-SPLIT-BUY", symbol: "FICX", side: "BUY", qty: 10, price: 50, currency: "USD", fxToBase: 0.9, executedAt: "2028-06-15T14:00:00Z" },
      // Linked share execution for put assignment on FICNEW (should NOT double-count shares/cash!)
      { execId: "ASGN-FILL-1", symbol: "FICNEW", side: "BUY", qty: 100, price: 40, currency: "USD", fxToBase: 0.9, executedAt: "2028-06-15T14:30:00Z" },
    ],
    options: [
      // Short 3 puts on FICNEW; 1 contract gets assigned -> 2 contracts MUST remain open!
      { symbol: "FICNEW", contract: "FICNEW 20280618 P40", putCall: "P", strike: 40, expiry: "2028-06-18", qty: -3, multiplier: 100, currency: "USD", fxToBase: 0.9, valueBase: -600, underlyingPrice: 38, underlyingAsOf: "2028-06-15T14:50:00Z" },
      // Short 1 put on FICPUT (no linked share fill): assignment creates absent underlying valued at markPrice 52 (not strike 50)!
      { symbol: "FICPUT", contract: "FICPUT 20280618 P50", putCall: "P", strike: 50, expiry: "2028-06-18", qty: -1, multiplier: 100, currency: "USD", fxToBase: 0.9, valueBase: -200, underlyingPrice: 52, underlyingAsOf: "2028-06-15T14:50:00Z" },
    ],
    assignments: [
      { id: "A-PART", date: "2028-06-15", effectiveAt: "2028-06-15T14:35:00Z", underlying: "FICNEW", contract: "FICNEW 20280618 P40", putCall: "P", contracts: 1, sharesDelta: 100, strike: 40, currency: "USD", fxToBase: 0.9, cashDeltaNative: -4000, linkedExecId: "ASGN-FILL-1" },
      { id: "A-PUT", date: "2028-06-15", effectiveAt: "2028-06-15T14:40:00Z", underlying: "FICPUT", contract: "FICPUT 20280618 P50", putCall: "P", contracts: 1, sharesDelta: 100, strike: 50, currency: "USD", fxToBase: 0.9, cashDeltaNative: -5000, markPrice: 52 },
    ],
  }));

  const ficx = book.positions.find(p => p.symbol === "FICX")!;
  expect(ficx.qty).toBe(210);
  expect(ficx.lots.map(l => [l.qty, l.holdingPeriodDate])).toEqual([[200, "2027-01-10"], [10, "2028-06-15"]]);

  // Partial assignment kept -2 contracts open (not wiped!) and FICNEW has 100 shares (not double-counted to 200!).
  const remOpt = book.options.find(o => o.contract === "FICNEW 20280618 P40");
  expect(remOpt?.qty).toBe(-2);
  expect(book.positions.find(p => p.symbol === "FICNEW")!.qty).toBe(100);

  // Full assignment of FICPUT removed its option and created a 100-share position valued at market mark (52 * 100 * 0.9 = 4680, not 4500 strike cash!).
  expect(book.options.find(o => o.contract === "FICPUT 20280618 P50")).toBeUndefined();
  const ficput = book.positions.find(p => p.symbol === "FICPUT")!;
  expect(ficput.qty).toBe(100);
  expect(ficput.valueBase).toBe(4680);
});

// R6: never invent FX=1 or settled cash; reconcile per-currency cash & short-put collateral FX
test("R6: missing foreign FX/settled cash stay null, native cash deltas update cashByCurrency & expCcy, and short-put collateral applies FX", () => {
  const missingFx = reconcileBookState(baseBookInputs({
    cashByCurrency: [
      { currency: "EUR", endingCash: 5_000, settledCash: null, fxToBase: 1, fxDate: "2028-06-14" },
      { currency: "JPY", endingCash: 500_000, settledCash: 500_000, fxToBase: null, fxDate: "2028-06-14" },
    ],
  }));
  expect(missingFx.account.totalCashBase).toBeNull();
  expect(missingFx.account.unsettledCashBase).toBeNull();
  expect(missingFx.warnings.some(w => /Missing FX/i.test(w))).toBe(true);
  expect(missingFx.warnings.some(w => /Settled cash unavailable/i.test(w))).toBe(true);

  const fxReconciled = reconcileBookState(baseBookInputs({
    fills: [{ execId: "USD-BUY", symbol: "FICX", side: "BUY", qty: 20, price: 100, currency: "USD", fxToBase: 0.9, executedAt: "2028-06-15T14:00:00Z" }],
    options: [
      // Short 1 USD put at strike 100, mult 100, fx 0.9 -> collateral = 100*100*0.9 = 9,000 EUR = 9.0% of 100,000 NAV (NOT 10%!).
      { symbol: "FICX", contract: "FICX 20280721 P100", putCall: "P", strike: 100, expiry: "2028-07-21", qty: -1, multiplier: 100, currency: "USD", fxToBase: 0.9, valueBase: -300, underlyingPrice: 105, underlyingAsOf: "2028-06-15T14:50:00Z" },
    ],
  }));
  const usdCash = fxReconciled.account.cashByCurrency.find(c => c.currency === "USD")!;
  expect(usdCash.endingCash).toBe(8_000); // 10,000 - 2,000 USD!
  expect(usdCash.unsettledCash).toBe(-2_000);
  expect(fxReconciled.account.totalCashBase).toBe(12_200); // 5,000 EUR + 8,000 * 0.9
  expect(fxReconciled.account.unsettledCashBase).toBe(-1_800);
  expect(fxReconciled.options[0]!.capitalPctNav).toBe(9);
});

// R7: unavailable account, missing lot proof, stale lots on sold/short positions, missing closedLotsYtd, live-mark lot P&L
test("R7: missing account/lot/closed-lot proof marks status unavailable or unproven and recomputes lot P&L on newer live reading", () => {
  const unavailable = reconcileBookState(baseBookInputs({
    account: { status: "unavailable", src: "unavailable", asOf: null, base: "EUR", navBase: null },
    positions: [],
    lots: [],
    closedLotsYtd: null,
    cashByCurrency: [],
  }));
  expect(unavailable.account.status).toBe("unavailable");
  expect(unavailable.account.navBase).toBeNull();
  expect(unavailable.tax.status).toBe("unproven");
  expect(unavailable.tax.ytdTaxableRealizedBase).toBeNull();

  // Stale positive lots on a fully sold position (qty: 0) MUST mark unproven and NEVER leak into tax totals!
  const soldWithStaleLots = reconcileBookState(baseBookInputs({
    positions: [
      { symbol: "FICX", assetCategory: "STK", currency: "USD", qty: 0, markPrice: 100, valueBase: 0, fxToBase: 0.9 },
      { symbol: "FICETF", assetCategory: "ETF", currency: "EUR", qty: 500, markPrice: 100, valueBase: 50_000, fxToBase: 1 },
    ],
    closedLotsYtd: null,
  }));
  expect(soldWithStaleLots.positions.find(p => p.symbol === "FICX")!.reconciliation).toBe("unproven");
  expect(soldWithStaleLots.tax.status).toBe("unproven");
  expect(soldWithStaleLots.tax.unrlO1yPctNav).toBeNull();

  // Missing lot openDate/costBasis marks unproven.
  const missingLotProof = reconcileBookState(baseBookInputs({
    lots: [
      { symbol: "FICX", qty: 100, openDate: null, costBasisBase: null, unrealizedPnlBase: null, proven: false },
      { symbol: "FICETF", qty: 500, openDate: "2028-01-15", costBasisBase: 45_000, unrealizedPnlBase: 5_000 },
    ],
  }));
  expect(missingLotProof.positions.find(p => p.symbol === "FICX")!.reconciliation).toBe("unproven");
  expect(missingLotProof.tax.status).toBe("unproven");

  // Newer live reading recomputes lot unrealized P&L against live position mark!
  const liveBook = reconcileBookState(baseBookInputs({
    account: { src: "reading", asOf: "2028-06-15T14:50:00Z", stmtAsOf: "2028-06-14", base: "EUR", navBase: 105_000 },
    positions: [
      { symbol: "FICX", assetCategory: "STK", currency: "USD", qty: 100, markPrice: 120, valueBase: 10_800, fxToBase: 0.9 },
      { symbol: "FICETF", assetCategory: "ETF", currency: "EUR", qty: 500, markPrice: 100, valueBase: 50_000, fxToBase: 1 },
    ],
  }));
  expect(liveBook.tax.lotPnlBasis).toBe("live-mark");
  // Live value 10,800 - cost basis 7,000 = 3,800 (NOT stale statement 2,000!)
  expect(liveBook.positions.find(p => p.symbol === "FICX")!.lots[0]!.unrealizedPnlBase).toBe(3_800);
});

// R3, R10, R11: paired buildId/sourceDigest, strict read validation, option-only readBookDetail, truthful stress labels
test("R3/R10/R11: paired buildId, strict schema validation, option-only detail, and truthful equity vs tech shock", () => withTemp((root) => {
  const withoutTech = reconcileBookState(baseBookInputs());
  expect(withoutTech.survival.stress.some(s => s.label === "equities -20%")).toBe(true);
  expect(withoutTech.survival.stress.some(s => s.label === "tech -20%")).toBe(false);

  const withTech = reconcileBookState(baseBookInputs({
    techSymbols: ["FICX"],
    options: [{ symbol: "FICOPT", contract: "FICOPT 20280721 P50", putCall: "P", strike: 50, expiry: "2028-07-21", qty: -1, currency: "USD", fxToBase: 0.9, valueBase: -200, underlyingPrice: 55, underlyingAsOf: "2028-06-15T14:50:00Z" }],
  }));
  // FICX is 9% weight -> tech -20% = -1.8% (NOT -11.8% across FICETF too!)
  expect(withTech.survival.stress.find(s => s.label === "tech -20%")!.impactPctNav).toBe(-1.8);

  const savedBook = buildBookState(root, baseBookInputs({
    techSymbols: ["FICX"],
    options: [{ symbol: "FICOPT", contract: "FICOPT 20280721 P50", putCall: "P", strike: 50, expiry: "2028-07-21", qty: -1, currency: "USD", fxToBase: 0.9, valueBase: -200, underlyingPrice: 55, underlyingAsOf: "2028-06-15T14:50:00Z" }],
  }));
  const proj = buildProjection(baseProjInputs(savedBook));
  const writtenBytes = writeProjection(root, proj);
  expect(writtenBytes).toBeLessThanOrEqual(PROJECTION_MAX_BYTES);
  expect(Buffer.byteLength(readFileSync(join(root, "projection.json"), "utf8"), "utf8")).toBe(writtenBytes);

  const readP = readProjection(root, Date.parse(BASE_NOW));
  const readB = readBookState(root);
  expect(readP.ok && readB.ok && isProjectionPaired(readP.data, readB.data)).toBe(true);

  // R10: readBookDetail succeeds for option-only underlying FICOPT!
  const optDetail = readBookDetail(root, "FICOPT");
  expect(optDetail.ok).toBe(true);
  if (optDetail.ok) {
    expect(optDetail.position).toBeNull();
    expect(optDetail.options).toHaveLength(1);
  }

  // R3: Partial/malformed shapes are rejected by readBookState & readProjection.
  writeFileSync(join(root, BOOK_STATE_FILE), JSON.stringify({ version: 1, positions: [] }) + "\n");
  expect(readBookState(root).ok).toBe(false);
  writeFileSync(join(root, "projection.json"), JSON.stringify({ meta: { v: 2 } }) + "\n");
  expect(readProjection(root).ok).toBe(false);
}));

// R9: NY date (not UTC prefix), missing watcher timestamps mark stale, expired alarms excluded, outside rows left to whats_new
test("R9: NY session dates, missing watcher timestamps, expired alarm exclusion, and no outside rows in the projection", () => {
  // Overnight UTC instant 2028-06-15T01:30:00Z is still 2028-06-14 in New York!
  expect(nySessionDateOf("2028-06-15T01:30:00Z")).toBe("2028-06-14");

  const book = reconcileBookState(baseBookInputs());
  const proj = buildProjection(baseProjInputs(book));
  // Expired alarm (lvl-expired until 2028-06-01) MUST NOT appear in projection.alarms!
  expect(proj.alarms.map(a => a.cond)).toEqual(["below 90 (touch)"]);
  // Outside-calendar rows are not projected (whats_new.outsideDates carries them whole), and their 14-day window
  // no longer sets the projection's expiry.
  expect("outside" in proj).toBe(false);
  expect(proj.meta.sources.outside).toBeUndefined();
  expect(proj.meta.validUntilReason).not.toMatch(/^outside:/);

  // Missing required watcher timestamps (oldCoinAsOf, wealth, weekday earnings) MUST surface in meta.stale!
  const missingStamps = buildProjection(baseProjInputs(reconcileBookState(baseBookInputs({ wealthHigh: null })), {
    earnings: { nextBySymbol: {} },
    watchers: { standingPlans: [{ id: "fic-weekly" }], btcBandStatus: "error", btcBandSummary: "Failed", oldCoinSummary: "0 moves" },
  }));
  expect(missingStamps.meta.stale.some(s => /old-coin/i.test(s))).toBe(true);
  expect(missingStamps.meta.stale.some(s => /earnings/i.test(s))).toBe(true);
  expect(missingStamps.meta.stale.some(s => /wealth/i.test(s))).toBe(true);
  expect(missingStamps.meta.stale.some(s => /standing-plans/i.test(s))).toBe(true);
  expect(missingStamps.meta.stale.some(s => /btc-band error/i.test(s))).toBe(true);
  expect(missingStamps.plans.find(p => p.id === "btc-band")?.status).toBe("error");

  // Results entries keep their flag: an old results refresh is stale only while a results entry is in the Book.
  const oldResults = { asOf: "2028-06-15T12:00:00Z", resultsDatesAsOf: "2028-06-12T12:00:00Z", nextBySymbol: { FICX: "2028-07-20", FICPEER: "2028-06-22" } };
  const withResults = buildProjection(baseProjInputs(book, { earnings: oldResults }));
  expect(withResults.meta.stale.some(s => /outside results refresh stale/.test(s))).toBe(true);
  const dvNoResults = sampleDeskView();
  dvNoResults.outside = dvNoResults.outside?.filter(o => o.kind !== "results");
  const withoutResults = buildProjection(baseProjInputs(book, { earnings: oldResults, deskView: { ok: true, data: dvNoResults, generation: "invented-generation" } }));
  expect(withoutResults.meta.stale.some(s => /outside results refresh stale/.test(s))).toBe(false);

  // US/EU DST mismatch week (2028-03-20: US already EDT UTC-4, Berlin still CET UTC+1 -> 23:00 Berlin = 22:00Z).
  const dstNow = "2028-03-20T21:50:00.000Z"; // 22:50 CET in Berlin (10 min before 23:00 window close!)
  const dstProj = buildProjection(baseProjInputs(book, {
    now: dstNow,
    alarmRuntime: { pollAsOf: "2028-03-20T21:48:00.000Z", levels: {} },
    watchers: { standingPlansAsOf: dstNow, standingPlans: [], oldCoinAsOf: dstNow, oldCoinSummary: "0 moves" },
  }));
  expect(dstProj.meta.validUntil).toBe(new Date(wallClockToUtcMs("2028-03-20", 1380, "Europe/Berlin")).toISOString());
  expect(dstProj.meta.validUntilReason).toBe("alarms:desk-close");
  expect(isProjectionFresh(dstProj, Date.parse(dstProj.meta.validUntil) - 1)).toBe(true);
  expect(isProjectionFresh(dstProj, Date.parse(dstProj.meta.validUntil))).toBe(false);
});

// 60-position & 220-position overflow cascade + exact on-disk <= 10,240 B ceiling (including trailing \n) + protected floor error
test("overflow cascade compacts 60 and 220 positions under 10,240 on-disk bytes and throws when protected floor exceeds ceiling", () => withTemp((root) => {
  const makePositions = (n: number) => Array.from({ length: n }, (_, i) => ({
    symbol: `FIC${String(i).padStart(3, "0")}`, assetCategory: "STK" as const, currency: "USD",
    qty: 10, markPrice: 100, valueBase: 1_000, fxToBase: 1,
  }));
  const makeLots = (n: number) => Array.from({ length: n }, (_, i) => ({
    symbol: `FIC${String(i).padStart(3, "0")}`, qty: 10, openDate: "2027-01-10", costBasisBase: 800, unrealizedPnlBase: 200,
  }));

  const dv60 = sampleDeskView();
  dv60.holdings = Array.from({ length: 60 }, (_, i) => ({
    symbol: `FIC${String(i).padStart(3, "0")}`,
    stance: "hold" as const,
    test: `Revenue growth above 15% and operating margin expansion for holding ${i}`,
    testDate: "2028-08-01",
  }));
  const book60 = reconcileBookState(baseBookInputs({
    account: { src: "statement", asOf: "2028-06-14", stmtAsOf: "2028-06-14", base: "EUR", navBase: 60_000 },
    positions: makePositions(60),
    lots: makeLots(60),
  }));
  const p60 = buildProjection(baseProjInputs(book60, { deskView: { ok: true, data: dv60, generation: "invented-generation" } }));
  const bytes60 = writeProjection(root, p60);
  expect(bytes60).toBeLessThanOrEqual(PROJECTION_MAX_BYTES);
  expect(p60.meta.omitted.holdingDetail).toBe(60);
  expect(p60.positions).toHaveLength(60); // all 60 kept as compact lines!
  expect(p60.result).toBe(RESULT_PLACEHOLDER);

  const book220 = reconcileBookState(baseBookInputs({
    account: { src: "statement", asOf: "2028-06-14", stmtAsOf: "2028-06-14", base: "EUR", navBase: 220_000 },
    positions: makePositions(220),
    lots: makeLots(220),
  }));
  const p220 = buildProjection(baseProjInputs(book220));
  const bytes220 = writeProjection(root, p220);
  expect(bytes220).toBeLessThanOrEqual(PROJECTION_MAX_BYTES);
  expect(p220.meta.overflow).toBe(true);
  expect(p220.meta.omitted.positions).toBeGreaterThan(0);

  // Protected floor (too many active alarms) MUST throw ProjectionFloorOverflowError rather than clipping alarms!
  const hugeAg = sampleAgreements();
  hugeAg.levels = Array.from({ length: 120 }, (_, i) => ({
    id: `lvl-${i}`, tag: "owner" as const, kind: "alert" as const, symbol: `FIC${i}`, op: "below" as const,
    level: 100 + i, basis: "touch" as const, note: `Long protected alarm ${i}`, until: "2028-12-31",
  }));
  expect(() => buildProjection(baseProjInputs(book60, { agreements: hugeAg }))).toThrow(ProjectionFloorOverflowError);

  // DeskView round-trip + leap year check + consistent-source retry helper
  writeDeskView(root, sampleDeskView());
  expect(readDeskView(root).ok).toBe(true);
  expect(addOneCalendarYear("2028-02-29")).toBe("2029-03-01");
  const probe = join(root, "probe.txt");
  writeFileSync(probe, "v1\n");
  let attempt = 0;
  const consistent = readWithConsistentSources(() => [probe], () => {
    if (++attempt === 1) writeFileSync(probe, "v2\n");
    return readFileSync(probe, "utf8").trim();
  });
  expect(consistent.value).toBe("v2");
}));

// A busy news day: recent rows alone push the file over the ceiling. The oldest are left out, counted, and nothing overflows.
test("recent rows over the ceiling drop oldest first, keep positions and never set overflow", () => withTemp((root) => {
  const nowMs = Date.parse(BASE_NOW);
  const notes = Array.from({ length: 80 }, (_, i) => ({
    at: new Date(nowMs - (i + 1) * 60_000).toISOString(), symbol: "FICX", form: "8-K",
    summary: `Filing ${String(i).padStart(2, "0")}: the company restated guidance and the desk re-read the filing in full today`,
  }));
  const book = reconcileBookState(baseBookInputs());
  const full = buildProjection(baseProjInputs(book, { recentFilings: [] }));
  const proj = buildProjection(baseProjInputs(book, { recentFilings: notes }));

  expect(writeProjection(root, proj)).toBeLessThanOrEqual(PROJECTION_MAX_BYTES);
  expect(proj.meta.overflow).toBe(false);
  expect(proj.meta.warnings).not.toContain("projection-overflow");
  expect(proj.meta.omitted.positions).toBeUndefined();
  expect(proj.positions).toHaveLength(full.positions.length);
  const dropped = proj.meta.omitted.recent ?? 0;
  expect(dropped).toBeGreaterThan(0);
  expect(proj.recent.length + dropped).toBe(notes.length);
  // Newest first, and the kept rows are exactly the newest ones.
  expect(proj.recent.map(r => r.at)).toEqual(notes.slice(0, proj.recent.length).map(n => n.at));
  const back = readProjection(root);
  expect(back.ok).toBe(true);
}));

// Business tests survive compaction; source stamps and recent rows go first, then tests from the smallest holdings up.
test("compact lines keep each holding's business test and leave tests out last, smallest holdings first", () => withTemp((root) => {
  const sym = (i: number) => `FIC${String(i).padStart(3, "0")}`;
  const makeBook = (n: number) => reconcileBookState(baseBookInputs({
    account: { src: "statement", asOf: "2028-06-14", stmtAsOf: "2028-06-14", base: "EUR", navBase: 400_000 },
    // Falling values so the sort order (largest first) matches the index.
    positions: Array.from({ length: n }, (_, i) => ({
      symbol: sym(i), assetCategory: "STK" as const, currency: "USD", qty: 10, markPrice: 1_000 - i * 10, valueBase: 10_000 - i * 100, fxToBase: 1,
    })),
    lots: Array.from({ length: n }, (_, i) => ({ symbol: sym(i), qty: 10, openDate: "2027-01-10", costBasisBase: 8_000, unrealizedPnlBase: 2_000 - i * 100 })),
  }));
  const deskViewWith = (n: number, test: (i: number) => string) => {
    const dv = sampleDeskView();
    dv.holdings = Array.from({ length: n }, (_, i) => ({ symbol: sym(i), stance: "hold" as const, test: test(i), testDate: "2028-08-01" }));
    return { ok: true as const, data: dv, generation: "invented-generation" };
  };

  // Short tests: compaction alone fits, and every line carries its test.
  // 50 holdings: too many for full detail, few enough to keep every short test.
  const small = buildProjection(baseProjInputs(makeBook(50), { deskView: deskViewWith(50, i => `Cloud revenue up 20% for ${sym(i)}`) }));
  expect(writeProjection(root, small)).toBeLessThanOrEqual(PROJECTION_MAX_BYTES);
  expect(small.meta.omitted.holdingDetail).toBe(50);
  expect(small.positions).toHaveLength(50);
  small.positions.forEach((line, i) => expect(line).toEndWith(`| test: Cloud revenue up 20% for ${sym(i)}`));
  expect(small.meta.omitted.tests).toBeUndefined();

  // Long tests and a busy news day: source stamps, then every recent row, then tests from the bottom up.
  const nowMs = Date.parse(BASE_NOW);
  const filings = Array.from({ length: 20 }, (_, i) => ({
    at: new Date(nowMs - (i + 1) * 60_000).toISOString(), symbol: "FICX", form: "8-K", summary: `Filing ${i}: guidance restated`,
  }));
  const longTest = (i: number) => `${sym(i)} must keep revenue growth above 15% a year, hold operating margin above 20% and show free cash flow covering buybacks, with no new share issue before the next results`;
  const tight = buildProjection(baseProjInputs(makeBook(40), { deskView: deskViewWith(40, longTest), recentFilings: filings }));
  expect(writeProjection(root, tight)).toBeLessThanOrEqual(PROJECTION_MAX_BYTES);
  expect(tight.meta.overflow).toBe(false);
  expect(tight.positions).toHaveLength(40);
  expect(tight.meta.sources).toEqual({});
  expect(tight.meta.omitted.sources).toBeGreaterThan(0);
  expect(tight.recent).toHaveLength(0);
  expect(tight.meta.omitted.recent).toBe(filings.length);
  const kept = tight.positions.map(line => typeof line === "string" && line.includes("| test: "));
  const droppedTests = tight.meta.omitted.tests ?? 0;
  expect(droppedTests).toBeGreaterThan(0);
  expect(droppedTests).toBeLessThan(40);
  // The largest holdings keep theirs; the cut is one clean boundary.
  expect(kept).toEqual(Array.from({ length: 40 }, (_, i) => i < 40 - droppedTests));
  expect(tight.positions[0]).toEndWith(`| test: ${longTest(0)}`);
  expect(readProjection(root).ok).toBe(true);
}));

// v3 R3: near-valid serialized shapes missing required nested fields or carrying non-finite/bad timestamps MUST fail validation.
test("R3 v3: readBookState and readProjection reject near-valid records missing nested fields or invalid rows", () => withTemp((root) => {
  const savedBook = buildBookState(root, baseBookInputs());
  const proj = buildProjection(baseProjInputs(savedBook));
  writeProjection(root, proj);
  expect(readBookState(root).ok).toBe(true);
  expect(readProjection(root, Date.parse(BASE_NOW)).ok).toBe(true);

  // Removing account.cashByCurrency from an otherwise valid book-state MUST be rejected!
  const missingCash = structuredClone(savedBook) as Record<string, unknown>;
  delete (missingCash.account as Record<string, unknown>).cashByCurrency;
  writeFileSync(join(root, BOOK_STATE_FILE), JSON.stringify(missingCash) + "\n");
  expect(readBookState(root).ok).toBe(false);

  // Removing required nested top-level arrays (options / bets / signs / policy) from projection.json MUST be rejected!
  for (const field of ["options", "bets", "signs", "policy"] as const) {
    const broken = structuredClone(proj) as Record<string, unknown>;
    delete broken[field];
    writeFileSync(join(root, "projection.json"), JSON.stringify(broken) + "\n");
    expect(readProjection(root, Date.parse(BASE_NOW)).ok).toBe(false);
  }

  // Bad validUntil timestamp in projection.json MUST be rejected!
  const badStamp = structuredClone(proj) as Record<string, unknown>;
  (badStamp.meta as Record<string, unknown>).validUntil = "not-a-timestamp";
  writeFileSync(join(root, "projection.json"), JSON.stringify(badStamp) + "\n");
  expect(readProjection(root, Date.parse(BASE_NOW)).ok).toBe(false);
}));

// v3 R4: option fills update options[] and debit qty * price * multiplier (never stock shares or qty * price), and busts reverse option fills.
test("R4 v3: uncovered option fill updates options and debits qty*price*multiplier without altering stock shares, and option bust reverses", () => {
  const withOpt = reconcileBookState(baseBookInputs({
    fills: [
      {
        execId: "OPT-BUY-1",
        symbol: "FICX",
        contract: "FICX 20280721 C110",
        secType: "OPT",
        putCall: "C",
        strike: 110,
        expiry: "2028-07-21",
        multiplier: 100,
        side: "BUY",
        qty: 1,
        price: 2,
        currency: "USD",
        fxToBase: 0.9,
        executedAt: "2028-06-15T14:00:00Z",
      },
    ],
  }));
  // Stock FICX stays 100 shares (NOT 101!)
  expect(withOpt.positions.find(p => p.symbol === "FICX")!.qty).toBe(100);
  // Option contract added with qty +1 and multiplier 100
  const callOpt = withOpt.options.find(o => o.contract === "FICX 20280721 C110");
  expect(callOpt?.qty).toBe(1);
  expect(callOpt?.multiplier).toBe(100);
  // USD cash debited by 1 * 2 * 100 = $200 (10,000 -> 9,800, NOT 9,998!)
  expect(withOpt.account.cashByCurrency.find(c => c.currency === "USD")!.endingCash).toBe(9_800);

  // Bust of that option fill reverses both option contract and $200 cash
  const bustedOpt = reconcileBookState(baseBookInputs({
    fills: [
      {
        execId: "OPT-BUY-1",
        symbol: "FICX",
        contract: "FICX 20280721 C110",
        secType: "OPT",
        putCall: "C",
        strike: 110,
        expiry: "2028-07-21",
        multiplier: 100,
        side: "BUY",
        qty: 1,
        price: 2,
        currency: "USD",
        fxToBase: 0.9,
        executedAt: "2028-06-15T14:00:00Z",
      },
      {
        execId: "OPT-BUY-1-BUST",
        symbol: "FICX",
        contract: "FICX 20280721 C110",
        secType: "OPT",
        putCall: "C",
        strike: 110,
        expiry: "2028-07-21",
        multiplier: 100,
        side: "SELL",
        qty: 1,
        price: 2,
        currency: "USD",
        fxToBase: 0.9,
        executedAt: "2028-06-15T14:05:00Z",
        action: "bust",
        cancelsExecId: "OPT-BUY-1",
      },
    ],
  }));
  expect(bustedOpt.options.find(o => o.contract === "FICX 20280721 C110")).toBeUndefined();
  expect(bustedOpt.account.cashByCurrency.find(c => c.currency === "USD")!.endingCash).toBe(10_000);
});

// v3 R5: unrelated same-day discretionary fill is NOT suppressed; linked assignment fill arriving AFTER assignment deduplicates; duplicate assignment representations apply once; unmarked put assignment stays valuationStatus unavailable & unproven.
test("R5 v3: assignment dedupe preserves unrelated discretionary trades, handles post-assignment fill order, deduplicates EAE+codeA, and keeps unmarked put assignment unproven", () => {
  const book = reconcileBookState(baseBookInputs({
    options: [
      { symbol: "FICNEW", contract: "FICNEW 20280618 P40", putCall: "P", strike: 40, expiry: "2028-06-18", qty: -2, multiplier: 100, currency: "USD", fxToBase: 0.9, valueBase: -400 },
      { symbol: "FICUNM", contract: "FICUNM 20280618 P50", putCall: "P", strike: 50, expiry: "2028-06-18", qty: -1, multiplier: 100, currency: "USD", fxToBase: 0.9, valueBase: -200 },
    ],
    fills: [
      // Unrelated discretionary same-day BUY 100 FICNEW at 13:00 (NOT tagged assignmentLeg, NOT linkedExecId): MUST stay!
      { execId: "DISC-BUY-1", symbol: "FICNEW", side: "BUY", qty: 100, price: 41, currency: "USD", fxToBase: 0.9, executedAt: "2028-06-15T13:00:00Z" },
      // Linked assignment share fill arriving AFTER the assignment event at 14:35 -> 14:40: MUST deduplicate cleanly!
      { execId: "ASGN-LATE-1", symbol: "FICNEW", side: "BUY", qty: 100, price: 40, currency: "USD", fxToBase: 0.9, executedAt: "2028-06-15T14:40:00Z", assignmentLeg: true },
    ],
    assignments: [
      // Duplicate EAE + code-A representations for the same 1-contract assignment on FICNEW: MUST apply only once!
      { id: "eae-1", date: "2028-06-15", effectiveAt: "2028-06-15T14:35:00Z", underlying: "FICNEW", contract: "FICNEW 20280618 P40", putCall: "P", contracts: 1, sharesDelta: 100, strike: 40, currency: "USD", fxToBase: 0.9, cashDeltaNative: -4000, markPrice: 41 },
      { id: "trade-a-1", date: "2028-06-15", effectiveAt: "2028-06-15T14:35:00Z", underlying: "FICNEW", contract: "FICNEW 20280618 P40", putCall: "P", contracts: 1, sharesDelta: 100, strike: 40, currency: "USD", fxToBase: 0.9, cashDeltaNative: -4000, linkedExecId: "ASGN-LATE-1" },
      // Put assignment on unheld FICUNM with NO markPrice: MUST NOT certify strike as market value!
      { id: "unmarked-put", date: "2028-06-15", effectiveAt: "2028-06-15T14:45:00Z", underlying: "FICUNM", contract: "FICUNM 20280618 P50", putCall: "P", contracts: 1, sharesDelta: 100, strike: 50, currency: "USD", fxToBase: 0.9, cashDeltaNative: -5000 },
    ],
  }));

  // 100 discretionary + 100 assigned = 200 shares (neither suppressed to 100 nor double-counted to 300!)
  expect(book.positions.find(p => p.symbol === "FICNEW")!.qty).toBe(200);
  // 2 short contracts - 1 assigned (deduped EAE+codeA) = -1 remaining
  expect(book.options.find(o => o.contract === "FICNEW 20280618 P40")!.qty).toBe(-1);

  // Unmarked put assignment stays visible, valuationStatus unavailable, valueBase null, reconciliation unproven, NOT a stub!
  const ficunm = book.positions.find(p => p.symbol === "FICUNM")!;
  expect(ficunm.qty).toBe(100);
  expect(ficunm.valueBase).toBeNull();
  expect(ficunm.valuationStatus).toBe("unavailable");
  expect(ficunm.reconciliation).toBe("unproven");
  expect(ficunm.isStub).toBe(false);
});

// v3 R6 & R8: foreign holding with missing FX stays visible (NOT hidden as stub!) and standing plan statuses preserve bought/partly bought/not bought/unknown/paused/unavailable.
test("R6/R8 v3: nonzero unvalued foreign holding stays visible (not stubbed) and plan statuses preserve bought/partial/unknown", () => withTemp((root) => {
  const book = buildBookState(root, baseBookInputs({
    positions: [
      { symbol: "FICX", assetCategory: "STK", currency: "USD", qty: 100, markPrice: 100, valueBase: 9_000, fxToBase: 0.9 },
      { symbol: "FICJPY", assetCategory: "STK", currency: "JPY", qty: 500, markPrice: 3000, valueBase: null, fxToBase: null },
    ],
    lots: [
      { symbol: "FICX", qty: 100, openDate: "2027-01-10", holdingPeriodDate: "2027-01-10", costBasisBase: 7_000, unrealizedPnlBase: 2_000 },
      { symbol: "FICJPY", qty: 500, openDate: "2028-01-10", holdingPeriodDate: "2028-01-10", costBasisBase: null, unrealizedPnlBase: null, proven: false },
    ],
  }));
  expect(readBookState(root).ok).toBe(true);
  const jpyPos = book.positions.find(p => p.symbol === "FICJPY")!;
  expect(jpyPos.isStub).toBe(false);
  expect(jpyPos.valuationStatus).toBe("unavailable");
  expect(jpyPos.valueBase).toBeNull();
  expect(jpyPos.weightPct).toBeNull();
  expect(jpyPos.reconciliation).toBe("unproven");
  expect(book.warnings.some(w => /FICJPY.*unavailable/i.test(w))).toBe(true);

  const proj = buildProjection(baseProjInputs(book, {
    watchers: {
      standingPlansAsOf: "2028-06-15T08:00:00Z",
      standingPlans: [
        { id: "plan-a", scheduled: "2028-06-15", bought: true, status: "bought" },
        { id: "plan-b", scheduled: "2028-06-15", bought: false, status: "partly bought" },
        { id: "plan-c", scheduled: "2028-06-15", status: "unknown" },
      ],
      oldCoinAsOf: "2028-06-15T14:50:00Z",
      oldCoinSummary: "0 moves",
    },
  }));
  writeProjection(root, proj);
  expect(readProjection(root, Date.parse(BASE_NOW)).ok).toBe(true);
  // FICJPY is visible in projection.positions (NOT hidden in stubs!)
  expect(proj.stubs.n).toBe(0);
  const projJpy = proj.positions.find(p => typeof p !== "string" && p.sym === "FICJPY");
  expect(projJpy).toBeDefined();
  if (projJpy && typeof projJpy !== "string") {
    expect(projJpy.wt).toBeNull();
    expect(projJpy.valuationUnavailable).toBe(true);
  }
  expect(proj.plans.find(p => p.id === "plan-a")?.status).toBe("bought");
  expect(proj.plans.find(p => p.id === "plan-b")?.status).toBe("partly bought");
  expect(proj.plans.find(p => p.id === "plan-c")?.status).toBe("unknown");
}));

test("a plan pause override reaches its plan by id, or by name when the plan has no configured id; an unknown name changes nothing", () => withTemp((root) => {
  const book = buildBookState(root, baseBookInputs());
  const paused = (planId: string) => ({ planId, tag: "owner" as const, status: "paused" as const, since: "2028-06-03", words: "Pause the fictional plan", source: "chat 2028-06-03" });
  const proj = buildProjection(baseProjInputs(book, {
    agreements: { ...sampleAgreements(), standingPlanOverrides: [paused("Fic Plan Name"), paused("legacy-fic-derived"), paused("Fic Configured Name"), paused("Fic Unknown Plan")] },
    watchers: {
      standingPlansAsOf: "2028-06-15T08:00:00Z",
      standingPlans: [
        // No configured id: the derived id and the name both reach it; here the name does.
        { id: "legacy-fic-name", name: "Fic Plan Name", status: "not bought" },
        { id: "legacy-fic-derived", name: "Fic Derived Plan", status: "not bought" },
        // A configured id is the plan's only key, so an override keyed by its name does not apply.
        { id: "fic-configured", status: "not bought" },
        { id: "legacy-fic-other", name: "Fic Other Plan", status: "bought", bought: true },
      ],
    },
  }));
  expect(proj.plans.find(p => p.id === "legacy-fic-name")).toMatchObject({ status: "paused", detail: 'Paused since 2028-06-03: "Pause the fictional plan"' });
  expect(proj.plans.find(p => p.id === "legacy-fic-derived")?.status).toBe("paused");
  expect(proj.plans.find(p => p.id === "fic-configured")?.status).toBe("not bought");
  expect(proj.plans.find(p => p.id === "legacy-fic-other")?.status).toBe("bought");
}));

test("a plan pause override keyed by one plan's id never reaches another plan whose name is that id", () => withTemp((root) => {
  const book = buildBookState(root, baseBookInputs());
  const paused = { planId: "fic-shared", tag: "owner" as const, status: "paused" as const, since: "2028-06-03", words: "Pause the fictional plan", source: "chat 2028-06-03" };
  const proj = buildProjection(baseProjInputs(book, {
    agreements: { ...sampleAgreements(), standingPlanOverrides: [paused] },
    watchers: { standingPlansAsOf: "2028-06-15T08:00:00Z", standingPlans: [
      { id: "fic-shared", status: "not bought" },
      { id: "legacy-fic-named", name: "fic-shared", status: "not bought" },
    ] },
  }));
  expect(proj.plans.find(p => p.id === "fic-shared")?.status).toBe("paused");
  expect(proj.plans.find(p => p.id === "legacy-fic-named")?.status).toBe("not bought");
}));

// v4 R4: signed option value across zero reversals (long->short, short->long, reversing bust/correction).
test("R4 v4: option fills crossing zero preserve signed valuation (long->short, short->long, and reversing correction/bust)", () => {
  // Long +1 worth +200 -> SELL 2 -> qty -1 MUST have valueBase -200 (NOT +200!)
  const longToShort = reconcileBookState(baseBookInputs({
    options: [
      { symbol: "FICX", contract: "FICX 20280721 C110", putCall: "C", strike: 110, expiry: "2028-07-21", qty: 1, multiplier: 100, currency: "USD", fxToBase: 1, valueBase: 200 },
    ],
    fills: [
      { execId: "REV-SELL-2", symbol: "FICX", contract: "FICX 20280721 C110", secType: "OPT", putCall: "C", strike: 110, expiry: "2028-07-21", multiplier: 100, side: "SELL", qty: 2, price: 2, currency: "USD", fxToBase: 1, executedAt: "2028-06-15T14:00:00Z" },
    ],
  }));
  const optShort = longToShort.options.find(o => o.contract === "FICX 20280721 C110")!;
  expect(optShort.qty).toBe(-1);
  expect(optShort.valueBase).toBe(-200);
  expect(optShort.weightPct).toBe(-0.2);

  // Short -1 worth -200 -> BUY 2 -> qty +1 MUST have valueBase +200 (NOT -200!)
  const shortToLong = reconcileBookState(baseBookInputs({
    options: [
      { symbol: "FICX", contract: "FICX 20280721 P90", putCall: "P", strike: 90, expiry: "2028-07-21", qty: -1, multiplier: 100, currency: "USD", fxToBase: 1, valueBase: -200 },
    ],
    fills: [
      { execId: "REV-BUY-2", symbol: "FICX", contract: "FICX 20280721 P90", secType: "OPT", putCall: "P", strike: 90, expiry: "2028-07-21", multiplier: 100, side: "BUY", qty: 2, price: 2, currency: "USD", fxToBase: 1, executedAt: "2028-06-15T14:00:00Z" },
    ],
  }));
  const optLong = shortToLong.options.find(o => o.contract === "FICX 20280721 P90")!;
  expect(optLong.qty).toBe(1);
  expect(optLong.valueBase).toBe(200);
  expect(optLong.weightPct).toBe(0.2);

  // Bust of a snapshot-covered SELL 2 (which had reversed +1 -> -1): reversing +2 contracts returns -1 -> +1 with valueBase +200!
  const bustedRev = reconcileBookState(baseBookInputs({
    account: { src: "reading", asOf: "2028-06-15T14:30:00Z", stmtAsOf: "2028-06-14", base: "EUR", navBase: 100_000 },
    options: [
      { symbol: "FICX", contract: "FICX 20280721 C110", putCall: "C", strike: 110, expiry: "2028-07-21", qty: -1, multiplier: 100, currency: "USD", fxToBase: 1, valueBase: -200 },
    ],
    fills: [
      { execId: "COV-SELL-2", symbol: "FICX", contract: "FICX 20280721 C110", secType: "OPT", putCall: "C", strike: 110, expiry: "2028-07-21", multiplier: 100, side: "SELL", qty: 2, price: 2, currency: "USD", fxToBase: 1, executedAt: "2028-06-15T14:00:00Z" },
      { execId: "COV-SELL-2-BUST", symbol: "FICX", contract: "FICX 20280721 C110", secType: "OPT", putCall: "C", strike: 110, expiry: "2028-07-21", multiplier: 100, side: "BUY", qty: 2, price: 2, currency: "USD", fxToBase: 1, executedAt: "2028-06-15T14:40:00Z", action: "bust", cancelsExecId: "COV-SELL-2" },
    ],
  }));
  const restoredLong = bustedRev.options.find(o => o.contract === "FICX 20280721 C110")!;
  expect(restoredLong.qty).toBe(1);
  expect(restoredLong.valueBase).toBe(200);
});

// v4 R5: two equal-sized distinct assignments on the same day NEVER merge; duplicate EAE+OPT+STK of each pair 1-to-1 in BOTH arrival orders; ambiguous unlinked pair marked unproven!
test("R5 v4: two equal-sized same-day assignments stay distinct (-3 -> -1, +200 sh, -$10,000) across both arrival orders and flag ambiguous unlinked pairs", () => {
  const mkPair = (reverseOrder: boolean) => {
    const asgns: BookStateInputs["assignments"] = [
      { id: "EAE-1", sourceKind: "eae", date: "2028-06-15", effectiveAt: "2028-06-15T14:30:00Z", underlying: "FICPUT", contract: "FICPUT 20280618 P50", putCall: "P", contracts: 1, sharesDelta: 100, strike: 50, currency: "USD", fxToBase: 1, cashDeltaNative: -5000, markPrice: 48 },
      { id: "EAE-2", sourceKind: "eae", date: "2028-06-15", effectiveAt: "2028-06-15T14:31:00Z", underlying: "FICPUT", contract: "FICPUT 20280618 P50", putCall: "P", contracts: 1, sharesDelta: 100, strike: 50, currency: "USD", fxToBase: 1, cashDeltaNative: -5000, markPrice: 48 },
      { id: "OPT-A-1", sourceKind: "opt-code-a", date: "2028-06-15", effectiveAt: "2028-06-15T14:30:00Z", underlying: "FICPUT", contract: "FICPUT 20280618 P50", putCall: "P", contracts: 1, sharesDelta: 100, strike: 50, currency: "USD", fxToBase: 1, cashDeltaNative: -5000, markPrice: 48 },
      { id: "OPT-A-2", sourceKind: "opt-code-a", date: "2028-06-15", effectiveAt: "2028-06-15T14:31:00Z", underlying: "FICPUT", contract: "FICPUT 20280618 P50", putCall: "P", contracts: 1, sharesDelta: 100, strike: 50, currency: "USD", fxToBase: 1, cashDeltaNative: -5000, markPrice: 48 },
      { id: "STK-A-1", sourceKind: "stk-code-a", date: "2028-06-15", effectiveAt: "2028-06-15T14:30:00Z", underlying: "FICPUT", contract: "", sharesDelta: 100, strike: 50, currency: "USD", fxToBase: 1, cashDeltaNative: -5000, linkedExecId: "EX-STK-1" },
      { id: "STK-A-2", sourceKind: "stk-code-a", date: "2028-06-15", effectiveAt: "2028-06-15T14:31:00Z", underlying: "FICPUT", contract: "", sharesDelta: 100, strike: 50, currency: "USD", fxToBase: 1, cashDeltaNative: -5000, linkedExecId: "EX-STK-2" },
    ];
    return reconcileBookState(baseBookInputs({
      cashByCurrency: [
        { currency: "EUR", endingCash: 5_000, settledCash: 5_000, fxToBase: 1, fxDate: "2028-06-14" },
        { currency: "USD", endingCash: 20_000, settledCash: 20_000, fxToBase: 1, fxDate: "2028-06-14" },
      ],
      options: [
        { symbol: "FICPUT", contract: "FICPUT 20280618 P50", putCall: "P", strike: 50, expiry: "2028-06-18", qty: -3, multiplier: 100, currency: "USD", fxToBase: 1, valueBase: -900 },
      ],
      fills: [
        { execId: "EX-STK-1", symbol: "FICPUT", side: "BUY", qty: 100, price: 50, currency: "USD", fxToBase: 1, executedAt: "2028-06-15T14:30:00Z", assignmentLeg: true },
        { execId: "EX-STK-2", symbol: "FICPUT", side: "BUY", qty: 100, price: 50, currency: "USD", fxToBase: 1, executedAt: "2028-06-15T14:31:00Z", assignmentLeg: true },
      ],
      assignments: reverseOrder ? [...asgns].reverse() : asgns,
    }));
  };

  for (const rev of [false, true]) {
    const b = mkPair(rev);
    expect(b.options.find(o => o.contract === "FICPUT 20280618 P50")?.qty).toBe(-1);
    expect(b.positions.find(p => p.symbol === "FICPUT")?.qty).toBe(200);
    expect(b.account.cashByCurrency.find(c => c.currency === "USD")?.endingCash).toBe(10_000); // 20,000 - 10,000
  }

  // Ambiguous unlinked multi-assignment group (2 EAE rows, only 1 linked STK row) -> marked unproven!
  const amb = reconcileBookState(baseBookInputs({
    options: [
      { symbol: "FICPUT", contract: "FICPUT 20280618 P50", putCall: "P", strike: 50, expiry: "2028-06-18", qty: -3, multiplier: 100, currency: "USD", fxToBase: 1, valueBase: -900 },
    ],
    assignments: [
      { id: "EAE-A", sourceKind: "eae", date: "2028-06-15", underlying: "FICPUT", contract: "FICPUT 20280618 P50", putCall: "P", contracts: 1, sharesDelta: 100, strike: 50, currency: "USD", fxToBase: 1, cashDeltaNative: -5000, markPrice: 48 },
      { id: "EAE-B", sourceKind: "eae", date: "2028-06-15", underlying: "FICPUT", contract: "FICPUT 20280618 P50", putCall: "P", contracts: 1, sharesDelta: 100, strike: 50, currency: "USD", fxToBase: 1, cashDeltaNative: -5000, markPrice: 48 },
      { id: "STK-ONLY-ONE", sourceKind: "stk-code-a", date: "2028-06-15", underlying: "FICPUT", contract: "", sharesDelta: 100, strike: 50, currency: "USD", fxToBase: 1, cashDeltaNative: -5000, linkedExecId: "EX-ONE" },
    ],
  }));
  expect(amb.positions.find(p => p.symbol === "FICPUT")?.reconciliation).toBe("unproven");
});

// v5 R5: two equal put assignments, one timed and one untimed, with share legs on either side of a 12:00 reading.
// Pairing by arrival order let the untimed row borrow 11:00 or 14:01, so one order replayed both assignments and
// the other only one. No unique pairing exists, so the group stays unproven and no row borrows another leg's time.
test("R5 v5: ambiguous equal-term assignments give one result in every arrival order, stay unproven and borrow no time", () => {
  const E1 = { id: "EAE-T", sourceKind: "eae" as const, date: "2028-06-15", effectiveAt: "2028-06-15T14:00:00Z", underlying: "FICPUT", contract: "FICPUT 20280618 P50", putCall: "P" as const, contracts: 1, sharesDelta: 100, strike: 50, currency: "USD", fxToBase: 1, cashDeltaNative: -5000, markPrice: 48 };
  const E2 = { id: "EAE-U", sourceKind: "eae" as const, date: "2028-06-15", underlying: "FICPUT", contract: "FICPUT 20280618 P50", putCall: "P" as const, contracts: 1, sharesDelta: 100, strike: 50, currency: "USD", fxToBase: 1, cashDeltaNative: -5000, markPrice: 48 };
  const S1 = { id: "STK-11", sourceKind: "stk-code-a" as const, date: "2028-06-15", effectiveAt: "2028-06-15T11:00:00Z", underlying: "FICPUT", contract: "", sharesDelta: 100, strike: 50, currency: "USD", fxToBase: 1, cashDeltaNative: -5000, linkedExecId: "EX-11" };
  const S2 = { id: "STK-1401", sourceKind: "stk-code-a" as const, date: "2028-06-15", effectiveAt: "2028-06-15T14:01:00Z", underlying: "FICPUT", contract: "", sharesDelta: 100, strike: 50, currency: "USD", fxToBase: 1, cashDeltaNative: -5000, linkedExecId: "EX-1401" };
  const run = (assignments: BookStateInputs["assignments"]) => reconcileBookState(baseBookInputs({
    account: { src: "reading", asOf: "2028-06-15T12:00:00Z", stmtAsOf: "2028-06-14", base: "EUR", navBase: 100_000, excessLiquidityBase: 40_000 },
    cashByCurrency: [
      { currency: "EUR", endingCash: 5_000, settledCash: 5_000, fxToBase: 1, fxDate: "2028-06-14" },
      { currency: "USD", endingCash: 20_000, settledCash: 20_000, fxToBase: 1, fxDate: "2028-06-14" },
    ],
    options: [
      { symbol: "FICPUT", contract: "FICPUT 20280618 P50", putCall: "P", strike: 50, expiry: "2028-06-18", qty: -3, multiplier: 100, currency: "USD", fxToBase: 1, valueBase: -900 },
    ],
    fills: [
      { execId: "EX-11", symbol: "FICPUT", side: "BUY", qty: 100, price: 50, currency: "USD", fxToBase: 1, executedAt: "2028-06-15T11:00:00Z", assignmentLeg: true },
      { execId: "EX-1401", symbol: "FICPUT", side: "BUY", qty: 100, price: 50, currency: "USD", fxToBase: 1, executedAt: "2028-06-15T14:01:00Z", assignmentLeg: true },
    ],
    assignments: assignments.map(a => ({ ...a })),
  }));
  const shape = (b: ReturnType<typeof reconcileBookState>) => JSON.stringify({
    opt: b.options.find(o => o.contract === "FICPUT 20280618 P50")?.qty ?? 0,
    sh: b.positions.find(p => p.symbol === "FICPUT")?.qty ?? 0,
    usd: b.account.cashByCurrency.find(c => c.currency === "USD")?.endingCash,
    rec: b.positions.find(p => p.symbol === "FICPUT")?.reconciliation ?? "absent",
  });
  const orders = [[E1, E2, S1, S2], [E1, E2, S2, S1], [S2, S1, E2, E1], [E2, S1, E1, S2], [S1, E2, S2, E1]];
  const results = orders.map(o => shape(run(o)));
  expect(results).toEqual(orders.map(() => results[0]!));
  expect(JSON.parse(results[0]!).rec).toBe("unproven");
  // Each row keeps its own time: the timed row replays after the 12:00 reading, the untimed one at the day's
  // end; neither takes 11:00 or 14:01 from a share leg. The share fills stay held back, so nothing counts twice.
  const b = run(orders[0]!);
  const assigned = b.executions.filter(e => e.kind === "assignment").map(e => e.executedAt).sort();
  expect(assigned).toEqual(["2028-06-15T14:00:00Z", "2028-06-15T20:00:00Z"]);
  expect(b.executions.filter(e => e.execId === "EX-11" || e.execId === "EX-1401").every(e => e.deltaApplied === false)).toBe(true);
});

// v4 R6: unvalued trade-labelled foreign holding propagates uncertainty into playPot, bets, expCcyComplete, and equity stress!
test("R6 v4: missing-FX trade holding marks playPot unavailable, bet wt null, expCcyComplete false, and equity stress null", () => withTemp((root) => {
  const ag = sampleAgreements();
  ag.labels.push({ symbol: "FICJPY", tag: "owner", label: "trade", call: "Play-pot foreign trade" });
  ag.bets.push({ id: "intl", name: "International", tag: "owner", symbols: ["FICJPY"], capPct: 15 });

  const book = buildBookState(root, baseBookInputs({
    positions: [
      { symbol: "FICX", assetCategory: "STK", currency: "USD", qty: 100, markPrice: 100, valueBase: 9_000, fxToBase: 0.9 },
      { symbol: "FICJPY", assetCategory: "STK", currency: "JPY", qty: 500, markPrice: 3000, valueBase: null, fxToBase: null },
    ],
    lots: [
      { symbol: "FICX", qty: 100, openDate: "2027-01-10", holdingPeriodDate: "2027-01-10", costBasisBase: 7_000, unrealizedPnlBase: 2_000 },
      { symbol: "FICJPY", qty: 500, openDate: "2028-01-10", holdingPeriodDate: "2028-01-10", costBasisBase: null, unrealizedPnlBase: null, proven: false },
    ],
  }));
  expect(readBookState(root).ok).toBe(true);
  expect(book.account.expCcyComplete).toBe(false);
  expect(book.account.unvaluedPositions).toBe(1);
  expect(book.survival.stress.find(s => s.label === "equities -20%")).toMatchObject({ impactPctNav: null, status: "unavailable" });

  const proj = buildProjection(baseProjInputs(book, { agreements: ag }));
  writeProjection(root, proj);
  expect(readProjection(root, Date.parse(BASE_NOW)).ok).toBe(true);
  expect(proj.account.expCcyComplete).toBe(false);
  expect(proj.account.unvaluedPositions).toBe(1);
  // Play pot MUST NOT report used: 0 / room: 10 / status: "ok"!
  expect(proj.playPot.status).toBe("unavailable");
  expect(proj.playPot.used).toBeNull();
  expect(proj.playPot.room).toBeNull();
  expect(proj.playPot.reason).toContain("FICJPY");
  // Bet containing FICJPY MUST report wt: null & valuationUnavailable: true (never 0%!)
  const intlBet = proj.bets.find(b => b.id === "intl")!;
  expect(intlBet.wt).toBeNull();
  expect(intlBet.valuationUnavailable).toBe(true);
  expect(intlBet.overCap).toBeUndefined();
}));

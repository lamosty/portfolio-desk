import { useScoringConfig } from "./fixtures/scoring-settings";
import { writeScoringConfig } from "./fixtures/scoring-config";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as flex from "../src/data/flex";
import type { ClosedLot } from "../src/data/flex";
const { parseFlexTrades } = flex;
import type { Bar } from "../src/data/bars";
import * as mirror from "../src/mirror";
import type { Trade } from "../src/mirror";
const { addDays, periodMirror, toTrades, aggregateTrades, tradingDay } = mirror;

const lot = (date: string, opened: string, realizedBase: number, returnPct: number): ClosedLot => ({ date, opened, realizedBase, returnPct, symbol: "TESTCO", assetClass: "STK", side: "SELL" });
const lots = [lot("2026-09-20", "2026-09-18", 100, 10), lot("2026-09-22", "2026-08-23", -50, -10), lot("2026-09-25", "2026-09-21", 0, 0), lot("2026-08-08", "2026-07-30", 200, 20), lot("2026-06-01", "2026-05-03", -100, -10)];
const trades: Trade[] = lots.map((l) => ({ date: l.date, symbol: l.symbol, underlying: l.symbol, assetClass: l.assetClass, side: l.side, realizedBase: l.realizedBase!, realizedAvailable: true, openClose: "C", price: 100 }));
const input = { today: "2026-09-30", trades: [...trades, { ...trades[0]!, date: "2026-09-19", side: "BUY" as const, openClose: "O", realizedBase: 0 }], closedLots: lots,
  coveredFrom: "2026-05-01", firstTradeDate: "2026-05-03", coveredUntil: "2026-09-30", navBase: 10_000, navAsOf: "2026-09-30", history: () => [] as Bar[] };

test("30-day closed FIFO outcomes have literal returns, holding medians and quick-close result", () => {
  const m = periodMirror({ ...input, period: "30d" });
  expect(m.since).toBe("2026-09-01");
  expect(m.realizedPctNav).toBe(0.5);
  expect(m.reportedRealizedPctNav).toBe(0.5);
  expect(m.outcomes).toEqual({ unit: "closed trade per symbol, side and New York day", closedLots: 3, winners: 1, losers: 1, flat: 1,
    winRatePct: 33.33, avgWinningPct: 10, avgLosingPct: -10, winningReturnSamples: 1, losingReturnSamples: 1, medianHoldingDays: 4, holdingSamples: 3,
    medianWinnerHoldingDays: 2, medianLoserHoldingDays: 30, winnerHoldingSamples: 1, loserHoldingSamples: 1 });
  expect(m.quickRoundTrips).toEqual({ unit: "long share sale decisions with quantity-weighted holding age within 5 calendar days", count: 2, realizedPctNav: 1 });
  expect(m.coverage.closedLotPnlReconciles).toBe(true);
  expect(m.coverage.firstTradeDate).toBe("2026-05-03");
  expect(m.coverage.sellFutureMissing).toBe(3);
});

test("90 days and since-start select the closing date, keeping old openings and distinct lot units", () => {
  const ninety = periodMirror({ ...input, period: "90d" });
  expect(ninety.since).toBe("2026-07-03");
  expect(ninety.realizedPctNav).toBe(2.5);
  expect(ninety.outcomes.winRatePct).toBe(50);
  expect(ninety.outcomes.avgWinningPct).toBe(15);
  expect(ninety.outcomes.medianWinnerHoldingDays).toBe(5.5);
  const all = periodMirror({ ...input, period: "all" });
  expect(all.since).toBe("2026-05-03");
  expect(all.realizedPctNav).toBe(1.5);
  expect(all.outcomes.winRatePct).toBe(40);
  expect(all.outcomes.medianLoserHoldingDays).toBe(29.5);
});

test("a September-only statement leaves the 90-day total unavailable but preserves its reported subtotal", () => {
  const september = { ...input, period: "90d" as const, coveredFrom: "2026-09-01",
    trades: input.trades.filter((t) => t.date >= "2026-09-01"), closedLots: lots.filter((l) => l.date >= "2026-09-01") };
  const partial = periodMirror(september);
  expect(partial.since).toBe("2026-07-03");
  expect(partial.coverage.windowStartsBeforeStatement).toBe(true);
  expect(partial.realizedPctNav).toBeUndefined();
  expect(partial.reportedRealizedPctNav).toBe(0.5);
  const covered = periodMirror({ ...september, coveredFrom: "2026-07-03" });
  expect(covered.coverage.windowStartsBeforeStatement).toBe(false);
  expect(covered.realizedPctNav).toBe(0.5);
  expect(covered.reportedRealizedPctNav).toBe(0.5);
});

test("native lot parsing separates executions from lots and preserves missing basis, FX and dates", () => {
  const r = parseFlexTrades(`<FlexStatement fromDate="20260901" toDate="20260930"><Trades>
    <Trade tradeDate="20260918" symbol="TESTCO" buySell="BUY" assetCategory="STK" levelOfDetail="EXECUTION" openCloseIndicator="O" quantity="10" tradePrice="100" fifoPnlRealized="0" fxRateToBase="0.5" />
    <Trade tradeDate="20260920" symbol="TESTCO" buySell="SELL" assetCategory="STK" levelOfDetail="EXECUTION" openCloseIndicator="C" quantity="10" tradePrice="110" fifoPnlRealized="100" fxRateToBase="0.5" />
    <Lot tradeDate="20260920" openDateTime="20260918;100000" symbol="TESTCO" buySell="SELL" assetCategory="STK" levelOfDetail="CLOSED_LOT" openCloseIndicator="C" cost="-1000" fifoPnlRealized="100" fxRateToBase="0.5" />
    <Trade tradeDate="20260920" symbol="TESTCO" levelOfDetail="ORDER" fifoPnlRealized="100" fxRateToBase="0.5" />
    <Trade tradeDate="20260922" symbol="OTHERCO" buySell="SELL" levelOfDetail="EXECUTION" openCloseIndicator="C" fifoPnlRealized="-50" />
    <Trade tradeDate="20260922" symbol="OTHERCO" buySell="SELL" levelOfDetail="CLOSED_LOT" openCloseIndicator="C" fifoPnlRealized="-50" fxRateToBase="0.5" />
  </Trades></FlexStatement>`);
  expect(r.coveredFrom).toBe("2026-09-01");
  expect(r.firstTradeDate).toBe("2026-09-18");
  expect(r.trades.length).toBe(3);
  expect(r.closedLots).toEqual([
    { date: "2026-09-20", opened: "2026-09-18", symbol: "TESTCO", assetClass: "STK", side: "SELL", realizedBase: 50, returnPct: 10, costBase: 500 },
    { date: "2026-09-22", opened: undefined, symbol: "OTHERCO", assetClass: "", side: "SELL", realizedBase: -25, returnPct: undefined },
  ]);
  const m = periodMirror({ ...input, period: "30d", trades: toTrades(r.trades, [], input.today, r.coveredUntil), closedLots: r.closedLots });
  expect(m.realizedPctNav).toBeUndefined();
  expect(m.coverage.realizedMissing).toBe(1);
  expect(m.reportedRealizedPctNav).toBe(0.5);
  expect(m.coverage.lotBasisMissing).toBe(1);
  expect(m.coverage.lotOpeningDateMissing).toBe(1);
  expect(m.outcomes.winRatePct).toBe(50);
  expect(m.outcomes.avgLosingPct).toBeUndefined();
});

test("unknown live realized P&L and absent NAV or statement do not turn into zero return", () => {
  const live = toTrades([], [{ time: "20260930;120000", symbol: "TESTCO", underlying: "TESTCO", side: "BUY", secType: "STK", quantity: 1, price: 100 } as any], input.today, "2026-09-29");
  expect(periodMirror({ ...input, period: "30d", trades: live }).realizedPctNav).toBeUndefined();
  expect(periodMirror({ ...input, period: "30d", navBase: undefined }).realizedPctNav).toBeUndefined();
  expect(periodMirror({ ...input, period: "30d", coveredUntil: "2026-09-29" }).realizedPctNav).toBeUndefined();
  expect(periodMirror({ ...input, period: "all", coveredFrom: undefined, coveredUntil: "" }).realizedPctNav).toBeUndefined();
  const m = periodMirror({ ...input, period: "30d", closedLots: [] });
  expect(m.coverage.closedLotPnlReconciles).toBe(false);
  expect(m.outcomes.winRatePct).toBeUndefined();
});

const rows = (n = 100): Bar[] => Array.from({ length: n }, (_, i) => ({ date: addDays("2026-01-01", i), close: 100 }));
function priceFixture() {
  const spy = rows(), stock = rows();
  stock[29]!.close = 130; stock[30]!.close = 200; stock[50]!.close = 240; stock[55]!.close = 120;
  spy[50]!.close = 110;
  const ts: Trade[] = [{ ...trades[0]!, date: "2026-01-31", side: "BUY", openClose: "O", realizedBase: 0, price: 190 },
    { ...trades[0]!, date: "2026-02-05", price: 100 }];
  return { ...input, period: "all" as const, firstTradeDate: "2026-01-31", coveredFrom: "2026-01-01", today: "2026-04-10", trades: ts, closedLots: [], history: (s: string) => s === "SPY" ? spy : stock, spy, stock };
}

test("run precedes buying; forward returns share a close clock; sales use the later peak, not endpoint", () => {
  const m = periodMirror(priceFixture());
  expect(m.buysAfterRun).toMatchObject({ count: 1, observed20: 1, avgPct20: 20, avgSpyPct20: 10, avgVsSpyPp20: 10 });
  expect(m.buysAfterRun.rows[0]).toEqual({ symbol: "TESTCO", date: "2026-01-31", prior20Pct: 30, status: "observed", pct20: 20, spyPct20: 10, vsSpyPp20: 10, through: "2026-02-20" });
  expect(m.soldEarly.rows).toEqual([{ symbol: "TESTCO", date: "2026-02-05", risePct: 140, peakDate: "2026-02-20", sessionsObserved: 60, complete: true }]);
  expect(m.coverage.sellComplete).toBe(1);
});

test("missing and unfinished price windows are unavailable, but an observed later rise remains a fact", () => {
  const f = priceFixture(); f.stock.splice(40, 1);
  const m = periodMirror(f);
  expect(m.buysAfterRun.observed20).toBe(0);
  expect(m.coverage.buyOutcomeMissing).toBe(1);
  expect(m.soldEarly.rows[0]?.complete).toBe(false);
  expect(m.coverage.sellFutureMissing).toBe(1);
  const pending = priceFixture(); pending.stock[40]!.close = 120; pending.today = "2026-02-15";
  const p = periodMirror(pending);
  expect(p.coverage.buyOutcomePending).toBe(1);
  expect(p.buysAfterRun.avgVsSpyPp20).toBeUndefined();
  expect(p.soldEarly.rows).toEqual([{ symbol: "TESTCO", date: "2026-02-05", risePct: 20, peakDate: "2026-02-10", sessionsObserved: 10, complete: false }]);
  const gap = priceFixture(); gap.stock.splice(15, 1);
  expect(periodMirror(gap).coverage.buyLookbackMissing).toBe(1);
  expect(periodMirror(gap).buysAfterRun.count).toBe(0);
});

test("thresholds are strictly above 20 and 15 percent; no same-day sale rise or short cover is counted", () => {
  const f = priceFixture(); f.stock[29]!.close = 120;
  for (let i = 36; i < 96; i++) f.stock[i]!.close = 115;
  f.stock[35]!.close = 500;
  expect(periodMirror(f).buysAfterRun.count).toBe(0);
  expect(periodMirror(f).soldEarly.count).toBe(0);
  f.trades[0]!.openClose = "C";
  expect(periodMirror(f).coverage.buys).toBe(0);
});

async function fixture(script: string, setup: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "desk-trading-mirror-"));
  try {
    writeScoringConfig(join(dir, "desk"));
    mkdirSync(join(dir, "oml", "data", "market-history"), { recursive: true }); setup(dir);
    const child = Bun.spawn([process.execPath, "-e", script], { cwd: join(import.meta.dir, ".."), env: { ...process.env,
      OML_DIR: join(dir, "oml"), DESK_DATA_DIR: join(dir, "desk"), DESK_IBKR_CLIENT_ID: "95", IBKR_TWS_HOST: "127.0.0.1", IBKR_TWS_PORT: "1" }, stdout: "pipe", stderr: "pipe" });
    const text = await new Response(child.stdout).text(); const err = await new Response(child.stderr).text();
    expect(await child.exited, err).toBe(0); return JSON.parse(text);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("full history supports old trades without enlarging the 400-bar scanner cache", async () => {
  const r = await fixture(`import {bars,historyBars} from './src/data/bars';
    const full=historyBars('TESTCO'); const compact=bars('TESTCO'); console.log(JSON.stringify({full:full.length,first:full[0].date,compact:compact.length}));`, (dir) => {
    writeFileSync(join(dir, "oml/data/market-history/testco.json"), JSON.stringify({ series: { TRADES: rows(600) } }));
  });
  expect(r).toEqual({ full: 600, first: "2026-01-01", compact: 400 });
});

test("scoreboard MCP accepts period and exposes actual trading independently of the origin filter", async () => {
  const r = await fixture(`import {Client} from '@modelcontextprotocol/sdk/client/index.js';
    import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
    const c=new Client({name:'fixture',version:'1'});const t=new StdioClientTransport({command:process.execPath,args:['src/server.ts'],env:process.env,stderr:'pipe'});
    await c.connect(t);const result=await c.callTool({name:'scoreboard',arguments:{period:'30d',origin:'desk'}});
    const data=JSON.parse(result.content[0].text);await c.close();console.log(JSON.stringify({period:data.ownerTrading?.period,lots:data.ownerTrading?.outcomes.closedLots,realized:data.ownerTrading?.realizedPctNav,filter:data.filteredTo}));`, (dir) => {
    // Trades are dated in New York; a UTC date runs a day ahead from 00:00 to 04:00 UTC.
    const date = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/New_York" }).format(new Date()).replaceAll("-", "");
    writeFileSync(join(dir, "oml/data/latest.xml"), '<FlexStatement toDate="20260930"><OpenPosition levelOfDetail="SUMMARY" symbol="TESTCO" assetCategory="STK" position="1" positionValue="10000" fxRateToBase="1"/><CashReportCurrency currency="BASE_SUMMARY" endingCash="0"/></FlexStatement>');
    writeFileSync(join(dir, "oml/data/trades-latest.xml"), '<FlexStatement fromDate="20260101" toDate="'+date+'"><Trade tradeDate="'+date+'" symbol="TESTCO" assetCategory="STK" buySell="SELL" fifoPnlRealized="100" fxRateToBase="1" openCloseIndicator="C" levelOfDetail="EXECUTION"/><Lot tradeDate="'+date+'" openDateTime="20260918;100000" symbol="TESTCO" assetCategory="STK" buySell="SELL" fifoPnlRealized="100" cost="-1000" fxRateToBase="1" openCloseIndicator="C" levelOfDetail="CLOSED_LOT"/></FlexStatement>');
  });
  expect(r).toEqual({ period: "30d", lots: 1, realized: 1, filter: "desk" });
});

test("daily decisions aggregate sale and buy fills by New York day, preserving quantity, fees and weighted price", () => {
  const base: Trade = { ...trades[0]!, date: "2026-02-05", quantity: 1, price: 100, fees: -1, valueBase: 90 };
  const grouped = aggregateTrades([base, { ...base, date: "2026-02-06T01:30:00Z", quantity: 9, price: 200, fees: -2, valueBase: 1620 },
    { ...base, date: "2026-02-06" }, { ...base, side: "BUY", openClose: "O" }, { ...base, side: "BUY", openClose: "O", quantity: 3, price: 120 }]);
  expect(grouped).toHaveLength(3);
  expect(grouped[0]).toMatchObject({ date: "2026-02-05", side: "SELL", quantity: 10, price: 190, fees: -3, valueBase: 1710, realizedBase: 200 });
  expect(grouped[1]).toMatchObject({ date: "2026-02-06", quantity: 1, price: 100 });
  expect(grouped[2]).toMatchObject({ side: "BUY", quantity: 4, price: 115, fees: -2 });
  expect(tradingDay("2026-07-02T02:30:00Z", "")).toBe("2026-07-01");
  expect(tradingDay("20260701;233000", "")).toBe("2026-07-01");
});

test("several FIFO lot closes become one outcome, with summed basis and quantity-weighted holding age", () => {
  const base = { ...lot("2026-09-20", "2026-09-18", 100, 10), quantity: 1, costBase: 1000 };
  const m = periodMirror({ ...input, period: "30d", trades: [trades[0]!, { ...trades[0]!, realizedBase: -50 }, trades[1]!],
    closedLots: [base, { ...base, opened: "2026-09-16", quantity: 3, realizedBase: -50, costBase: 500, returnPct: -10 }, lots[1]!] });
  expect(m.outcomes).toMatchObject({ closedLots: 2, winners: 1, losers: 1, winRatePct: 50, avgWinningPct: 3.33, medianWinnerHoldingDays: 3.5, medianHoldingDays: 16.75 });
  expect(m.quickRoundTrips.count).toBe(1);
  expect(m.coverage).toMatchObject({ executions: 3, decisions: 2, rawClosedLots: 3, closedLotPnlReconciles: true });
});

test("sale follow-through uses weighted sale price and fixed closes; hindsight excludes sale day, highs and session 61", () => {
  const f = priceFixture(), base = { ...f.trades[1]!, quantity: 1, valueBase: 100, fees: -1 };
  f.trades = [base, { ...base, price: 200, quantity: 9, valueBase: 1800, fees: -2 }];
  f.stock[35]!.close = 999; // Sale day cannot be a post-sale observation.
  f.stock[40] = { ...f.stock[40]!, close: 120, high: 900 };
  f.stock[55]!.close = 180; // Exact 20th session.
  f.stock[95]!.close = 210; // Exact 60th session.
  f.stock[96]!.close = 999; // Outside the hindsight/checkpoint window.
  const m = periodMirror(f), sale = m.sales[0]!;
  expect(m.sales).toHaveLength(1);
  expect(sale).toMatchObject({ soldPrice: 190, quantity: 10, fees: -3, after20: { status: "observed", price: 180 }, after60: { status: "observed", price: 210 } });
  expect(sale.after20.changePct).toBeCloseTo(-5.2631579);
  expect(sale.after60.changePct).toBeCloseTo(10.5263158);
  expect(m.saleFollowThrough.after20).toMatchObject({ higher: 0, lower: 1, observed: 1, sizeWeightedAvgChangePct: -5.26 });
  expect(m.hindsightBestClose60.rows[0]).toMatchObject({ risePct: 26.32, peakDate: "2026-02-20", sessionsObserved: 60 });
  expect(m.hindsightBestClose60.hindsightOnly).toBe(true);
  expect(m.soldEarly).toEqual(m.hindsightBestClose60); // Deprecated compatibility alias.
});

test("current sale results weight by sale value across currencies, retain missing prices and pending checkpoints", () => {
  const base = { ...trades[0]!, date: "2026-01-01", quantity: 10, price: 100, valueBase: 1000 };
  const m = periodMirror({ ...input, period: "all", firstTradeDate: base.date, today: "2026-01-02", trades: [base,
    { ...base, symbol: "OTHER", underlying: "OTHER", quantity: 30, valueBase: 3000 }, { ...base, symbol: "MISSING", underlying: "MISSING" }],
    history: s => s === "MISSING" ? [{ date: "2025-12-31", close: 110 }] : [{ date: "2026-01-02", close: s === "OTHER" ? 80 : 110 }] });
  expect(m.saleFollowThrough.current).toMatchObject({ higher: 1, lower: 1, missing: 1, sizeWeightedAvgChangePct: -12.5, weightedSamples: 2 });
  expect(m.saleFollowThrough.after20).toMatchObject({ observed: 0, missing: 3, sizeWeightedAvgChangePct: undefined });
  expect(m.sales.find(s => s.symbol === "MISSING")?.changePct).toBeUndefined();
});

test("reported result per company sums share and option closes, ranks absolute impact and keeps unknowns visible", () => {
  const m = periodMirror({ ...input, period: "all", trades: [trades[0]!, { ...trades[0]!, symbol: "TESTCO option", assetClass: "OPT", realizedBase: -400 },
    { ...trades[0]!, symbol: "OTHER", underlying: "OTHER", realizedBase: 200 }, { ...trades[0]!, symbol: "OTHER", underlying: "OTHER", realizedAvailable: false }] });
  expect(m.realizedBySymbol).toMatchObject([{ symbol: "TESTCO", reportedRealizedBase: -300, reportedRealizedPctNav: -3, complete: true },
    { symbol: "OTHER", reportedRealizedBase: 200, reportedRealizedPctNav: 2, complete: false }]);
});


test("a missing sale session cannot fabricate a dated checkpoint; buy patterns count daily decisions", () => {
  const f=priceFixture();
  f.trades=[{...f.trades[0]!,quantity:1},{...f.trades[0]!,quantity:3,price:200}];
  expect(periodMirror(f).buysAfterRun.count).toBe(1);
  const g=priceFixture();g.spy.splice(35,1);
  const sale=periodMirror(g).sales[0]!;
  expect(sale.after20.status).toBe("missing sale session");
  expect(sale.after20.changePct).toBeUndefined();
  expect(sale.after60.changePct).toBeUndefined();
});

useScoringConfig();

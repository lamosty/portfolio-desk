import { useScoringConfig } from "./fixtures/scoring-settings";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { config, type DeskConfig } from "../src/config";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeScoringConfig } from "./fixtures/scoring-config";
import * as wealth from "../src/wealth";
import * as flex from "../src/data/flex";
import type { WealthPoint } from "../src/wealth";
import type { WealthFlows } from "../src/data/flex";
import type { LiveSnapshot } from "../src/data/ibkr";
const flows: WealthFlows = { from: "2026-09-28", through: "2026-09-30", currency: "EUR", available: true, transactionDetail: true, rows: [] };
const point = (date: string, nav: number, primary: number, secondary: number): WealthPoint => ({ date, valuationDate: date, observedAt: `${date}T20:30:00Z`, currency: "EUR", source: "flex_eod", accountKey: "synthetic-account", nav,
  primary: { value: primary, currency: "EUR", date, source: "flex_mark" }, secondary: { value: secondary, currency: "EUR", date, source: "bar_close" },
  indexes: { primary: { value: primary, currency: "EUR", date, basis: "dividend_adjusted" } }, flows: [flows] });
const points = [point("2026-09-28", 100, 400, 450), point("2026-09-29", 110, 420, 472.5), point("2026-09-30", 121, 440, 495)];
const dates = ["2026-09-28", "2026-09-29", "2026-09-30"];

test("literal geometric zero-flow TWR and configured EUR comparator returns", () => {
  const w = wealth.wealthSummary(points, dates);
  expect(w.twrPct).toBe(21);
  expect(w.dailyFlowAdjustedEstimatePct).toBe(21);
  expect(w.primary.returnPct).toBe(10);
  expect(w.secondary.returnPct).toBe(10);
  expect(w.primary.vsIndexPp).toBe(11);
  expect(w.secondary.vsIndexPp).toBe(11);
  expect(w.startDate).toBe("2026-09-28");
  expect(w.points).toBe(3);
});

test("deposit-day daily estimate removes the cash and chain-links, without claiming exact TWR", () => {
  const evidence = { ...flows, rows: [{ date: "2026-09-29", amount: 50 }] };
  const ps = [points[0]!, { ...points[1]!, nav: 165 }, { ...points[2]!, nav: 181.5 }].map((p) => ({ ...p, flows: [evidence] }));
  const w = wealth.wealthSummary(ps, dates);
  // (165 - 50) / 100 * 181.5 / 165 - 1 = 26.5%, rather than the raw 81.5% NAV gain.
  expect(w.twrPct).toBeUndefined();
  expect(w.dailyFlowAdjustedEstimatePct).toBe(26.5);
  expect(w.primary.dailyEstimateVsIndexPp).toBe(16.5);
  expect(w.flowDays).toBe(1);
  const withdrawalFlow = { ...flows, rows: [{ date: "2026-09-29", amount: -20 }] };
  const withdrawal = wealth.wealthSummary([{ ...points[0]!, flows: [withdrawalFlow] }, { ...points[1]!, nav: 90, flows: [withdrawalFlow] }], dates);
  expect(withdrawal.dailyFlowAdjustedEstimatePct).toBe(10);
  const emptied = { ...flows, rows: [{ date: "2026-09-29", amount: -100 }] };
  expect(wealth.wealthSummary([{ ...points[0]!, flows: [emptied] }, { ...points[1]!, nav: 0, flows: [emptied] }], dates).dailyFlowAdjustedEstimatePct).toBe(0);
});

test("missing NAV days are exposed; zero-flow endpoint returns work, missing-day flows do not", () => {
  const w = wealth.wealthSummary([points[0]!, points[2]!], dates);
  expect(w.twrPct).toBe(21);
  expect(w.coverage.missingDays).toEqual(["2026-09-29"]);
  const deposit = { ...flows, rows: [{ date: "2026-09-29", amount: 50 }] };
  const p = wealth.wealthSummary([{ ...points[0]!, flows: [deposit] }, { ...points[2]!, nav: 181.5, flows: [deposit] }], dates);
  expect(p.twrPct).toBeUndefined();
  expect(p.dailyFlowAdjustedEstimatePct).toBeUndefined();
});

test("unreported external flows never become zero flows, even for unchanged NAV", () => {
  for (const nav of [100, 150]) {
    const unknown = [{ ...points[0]!, flows: [] }, { ...points[1]!, nav, flows: [] }];
    const w = wealth.wealthSummary(unknown, dates);
    expect(w.twrPct).toBeUndefined();
    expect(w.dailyFlowAdjustedEstimatePct).toBeUndefined();
    expect(w.unknownFlowIntervals).toBe(1);
    expect(w.coverage.cashTransactionsAvailable).toBe(false);
  }
  expect(wealth.wealthSummary([points[0]!], dates).twrPct).toBe(0);
});

test("base currency and account changes break the chain; USD returns are not compared to EUR", () => {
  const change = wealth.wealthSummary([points[0]!, { ...points[1]!, currency: "USD" }], dates);
  expect(change.twrPct).toBeUndefined();
  expect(change.dailyFlowAdjustedEstimatePct).toBeUndefined();
  expect(change.coverage.gaps.some((g) => g.reason === "NAV base currency changed; returns not spliced across currencies.")).toBe(true);
  expect(wealth.wealthSummary([points[0]!, { ...points[1]!, accountKey: "different-account" }], dates).twrPct).toBeUndefined();
  const usd = points.map((p) => ({ ...p, currency: "USD", flows: [{ ...flows, currency: "USD" }] }));
  expect(wealth.wealthSummary(usd, dates).twrPct).toBe(21);
  expect(wealth.wealthSummary(usd, dates).primary.vsIndexPp).toBeUndefined();
});

test("Flex native NAV and cash transactions stay scoped; income is not an external deposit", () => {
  const xml = `<FlexStatement accountId="SYNTHETIC-A" fromDate="20260928" toDate="20260930"><AccountInformation currency="EUR"/>
    <EquitySummaryByReportDateInBase reportDate="20260930" total="121"/><CashTransactions>
    <CashTransaction dateTime="20260929;120000" type="Deposits/Withdrawals" amount="50" currency="USD" fxRateToBase="0.5" transactionID="SYNTHETIC-FLOW"/>
    <CashTransaction dateTime="20260930;120000" type="Dividends" amount="5" currency="EUR"/></CashTransactions></FlexStatement>
    <FlexStatement accountId="SYNTHETIC-B" fromDate="20260928" toDate="20260930"><AccountInformation currency="USD"/><EquitySummaryByReportDateInBase reportDate="20260930" total="999"/></FlexStatement>`;
  const a = flex.parseFlexWealth(xml, "SYNTHETIC-A")!;
  expect(a.nav).toBe(121);
  expect(a.flows).toEqual({ from: "2026-09-28", through: "2026-09-30", currency: "EUR", available: true, transactionDetail: true, rows: [{ date: "2026-09-29", amount: 25 }] });
  expect(flex.parseFlexWealth(xml, "SYNTHETIC-B")?.nav).toBe(999);
  expect(flex.parseFlexWealth(xml, "SYNTHETIC-B")?.flows.available).toBe(false);
  expect(flex.parseFlexWealth(xml, "absent-account")).toBeUndefined();
  const noNav = flex.parseFlexWealth('<FlexStatement accountId="SYNTHETIC-A" fromDate="20260928" toDate="20260930"><AccountInformation currency="EUR"/><CashReportCurrency currency="BASE_SUMMARY" endingCash="100"/></FlexStatement>');
  expect(noNav?.nav).toBeUndefined();
  const missingFx = flex.parseFlexWealth(xml.replace('fxRateToBase="0.5"', 'fxRateToBase=""'), "SYNTHETIC-A");
  expect(missingFx?.flows.available).toBe(false);
});

const live: LiveSnapshot = { account: "SYNTHETIC-A", accounts: 1, fetchedAt: "2026-09-30T20:30:00Z", baseCurrency: "EUR", netLiquidation: 121, totalCash: 5, fx: { EUR: 1, USD: 0.9 }, fills: [], positions: [
  { symbol: "ZZZA", currency: "EUR", secType: "STK", marketPrice: 440, marketValue: 440, avgCost: 400, quantity: 1, unrealizedPnl: 40 },
] };
const history = (s: string) => dates.map((date) => ({ date, close: s === "ZZZA" ? 400 : s === "SPY" ? 550 : 1.1 }));

test("unheld native-currency comparators reject explicitly conflicting bar currencies", () => {
  const unheld = { ...live, positions: [] };
  const bars = (symbol: string) => history(symbol).map(b => ({ ...b, provenance: { source: "synthetic-test", currency: "USD" } }));
  const p = wealth.wealthObservation(unheld, [], live.fetchedAt, bars).point!;
  expect(p.primary).toBeUndefined();
  expect(p.nasdaq).toBeUndefined();
  expect(p.secondary).toMatchObject({ value: 495, currency: "EUR", source: "bar_close" });
  const matching = (symbol: string) => bars(symbol).map(b => ({ ...b, provenance: { source: "synthetic-test", currency: symbol === "SPY" ? "USD" : "EUR" } }));
  expect(wealth.wealthObservation(unheld, [], live.fetchedAt, matching).point!.primary?.value).toBe(400);
});

test("a sold comparator cannot turn a EUR account mark into a USD-bar gain", () => {
  const bars = (_symbol: string) => dates.map(date => ({ date, close: 110, provenance: { source: "synthetic-test", currency: "USD" } }));
  const held = { ...live, positions: [{ ...live.positions[0]!, marketPrice: 100 }] };
  const before = wealth.wealthObservation(held, [], live.fetchedAt, bars).point!;
  const after = wealth.wealthObservation({ ...held, positions: [] }, [], live.fetchedAt, bars).point!;
  expect(before.primary).toMatchObject({ value: 100, currency: "EUR", source: "account_mark" });
  expect(after.primary).toBeUndefined();
});

test("live NAV uses the same snapshot ZZZA mark and EUR FX, never an intraday or stale-dated NAV", () => {
  const p = wealth.wealthObservation(live, [], live.fetchedAt, history).point!;
  expect(p.nav).toBe(121);
  expect(wealth.wealthObservation({ ...live, netLiquidation: 0, netLiquidationAvailable: false }, [], live.fetchedAt, history).point).toBeUndefined();
  expect(wealth.wealthObservation({ ...live, netLiquidation: 0, netLiquidationAvailable: true }, [], live.fetchedAt, history).point?.nav).toBe(0);
  expect(p.date).toBe("2026-09-30");
  expect(p.source).toBe("ibkr_live");
  expect(p.primary).toEqual({ value: 440, currency: "EUR", date: "2026-09-30", source: "account_mark", observedAt: live.fetchedAt });
  expect(p.secondary).toEqual({ value: 495, currency: "EUR", date: "2026-09-30", source: "bar_close", fxSource: "account_fx" });
  expect(wealth.wealthObservation(live, [], "2026-09-30T18:00:00Z", history).point).toBeUndefined();
  expect(wealth.wealthObservation(live, [], live.fetchedAt, () => history("SPY").slice(0, 2)).point).toBeUndefined();
  const morning = { ...live, fetchedAt: "2026-10-01T12:30:00Z" };
  expect(wealth.wealthObservation(morning, [], morning.fetchedAt, history).point?.date).toBe("2026-09-30");
  expect(wealth.wealthObservation(morning, [], morning.fetchedAt, history).point?.valuationDate).toBe("2026-10-01");
});

test("native Flex EOD NAV takes its own EOD marks, and comparator fallbacks are explicit", () => {
  const s = flex.parseFlexWealth(`<FlexStatement accountId="SYNTHETIC-A" fromDate="20260928" toDate="20260930"><AccountInformation currency="EUR"/><EquitySummaryByReportDateInBase reportDate="20260930" total="100"/><OpenPosition assetCategory="STK" levelOfDetail="SUMMARY" symbol="ZZZA" currency="EUR" markPrice="430"/><CashTransactions/></FlexStatement>`)!;
  const p = wealth.wealthObservation(live, [s], live.fetchedAt, history).point!;
  expect(p.nav).toBe(100);
  expect(p.source).toBe("flex_eod");
  expect(p.primary?.value).toBe(430);
  expect(p.primary?.source).toBe("flex_mark");
  const fallback = wealth.wealthObservation({ ...live, positions: [], fx: {} }, [], live.fetchedAt, history).point!;
  expect(fallback.primary).toEqual({ value: 400, currency: "EUR", date: "2026-09-30", source: "bar_close" });
  expect(fallback.secondary?.fxSource).toBe("bar_fx");
  expect(fallback.secondary?.value).toBe(500);
});

test("unconfigured USD comparators retain dollar marks without requiring FX", () => {
  config().wealth = undefined;
  const usdLive: LiveSnapshot = { ...live, baseCurrency: "USD", fx: {}, positions: [
    { ...live.positions[0]!, symbol: "SPY", currency: "USD", marketPrice: 550 },
    { ...live.positions[0]!, symbol: "QQQ", currency: "USD", marketPrice: 400 },
  ] };
  const p = wealth.wealthObservation(usdLive, [], live.fetchedAt, history).point!;
  expect(p.primary).toEqual({ value: 550, currency: "USD", date: dates[2]!, source: "account_mark", observedAt: live.fetchedAt });
  expect(p.nasdaq?.value).toBe(400);
  expect(p.secondary).toEqual(p.primary);
  const usdPoints = points.map(p => ({ ...p, currency: "USD", primary: { ...p.primary!, currency: "USD" },
    secondary: { ...p.secondary!, currency: "USD" }, indexes: { primary: { ...p.indexes!.primary!, currency: "USD" } }, flows: [{ ...flows, currency: "USD" }] }));
  const result = wealth.wealthSummary(usdPoints, dates);
  expect(result.primary).toMatchObject({ symbol: "SPY", currency: "USD", returnPct: 10, vsIndexPp: 11 });
  expect(result.nasdaq.symbol).toBe("QQQ");
  expect(result.secondary).toMatchObject({ symbol: "SPY", currency: "USD", returnPct: 10, vsIndexPp: 11 });
});

test("native USD statements need no FX and missing dated FX withholds only converted comparators", () => {
  const statement = flex.parseFlexWealth(`<FlexStatement accountId="SYNTHETIC-A" fromDate="20260930" toDate="20260930"><AccountInformation currency="USD"/><EquitySummaryByReportDateInBase reportDate="20260930" total="100"/><OpenPosition symbol="SPY" currency="USD" assetCategory="STK" levelOfDetail="SUMMARY" markPrice="550"/><CashTransactions/></FlexStatement>`)!;
  config().wealth = undefined;
  expect(wealth.statementWealthPoints([statement], undefined, history)[0]?.primary).toEqual({ value: 550, currency: "USD", date: dates[2]!, source: "flex_mark" });
  config().wealth = { comparators: { currency: "EUR", primary: { symbol: "ZZZA", currency: "EUR" }, nasdaq: { symbol: "ZZZB", currency: "EUR" }, secondary: { symbol: "SPY", currency: "USD" } } };
  const p = wealth.statementWealthPoints([{ ...statement, currency: "EUR", fx: {} }], undefined, history)[0]!;
  expect(p.primary?.value).toBe(400);
  expect(p.secondary).toBeUndefined();
});

async function fixture(script: string, setup: (dir: string) => void = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), "desk-wealth-"));
  try {
    writeScoringConfig(dir); setup(dir);
    const child = Bun.spawn([process.execPath, "-e", script], { cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, DESK_DATA_DIR: dir, OML_DIR: join(dir, "sources"), DESK_IBKR_CLIENT_ID: "95", IBKR_TWS_HOST: "127.0.0.1", IBKR_TWS_PORT: "1" }, stdout: "pipe", stderr: "pipe" });
    const out = await new Response(child.stdout).text(); const err = await new Response(child.stderr).text();
    expect(await child.exited, err).toBe(0); return JSON.parse(out);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("append-only date publication is idempotent and keeps the first observation's exact value", async () => {
  const result = await fixture(`import {appendWealthPoint,readWealthPoints} from './src/wealth';
    const p=${JSON.stringify(points[0])};const a=appendWealthPoint(p);const b=appendWealthPoint({...p,nav:999});
    const next={...p,date:'2026-09-29',nav:200};
    const script="import {appendWealthPoint} from './src/wealth';console.log(appendWealthPoint("+JSON.stringify(next)+"));";
    const children=Array.from({length:2},()=>Bun.spawn([process.execPath,'-e',script],{env:process.env,stdout:'pipe',stderr:'pipe'}));
    const won=await Promise.all(children.map(async c=>{const text=await new Response(c.stdout).text();if(await c.exited!==0)throw new Error('publication failed');return text.trim()==='true'?1:0;}));
    const ps=readWealthPoints();console.log(JSON.stringify({a,b,count:ps.length,nav:ps[0].nav,raceWinners:won.reduce((a,n)=>a+n,0),nextNav:ps[1].nav}));`);
  expect(result).toEqual({ a: true, b: false, count: 2, nav: 100, raceWinners: 1, nextNav: 200 });
});

test("summary-only Flex deposits and legacy unverified flows cannot turn cash into a return", () => {
  const statement = flex.parseFlexWealth(`<FlexStatement accountId="SYNTHETIC-A" fromDate="20260929" toDate="20260930"><AccountInformation currency="EUR"/><CashTransactions><CashTransaction levelOfDetail="SUMMARY" dateTime="20260930;120000" type="Deposits/Withdrawals" amount="50" currency="EUR"/></CashTransactions></FlexStatement>`)!;
  const ps = [point("2026-09-29", 100, 400, 450), point("2026-09-30", 150, 400, 450)].map((p) => ({ ...p, flows: [statement.flows] }));
  const w = wealth.wealthSummary(ps, ["2026-09-29", "2026-09-30"]);
  expect(w.twrPct).toBeUndefined(); // The old parser attributed the entire 50% NAV gain to returns.
  expect(w.dailyFlowAdjustedEstimatePct).toBeUndefined();
  expect(w.unknownFlowIntervals).toBe(1);
  expect(w.coverage.cashTransactionsAvailable).toBe(false);
  expect(statement.flows.available).toBe(false);
  expect(statement.flows.reason).toBe("Summary-level cash transactions do not establish transaction-detail flow coverage.");
  const legacy = { ...statement.flows, available: true, reason: undefined, transactionDetail: undefined };
  expect(wealth.wealthSummary(ps.map((p) => ({ ...p, flows: [legacy] })), ["2026-09-29", "2026-09-30"]).twrPct).toBeUndefined();
  const repaired = flex.parseFlexWealth(`<FlexStatement accountId="SYNTHETIC-A" fromDate="20260929" toDate="20260930"><AccountInformation currency="EUR"/><CashTransactions><CashTransaction levelOfDetail="DETAIL" dateTime="20260930;120000" type="Deposits/Withdrawals" amount="50" currency="EUR"/></CashTransactions></FlexStatement>`)!.flows;
  expect(wealth.wealthSummary(ps, ["2026-09-29", "2026-09-30"], [repaired]).dailyFlowAdjustedEstimatePct).toBe(0);
});

useScoringConfig();

let previousWealth: DeskConfig["wealth"];
beforeEach(() => {
  previousWealth = config().wealth;
  config().wealth = { comparators: { currency: "EUR", primary: { symbol: "ZZZA", currency: "EUR" }, nasdaq: { symbol: "ZZZB", currency: "EUR" }, secondary: { symbol: "SPY", currency: "USD" } } };
});
afterEach(() => { config().wealth = previousWealth; });

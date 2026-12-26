import "./fixtures/scoring-config";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config, type DeskConfig } from "../src/config";
import { parseFlexWealth } from "../src/data/flex";
import { adjustedCloses, benchmarkBasisLine, parseDistributions, readFundDistributions, WITHHOLDING_FOOTNOTE, type FundDistributions } from "../src/data/fund-distributions";
import { statementWealthPoints, wealthSummary } from "../src/wealth";
import { benchmarkFx, dailyReturns } from "../src/web/returns";
import type { Bar } from "../src/data/bars";
// @ts-expect-error Pure shared renderer.
import { performanceView } from "../web/js/site-view.js";

const dates = ["2025-01-03", "2025-01-06", "2025-01-07"];
const usdRate = [0.9, 0.9, 0.9];
// Invented euro funds FICX and FICY stand for the configured comparators; their marks rise 10% and fall 10%.
const statement = (index: number, starting: number, ending: number, twr: number, rate = usdRate[index]!) => parseFlexWealth(
  `<FlexStatement accountId="SYNTHETIC" fromDate="${dates[index]}" toDate="${dates[index]}"><AccountInformation currency="EUR"/>
   <ChangeInNAV fromDate="${dates[index]}" toDate="${dates[index]}" startingValue="${starting}" endingValue="${ending}" twr="${twr}"/>
   <CashTransactions/><ConversionRate reportDate="${dates[index]}" fromCurrency="USD" toCurrency="EUR" rate="${rate}"/>
   <OpenPosition symbol="FICX" assetCategory="STK" levelOfDetail="SUMMARY" currency="EUR" markPrice="${100 + 5 * index}"/>
   <OpenPosition symbol="FICY" assetCategory="STK" levelOfDetail="SUMMARY" currency="EUR" markPrice="${200 - 10 * index}"/>
   </FlexStatement>`)!;
const statements = [statement(0, 100, 100, 0), statement(1, 100, 110, 10), statement(2, 110, 121, 10)];
const flat = (_symbol: string): Bar[] => dates.map(date => ({ date, close: 100, complete: true, provenance: { source: "synthetic-test", currency: "USD" } }));
const record = (symbol: string, distributions: FundDistributions["distributions"], through = dates[2]!): FundDistributions =>
  ({ version: 1, symbol, source: "Yahoo", fetchedAt: `${through}T22:00:00.000Z`, through, distributions });
// SPY pays 2 dollars on the middle day and QQQ pays 1; the closes themselves never move.
const paid = (symbol: string) => symbol === "SPY" ? record("SPY", [{ exDate: dates[1]!, amount: 2 }])
  : symbol === "QQQ" ? record("QQQ", [{ exDate: dates[1]!, amount: 1 }]) : undefined;
const count = (text: string, part: string) => text.split(part).length - 1;

test("the headline is the US close with dividends reinvested, and differs from the old price figure", () => {
  const adjusted = wealthSummary(statementWealthPoints(statements, "SYNTHETIC", flat, paid), dates);
  const old = wealthSummary(statementWealthPoints(statements, "SYNTHETIC", flat, () => undefined), dates);
  expect(adjusted.twrPct).toBe(21);
  expect(adjusted.primary).toMatchObject({ returnPct: 2, vsIndexPp: 19, basis: "dividend_adjusted", usFund: "SPY", index: "S&P 500" });
  expect(adjusted.nasdaq).toMatchObject({ returnPct: 1, vsIndexPp: 20, basis: "dividend_adjusted", usFund: "QQQ", index: "Nasdaq 100" });
  // Without the record the same window is price only (0%), and the euro fund's own mark (10%) no longer sets it.
  expect(old.primary).toMatchObject({ returnPct: 0, basis: "price" });
  expect(old.primary.line).toContain("price only. The distributions record is missing");
  expect(adjusted.primary.line).toBe("S&P 500: SPY at the US close with dividends reinvested, in euros at the statement's rate.");
});

test("each statement's own rate converts the US close, never a later euro-dollar rate", () => {
  const moving = [statement(0, 100, 100, 0, 0.9), statement(1, 100, 110, 10, 1), statement(2, 110, 121, 10, 0.8)];
  // A euro-dollar close for every symbol the reader might ask for; the wealth path must ignore it.
  const bars = (symbol: string) => symbol === "EURUSD" ? dates.map(date => ({ date, close: 1.25, complete: true })) : flat(symbol);
  const points = statementWealthPoints(moving, "SYNTHETIC", bars, () => undefined);
  expect(points.map(p => p.indexes?.primary?.value)).toEqual([90, 100, 80]);
  expect(wealthSummary(points, dates).primary.returnPct).toBe(-11.11);
  // The site's return chart: statement rates (dollars per euro) win; the euro-dollar close only fills other days.
  const fx = benchmarkFx(moving, [...dates, "2025-01-08"].map(date => ({ date, close: 1.25 })));
  expect(new Map(fx.map(b => [b.date, b.close]))).toEqual(new Map([["2025-01-03", 1 / 0.9], ["2025-01-06", 1], ["2025-01-07", 1 / 0.8], ["2025-01-08", 1.25]]));
});

test("the configured euro funds still name the comparison and keep their own marks", () => {
  const points = statementWealthPoints(statements, "SYNTHETIC", flat, paid);
  const result = wealthSummary(points, dates);
  expect(result.primary.symbol).toBe("FICX");
  expect(result.nasdaq.symbol).toBe("FICY");
  expect(result.secondary).toMatchObject({ symbol: "FICZ", basis: "price" });
  expect(points.map(p => p.primary?.value)).toEqual([100, 105, 110]);
  expect(points.map(p => p.nasdaq?.value)).toEqual([200, 190, 180]);
});

test("the withholding footnote appears once in the summary and once on the return chart", () => {
  const result = wealthSummary(statementWealthPoints(statements, "SYNTHETIC", flat, paid), dates);
  expect(result.benchmarkFootnote).toBe(WITHHOLDING_FOOTNOTE);
  expect(count(JSON.stringify(result), WITHHOLDING_FOOTNOTE)).toBe(1);
  expect(WITHHOLDING_FOOTNOTE).toContain("an Irish fund tracking the same index");
  const returns = dailyReturns({
    valuations: dates.map(date => ({ date, nav: 100, currency: "EUR", settled: true })),
    flows: [{ from: dates[0]!, through: dates[2]!, available: true, transactionDetail: true, currency: "EUR", rows: [] }],
    benchmark: dates.map(date => ({ date, close: 100 })), fx: dates.map(date => ({ date, close: 1.1 })),
    sessions: dates, startDate: dates[0]!, through: dates[2]!, currency: "EUR",
    benchmarkNote: `${benchmarkBasisLine("Nasdaq 100", "QQQ", { basis: "dividend_adjusted", distributionsThrough: dates[2] }, "EUR", dates[2])} ${WITHHOLDING_FOOTNOTE}`,
  });
  expect(count(String(performanceView(returns)), WITHHOLDING_FOOTNOTE)).toBe(1);
});

test("total-return levels reinvest at the ex-date close and stop at the record's last known day", () => {
  const bars = [{ date: "2025-01-02", close: 50 }, { date: "2025-01-03", close: 40 }, { date: "2025-01-06", close: 40 }];
  const known = adjustedCloses(bars, record("FICT01", [{ exDate: "2024-12-01", amount: 9 }, { exDate: "2025-01-03", amount: 4 }, { exDate: "2025-01-06", amount: 4 }], "2025-01-03"));
  // Before the first close: ignored. On 3 Jan: 40 * (1 + 4/40) = 44. After the record's last day: not added yet.
  expect(known.closes.map(c => c.close)).toEqual([50, 44, 44]);
  expect(known).toMatchObject({ basis: "dividend_adjusted", distributionsThrough: "2025-01-03" });
  expect(benchmarkBasisLine("Nasdaq 100", "QQQ", known, "EUR", "2025-01-06")).toContain("Distributions are known through 2025-01-03; a later one is not added yet.");
  expect(benchmarkBasisLine("Nasdaq 100", "QQQ", known, "USD", "2025-01-03")).toBe("Nasdaq 100: QQQ at the US close with dividends reinvested, in dollars.");
  // An ex-date on a missing bar reinvests at the last earlier close.
  expect(adjustedCloses([bars[0]!, bars[2]!], record("FICT01", [{ exDate: "2025-01-03", amount: 5 }])).closes.map(c => c.close)).toEqual([50, 44]);
  expect(adjustedCloses(bars, undefined)).toMatchObject({ basis: "price", closes: bars });
});

test("the source's dividend events parse by New York ex-date and refuse a mismatched or conflicting reply", () => {
  const at = (date: string) => Date.parse(`${date}T14:30:00Z`) / 1000;
  const reply = (symbol: string, currency: string, dividends: Record<string, { amount: number; date: number }>) => ({ chart: { result: [{ meta: { symbol, currency }, events: { dividends } }] } });
  expect(parseDistributions(reply("FICT01", "USD", { b: { amount: 1.5, date: at("2025-03-21") }, a: { amount: 1.25, date: at("2024-12-20") }, z: { amount: 0, date: at("2025-01-02") } }), "FICT01"))
    .toEqual([{ exDate: "2024-12-20", amount: 1.25 }, { exDate: "2025-03-21", amount: 1.5 }]);
  expect(() => parseDistributions(reply("FICT02", "USD", {}), "FICT01")).toThrow("symbol");
  expect(() => parseDistributions(reply("FICT01", "EUR", {}), "FICT01")).toThrow("US dollars");
  expect(() => parseDistributions(reply("FICT01", "USD", { a: { amount: 1, date: at("2025-03-21") }, b: { amount: 2, date: at("2025-03-21") + 60 } }), "FICT01")).toThrow("two amounts");
});

test("a saved record reads back; a missing, broken or mislabelled one reads as missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-fund-distributions-"));
  expect(readFundDistributions("FICT01", dir)).toBeUndefined();
  mkdirSync(join(dir, "fund-distributions"), { mode: 0o700 });
  const saved = record("FICT01", [{ exDate: "2025-01-03", amount: 1 }]);
  writeFileSync(join(dir, "fund-distributions", "FICT01.json"), JSON.stringify(saved), { mode: 0o600 });
  const cfg = config(), old = cfg.ownTermsSources;
  try {
    cfg.ownTermsSources = [];
    expect(readFundDistributions("FICT01", dir)).toBeUndefined();
    cfg.ownTermsSources = ["yahoo"];
    expect(readFundDistributions("FICT01", dir)).toEqual(saved);
  } finally { cfg.ownTermsSources = old; }
  writeFileSync(join(dir, "fund-distributions", "FICT02.json"), JSON.stringify(saved), { mode: 0o600 });
  expect(readFundDistributions("FICT02", dir)).toBeUndefined();
  writeFileSync(join(dir, "fund-distributions", "FICT03.json"), "{", { mode: 0o600 });
  expect(readFundDistributions("FICT03", dir)).toBeUndefined();
  expect(() => readFundDistributions("../FICT01", dir)).toThrow();
  rmSync(dir, { recursive: true, force: true });
});

let previousWealth: DeskConfig["wealth"];
beforeEach(() => {
  previousWealth = config().wealth;
  config().wealth = { comparators: { currency: "EUR", primary: { symbol: "FICX", currency: "EUR" }, nasdaq: { symbol: "FICY", currency: "EUR" }, secondary: { symbol: "FICZ", currency: "USD" } } };
});
afterEach(() => { config().wealth = previousWealth; });

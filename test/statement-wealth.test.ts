import "./fixtures/scoring-config";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config, type DeskConfig } from "../src/config";
import { parseFlexWealth, type FlexWealth } from "../src/data/flex";
import { statementWealthPoints, wealthSummary } from "../src/wealth";
import type { Bar } from "../src/data/bars";

const dates = ["2025-01-03", "2025-01-06", "2025-01-07"];
const statement = (index: number, starting: number, ending: number, twr: number, from = dates[index]!) => parseFlexWealth(
  `<FlexStatement accountId="SYNTHETIC" fromDate="${from}" toDate="${dates[index]}"><AccountInformation currency="EUR"/>
   <ChangeInNAV fromDate="${dates[index]}" toDate="${dates[index]}" startingValue="${starting}" endingValue="${ending}" twr="${twr}"/>
   <CashTransactions/><ConversionRate reportDate="${dates[index]}" fromCurrency="USD" toCurrency="EUR" rate="0.9"/>
   <OpenPosition symbol="ZZZA" assetCategory="STK" levelOfDetail="SUMMARY" currency="EUR" markPrice="${100 + 5 * index}"/>
   <OpenPosition symbol="ZZZB" assetCategory="STK" levelOfDetail="SUMMARY" currency="EUR" markPrice="${200 - 10 * index}"/>
   </FlexStatement>`)!
const statements = [statement(0, 100, 100, 0), statement(1, 100, 150, 10), statement(2, 150, 165, 10)];
const history = (_symbol: string): Bar[] => dates.map(date => ({ date, close: 100, complete: true }));

test("unheld EUR statement comparators reject USD bars while USD comparators retain dated FX", () => {
  const unheld = statements.map(s => ({ ...s, marks: [] }));
  const bars = (symbol: string) => history(symbol).map(b => ({ ...b, provenance: { source: "synthetic-test", currency: "USD" } }));
  const points = statementWealthPoints(unheld, "SYNTHETIC", bars);
  expect(points.every(p => !p.primary && !p.nasdaq)).toBe(true);
  expect(points.map(p => p.secondary?.value)).toEqual([90, 90, 90]);
  // The headline index level is the US fund's dollar close at the statement's rate, so USD bars do count there.
  expect(points.map(p => p.indexes?.primary?.value)).toEqual([90, 90, 90]);
  const matching = (symbol: string) => bars(symbol).map(b => ({ ...b, provenance: { source: "synthetic-test", currency: symbol === "SPY" ? "USD" : "EUR" } }));
  expect(statementWealthPoints(unheld, "SYNTHETIC", matching).map(p => p.primary?.value)).toEqual([100, 100, 100]);
});

test("a held-to-unheld statement comparator cannot splice a USD close onto a EUR mark", () => {
  const sold = [statements[0]!, ...statements.slice(1).map(s => ({ ...s, marks: s.marks.filter(m => m.symbol !== "ZZZA") }))];
  const bars = (symbol: string) => history(symbol).map(b => ({ ...b, close: 110, provenance: { source: "synthetic-test", currency: "USD" } }));
  const points = statementWealthPoints(sold, "SYNTHETIC", bars);
  expect(points[0]!.primary).toMatchObject({ value: 100, currency: "EUR", source: "flex_mark" });
  expect(points.slice(1).every(p => !p.primary)).toBe(true);
  expect(points.map(p => p.nasdaq?.value)).toEqual([200, 190, 180]);
  const matching = (symbol: string) => bars(symbol).map(b => ({ ...b, provenance: { source: "synthetic-test", currency: symbol === "SPY" ? "USD" : "EUR" } }));
  expect(statementWealthPoints(sold, "SYNTHETIC", matching).map(p => p.primary?.value)).toEqual([100, 110, 110]);
});

test("native daily returns bridge missing weekend detail without inventing zero flows or using raw NAV changes", () => {
  const points = statementWealthPoints(statements, "SYNTHETIC", history);
  const result = wealthSummary(points, dates);
  expect(result.twrPct).toBe(21); // Not the 65% raw NAV change, including a deposit.
  expect(result.dailyFlowAdjustedEstimatePct).toBeUndefined();
  expect(result.coverage.transactionDetailMissingDates).toEqual(["2025-01-04", "2025-01-05"]);
  expect(result.coverage.gaps).toEqual([]);
  // Flat US closes at a flat statement rate: both indexes 0%, whatever the euro funds' own marks did.
  expect(result.primary).toMatchObject({ symbol: "ZZZA", returnPct: 0, vsIndexPp: 21, basis: "price" });
  expect(result.nasdaq).toMatchObject({ symbol: "ZZZB", returnPct: 0, vsIndexPp: 21, basis: "price" });
  expect(points.map(p => [p.primary?.source, p.nasdaq?.source])).toEqual(dates.map(() => ["flex_mark", "flex_mark"]));
  expect(points[0]!.secondary).toMatchObject({ value: 90, currency: "EUR", fxSource: "account_fx" });
  expect(result.secondary).toMatchObject({ symbol: "SPY", currency: "EUR", returnPct: 0, vsIndexPp: 21 });
});

test("configured native and reporting currencies convert each statement at its dated FX rate", () => {
  const dated = statements.map((s, i) => ({ ...s, fx: { EUR: 1, USD: [0.9, 1, 0.8][i]! } }));
  const bars = (symbol: string) => history(symbol).map((b, i) => ({ ...b, close: [500, 550, 600][i]! }));
  const points = statementWealthPoints(dated, "SYNTHETIC", bars);
  expect(points.map(p => p.secondary?.value)).toEqual([450, 550, 480]);
  const result = wealthSummary(points, dates);
  expect(result.twrPct).toBe(21);
  expect(points.map(p => p.indexes?.primary?.value)).toEqual([450, 550, 480]);
  expect(result.primary).toMatchObject({ symbol: "ZZZA", currency: "EUR", returnPct: 6.67, vsIndexPp: 14.33 });
  expect(result.nasdaq).toMatchObject({ symbol: "ZZZB", currency: "EUR", returnPct: 6.67, vsIndexPp: 14.33 });
  expect(result.secondary).toMatchObject({ symbol: "SPY", currency: "EUR", returnPct: 6.67, vsIndexPp: 14.33 });
  config().wealth!.comparators!.currency = "USD";
  const usdPoints = statementWealthPoints(dated, "SYNTHETIC", bars);
  expect(usdPoints[0]!.primary?.value).toBeCloseTo(100 / 0.9);
  expect(usdPoints[0]!.secondary?.value).toBe(500);
  expect(usdPoints.map(p => p.indexes?.primary)).toMatchObject([{ value: 500, currency: "USD" }, { value: 550 }, { value: 600 }]);
  expect(wealthSummary(usdPoints, dates).primary.vsIndexPp).toBeUndefined();
});

test("Monday native summary retains its own start within a weekend-spanning query", () => {
  const monday = statement(1, 100, 150, 10, "2025-01-04");
  expect(monday.reportedReturn).toBeUndefined(); // Exact full-query return remains a different contract.
  expect(monday.dailyReturn).toMatchObject({ from: "2025-01-06", through: "2025-01-06", twrPct: 10, startingNav: 100 });
  expect(wealthSummary(statementWealthPoints([statements[0]!, monday], "SYNTHETIC", history), dates.slice(0, 2)).twrPct).toBe(10);
});

for (const failure of ["start", "end", "period", "missing"]) test(`broken native ${failure} evidence cannot fall back to a NAV return`, () => {
  const bad: FlexWealth = { ...statements[1]!, dailyReturn: failure === "missing" ? undefined : { ...statements[1]!.dailyReturn!,
    ...(failure === "start" ? { startingNav: 99 } : failure === "end" ? { endingNav: 149 } : { from: "2025-01-07" }) } };
  const result = wealthSummary(statementWealthPoints([statements[0]!, bad], "SYNTHETIC", history), dates.slice(0, 2));
  expect(result.twrPct).toBeUndefined();
  expect(result.coverage.gaps[0]!.reason).toContain("Native return");
});

test("a missing trading day's return cannot be hidden by coincidentally continuous NAV", () => {
  const last = { ...statements[2]!, dailyReturn: { ...statements[2]!.dailyReturn!, startingNav: 100 } };
  expect(wealthSummary(statementWealthPoints([statements[0]!, last], "SYNTHETIC", history), dates).twrPct).toBeUndefined();
});

test("current dated closes replace fallback observations; statement marks take precedence", () => {
  const unheld = statements.map(s => ({ ...s, marks: s.marks.filter(m => m.symbol !== "ZZZB") }));
  const revised = (symbol: string) => history(symbol).map((b, i) => ({ ...b, close: i === 2 ? 120 : 100 }));
  const before = wealthSummary(statementWealthPoints(unheld, "SYNTHETIC", history), dates);
  const after = wealthSummary(statementWealthPoints(unheld, "SYNTHETIC", revised), dates);
  expect(before.nasdaq.returnPct).toBe(0);
  expect(after.nasdaq.returnPct).toBe(20);
  expect(after.primary.returnPct).toBe(20);
  const revisedPoints = statementWealthPoints(unheld, "SYNTHETIC", revised);
  expect(revisedPoints.map(p => p.nasdaq?.value)).toEqual([100, 100, 120]);
  expect(revisedPoints.map(p => p.nasdaq?.source)).toEqual(["bar_close", "bar_close", "bar_close"]);
  expect(revisedPoints.map(p => p.primary?.value)).toEqual([100, 105, 110]);
  const partial = (symbol: string) => revised(symbol).map(b => ({ ...b, complete: false }));
  expect(wealthSummary(statementWealthPoints(unheld, "SYNTHETIC", partial), dates).nasdaq.returnPct).toBeUndefined();
});

test("duplicate native statements agree; conflicting NAVs or returns fail closed and other accounts stay out", () => {
  expect(statementWealthPoints([...statements, ...statements], "SYNTHETIC", history)).toHaveLength(3);
  for (const bad of [{ ...statements[1]!, nav: 151 }, { ...statements[1]!, dailyReturn: { ...statements[1]!.dailyReturn!, twrPct: 11 } }])
    expect(() => statementWealthPoints([...statements, bad], "SYNTHETIC", history)).toThrow("Conflicting native");
  expect(statementWealthPoints([...statements, { ...statements[1]!, account: "SYNTHETIC-OTHER", nav: 999 }], "SYNTHETIC", history)).toHaveLength(3);
  expect(statementWealthPoints([{ ...statements[1]!, flows: { ...statements[1]!.flows, from: "2024-01-01" } }], "SYNTHETIC", history)).toEqual([]);
});

test("a malformed duplicate native summary cannot be silently dropped in favor of a usable row", () => {
  const row = '<ChangeInNAV startingValue="100" endingValue="110" twr="10"/>';
  const xml = `<FlexStatement accountId="SYNTHETIC" fromDate="20250106" toDate="20250106"><AccountInformation currency="EUR"/>${row}${row.replace('twr="10"', 'twr=""')}</FlexStatement>`;
  expect(parseFlexWealth(xml)!.dailyReturn).toBeUndefined();
});

let previousWealth: DeskConfig["wealth"], previousDataDir: string;
beforeEach(() => {
  previousWealth = config().wealth;
  config().wealth = { comparators: { currency: "EUR", primary: { symbol: "ZZZA", currency: "EUR" }, nasdaq: { symbol: "ZZZB", currency: "EUR" }, secondary: { symbol: "SPY", currency: "USD" } } };
  // In the full suite config() may already be cached with another data folder, so the fixture's
  // DESK_DATA_DIR comes too late. An empty folder keeps stored fund distributions out of the
  // price-basis expectations.
  previousDataDir = config().dataDir;
  config().dataDir = mkdtempSync(join(tmpdir(), "desk-statement-wealth-"));
});
afterEach(() => {
  rmSync(config().dataDir, { recursive: true, force: true });
  config().wealth = previousWealth;
  config().dataDir = previousDataDir;
});

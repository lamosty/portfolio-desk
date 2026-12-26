import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archiveDailyStatement, parseFlexWealth, wealthFlowCoverage, type WealthFlows } from "../src/data/flex";
import { brokerReportedReturns, wealthSummary, type WealthPoint } from "../src/wealth";
import { dailyReturns } from "../src/web/returns";

const statement = (from: string, to: string, body: string, account = "SYNTHETIC") =>
  `<FlexQueryResponse><FlexStatements count="1"><FlexStatement accountId="${account}" fromDate="${from}" toDate="${to}"><AccountInformation currency="EUR"/>${body}</FlexStatement></FlexStatements></FlexQueryResponse>`;
const witness = (from: string, through: string, rows: WealthFlows["rows"] = []): WealthFlows =>
  ({ from, through, currency: "EUR", available: true, transactionDetail: true, rows });

test("native TWR is percent for its exact account period, never a reconstructed daily NAV", () => {
  const nav = '<ChangeInNAV fromDate="20240101" toDate="20241231" currency="BASE_SUMMARY" twr="17.5"/>';
  const parsed = parseFlexWealth(statement("20240101", "20241231", nav))!;
  expect(parsed.reportedReturn).toEqual({ from: "2024-01-01", through: "2024-12-31", twrPct: 17.5 });
  expect(parsed.dailyNav).toBeUndefined(); expect(parsed.nav).toBeUndefined();
  for (const body of [nav.replace('twr="17.5"', 'twr=""'), nav.replace('twr="17.5"', 'twr="NaN"'),
    nav.replace('twr="17.5"', 'twr="-101"'), nav.replace('currency="BASE_SUMMARY"', 'currency="USD"'),
    nav.replace('<ChangeInNAV ', '<ChangeInNAV model="A model" '), nav + nav.replace('17.5', '18.5')]) {
    expect(parseFlexWealth(statement("20240101", "20241231", body))!.reportedReturn).toBeUndefined();
  }
  expect(parseFlexWealth(statement("20240701", "20241231", nav))!.reportedReturn).toBeUndefined();
});

test("a statement's own period summary supplies its ending value; conflicting or model rows do not", () => {
  const day = '<ChangeInNAV fromDate="20261026" toDate="20261026" currency="BASE_SUMMARY" startingValue="1000" endingValue="1012.5" twr="1.25"/>';
  expect(parseFlexWealth(statement("20261026", "20261026", day))).toMatchObject({ date: "2026-10-26", nav: 1012.5 });
  for (const body of [day + day.replace('endingValue="1012.5"', 'endingValue="1013"'), day.replace('<ChangeInNAV ', '<ChangeInNAV model="A model" '),
    day.replace('toDate="20261026"', 'toDate="20261023"'), day.replace('endingValue="1012.5"', 'endingValue=""')])
    expect(parseFlexWealth(statement("20261026", "20261026", body))!.nav).toBeUndefined();
  // A Monday window that starts on Saturday: IBKR starts the summary on Monday.
  expect(parseFlexWealth(statement("20261024", "20261026", day))).toMatchObject({ date: "2026-10-26", nav: 1012.5 });
});

test("a one-day account statement is archived once by its date; longer periods are not", () => {
  const dir = mkdtempSync(join(tmpdir(), "oml-daily-statement-"));
  try {
    const day = statement("20261026", "20261026", "");
    expect(archiveDailyStatement(dir, day)).toBe(join(dir, "history", "account-20261026-20261026.xml"));
    expect(archiveDailyStatement(dir, day.replace("<AccountInformation", "<Other/><AccountInformation"))).toBeUndefined();
    expect(readFileSync(join(dir, "history", "account-20261026-20261026.xml"), "utf8")).toBe(day);
    expect(archiveDailyStatement(dir, statement("20261023", "20261026", ""))).toBeUndefined();
    expect(existsSync(join(dir, "history", "account-20261023-20261026.xml"))).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("paired income IDs do not invalidate external flows, but duplicate deposits still do", () => {
  const income = ['Broker Interest Paid', 'Broker Interest Received'].map(type =>
    `<CashTransaction transactionID="same-income" levelOfDetail="DETAIL" type="${type}" currency="EUR" amount="2" dateTime="20240110;120000"/>`).join("");
  const deposit = '<CashTransaction transactionID="deposit" levelOfDetail="DETAIL" type="Deposits/Withdrawals" currency="EUR" amount="10" dateTime="20240111;120000"/>';
  const parse = (body: string) => parseFlexWealth(statement("20240101", "20241231", `<CashTransactions>${body}</CashTransactions>`))!.flows;
  expect(parse(income + deposit)).toMatchObject({ available: true, transactionDetail: true, rows: [{ date: "2024-01-11", amount: 10 }] });
  expect(parse(income + deposit + deposit).available).toBe(false);
  expect(parse(deposit.replace("20240111", "20250111")).available).toBe(false);
  expect(parse(income.replace('type="Broker Interest Paid"', 'type="Unknown item"')).available).toBe(false);
  expect(parse(deposit.replace('levelOfDetail="DETAIL"', 'levelOfDetail="SUMMARY"')).available).toBe(false);
});

test("adjacent yearly cash witnesses cover the boundary; gaps and conflicting overlaps stay unknown", () => {
  const old = witness("2024-12-30", "2024-12-31"), next = witness("2025-01-01", "2025-01-02", [{ date: "2025-01-01", amount: 50 }]);
  expect(wealthFlowCoverage([old, next, next], "2024-12-31", "2025-01-02", "EUR")?.rows).toEqual(next.rows);
  expect(wealthFlowCoverage([old, { ...next, from: "2025-01-02" }], "2024-12-31", "2025-01-02", "EUR")).toBeUndefined();
  expect(wealthFlowCoverage([old, next, { ...next, rows: [] }], "2024-12-31", "2025-01-02", "EUR")).toBeUndefined();
  expect(wealthFlowCoverage([old, { ...next, available: false }], "2024-12-31", "2025-01-02", "EUR")).toBeUndefined();
  expect(wealthFlowCoverage([old, next], "2024-12-31", "2025-01-02", "USD")).toBeUndefined();
  const dates = ["2024-12-31", "2025-01-01"], valuations = dates.map((date, i) => ({ date, nav: i ? 160 : 100, currency: "EUR", settled: true }));
  const daily = dailyReturns({ valuations, flows: [old, next], benchmark: dates.map(date => ({ date, close: 100 })), fx: dates.map(date => ({ date, close: 1.1 })),
    sessions: dates, startDate: dates[0]!, through: dates[1]!, currency: "EUR" });
  expect(daily.portfolioPct).toBeCloseTo(10);
  const points = valuations.map(v => ({ ...v, observedAt: `${v.date}T22:00:00Z`, valuationDate: v.date, source: "flex_eod", accountKey: "synthetic", flows: [] })) as WealthPoint[];
  expect(wealthSummary(points, dates, [old, next]).dailyFlowAdjustedEstimatePct).toBe(10);
});

test("broker returns link complete native periods without overlapping years or inventing missing periods", () => {
  const a = parseFlexWealth(statement("20240101", "20241231", '<CashTransactions/><ChangeInNAV twr="20"/>'))!;
  const b = parseFlexWealth(statement("20250101", "20251231", '<CashTransactions/><ChangeInNAV twr="10"/>'))!;
  expect(brokerReportedReturns([a, b, b])).toMatchObject({ twrPct: 32, complete: true, cashFlows: { complete: true } });
  expect(brokerReportedReturns([a, b])?.linkedPeriods).toHaveLength(2);
  expect(brokerReportedReturns([a, { ...b, reportedReturn: { ...b.reportedReturn!, from: "2025-01-02" } }])?.twrPct).toBeUndefined();
  expect(brokerReportedReturns([a, b, { ...b, reportedReturn: { ...b.reportedReturn!, twrPct: 11 } }])?.complete).toBe(false);
  expect(brokerReportedReturns([a, { ...b, currency: "USD" }])?.twrPct).toBeUndefined();
  expect(brokerReportedReturns([a, { ...b, account: "OTHER-SYNTHETIC" }])?.periods).toHaveLength(1);
});

for (const boundary of [false, true]) test(`offsetting flows on ${boundary ? "a live starting valuation date" : "the ending EOD date"} retain gross evidence across overlapping witnesses`, () => {
  const dates = ["2025-01-02", "2025-01-03"], day = dates[boundary ? 0 : 1]!;
  const gross = witness(dates[0]!, dates[1]!, [{ date: day, amount: 100 }, { date: day, amount: -100 }]);
  const overlaps = [gross, { ...gross, rows: [...gross.rows].reverse() }, witness(dates[0]!, dates[1]!)];
  const coverage = wealthFlowCoverage(overlaps, dates[0]!, dates[1]!, "EUR")!;
  expect(coverage.rows).toEqual([]); expect(coverage.nonzeroFlowDates).toEqual([day]);
  const points = dates.map((date, i): WealthPoint => ({ date, valuationDate: date, observedAt: `${date}T22:00:00Z`,
    source: boundary && i === 0 ? "ibkr_live" : "flex_eod", currency: "EUR", accountKey: "synthetic", nav: i ? 110 : 100, flows: [gross] }));
  const result = wealthSummary(points, dates, overlaps);
  expect(result.twrPct).toBeUndefined();
  if (boundary) {
    expect(result.dailyFlowAdjustedEstimatePct).toBeUndefined();
    expect(result.coverage.gaps.some(g => g.reason.includes("starting valuation date"))).toBe(true);
  } else {
    expect(result.dailyFlowAdjustedEstimatePct).toBe(10);
    expect(result.flowDays).toBe(1);
  }
});

test("wealth and site return readers consume valid current-account yearly files without changing trade history", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-flex-wealth-history-")), history = join(dir, "flex/history");
  mkdirSync(history, { recursive: true });
  const yearly = '<CashTransactions/><ChangeInNAV twr="20"/>';
  writeFileSync(join(dir, "flex/latest.xml"), statement("20261001", "20261002", ""));
  writeFileSync(join(dir, "flex/trades-latest.xml"), statement("20261001", "20261002", '<Trades><Trade accountId="SYNTHETIC" tradeDate="20261001" transactionID="current" symbol="AAA"/></Trades>'));
  writeFileSync(join(history, "account-20240101-20241231.xml"), statement("20240101", "20241231", yearly));
  writeFileSync(join(history, "account-20250101-20251231.xml"), statement("20250101", "20251231", yearly.replace('twr="20"', 'twr="10"')));
  writeFileSync(join(history, "account-foreign.xml"), statement("20230101", "20231231", yearly, "OTHER-SYNTHETIC"));
  writeFileSync(join(history, "account-mixed.xml"), statement("20230101", "20231231", yearly + '<CashTransaction accountId="OTHER-SYNTHETIC"/>'));
  writeFileSync(join(history, "account-invalid.xml"), "not XML");
  try {
    const script = `import {flexWealth,flexTrades} from './src/data/flex'; import {wealthScoreboard} from './src/wealth'; import {portfolioPerformance} from './src/web/returns';
      console.log(JSON.stringify({statements:flexWealth().length,trades:flexTrades('')?.trades.length,wealth:(await wealthScoreboard()).brokerReported,site:portfolioPerformance().brokerReported}));`;
    const child = Bun.spawn([process.execPath, "-e", script], { cwd: join(import.meta.dir, ".."),
      env: { TMPDIR: process.env.TMPDIR!, PATH: process.env.PATH!, HOME: dir, DESK_DATA_DIR: dir, OML_DIR: join(dir, "absent"), DESK_ENV_FILE: join(dir, "absent.env"),
        DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR! }, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, err).toBe(0);
    const result = JSON.parse(out);
    expect(result.statements).toBe(4); expect(result.trades).toBe(1);
    expect(result.wealth).toMatchObject({ from: "2024-01-01", through: "2025-12-31", twrPct: 32, cashFlows: { complete: true } });
    expect(result.site).toEqual(result.wealth);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

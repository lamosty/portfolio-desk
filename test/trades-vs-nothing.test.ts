import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { appendTradesWeek, completedTradingWeek, linkedBrokerReturn, tradesVsNothing, tradesVsNothingWithBackfill, untouchedReturn, type TradesPeriod, type UntouchedBasket } from "../src/trades-vs-nothing";
import { wealthSummary, type WealthPoint } from "../src/wealth";
import type { Bar } from "../src/data/bars";
import type { FlexWealth, WealthFlows } from "../src/data/flex";
import type { LiveSnapshot } from "../src/data/ibkr";

const from = "2026-09-28", baseline = "2026-09-25", through = "2026-10-02";
const accountKey = createHash("sha256").update("SYNTHETIC").digest("hex");
const flows: WealthFlows = { from: baseline, through, currency: "EUR", available: true, transactionDetail: true, rows: [] };
const statement: FlexWealth = { account: "SYNTHETIC", currency: "EUR", date: through, marks: [], fx: { EUR: 1 }, flows };
const stock = { symbol: "SYNTH", currency: "EUR", secType: "STK", quantity: 1, mark: 80, valueEur: 80 };
const basket: UntouchedBasket = { currency: "EUR", cash: 20, positions: [stock], fx: { EUR: 1 }, nativeMarks: false };
const history = (symbol: string): Bar[] => symbol === "SYNTH" ? [{ date: baseline, close: 80 }, { date: through, close: 88 }] : [];
const point = (date: string, nav: number): WealthPoint => ({ date, valuationDate: date, observedAt: `${date}T21:00:00Z`,
  accountKey, currency: "EUR", source: "flex_eod", nav, flows: [flows] });
const reading = (fetchedAt: string, positions = [stock], totalCash = 20): LiveSnapshot => ({ account: "SYNTHETIC", accounts: 1,
  fetchedAt, positions: positions.map(p => ({ ...p, marketPrice: p.mark, marketValue: p.valueEur, avgCost: p.mark, unrealizedPnl: 0 })),
  baseCurrency: "EUR", netLiquidation: 100, totalCash, fx: { EUR: 1 }, fills: [] });
function fixture(run: (dataDir: string) => void) {
  const dataDir = mkdtempSync(join(tmpdir(), "desk-untouched-"));
  try { run(dataDir); } finally { rmSync(dataDir, { recursive: true, force: true }); }
}
const calculate = (dataDir: string, extra: Partial<Parameters<typeof tradesVsNothing>[0]> = {}) => tradesVsNothing({
  points: [point(baseline, 100), point(through, 106)], statements: [statement], brokerPeriods: [], summarize: wealthSummary,
  history, readings: [reading(`${from}T12:00:00Z`)], now: "2026-10-03T12:00:00Z", dataDir, persist: false, ...extra });

test("hand-computed cash and frozen basket match, with the actual exact zero-flow return", () => fixture(dataDir => {
  expect(untouchedReturn(basket, baseline, through, history).doingNothingPct).toBeCloseTo(8);
  const result = calculate(dataDir);
  expect(result.week.actualPct).toBe(6);
  expect(result.week.actualSource).toBe("wealth_points");
  expect(result.week.doingNothingPct).toBeCloseTo(8);
  expect(result.week.differencePp).toBe(-2);
  expect(result.line).toContain("this week −2.0 points (you +6.0%, untouched +8.0%)");
}));

test("a deposit changes neither the exact broker return nor the untouched basket", () => fixture(dataDir => {
  const brokerPeriods = [{ from, through, twrPct: 6, currency: "EUR" }];
  const noDeposit = calculate(dataDir, { brokerPeriods });
  const deposit = { ...flows, rows: [{ date: "2026-09-30", amount: 50 }] };
  const result = calculate(dataDir, { brokerPeriods, statements: [{ ...statement, flows: deposit }],
    points: [point(baseline, 100), { ...point(through, 159), flows: [deposit] }],
    readings: [reading(`${from}T12:00:00Z`), reading("2026-09-30T20:30:00Z", [stock], 70)] });
  expect(result.week).toEqual(noDeposit.week);
  expect(result.week.actualSource).toBe("broker_reported");
  const withoutBroker = calculate(dataDir, { statements: [{ ...statement, flows: deposit }],
    points: [point(baseline, 100), { ...point(through, 159), flows: [deposit] }] });
  expect(withoutBroker.week.actualPct).toBeUndefined();
  expect(withoutBroker.week.doingNothingPct).toBeCloseTo(8);
}));

test("selling the position never removes it from the untouched basket", () => fixture(dataDir => {
  const result = calculate(dataDir, { readings: [reading(`${from}T12:00:00Z`), reading(`${through}T21:00:00Z`, [], 106)] });
  expect(result.week.doingNothingPct).toBeCloseTo(8);
  expect(result.week.differencePp).toBe(-2);
}));

test("an expired put keeps signed intrinsic payoff, using the underlying expiry close", () => {
  const put = { ...stock, symbol: "SYNTH PUT", mark: 0.2, valueEur: 20, quantity: 1, secType: "OPT",
    option: { underlying: "SYNTH", expiry: "20261002", right: "P", strike: 1, multiplier: 100 } };
  const optionBasket = { ...basket, cash: 80, nativeMarks: true, positions: [put] };
  const bars = () => [{ date: through, close: 0.75 }];
  const result = untouchedReturn(optionBasket, baseline, through, bars);
  expect(result.doingNothingPct).toBeCloseTo(5);
  expect(result.unpricedSharePct).toBe(0);
  const short = untouchedReturn({ ...optionBasket, cash: 120, positions: [{ ...put, quantity: -1, valueEur: -20 }] }, baseline, through, bars);
  expect(short.doingNothingPct).toBeCloseTo(-5);
});

test("an open option uses the end mark; a closed option carries its last mark and is unpriced", () => {
  const option = { underlying: "SYNTH", expiry: "20261016", right: "P", strike: 1, multiplier: 100 };
  const put = { ...stock, symbol: "SYNTH PUT", quantity: 1, mark: 0.01, valueEur: 1, secType: "OPT", option };
  const b = { ...basket, cash: 99, positions: [put], nativeMarks: true };
  const start = reading(`${from}T12:00:00Z`); start.positions = [{ ...start.positions[0]!, ...put, marketPrice: 0.01 }];
  const end = { ...start, fetchedAt: `${through}T21:00:00Z`, positions: [{ ...start.positions[0]!, marketPrice: 0.03 }] };
  expect(untouchedReturn(b, baseline, through, () => [], [start, end]).doingNothingPct).toBeCloseTo(2);
  const closed = untouchedReturn(b, baseline, through, () => [], [start, { ...end, positions: [] }]);
  expect(closed.unpricedSharePct).toBe(1);
  expect(closed.doingNothingPct).toBe(0);
});

test("missing, stale or wrong-currency prices over 2% make the basket unknown", () => {
  for (const bars of [() => [], () => [{ date: "2026-10-01", close: 88 }],
    () => [{ date: through, close: 88, provenance: { source: "synthetic", currency: "USD" } }]]) {
    const result = untouchedReturn({ ...basket, nativeMarks: true }, baseline, through, bars);
    expect(result.doingNothingPct).toBeUndefined();
    expect(result.unpricedSharePct).toBe(80);
    expect(result.notKnown.join()).toContain("exceed 2%");
  }
});

test("stored end FX converts shares while starting EUR cash stays fixed", () => {
  const b = { ...basket, positions: [{ ...stock, currency: "USD" }], nativeMarks: true, fx: { EUR: 1, USD: 0.5 }, cash: 60 };
  const result = untouchedReturn(b, baseline, through, s => [{ date: through, close: s === "EURUSD" ? 2 : s === "SYNTH" ? 100 : 0 }]);
  expect(result.doingNothingPct).toBeCloseTo(10);
});

test("US holiday weeks use Tuesday after Labor Day and Thursday before Good Friday", () => {
  expect(completedTradingWeek("2026-09-12T12:00:00Z")).toEqual({ from: "2026-09-08", through: "2026-09-11", baseline: "2026-09-04" });
  expect(completedTradingWeek("2026-04-03T12:00:00Z")).toEqual({ from: "2026-03-30", through: "2026-04-02", baseline: "2026-03-27" });
  expect(completedTradingWeek("2026-10-23T19:00:00Z").through).toBe("2026-10-16");
  expect(completedTradingWeek("2026-10-23T22:00:00Z").through).toBe("2026-10-23");
});

test("the year uses the prior December Flex basket and only the exactly matching native return", () => fixture(dataDir => {
  mkdirSync(join(dataDir, "flex/history"), { recursive: true });
  writeFileSync(join(dataDir, "flex/history/account-synthetic.xml"), `<FlexStatement accountId="SYNTHETIC" toDate="20251231"><AccountInformation currency="EUR"/>
    <CashReportCurrency currency="BASE_SUMMARY" endingCash="20"/><OpenPosition levelOfDetail="SUMMARY" assetCategory="STK" symbol="SYNTH" currency="EUR" position="1" markPrice="80" positionValue="80" fxRateToBase="1"/></FlexStatement>`);
  const result = calculate(dataDir, { brokerPeriods: [{ from: "2026-01-01", through, currency: "EUR", twrPct: 6 }] });
  expect(result.year.actualSource).toBe("broker_reported");
  expect(result.year.doingNothingPct).toBeCloseTo(8);
  expect(result.year.differencePp).toBe(-2);
  expect(calculate(dataDir, { brokerPeriods: [{ from: "2026-01-01", through: "2026-10-01", currency: "EUR", twrPct: 6 }] }).year.actualPct).toBeUndefined();
}));

test("known completed weeks are saved once, private and unchanged after readings age out", () => fixture(dataDir => {
  const first = calculate(dataDir, { persist: true }), file = join(dataDir, "trades-vs-nothing.jsonl");
  const bytes = readFileSync(file, "utf8");
  expect(statSync(file).mode & 0o777).toBe(0o600);
  const again = calculate(dataDir, { persist: true, readings: [], points: [point(through, 500)] });
  expect(again.week.actualPct).toBe(first.week.actualPct);
  expect(readFileSync(file, "utf8")).toBe(bytes);
  expect(appendTradesWeek(file, { ...first.week, actualPct: 99 }, accountKey)).toBe(false);
  expect(readFileSync(file, "utf8").trim().split("\n")).toHaveLength(1);
  const next: TradesPeriod = { ...first.week, through: "2026-10-09" };
  expect(appendTradesWeek(file, next, accountKey)).toBe(true);
  expect(readFileSync(file, "utf8").startsWith(bytes)).toBe(true);
}));

test("unknown weeks and read-only calls never create history", () => fixture(dataDir => {
  calculate(dataDir, { persist: true, points: [] });
  expect(() => statSync(join(dataDir, "trades-vs-nothing.jsonl"))).toThrow();
  calculate(dataDir);
  expect(() => statSync(join(dataDir, "trades-vs-nothing.jsonl"))).toThrow();
}));

test("changing the account pin cannot compare or archive another account's returns", () => fixture(dataDir => {
  const other = { ...reading(`${from}T12:00:00Z`), account: "SYNTHETIC-OTHER" };
  const result = calculate(dataDir, { account: "SYNTHETIC-OTHER", readings: [other], persist: true });
  expect(result.week.actualPct).toBeUndefined();
  expect(result.week.doingNothingPct).toBeUndefined();
  expect(result.year.actualPct).toBeUndefined();
  expect(result.line).toContain("same selected account");
  expect(() => statSync(join(dataDir, "trades-vs-nothing.jsonl"))).toThrow();
  const mismatchedPointsOnly = calculate(dataDir, { account: "SYNTHETIC-OTHER", statements: [{ ...statement, account: "SYNTHETIC-OTHER" }], readings: [other] });
  expect(mismatchedPointsOnly.week.actualPct).toBeUndefined();
}));

test("account mismatch stops provider reads as well as the comparison", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "desk-untouched-scope-"));
  try {
    let backfills = 0;
    const result = await tradesVsNothingWithBackfill({ account: "SYNTHETIC-OTHER", points: [point(baseline, 100), point(through, 106)],
      statements: [{ ...statement, account: "SYNTHETIC-OTHER" }], brokerPeriods: [], summarize: wealthSummary,
      readings: [{ ...reading(`${from}T12:00:00Z`), account: "SYNTHETIC-OTHER" }], history, dataDir, now: "2026-10-03T12:00:00Z" },
    async () => { backfills++; });
    expect(backfills).toBe(0);
    expect(result.week.actualPct).toBeUndefined();
    expect(result.line).toContain("same selected account");
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test("the year links IBKR's year-to-date figure with the daily statements after it, across weekends only", () => {
  const st = (date: string, r: { from: string; through: string; twrPct: number }, daily = false) =>
    ({ account: "SYNTH", currency: "EUR", date, ...(daily ? { dailyReturn: { ...r, startingNav: 100, endingNav: 100 } } : { reportedReturn: r }) }) as unknown as FlexWealth;
  const statements = [
    st("2026-10-22", { from: "2026-01-01", through: "2026-10-22", twrPct: 5 }),
    st("2026-10-22", { from: "2026-10-22", through: "2026-10-22", twrPct: 9 }), // a daily inside the year-to-date figure is skipped
    st("2026-10-23", { from: "2026-10-23", through: "2026-10-23", twrPct: 1 }),
    // A Saturday-to-Monday statement reports its return from the Monday.
    st("2026-10-26", { from: "2026-10-26", through: "2026-10-26", twrPct: -2 }, true),
    st("2026-10-27", { from: "2026-10-27", through: "2026-10-27", twrPct: 0.5 }),
    st("2026-10-27", { from: "2026-10-27", through: "2026-10-27", twrPct: 0.5 }),
  ];
  const linked = linkedBrokerReturn(statements, "2026-01-01", "2026-10-27", "EUR")!;
  expect(linked.links).toBe(4);
  expect(linked.twrPct).toBeCloseTo((1.05 * 1.01 * 0.98 * 1.005 - 1) * 100, 10);
  // A missing weekday breaks the chain rather than reading as no move.
  expect(linkedBrokerReturn(statements.filter(s => s.date !== "2026-10-23"), "2026-01-01", "2026-10-27", "EUR")).toBeUndefined();
  // Conflicting copies of one day leave it unknown.
  expect(linkedBrokerReturn([...statements, st("2026-10-27", { from: "2026-10-27", through: "2026-10-27", twrPct: 0.7 })], "2026-01-01", "2026-10-27", "EUR")).toBeUndefined();
  expect(linkedBrokerReturn(statements, "2026-01-01", "2026-10-27", "USD")).toBeUndefined();
});

import { expect, test } from "bun:test";
import { buildTradingPack, csv, type PackInput } from "../scripts/trading-record-pack";
import { addDays } from "../src/mirror";
import type { FlexTrade } from "../src/data/flex";

const trade = (date: string, side: "BUY" | "SELL", quantity: number, price: number, extra: Partial<FlexTrade> = {}): FlexTrade => ({
  account: "synthetic-current", symbol: "SYNTHETIC", underlying: "SYNTHETIC", conId: 1, date, side, quantity, price,
  assetClass: "STK", currency: "USD", fxRateToBase: 0.5, realizedBase: 0, openClose: side === "BUY" ? "O" : "C", description: "Synthetic company", ...extra,
});
const prices = (currency: string, close: number) => Array.from({ length: 150 }, (_, n) => ({ date: addDays("2025-01-01", n), close, currency, source: "synthetic bars" }));
const input = (trades: FlexTrade[]): PackInput => ({ trades, from: "2025-01-01", asOf: "2025-05-25", coveredThrough: "2025-05-25", baseCurrency: "EUR", currentAccount: "synthetic-current",
  benchmark: { symbol: "SYNTHETIC-FUND", currency: "EUR", evidence: "synthetic only", bars: prices("EUR", 100) },
  prices: { SYNTHETIC: prices("USD", 20) }, nav: [{ account: "synthetic-current", date: "2025-01-22", value: 1000, currency: "EUR", source: "synthetic native NAV" }], labels: {},
});

test("reuses daily execution aggregation and FIFO ages, actual execution FX and partial open shares", () => {
  const i = input([trade("2025-01-22", "BUY", 2, 10), trade("2025-01-22", "BUY", 2, 20), trade("2025-02-01", "BUY", 2, 20), trade("2025-02-11", "SELL", 5, 30)]);
  i.marks = [{ account: "synthetic-current", instrument: "contract:1", quantity: 1, date: i.asOf, price: 40, currency: "EUR", source: "synthetic current mark" }];
  const pack = buildTradingPack(i), [first, second, sale] = pack.rows;
  expect(pack.rows).toHaveLength(3);
  expect(first).toMatchObject({ quantity: 4, executions: 2, size_pct_portfolio: 3, holding_days: 20, buy_return_pct: 100, buy_fund_return_pct: 0, buy_excess_pp: 100 });
  expect(second!.holding_days).toBe((10 + 113) / 2);
  expect(sale!.holding_days).toBe(18);
  expect(pack.summary.all.buy.observed).toBe(2);
  expect(csv(pack.rows)).not.toContain("synthetic-current");
  expect(csv(pack.rows)).not.toContain("valueBase");
});

test("account coverage ending before today's reconciled mark preserves open holding age and outcome", () => {
  const i = input([trade("2025-01-22", "BUY", 2, 10, { currency: "EUR", fxRateToBase: 1 })]);
  i.coveredThrough = "2025-05-24";
  i.accountCoverage = [{ account: "synthetic-current", from: "2025-01-01", to: i.coveredThrough, gaps: [] }];
  i.marks = [{ account: "synthetic-current", instrument: "contract:1", quantity: 2, date: i.asOf, price: 20, currency: "EUR", source: "same-day synthetic mark" }];
  const row = buildTradingPack(i).rows[0]!;
  expect(row.holding_days).toBe(123);
  expect(row.buy_return_pct).toBe(100);
  expect(row.buy_excess_pp).toBe(100);
  i.accountCoverage[0]!.gaps = [{ from: "2025-02-01", to: "2025-02-02" }];
  const gap = buildTradingPack(i).rows[0]!;
  expect(gap.holding_days).toBeNull();
  expect(gap.buy_return_pct).toBeNull();
});

test("sale outcomes use exact-day trade FX; missing future FX is not filled", () => {
  const i = input([trade("2025-01-22", "BUY", 2, 10), trade("2025-02-01", "SELL", 2, 20), trade("2025-03-03", "BUY", 1, 20, { symbol: "FX-OBSERVATION", conId: 2, fxRateToBase: 0.75 })]);
  const sale = buildTradingPack(i).rows.find(r => r.side === "SELL")!;
  expect(sale.sale_30_return_pct).toBe(50);
  expect(sale.sale_30_excess_pp).toBe(50);
  expect(sale.sale_90_return_pct).toBeNull();
  expect(sale.sale_90_fund_return_pct).toBe(0);
});

test("run-up window excludes the decision and records the signed edge-day jump", () => {
  const i = input([trade("2025-01-22", "BUY", 2, 10)]);
  i.prices.SYNTHETIC = prices("USD", 110).map((p, n) => ({ ...p, close: n === 0 ? 100 : n === 21 ? 999 : 110 }));
  const row = buildTradingPack(i).rows[0]!;
  expect(row.pre_20_return_pct).toBe(10);
  expect(row.pre_bucket).toBe("run-up");
  expect(row.pre_20_largest_move_day).toBe("2025-01-02");
  expect(row.pre_20_largest_move_pct).toBe(10);
  expect(row.pre_5_return_pct).toBe(0);
  expect(row.buy_return_pct).toBeNull();
});

test("earlier buys inform exported sales, account FIFO is isolated, and unsupported rows stay present", () => {
  const i = input([trade("2025-01-01", "BUY", 3, 10), trade("2025-02-01", "SELL", 2, 20), trade("2025-02-01", "SELL", 1, 20, { account: "synthetic-old" }), trade("2025-02-02", "BUY", 1, 2, { symbol: "SYNTHETIC-OPTION", assetClass: "OPT" })]);
  i.from = "2025-02-01";
  const pack = buildTradingPack(i);
  expect(pack.rows).toHaveLength(3);
  expect(pack.rows.find(r => r.account === "current" && r.side === "SELL")!.holding_days).toBe(31);
  expect(pack.rows.find(r => r.account === "old")!.holding_days).toBeNull();
  expect(pack.rows.find(r => r.asset_class === "OPT")!.size_pct_portfolio).toBeNull();
});

test("unfinished windows, incomplete opening inventory and missing prehistory are explicit", () => {
  const i = input([trade("2025-05-24", "SELL", 2, 20)]);
  i.prices = {};
  const pack = buildTradingPack(i), row = pack.rows[0]!;
  expect(row.holding_days).toBeNull();
  expect(row.pre_bucket).toBe("missing");
  expect(row.sale_30_return_pct).toBeNull();
  expect(row.sale_90_return_pct).toBeNull();
  expect(pack.summary.all.sale30).toMatchObject({ observed: 0, missing: 1, medianExcessPp: null, hitRatePct: null });
});

test("missing expected sessions are not compressed into a trading window or a weekday horizon", () => {
  const i = input([trade("2025-01-22", "BUY", 2, 10), trade("2025-02-01", "SELL", 2, 20)]);
  i.expectedSessions = { SYNTHETIC: i.prices.SYNTHETIC!.map(p => p.date) };
  i.prices.SYNTHETIC = i.prices.SYNTHETIC!.filter(p => p.date !== "2025-01-20");
  i.benchmark.bars = i.benchmark.bars.filter(p => p.date !== "2025-03-03");
  const [buy, sale] = buildTradingPack(i).rows;
  expect(buy!.pre_5_return_pct).toBeNull();
  expect(buy!.pre_20_return_pct).toBeNull();
  expect(sale!.sale_30_price_day).toBeNull();
});

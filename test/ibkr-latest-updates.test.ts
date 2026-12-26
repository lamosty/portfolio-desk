import { expect, test } from "bun:test";
import { freshnessProbe } from "./fixtures/freshness-runner";
const probe = (mode: string) => freshnessProbe("ibkr-latest-updates-probe", mode);

test("account downloads retain the latest net value and cash", async () => {
  const r = await probe("values");
  expect(r.netLiquidationAvailable).toBe(true);
  expect({ netLiquidation: r.netLiquidation, totalCash: r.totalCash }).toEqual({ netLiquidation: 1200, totalCash: 1090 });
});

test("a repeated holding update replaces its earlier mark", async () => {
  const r = await probe("lines");
  expect(r.positions.map((p: any) => [p.conId, p.quantity, p.marketPrice])).toEqual([[42, 10, 11]]);
});

test("a zero position update removes the holding", async () => {
  expect((await probe("zero")).positions).toEqual([]);
});

test("updates from another account cannot replace the selected account's values or holdings", async () => {
  const r = await probe("accounts");
  expect([r.baseCurrency, r.netLiquidation, r.totalCash]).toEqual(["USD", 1200, 1090]);
  expect(r.positions.map((p: any) => [p.conId, p.quantity, p.marketPrice])).toEqual([[42, 10, 11], [43, 1, 50]]);
});

test("cash uses the latest value in the net liquidation currency", async () => {
  const r = await probe("cash-currency");
  expect([r.baseCurrency, r.netLiquidation, r.totalCash]).toEqual(["USD", 1200, 1110]);
});

import { mock } from "bun:test";
import { join } from "node:path";

const root = process.argv[2]!;
process.env.DESK_DATA_DIR = root;
process.env.OML_DIR = join(root, "source");
process.env.HOME = root;
process.env.DESK_ENV_FILE = join(root, "absent.env");
globalThis.fetch = Object.assign(async () => { throw new Error("Synthetic review forbids the network"); }, { preconnect() {} });
const ib = await import("../../src/data/ibkr");
mock.module("../../src/data/ibkr", () => ({ ...ib, liveSnapshot: async () => { throw new Error("Synthetic broker disconnected"); } }));
const refresh = await import("../../src/data/flex-refresh");
mock.module("../../src/data/flex-refresh", () => ({ ...refresh, startFlexRefresh: () => undefined }));
const flex = await import("../../src/data/flex");
mock.module("../../src/data/flex", () => ({ ...flex, flexPositions: () => ({
  account: "SYNTHETIC", asOf: "2026-11-19", baseCurrency: "USD", navBase: 1000, cashBase: 0,
  positions: [{ symbol: "AAA", assetClass: "STK", currency: "USD", quantity: 10, markPrice: 100, valueBase: 1000, avgCost: 100, fxRateToBase: 1 }],
}), flexTrades: () => ({ trades: [], corporateActions: [{ account: "SYNTHETIC", date: "2026-11-20", reportingDay: "2026-11-20", symbol: "AAA", currency: "USD", assetClass: "STK", ...(process.argv[3] === "known" ? { ratio: 2 } : {}) }] }), flexClosingPositions: () => null }));
const prices = await import("../../src/data/bars");
mock.module("../../src/data/bars", () => ({ ...prices, bars: () => [{ date: "2026-11-20", open: 50, high: 50, low: 50, close: 50, complete: true,
  provenance: { source: "synthetic", adjustment: "unadjusted price; dividends unadjusted", session: "regular", currency: "USD", fetchedAt: "2026-11-20T22:00:00Z" } }] }));
const { accountView } = await import("../../src/tools/shared");
const result = await accountView();
console.log(JSON.stringify({ navBase: result.navBase, holdings: result.holdings, valuationNote: result.valuationNote }));

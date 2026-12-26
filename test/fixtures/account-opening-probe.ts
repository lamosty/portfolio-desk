import { mock } from "bun:test";
import { join } from "node:path";
// The test writes every saved file (readings, bars, level-watch observations, stress-watch state) into
// root; this probe only fixes the clock, the broker reading and the outside sources, then prints the line.
const [root, now, mode = ""] = process.argv.slice(2) as [string, string, string];
process.env.DESK_DATA_DIR = root;
process.env.OML_DIR = join(root, "source");
process.env.DESK_ENV_FILE = join(root, "absent.env");
process.env.HOME = root;
const NativeDate = Date;
globalThis.Date = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [now]), get: (target, key) => key === "now" ? () => NativeDate.parse(now) : Reflect.get(target, key) });
const position = (symbol: string, quantity: number, price: number) => ({ symbol, secType: "STK", currency: "USD", quantity, marketPrice: price, marketValue: quantity * price, avgCost: price, unrealizedPnl: 0 });
const ib = { ...await import("../../src/data/ibkr") };
mock.module("../../src/data/ibkr", () => ({ ...ib, liveSnapshot: async () => ({ account: "SYNTHETIC", fetchedAt: now, accounts: 1, baseCurrency: "EUR", netLiquidation: 5000, totalCash: 2000, fx: { EUR: 1, USD: 0.9 }, fills: [],
  positions: [position("AAA", 10, 110), position("BBB", 20, 48), position("CCC", 10, 20.4), position("DDD", 5, 30)] }) }));
const flexRefresh = { ...await import("../../src/data/flex-refresh") };
mock.module("../../src/data/flex-refresh", () => ({ ...flexRefresh, startFlexRefresh: () => undefined }));
// Only the finished-session calculation reads closing books, so this makes the fallback alone throw.
const flex = { ...await import("../../src/data/flex") };
if (mode === "throws") mock.module("../../src/data/flex", () => ({ ...flex, flexClosingPositions: () => { throw new Error("Synthetic closing-book failure"); } }));
const md = { ...await import("../../src/data/marketdata") };
mock.module("../../src/data/marketdata", () => ({ ...md, quote: async () => { throw new Error("Opening must not request market quotes"); }, earnings: async () => [] }));
// The stress watch, which the opening line reads its saved state through, imports the other two; neither is called here.
mock.module("../../src/data/hyperliquid", () => ({ hyperliquid: { quotes: async () => undefined },
  hyperliquidStressInfo: async () => { throw new Error("No live request in this probe"); }, stressIndexCoin: (symbol: string) => symbol }));
globalThis.fetch = Object.assign(async () => { throw new Error("Network forbidden in the account opening fixture"); }, { preconnect: () => {} });
const { watcherRows } = await import("../../src/web/prices");
const { readLevelObservations } = await import("../../src/site-data");
const tools = await import("../../src/tools");
const account = await tools.account(mode === "review-fx" ? { sessionDate: "2026-11-20", absolute: true } : {});
const kept = watcherRows(readLevelObservations().observations, symbol => ({ symbol, currency: "USD", continuous: symbol.endsWith("=F") || symbol.endsWith("-USD"), crypto: symbol.endsWith("-USD") }), now).map(row => row.symbol);
console.log(JSON.stringify({ openWith: account.openWith, sources: account.openWithSources, kept, ...(mode === "review-fx" ? { session: account.session } : {}) }));

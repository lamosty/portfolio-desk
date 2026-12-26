import { mock } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [root, mode = "regular"] = process.argv.slice(2) as [string, string];
process.env.DESK_DATA_DIR = root;
process.env.OML_DIR = join(root, "source");
process.env.DESK_ENV_FILE = join(root, "absent.env");
process.env.HOME = root;
const now = mode === "after-hours" ? "2026-11-16T22:00:00Z" : "2026-11-16T16:00:00Z";
const NativeDate = Date;
globalThis.Date = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [now]), get: (target, key) => key === "now" ? () => NativeDate.parse(now) : Reflect.get(target, key) });
mkdirSync(root, { recursive: true });
writeFileSync(join(root, "desk.config.json"), JSON.stringify({ ownTermsSources: ["yahoo"], bookDir: join(root, "book"), dailyPage: { instruments: { SYN: { name: "Synthetic" }, MISS: { name: "Missing" } } } }));
const old = "2026-11-13T20:00:00Z";
const observations = Object.fromEntries([
  ["SYN", 104, 100], ["MISS", 50, 50], ["EURUSD=X", 1.1, 1.1], ["BTC-USD", 102, 100], ["SPY", 100.4, 100], ["QQQ", 100.6, 100], ["USO", 98.8, 100],
].map(([sym, price, previousClose]) => [sym, { price, previousClose, at: Date.parse(sym === "MISS" || mode === "missing" ? old : now), source: "yahoo", previousCloseDate: "2026-11-13" }]));
writeFileSync(join(root, "level-watch-state.json"), JSON.stringify({ version: 1, observations }));
const ib = { ...await import("../../src/data/ibkr") };
mock.module("../../src/data/ibkr", () => ({ ...ib, liveSnapshot: async () => ({ fetchedAt: now, accounts: 1, baseCurrency: "EUR", netLiquidation: 10000, totalCash: 5600, fx: { EUR: 1, USD: 1 }, fills: [], positions: [
  { symbol: "SYN", secType: "STK", currency: "USD", quantity: 40, marketPrice: 104, marketValue: 4000, avgCost: 100, unrealizedPnl: 160 },
  { symbol: "MISS", secType: "STK", currency: "USD", quantity: 20, marketPrice: 50, marketValue: 400, avgCost: 50, unrealizedPnl: 0 },
] }) }));
const flex = { ...await import("../../src/data/flex-refresh") };
mock.module("../../src/data/flex-refresh", () => ({ ...flex, startFlexRefresh: () => undefined }));
const bars = { ...await import("../../src/data/bars") };
mock.module("../../src/data/bars", () => ({ ...bars, bars: () => [] }));
const md = { ...await import("../../src/data/marketdata") };
const fundamentalCalls: string[] = [], earningsCalls: string[] = [];
let quoteCalls = 0;
mock.module("../../src/data/marketdata", () => ({ ...md,
  quote: async () => { quoteCalls++; throw new Error("Opening must not request market quotes"); },
  earnings: async (symbol: string) => { earningsCalls.push(symbol); return [{ fiscal: "2026Q4", reportDate: "2026-11-23", dateStatus: symbol === "SYN" ? "confirmed" : "estimated", dateSource: "issuer" }]; },
}));
const fundamental = { ...await import("../../src/data/fundamentals") };
const metric = (value: number) => ({ value, facts: [] });
mock.module("../../src/data/fundamentals", () => ({ ...fundamental, fundamentals: async (symbol: string) => {
  fundamentalCalls.push(symbol);
  if (symbol === "BAD") throw new Error("Frozen unavailable peer");
  return { company: `Issuer ${symbol}`, reportingCurrency: "USD", latestQuarterEnd: "2026-09-30", valuation: { price: { value: 100, asOf: now }, priceSales: metric(5), evSales: metric(6), priceFreeCashFlow: metric(20), priceEarningsGaap: { value: null, reason: "Denominator is zero or negative" } }, ttm: { revenueGrowthPct: metric(25), operatingMarginPct: metric(15), profitBeforeTax: metric(1000), profitBeforeTaxGrowthPct: metric(20), netIncomeGrowthPct: metric(80) } };
} }));
const { cachedDataOnly } = await import("../../src/data/access");
mock.module("../../src/data/hyperliquid", () => ({ hyperliquid: { quotes: async () => { if (!cachedDataOnly()) throw new Error("Opening must not refresh perpetuals"); return mode === "after-hours" ? Object.fromEntries(["SPY", "QQQ", "USO"].map(symbol => [symbol, { price: 101, at: now, changeSinceUsClosePct: 1, label: "perpetual" }])) : undefined; } },
  // The opening line reads the stress watch's saved state, and the stress watch imports these two; neither is called.
  hyperliquidStressInfo: async () => { throw new Error("No live request in this probe"); }, stressIndexCoin: (symbol: string) => symbol }));
const pw = { ...await import("../../src/price-watch") };
mock.module("../../src/price-watch", () => ({ ...pw, savedPriceWatch: () => ({ plans: [
  { decision: { symbol: "SYN", action: "hold", exitPrice: 90 } },
  { decision: { symbol: "MISS", action: "hold" } },
  { decision: { symbol: "UNHELD", action: "sell", exitPrice: 90 } },
], total: 3 }) }));
globalThis.fetch = Object.assign(async () => { throw new Error("Network forbidden in F5 fixture"); }, { preconnect: () => {} });
const tools = await import("../../src/tools");
const account = await tools.account({});
const symbol = await tools.symbol({ symbol: "SYN", peers: ["PEER", "BAD"], withFundamentals: true });
const unchecked = await tools.symbol({ symbol: "UNHELD" });
let invalid = false;
try { await tools.symbol({ symbol: "SYN", peers: ["SYN", "PEER"] }); } catch { invalid = true; }
const watch = await tools.priceWatchTool({});
console.log(JSON.stringify({ account, symbol, unchecked, watch, fundamentalCalls, earningsCalls, quoteCalls, invalid }));

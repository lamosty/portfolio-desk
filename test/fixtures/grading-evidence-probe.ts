import { mock } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [dir, mode] = process.argv.slice(2);
process.env.DESK_DATA_DIR = dir;
process.env.OML_DIR = join(dir!, "sources");
const closureProbe = mode?.startsWith("closure-");
const fallbackProbe = mode?.includes("fallback-");
const now = Date.parse(fallbackProbe ? "2026-10-05T22:00:00Z" : closureProbe ? "2026-09-08T22:00:00Z" : "2026-10-01T15:00:00Z"), NativeDate = Date;
globalThis.Date = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [now]), get: (target, key) => key === "now" ? () => now : Reflect.get(target, key) });
mkdirSync(join(dir!, "market-history"), { recursive: true });
mkdirSync(join(dir!, "grades"), { recursive: true });
if (!mode?.startsWith("restart")) writeFileSync(join(dir!, "desk.config.json"), JSON.stringify({ benchmark: "BENCH", marketdata: { dailyBudget: 0 } }));
const provenance = { source: "synthetic-feed", adjustment: "split-adjusted price; dividends unadjusted", session: "regular", fetchedAt: "2026-10-01T22:00:00Z" };
const row = (date: string, close: number) => ({ date, close, open: close, high: close, low: close, complete: true, provenance });
const stock = [row("2026-09-28", 100), row("2026-09-29", 100), row("2026-09-30", mode === "option" ? 110 : 80)];
const benchmark = stock.map(b => row(b.date, 100));
const calendarProbe = mode === "benchmark-partial-exit" || mode === "rejected-option-expiry";
if (calendarProbe) {
  stock[2] = row("2026-09-30", mode === "benchmark-partial-exit" ? 85 : 110);
  if (mode === "rejected-option-expiry") { stock[1] = row("2026-09-29", 110); stock.push(row("2026-10-01", 110)); benchmark.push(row("2026-10-01", 100)); }
}
if (!calendarProbe && !closureProbe && !fallbackProbe && !mode?.startsWith("restart")) {
  writeFileSync(join(dir!, "market-history/bench.json"), JSON.stringify({ series: { TRADES: benchmark } }));
  writeFileSync(join(dir!, "market-history/aaa.json"), JSON.stringify({ series: { TRADES: mode === "option" ? stock : [...stock.slice(0, 2), { ...stock[2], complete: false, partial: true }] } }));
  writeFileSync(join(dir!, "ideas.jsonl"), JSON.stringify({ id: "partial", symbol: "AAA", createdAt: "2026-09-28T15:00:00Z", source: "interactive", origin: "desk", action: "buy", direction: "long", horizonDays: 10, thesis: "Synthetic partial-close regression", observationBasis: "next_common_close", exitPrice: 90, ...(mode === "option" ? { id: "option", action: "long_call", entryDate: "2026-09-28", entryPrice: 100, expiry: "2026-09-30", legs: [{ action: "buy", right: "call", strike: 100, price: 5, priceSource: "quote" }] } : {}) }) + "\n");
  if (mode !== "option") writeFileSync(join(dir!, "grades/partial.json"), JSON.stringify({ ...(mode === "partial-v2" ? { version: 2 } : {}), stock: stock.map(b => ({ date: b.date, close: b.close, open: b.open, low: b.low, high: b.high })), benchmark }));
}
if (fallbackProbe && !mode?.startsWith("restart")) {
  const bench = mode!.includes("foreign") ? "NONUS.L" : "SPY";
  const holiday = mode!.includes("holiday");
  const days = holiday ? ["2026-09-02", "2026-09-03", "2026-09-04", "2026-09-08"] : ["2026-09-30", "2026-10-01", "2026-10-02", "2026-10-05"];
  const own = days.map((date, i) => ({ ...row(date, [100, 100, 110, 55][i]!), provenance: { ...provenance, fetchedAt: "2026-10-05T22:00:00Z" } }));
  writeFileSync(join(dir!, "desk.config.json"), JSON.stringify({ benchmark: bench, marketdata: { dailyBudget: 0 } }));
  writeFileSync(join(dir!, `market-history/${bench.toLowerCase()}.json`), JSON.stringify({ series: { TRADES: own.map(b => ({ ...b, open: 100, high: 100, low: 100, close: 100 })) } }));
  writeFileSync(join(dir!, "market-history/aaa.json"), JSON.stringify({ series: { TRADES: own } }));
  writeFileSync(join(dir!, "ideas.jsonl"), JSON.stringify({ id: "fallback", symbol: "AAA", createdAt: `${days[0]}T15:00:00Z`, source: "interactive", origin: "desk", action: "long_call", direction: "long", horizonDays: 10, thesis: "Synthetic preceding-session units regression", entryDate: days[0], entryPrice: 100, expiry: holiday ? "2026-09-07" : "2026-10-03", legs: [{ action: "buy", right: "call", strike: 100, price: 5, priceSource: "quote" }] }) + "\n");
}
if (calendarProbe) {
  writeFileSync(join(dir!, "desk.config.json"), JSON.stringify({ benchmark: "SPY", marketdata: { dailyBudget: 0 } }));
  const partial = (b: typeof stock[number]) => b.date === "2026-09-30" ? { ...b, complete: false, partial: true } : b;
  writeFileSync(join(dir!, "market-history/spy.json"), JSON.stringify({ series: { TRADES: benchmark.map(partial) } }));
  writeFileSync(join(dir!, "market-history/aaa.json"), JSON.stringify({ series: { TRADES: mode === "rejected-option-expiry" ? stock.map(partial) : stock } }));
  writeFileSync(join(dir!, "ideas.jsonl"), JSON.stringify({ id: "calendar", symbol: "AAA", createdAt: "2026-09-28T15:00:00Z", source: "interactive", origin: "desk", action: "buy", direction: "long", horizonDays: 10, thesis: "Synthetic rejected-session regression", observationBasis: "next_common_close", exitPrice: 90,
    ...(mode === "rejected-option-expiry" ? { action: "long_call", entryDate: "2026-09-28", entryPrice: 100, expiry: "2026-09-30", legs: [{ action: "buy", right: "call", strike: 100, price: 5, priceSource: "quote" }] } : {}) }) + "\n");
  writeFileSync(join(dir!, "grades/calendar.json"), JSON.stringify({ version: 2, stock: mode === "benchmark-partial-exit" ? stock.map(b => b.date === "2026-09-30" ? { ...row(b.date, 80), complete: false } : b) : stock, benchmark }));
}
if (closureProbe) {
  const rejected = mode!.includes("weekend") ? "2026-09-06" : "2026-09-07";
  const foreign = mode!.includes("foreign");
  const bench = foreign ? "NONUS.L" : "SPY";
  const own = [row("2026-09-03", 100), row("2026-09-04", 100), row("2026-09-08", 85)];
  const market = [row("2026-09-03", 500), row("2026-09-04", 500), { ...row(rejected, 500), complete: false, partial: true }, row("2026-09-08", 550)];
  if (mode === "closure-foreign-valid") own.splice(2, 0, row("2026-09-07", 85));
  writeFileSync(join(dir!, "desk.config.json"), JSON.stringify({ benchmark: bench, marketdata: { dailyBudget: 0 } }));
  writeFileSync(join(dir!, `market-history/${bench.toLowerCase()}.json`), JSON.stringify({ series: { TRADES: market } }));
  writeFileSync(join(dir!, "market-history/aaa.json"), JSON.stringify({ series: { TRADES: mode!.includes("option") ? [...own.slice(0, 2), { ...row(rejected, 110), complete: false, partial: true }, row("2026-09-08", 110)] : own } }));
  writeFileSync(join(dir!, "ideas.jsonl"), JSON.stringify({ id: "closure", symbol: "AAA", createdAt: "2026-09-03T15:00:00Z", source: "interactive", origin: "desk", action: "buy", direction: "long", horizonDays: 10, thesis: "Synthetic closure-placeholder regression", observationBasis: "next_common_close", exitPrice: 90,
    ...(mode!.includes("option") ? { action: "long_call", entryDate: "2026-09-04", entryPrice: 100, expiry: rejected, legs: [{ action: "buy", right: "call", strike: 100, price: 5, priceSource: "quote" }] } : {}) }) + "\n");
}
mock.module("../../src/data/ibkr", () => ({ liveSnapshot: async () => ({ fetchedAt: new Date().toISOString(), accounts: 1, baseCurrency: "USD", netLiquidation: 1000, totalCash: 1000, fx: { USD: 1 }, positions: [], fills: [] }) }));
const unavailable = async () => ({ unavailable: "Synthetic unavailable" });
// marketdata eagerly imports bet-card discovery even when this probe never calls it.
mock.module("../../src/data/ibkr-market", () => ({ waitForIBKRMarket: async <T>(run: () => Promise<T>) => run(), cachedOptionResolution: () => undefined, ibkrBetCardChain: unavailable, ibkrBetCardContractDetails: unavailable, ibkrOptionExpirations: unavailable, cachedIBKRQuote: () => undefined, ibkrQuote: unavailable, ibkrEuroQuote: unavailable, ibkrOptionQuote: unavailable, ibkrOptionChain: unavailable, ibkrBars: unavailable }));
globalThis.fetch = (async () => { throw new Error("Synthetic grading fixture must not fetch"); }) as unknown as typeof fetch;
await import("../../src/server");

import { writeCheckPair } from "./check-pair";
import { mock } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const dir = mkdtempSync(join(tmpdir(), "desk-price-evidence-"));
writeCheckPair(join(dir, "desk"), ["AAA"]);
process.env.DESK_DATA_DIR = join(dir, "desk"); process.env.OML_DIR = join(dir, "source");
const now = Date.parse(process.argv[2]?.startsWith("foreign-calendar") ? "2026-09-24T23:00:00Z" : process.argv[2] === "stale-weekend" ? "2026-10-11T12:00:00Z" : process.argv[2] === "stale-holiday" ? "2026-11-29T12:00:00Z" : "2026-10-05T00:00:00Z"), NativeDate = Date;
globalThis.Date = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [now]), get: (target, key) => key === "now" ? () => now : Reflect.get(target, key) });
mkdirSync(join(dir, "desk", "market-history"), { recursive: true });
writeFileSync(join(dir, "desk", "desk.config.json"), JSON.stringify({ benchmark: "BENCH", marketdata: { dailyBudget: 0 } }));
const provenance = { source: "synthetic-feed", adjustment: "split-adjusted price; dividends unadjusted", currency: "USD", session: "regular", fetchedAt: "2026-10-02T22:00:00Z", volumeBasis: "synthetic trades" };
const row = (date: string, close: number) => ({ date, close, open: close, high: close, low: close, volume: 100, complete: true, volumeComplete: true, provenance });
const save = (symbol: string, bars: object[]) => writeFileSync(join(dir, "desk", "market-history", `${symbol.toLowerCase()}.json`), JSON.stringify({ series: { TRADES: bars } }));
save("BENCH", [row("2026-09-30", 100), row("2026-10-01", 101), row("2026-10-02", 102)]);
save("AAA", [row("2026-09-30", 40), { ...row("2026-10-02", 999), complete: false, volumeComplete: false }]);
if (process.argv[2]?.startsWith("foreign-calendar")) {
  const evidence = { ...provenance, currency: "EUR", calendar: "venue_unverified", fetchedAt: "2026-09-24T22:00:00Z" };
  save("AAA", [{ ...row("2026-09-21", 100), provenance: evidence },
    ...(process.argv[2] === "foreign-calendar-partial" ? [{ ...row("2026-09-23", 999), complete: false, volumeComplete: false, provenance: evidence }] : [])]);
  save("BENCH", [21,22,23,24].map(day => ({ ...row(`2026-09-${day}`, 500), provenance: { ...provenance, fetchedAt: "2026-09-24T22:00:00Z" } })));
}
if (process.argv[2]?.startsWith("shared-metadata")) {
  save("SPY", [row("2026-10-02", 102)]);
  save("QQQ", [row("2026-10-02", 103)]);
  if (process.argv[2] === "shared-metadata-mixed") save("IWM", [{ ...row("2026-10-02", 104), provenance: { ...provenance, source: "second-synthetic-feed", currency: "EUR" } }]);
}
if (["stale-weekend", "stale-holiday"].includes(process.argv[2]!)) {
  const recent = [row("2026-10-05", 100), row("2026-10-06", 101), row("2026-10-07", 102)].map(b => ({ ...b, provenance: { ...provenance, fetchedAt: "2026-10-07T22:00:00Z" } }));
  const history = process.argv[2] === "stale-holiday" ? [row("2026-11-24", 100), row("2026-11-25", 101)].map(b => ({ ...b, provenance: { ...provenance, fetchedAt: "2026-11-25T22:00:00Z" } })) : recent;
  for (const symbol of ["BENCH", "SPY", "QQQ", "AAA"]) save(symbol, history);
}
mock.module("../../src/data/ibkr", () => ({ liveSnapshot: async () => ({ fetchedAt: "2026-10-05T00:00:00Z", accounts: 1, baseCurrency: "USD", netLiquidation: 1000, totalCash: 500, fx: { USD: 1, EUR: 1.1 }, positions: [{ symbol: "AAA", secType: "STK", currency: "EUR", quantity: 1, marketPrice: 44, marketValue: 44 }], fills: [] }) }));
const unavailable = async () => ({ unavailable: "Synthetic unavailable" });
// marketdata eagerly imports bet-card discovery even when this probe never calls it.
mock.module("../../src/data/ibkr-market", () => ({ waitForIBKRMarket: async <T>(run: () => Promise<T>) => run(), cachedOptionResolution: () => undefined, ibkrBetCardChain: unavailable, ibkrBetCardContractDetails: unavailable, ibkrOptionExpirations: unavailable, cachedIBKRQuote: () => undefined, ibkrEuroQuote: unavailable, ibkrOptionQuote: unavailable, ibkrOptionChain: unavailable, ibkrBars: unavailable,
  ibkrQuote: async (symbol: string) => ({ value: symbol === "FICS" ? { symbol, source: "marketdata", last: 20, bid: 19, ask: 21, updated: "2026-10-02T20:15:00Z" } : { symbol, source: "ibkr", last: 10, bid: 9, ask: 11, lastTradeAt: "2026-10-02T19:59:30Z", updated: "2026-10-02T19:59:30Z", receivedAt: "2026-10-05T00:00:00Z", fieldTimes: { bid: "2026-10-05T00:00:00Z", ask: "2026-10-05T00:00:01Z" } } }) }));
globalThis.fetch = (async () => { throw new Error("Synthetic fixture must not fetch"); }) as unknown as typeof fetch;
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
await import("../../src/server");

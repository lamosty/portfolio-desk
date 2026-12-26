import { mock } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2]!;
process.env.DESK_DATA_DIR = process.argv[4] ?? join(dir, "desk");
process.env.OML_DIR = join(dir, "sources");
process.env.MARKETDATA_API_TOKEN = "synthetic-token";
process.env.TMPDIR = dir;
mkdirSync(process.env.DESK_DATA_DIR, { recursive: true });
if (!existsSync(join(process.env.DESK_DATA_DIR, "desk.config.json"))) writeFileSync(join(process.env.DESK_DATA_DIR, "desk.config.json"), JSON.stringify({ timeZone: "Europe/Berlin", benchmark: "SPY", riskFreeRate: 0.04, marketdata: { dailyBudget: 100, reserveFloor: 0 } }));
const now = Date.parse(process.argv[3] === "post-release" ? "2026-10-09T15:00:00Z" : process.argv[3] === "release-day" ? "2026-10-08T15:00:00Z" : process.argv[3] === "ny-midnight" ? "2026-10-02T00:30:00Z" : "2026-10-01T15:00:00Z");
const NativeDate = Date;
globalThis.Date = new Proxy(NativeDate, {
  construct: (target, args) => Reflect.construct(target, args.length ? args : [now]),
  get: (target, key) => key === "now" ? () => now : Reflect.get(target, key),
});
const history = join(dir, "sources/data/market-history");
mkdirSync(history, { recursive: true });
const prices = [{ date: "2026-09-23", close: 100 }, { date: "2026-09-24", close: 100 }, { date: "2026-09-25", close: 113.4 }, { date: "2026-09-28", close: 102 }, { date: "2026-09-29", close: 100 }, { date: "2026-09-30", close: 100 }];
for (const sym of ["aaa", "spy"]) writeFileSync(join(history, `${sym}.json`), JSON.stringify({ series: { TRADES: prices.map((r) => ({ ...r, open: r.close, high: r.close, low: r.close, volume: 100 })) } }));
mock.module("../../src/data/ibkr", () => ({ liveSnapshot: async () => ({ fetchedAt: new Date().toISOString(), accounts: 1, baseCurrency: "USD", netLiquidation: 100000, totalCash: 85000, fx: { USD: 1 }, fills: [], positions: [{ symbol: "AAA", secType: "STK", currency: "USD", quantity: 150, marketPrice: 100, marketValue: 15000, avgCost: 100, unrealizedPnl: 0 }] }) }));
const stamp = (date: string) => Date.parse(`${date}T12:00:00Z`) / 1000;
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  if (url.hostname.includes("sec.gov")) return Response.json(url.pathname.includes("company_tickers") ? {} : { filings: { recent: {} } });
  if (url.pathname.includes("earnings")) {
    if (process.argv[3] === "outage") return Response.json({ s: "error", errmsg: "synthetic earnings outage" });
    if (process.argv[3] === "empty-earnings") return Response.json({ s: "no_data" });
    return Response.json({ s: "ok", fiscalYear: [2026, 2026, 2026], fiscalQuarter: [2, 1, 3], reportDate: [stamp("2026-09-24"), stamp("2026-09-29"), stamp("2026-10-19")], reportTime: ["after market close", "before market open", "during market hours"], estimatedEPS: [1, 2, 3], reportedEPS: [1.2, null, null], currency: ["USD", "USD", "USD"], surpriseEPSpct: [999, null, null], updated: [now / 1000, now / 1000, now / 1000] });
  }
  if (url.pathname.includes("chain")) {
    const side = url.searchParams.get("side") === "put" ? "put" : "call";
    const strikes = [90, 100, 110], expiry = process.argv[3] === "post-release" ? "2026-10-20" : "2026-10-16";
    const optionDate = expiry.slice(2).replaceAll("-", "");
    return Response.json({ s: "ok", optionSymbol: strikes.map((k) => `AAA${optionDate}${side === "put" ? "P" : "C"}${String(k * 1000).padStart(8, "0")}`), expiration: strikes.map(() => stamp(expiry)), dte: strikes.map(() => 15), side: strikes.map(() => side), strike: strikes, iv: strikes.map(() => 0.3), delta: strikes.map(() => side === "call" ? 0.5 : -0.5), underlyingPrice: strikes.map(() => 100), bid: strikes.map(() => 2), ask: strikes.map(() => 2.2), updated: strikes.map(() => now / 1000) });
  }
  if (url.pathname.includes("quotes")) return Response.json({ s: "ok", bid: [2], ask: [2.2], iv: [0.3], updated: [now / 1000] });
  throw new Error("Unexpected fixture request");
}) as typeof fetch;
await import("../../src/server");

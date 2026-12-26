import {seedContractEvidence} from "./option-contract-evidence";
import { mock } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2]!;
process.env.DESK_DATA_DIR = join(dir, "desk");
process.env.OML_DIR = join(dir, "sources");
process.env.MARKETDATA_API_TOKEN = "synthetic-token";
mkdirSync(join(dir, "desk"), { recursive: true });
writeFileSync(join(dir, "desk/desk.config.json"), JSON.stringify({ benchmark: "SPY", riskFreeRate: 0.04, marketdata: { dailyBudget: 100, reserveFloor: 0 } }));
const now = Date.parse("2026-09-30T15:00:00Z");
const NativeDate = Date;
globalThis.Date = new Proxy(NativeDate, {
  construct: (target, args) => Reflect.construct(target, args.length ? args : [now]),
  get: (target, key) => key === "now" ? () => now : Reflect.get(target, key),
});
const history = join(dir, "sources/data/market-history");
mkdirSync(history, { recursive: true });
for (const sym of ["aaa", "spy"]) writeFileSync(join(history, `${sym}.json`), JSON.stringify({ series: { TRADES: [{ date: "2026-09-29", close: 100 }] } }));
mock.module("../../src/data/ibkr", () => ({ liveSnapshot: async () => ({ fetchedAt: new Date().toISOString(), accounts: 1, baseCurrency: "USD", netLiquidation: 1000, totalCash: 1000, fx: { USD: 1 }, fills: [], positions: [] }) }));
const strikes = [80, 90, 100, 110, 120];
seedContractEvidence(process.env.DESK_DATA_DIR!,strikes.flatMap(k=>["C","P"].map(right=>`AAA261030${right}${String(k*1000).padStart(8,"0")}`)));
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  if (url.pathname.includes("chain")) {
    const side = url.searchParams.get("side") === "put" ? "put" : "call";
    return Response.json({ s: "ok", optionSymbol: strikes.map((k) => `AAA261030${side === "put" ? "P" : "C"}${String(k * 1000).padStart(8, "0")}`), expiration: strikes.map(() => 1793332800), dte: strikes.map(() => 30), side: strikes.map(() => side), strike: strikes, iv: strikes.map(() => 0.3), delta: strikes.map((k) => k === 100 ? 0.5 : 0.2), underlyingPrice: strikes.map(() => 100) });
  }
  const strike = Number(url.pathname.match(/([CP])(\d{8})/)?.[2]) / 1000;
  if (!strikes.includes(strike)) throw new Error("Unexpected fixture request");
  const mid = strike === 100 ? 6 : 2;
  writeFileSync(join(dir, "quote-requested"), "yes");
  return Response.json({ s: "ok", bid: [mid - 0.1], ask: [mid + 0.1], mid: [mid], iv: [0.3], underlyingPrice: [100], updated: [now / 1000] });
}) as typeof fetch;
await import("../../src/server");

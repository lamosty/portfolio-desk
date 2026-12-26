import {seedContractEvidence} from "./option-contract-evidence";
import { mock } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// The parent owns this temporary directory; no real account or paid provider is used.
const dir = process.argv[2]!;
process.env.DESK_DATA_DIR = join(dir, "desk");
process.env.OML_DIR = join(dir, "oml");
process.env.MARKETDATA_API_TOKEN = "test-token";
// Synthetic settings belong to this isolated fixture, not the public defaults or owner settings.
mkdirSync(join(dir, "desk"), { recursive: true });
writeFileSync(join(dir, "desk", "desk.config.json"), JSON.stringify({ benchmark: "SPY", riskFreeRate: 0.04, marketdata: { dailyBudget: 100, reserveFloor: 0 } }));
const now = Date.parse("2026-09-30T15:00:00Z");
const NativeDate = Date;
globalThis.Date = new Proxy(NativeDate, {
  construct: (target, args) => Reflect.construct(target, args.length ? args : [now]),
  get: (target, key) => key === "now" ? () => now : Reflect.get(target, key),
});
const history = join(dir, "oml", "data", "market-history");
mkdirSync(history, { recursive: true });
for (const sym of ["aaa", "spy"]) writeFileSync(join(history, `${sym}.json`), JSON.stringify({ series: { TRADES: [{ date: "2026-09-29", close: 100 }] } }));
mock.module("../../src/data/ibkr", () => ({ liveSnapshot: async () => ({ fetchedAt: new Date().toISOString(), accounts: 1, baseCurrency: "USD", netLiquidation: 1000, totalCash: 1000, fx: { USD: 1 }, fills: [], positions: [] }) }));
const strikes = [100, 110, 120, 130, 140, 150, 160, 165, 170, 175, 180, 185];
const symbols = strikes.map((k) => `AAA261030C${String(k * 1000).padStart(8, "0")}`);
seedContractEvidence(process.env.DESK_DATA_DIR!,symbols);
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  if (url.pathname.includes("chain")) return Response.json({ s: "ok", optionSymbol: symbols, expiration: strikes.map(() => 1793332800), dte: strikes.map(() => 30), side: strikes.map(() => "call"), strike: strikes, iv: strikes.map(() => 0.3), delta: strikes.map(() => 0.5), underlyingPrice: strikes.map(() => 100) });
  const index = symbols.findIndex((s) => url.pathname.includes(s));
  if (index < 0) throw new Error("Unexpected quote request");
  const stale = index === 1;
  const missingSides = index === 2 || index === 8 || index === 9;
  const model = index === 3;
  const noTime = index === 5;
  const bid = index === 6 ? 8 : index === 7 ? 1 : index === 10 ? 2 : index === 11 ? 0.5 : index === 0 ? 5 : 3;
  const ask = index === 6 ? 10 : index === 7 ? 2 : index === 10 ? 2.2 : index === 11 ? 0.7 : index === 0 ? 3 : 5;
  const mid = index === 6 || index === 8 ? 9 : index === 7 || index === 9 ? 1.5 : index === 10 ? 2.1 : index === 11 ? 0.6 : 4;
  return Response.json({ s: "ok", bid: [model || missingSides ? null : bid], ask: [model || missingSides ? null : ask], mid: [model ? null : mid], iv: [0.3], underlyingPrice: [100], updated: [model || noTime ? null : (now - (stale ? 301_000 : 0)) / 1000] });
}) as typeof fetch;
await import("../../src/server");

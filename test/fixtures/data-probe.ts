import {seedContractEvidence} from "./option-contract-evidence";
import { mock } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LiveSnapshot } from "../../src/data/ibkr";

// An isolated process keeps provider stubs and the account/config caches out of other tests.
const dir = mkdtempSync(join(tmpdir(), "desk-data-probe-"));
process.env.DESK_DATA_DIR = join(dir, "desk");
process.env.OML_DIR = join(dir, "oml");
process.env.MARKETDATA_API_TOKEN = "test-token";
// Synthetic settings belong to this isolated fixture, not the public defaults or owner settings.
mkdirSync(join(dir, "desk"), { recursive: true });
writeFileSync(join(dir, "desk", "desk.config.json"), JSON.stringify({ benchmark: "SPY", riskFreeRate: 0.04, marketdata: { dailyBudget: 100, reserveFloor: 0 } }));
const history = join(dir, "oml", "data", "market-history");
mkdirSync(history, { recursive: true });
let clock = Date.parse("2026-09-30T15:00:00Z");
Date.now = () => clock;
if(process.argv[2]==="options")seedContractEvidence(process.env.DESK_DATA_DIR!,["AAA261030C00100000","AAA261030C00110000"]);
let calls = 0;
const snapshot: LiveSnapshot = {
  fetchedAt: "2026-09-30T15:00:00Z", accounts: 1, baseCurrency: "EUR", netLiquidation: 1000,
  totalCash: 500, fx: { EUR: 1, USD: 0.8 }, fills: [],
  positions: [{ symbol: "AAA", secType: "STK", currency: "USD", quantity: 5, marketPrice: 100, marketValue: 500, avgCost: 100, unrealizedPnl: 0 }],
};
mock.module("../../src/data/ibkr", () => ({ liveSnapshot: async () => { calls++; return snapshot; } }));
const rows = Array.from({ length: 260 }, (_, i) => ({ date: new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10), close: 100 }));
for (const name of ["aaa", "spy"]) writeFileSync(join(history, `${name}.json`), JSON.stringify({ series: { TRADES: rows } }));
const mode = process.argv[2];
const requests: string[] = [];
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  requests.push(url.search);
  if (mode === "nulls") return Response.json({ s: "ok", bid: [null], ask: [null], mid: [null], iv: [null], delta: [null], updated: [null] });
  if (url.pathname.includes("earnings")) return Response.json({ s: "error", errmsg: "forced earnings failure" });
  if (url.pathname.includes("chain")) return Response.json({ s: "ok", optionSymbol: ["AAA261030C00100000", "AAA261030C00110000"], expiration: [1793386800, 1793386800], dte: [30, 30], side: ["call", "call"], strike: [100, 110], iv: [0.3, 0.3], delta: [0.5, 0.2], underlyingPrice: [100, 100], updated: [clock / 1000, clock / 1000] });
  const second = url.pathname.includes("C00110000");
  return Response.json({ s: "ok", bid: [second ? 1 : 3], ask: [second ? 2 : 5], mid: [second ? 1.5 : 4], iv: [0.3], ...(mode === "options" ? { underlyingPrice: [100] } : {}), updated: [clock / 1000] });
}) as typeof fetch;
try {
  const tools = await import("../../src/tools");
  let result: unknown;
  if (mode === "fx") {
    snapshot.fx = { EUR: 1 };
    result = await tools.account({});
  } else if (mode === "base") {
    snapshot.positions[0]!.currency = "EUR";
    snapshot.fx = {};
    result = await tools.account({});
  } else if (mode === "ttl") {
    await tools.account({});
    clock += 61_000;
    snapshot.positions[0]!.marketValue = 250;
    const symbol = await tools.symbol({ symbol: "AAA" });
    const scan = await tools.scan({ preset: "momentum", universe: "holdings" });
    result = { calls, heldWeightPct: symbol.heldWeightPct, scanWeight: scan.rows[0]?.heldWeightPct };
  } else if (mode === "earnings") {
    result = await tools.whatsNew({ peek: true });
  } else if (mode === "nulls") {
    const { optionQuote } = await import("../../src/data/marketdata");
    result = await optionQuote("AAA261030C00100000");
  } else if (mode === "options") {
    const chain = await tools.optionChainTool({ symbol: "AAA", side: "call" });
    snapshot.fx = { EUR: 1 };
    const calc = await tools.optionsCalc({ symbol: "AAA", strategy: "call_debit_spread", strike: 100, secondStrike: 110, contracts: 2 });
    result = { chain, calc, requests };
  } else throw new Error("Unknown probe mode");
  console.log(JSON.stringify(result));
} finally {
  rmSync(dir, { recursive: true, force: true });
}

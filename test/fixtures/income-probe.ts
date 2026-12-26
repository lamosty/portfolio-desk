import { mock } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "desk-income-"));
process.env.DESK_DATA_DIR = join(dir, "desk");
process.env.OML_DIR = join(dir, "oml");
process.env.MARKETDATA_API_TOKEN = "test-token";
// Synthetic settings belong to this isolated fixture, not the public defaults or owner settings.
mkdirSync(join(dir, "desk"), { recursive: true });
writeFileSync(join(dir, "desk", "desk.config.json"), JSON.stringify({ benchmark: "SPY", riskFreeRate: 0.04, marketdata: { dailyBudget: 100, reserveFloor: 0 } }));
mkdirSync(join(dir, "oml"), { recursive: true });
const now = Date.parse("2026-09-30T15:00:00Z");
const NativeDate = Date;
globalThis.Date = new Proxy(NativeDate, {
  construct: (target, args) => Reflect.construct(target, args.length ? args : [now]),
  get: (target, key) => key === "now" ? () => now : Reflect.get(target, key),
});
const mode = process.argv[2];
if (mode === "legacy") {
  mkdirSync(join(dir, "desk", "cache", "earnings"), { recursive: true });
  writeFileSync(join(dir, "desk", "cache", "earnings", "AAA.json"), JSON.stringify({ fetched: "2026-09-30", fetchedAt: new Date().toISOString(), rows: [{ reportDate: "2026-10-05", fiscal: "2026Q3", reportTime: "after close", reportedEPS: null, estimatedEPS: 1 }] }));
}
const stock = (symbol: string, quantity: number, currency = "USD") => ({ symbol, secType: "STK", currency, quantity, marketPrice: 100, marketValue: quantity * 100, avgCost: 100, unrealizedPnl: 0 });
const call = (symbol: string, quantity: number) => ({ ...stock(`${symbol}-CALL`, quantity), secType: "OPT", option: { underlying: symbol, right: "C", strike: 100, expiry: "20261016", multiplier: 100 } });
mock.module("../../src/data/ibkr", () => ({ liveSnapshot: async () => {
  if (mode === "account-fail") throw new Error("forced broker gap");
  return { fetchedAt: new Date().toISOString(), accounts: 1, baseCurrency: "EUR", netLiquidation: 100000, totalCash: 25000, fx: mode === "fx" ? { EUR: 1 } : { EUR: 1, USD: 0.8 }, fills: [],
    positions: [stock("AAA", 250), call("AAA", -1), stock("BBB", 99), stock("CCC", 200), call("CCC", -2), stock("DDD", 75), stock("DDD", 75), stock("EEE", 150, "EUR"), stock("FFF", -200)] };
} }));
const requests: { path: string; query: string }[] = [];
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  requests.push({ path: url.pathname, query: url.search });
  const stamp = (day: string) => Date.parse(`${day}T12:00:00Z`) / 1000;
  if (url.pathname.includes("earnings")) {
    if (mode === "earnings-fail") return Response.json({ s: "error", errmsg: "forced income earnings gap" });
    return Response.json({ s: "ok", reportDate: [stamp("2026-09-30"), stamp("2026-10-05"), stamp("2026-10-20"), stamp("2026-11-26")], fiscalYear: [2026, 2026, 2026, 2026], fiscalQuarter: [2, 3, 4, 4], reportTime: ["before open", "after close", "before open", "after close"], estimatedEPS: [1, 1, 1, 1], reportedEPS: [1.2, null, null, null] });
  }
  if (!url.pathname.includes("chain")) throw new Error("Income must use cached chains, not per-contract quotes");
  const side = url.searchParams.get("side")!;
  const sym = url.pathname.split("/").filter(Boolean).at(-1)!;
  const row = (day: string, strike: number, extra = {}) => ({ optionSymbol: `${sym}-${day}-${side}-${strike}`, expiration: stamp(day), side, strike, underlyingPrice: 100, delta: side === "call" ? 0.25 : -0.25, bid: 2, ask: 2.2, updated: now / 1000, ...extra });
  const rows = [row("2026-10-07", 90), row("2026-10-14", 95), row("2026-10-30", 100, { bid: 1, updated: now / 1000 - 30 }), row("2026-10-30", 100), row("2026-11-25", 105), row("2026-11-26", 110),
    row("2026-10-30", 115, { updated: now / 1000 - 301 }), row("2026-10-30", 120, { bid: 5, ask: 3 }), row("2026-10-30", 125, { updated: null }), row("2026-10-30", 130, { bid: null }), row("2026-10-30", 135, { bid: 0 }), row("2026-10-30", 140, { underlyingPrice: null }), row("2026-10-30", 145, { delta: null }), row("2026-10-30", 150, { side: side === "call" ? "put" : "call" })];
  const columns: Record<string, unknown> = { s: "ok" };
  for (const key of Object.keys(rows[0]!)) columns[key] = rows.map((r) => (r as Record<string, unknown>)[key]);
  return Response.json(columns);
}) as typeof fetch;
if (mode === "mcp") {
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  await import("../../src/server");
} else {
  try {
    const { optionChainTool } = await import("../../src/tools");
    const args = mode === "preview" || mode === "account-fail" ? { income: "covered_call" as const } : mode === "cash-only" ? { income: "short_put" as const, cashPctNav: 10 } : mode === "covered" ? { income: "covered_call" as const, fetch: true } : { income: "short_put" as const, symbols: ["aaa", "AAA"], cashPctNav: 10, fetch: true };
    const result = await optionChainTool(args);
    console.log(JSON.stringify({ result, requests }));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

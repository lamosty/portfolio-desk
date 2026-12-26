import { mock } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const mode = process.argv[2];
const dir = mkdtempSync(join(tmpdir(), "desk-chart-fixture-"));
process.env.DESK_DATA_DIR = join(dir, "desk"); process.env.OML_DIR = join(dir, "source");
process.env.MARKETDATA_API_TOKEN = "synthetic-token";
const now = Date.parse("2026-10-01T15:00:00Z"), NativeDate = Date;
globalThis.Date = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [now]), get: (target, key) => key === "now" ? () => now : Reflect.get(target, key) });
mkdirSync(join(dir, "desk"), { recursive: true });
writeFileSync(join(dir, "desk", "desk.config.json"), JSON.stringify({ benchmark: "BENCH", universesFile: "universes.json", marketdata: { dailyBudget: 100, reserveFloor: 0 } }));
writeFileSync(join(dir, "desk", "universes.json"), JSON.stringify({ universes: { synthetic: ["AAA", "BBB", "CCC", "DDD", "AAA"] }, universeMeta: { synthetic: { label: "Synthetic basket" } } }));
const rows: any[] = [];
function contract(expiration: string, side: "call" | "put", strike: number, openInterest: number, gamma?: number, updated = "2026-10-01T15:00:00Z") {
  const optionSymbol = `AAA${expiration.replaceAll("-", "").slice(2)}${side === "call" ? "C" : "P"}${String(strike * 1000).padStart(8, "0")}`;
  return { optionSymbol, expiration, side, strike, openInterest, gamma, iv: .2, underlyingPrice: 100, updated };
}
rows.push(contract("2026-10-02", "call", 100, 10, .01), contract("2026-10-02", "put", 100, 20, .02), contract("2026-10-02", "call", 110, 40, .03), contract("2026-10-02", "put", 110, 10, .01), contract("2026-10-09", "call", 100, 5, .02), contract("2026-10-09", "put", 100, 5, .04), contract("2026-10-16", "call", 100, 0), contract("2026-10-16", "put", 100, 0));
rows.push(contract("2026-10-23", "call", 100, 99999, 1), contract("2026-10-23", "put", 100, 99999, 1), contract("2026-09-30", "call", 100, 99999, 1), contract("2026-10-02", "call", 100, 99999, 1, "2026-10-01T14:00:00Z"), contract("2026-10-23", "put", 120, 99999, 1, "2026-10-01T14:59:00Z"));
if (mode === "front-stale") for (const row of rows.filter((r) => r.expiration === "2026-10-02")) row.updated = "2026-10-01T14:59:00Z";
if (mode === "missing") rows[2].gamma = null;
if (mode === "spot") rows[2].underlyingPrice = 101;
if (["flip", "flip-missing-iv", "flat", "no-flip", "double", "tails", "zero-time"].includes(mode ?? "")) {
  rows.length = 0;
  const strikes = mode === "double" ? [90, 100, 110] : [100, 110];
  for (const strike of strikes) for (const side of ["call", "put"] as const) {
    const oi = mode === "double" ? (side === "call" ? (strike === 100 ? 100 : 0) : (strike !== 100 ? 200 : 0))
      : mode === "flat" ? 10 : mode === "no-flip" ? (side === "call" ? 20 : 10) : (side === "call" ? (strike === 100 ? 10 : 0) : (strike === 110 ? 10 : 0));
    rows.push({ ...contract("2026-10-31", side, strike, oi, .01), expirationTime: "2026-10-31T15:00:00Z" });
  }
  if (mode === "tails") for (const strike of [1, 10000]) for (const side of ["call", "put"] as const) rows.push({ ...contract("2026-10-31", side, strike, 0), expirationTime: "2026-10-31T15:00:00Z" });
  if (mode === "zero-time") for (const row of rows) { row.expiration = "2026-10-01"; row.expirationTime = "2026-10-01T15:00:00Z"; }
  if (mode === "flip-missing-iv") rows[0].iv = null;
}
if (mode === "negative") for (const row of rows) row.gamma = row.side === "call" ? .005 : .05;
if (mode === "round") {
  rows.length = 0;
  for (const strike of [100, 110, 120, 130]) for (const side of ["call", "put"] as const) rows.push(contract("2026-10-31", side, strike, side === "call" ? 1 : 0, .00000049));
}
const chainDir = join(dir, "source", "data", "options-chain", "AAA"); mkdirSync(chainDir, { recursive: true });
writeFileSync(join(chainDir, "2026-10-01.json"), JSON.stringify({ asOf: "2026-10-01T15:00:00Z", underlyingPrice: 100, underlyingAsOf: "2026-10-01T15:00:00Z", greeksProvenance: { source: "provider" }, contracts: rows.map((r) => ({ ...r, occSymbol: r.optionSymbol, right: r.side === "call" ? "C" : "P", impliedVolatility: r.iv, quoteAsOf: r.updated })) }));
const dates: string[] = [];
for (let day = "2026-09-30"; dates.length < 61; day = new NativeDate(Date.parse(day) - 864e5).toISOString().slice(0, 10)) {
  const weekday = new NativeDate(day).getUTCDay(); if (weekday > 0 && weekday < 6) dates.unshift(day);
}
const barDir = join(dir, "source", "data", "market-history"); mkdirSync(barDir, { recursive: true });
for (const [symbol, close] of [["AAA", 110], ["BBB", 90], ["CCC", 80], ["DDD", 140], ["BENCH", 100]] as const) {
  let bars = dates.map((date) => ({ date, close: date === "2026-09-30" ? close : 100 }));
  if (symbol === "CCC") bars = bars.slice(0, -1);
  if (symbol === "DDD") bars = bars.slice(-2);
  writeFileSync(join(barDir, `${symbol.toLowerCase()}.json`), JSON.stringify({ series: { TRADES: bars } }));
}
mock.module("../../src/data/ibkr", () => ({ liveSnapshot: async () => ({ fetchedAt: new Date().toISOString(), accounts: 1, baseCurrency: "USD", netLiquidation: 1000, totalCash: 1000, fx: { USD: 1 }, positions: [], fills: [] }) }));
globalThis.fetch = (async (input: string | URL | Request) => {
  if (mode === "stored") throw new Error("Stored positioning and daily themes must not fetch");
  const url = new URL(String(input));
  let payload: Record<string, unknown>;
  if (url.pathname.includes("/chain/")) {
    if (url.searchParams.get("mode") !== "cached" || url.searchParams.get("nonstandard") !== "false" || /bid|ask|mid/.test(url.searchParams.get("columns") ?? "") || !url.searchParams.get("columns")?.includes("gamma")) throw new Error("Positioning must request standard cached Greeks without prices");
    payload = Object.fromEntries(Object.keys(rows[0]!).map((key) => [key, rows.map((r) => key === "expiration" || key === "updated" ? Date.parse(key === "expiration" ? r.expirationTime ?? r.expiration : r[key]) / 1000 : r[key])]));
  } else if (url.pathname.includes("/earnings/")) {
    payload = { reportDate: [Date.parse("2026-09-29") / 1000], reportedEPS: [1], reportTime: [mode === "timing" ? null : "after market close"], fiscalYear: [2026], fiscalQuarter: [3] };
  } else if (url.pathname.includes("/candles/D/")) {
    payload = { t: [Date.parse("2026-09-30") / 1000, Date.parse("2026-10-01") / 1000], c: [100, 110] };
  } else if (url.pathname.includes("/candles/1/")) {
    const day = url.searchParams.get("from")!;
    if (day === "2026-09-30" && mode === "failure") throw new Error("Synthetic anchor session failure");
    const previous = day === "2026-09-30";
    payload = { t: [Date.parse(`${day}T12:00:00Z`) / 1000, Date.parse(`${day}T13:30:00Z`) / 1000, Date.parse(`${day}T13:31:00Z`) / 1000, Date.parse(`${day}T14:59:00Z`) / 1000],
      h: [99999, previous ? 8 : 12, previous ? 12 : 24, 99999], l: [99999, previous ? 4 : 8, previous ? 8 : 16, 99999], c: [99999, previous ? 6 : 10, previous ? 10 : 20, 99999], v: [99999, 100, previous ? 100 : 300, 99999] };
    if (previous) for (const key of ["t", "h", "l", "c", "v"]) (payload[key] as unknown[]).pop();
    if (mode === "volume") (payload.v as unknown[])[2] = null;
  } else throw new Error("Unexpected synthetic request");
  return Response.json({ s: "ok", ...payload }, { headers: { "x-api-ratelimit-consumed": "1" } });
}) as unknown as typeof fetch;
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
await import("../../src/server");

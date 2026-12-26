import {seedContractEvidence} from "./option-contract-evidence";
import { mock } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const mode = process.argv[2];
const dir = mkdtempSync(join(tmpdir(), "desk-option-rv-"));
process.env.DESK_DATA_DIR = join(dir, "desk"); process.env.OML_DIR = join(dir, "source");
process.env.MARKETDATA_API_TOKEN = "synthetic-token";
let now = Date.parse(mode === "early" ? "2026-11-27T18:00:00Z" : mode === "boundary" ? "2026-10-02T15:00:00Z" : "2026-10-01T15:00:00Z"); const NativeDate = Date;
globalThis.Date = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [now]), get: (target, key) => key === "now" ? () => now : Reflect.get(target, key) });
mkdirSync(join(dir, "desk"), { recursive: true });
writeFileSync(join(dir, "desk", "desk.config.json"), JSON.stringify({ benchmark: "BENCH", riskFreeRate: .04, marketdata: { dailyBudget: 100, reserveFloor: 0 } }));
const after = (day: string, n: number) => new Date(Date.parse(day) + n * 864e5).toISOString().slice(0, 10);
const quotes = (day: string, callIV: number, putIV: number, timestamp = `${day}T20:00:00Z`) => [20, 40].flatMap((n) => ["call", "put"].flatMap((side) => [100, side === "call" ? 110 : 90].map((strike) => ({ optionSymbol: `AAA-${n}-${side}-${strike}`, expiration: after(day, n), dte: n, side, strike, iv: side === "call" ? callIV : putIV, delta: (strike === 100 ? .5 : .25) * (side === "call" ? 1 : -1), underlyingPrice: 100, updated: timestamp }))));
const source = mode === "owned" ? join(dir, "desk", "options-chain", "AAA") : join(dir, "source", "data", "options-chain", "AAA"); mkdirSync(source, { recursive: true });
for (const [day, iv] of [...(mode === "boundary" ? [["2025-09-30", .15] as const] : []), ["2026-09-25", .1], ["2026-09-28", .2], ["2026-09-29", .3], ["2026-09-30", .2]] as const) {
  writeFileSync(join(source, `${day}.json`), JSON.stringify({ asOf: `${day}T20:00:00Z`, underlyingPrice: 100, greeksProvenance: { source: "provider" }, contracts: quotes(day, iv, iv).map((r) => ({ occSymbol: r.optionSymbol, expiration: r.expiration, right: r.side === "call" ? "C" : "P", strike: r.strike, impliedVolatility: r.iv, delta: r.delta, quoteAsOf: r.updated })) }));
}
writeFileSync(join(source, "2026-09-24.json"), "malformed synthetic source snapshot");
const dates: string[] = [];
for (let day = mode === "early" ? "2026-11-27" : "2026-09-30"; dates.length < 61; day = after(day, -1)) { const weekday = new Date(day).getUTCDay(); if (weekday > 0 && weekday < 6 && day !== "2026-11-26") dates.unshift(day); }
const bars = dates.map((date, i) => ({ date, close: i === 0 ? 100 : 100 * Math.exp(.1) }));
if (mode === "refresh") bars.push({ date: "2026-10-01", close: 1000000 }); // unavailable future close at the frozen intraday quote time
const barDir = mode === "owned" ? join(dir, "desk", "market-history") : join(dir, "source", "data", "market-history"); mkdirSync(barDir, { recursive: true });
for (const sym of ["aaa", "bench"]) writeFileSync(join(barDir, `${sym}.json`), JSON.stringify({ series: { TRADES: bars } }));
mock.module("../../src/data/ibkr", () => ({ liveSnapshot: async () => ({ fetchedAt: new Date().toISOString(), accounts: 1, baseCurrency: "USD", netLiquidation: 1000, totalCash: 1000, fx: { USD: 1 }, positions: [], fills: [] }) }));
globalThis.fetch = (async (input: string | URL | Request) => {
  if (mode === "zero" || mode === "owned") throw new Error("Stored mode must not fetch paid data");
  const url = new URL(String(input));
  if (url.pathname.includes("/chain/")) {
    if (url.searchParams.get("expiration") === "all" && (url.searchParams.get("mode") !== "cached" || /bid|ask|mid/.test(url.searchParams.get("columns") ?? ""))) throw new Error("Broad refresh must use cached Greeks without price columns");
    let rows = quotes(new Date(now).toISOString().slice(0, 10), .2, .3, new Date(now).toISOString());
    if (mode === "calc") rows = rows.map(r => ({ ...r, optionSymbol: `AAA${r.expiration.slice(2).replaceAll("-","")}${r.side === "call" ? "C" : "P"}${String(r.strike*1000).padStart(8,"0")}` }));
    if (url.searchParams.get("side")) rows = rows.filter((r) => r.side === url.searchParams.get("side"));
    if(mode==="calc")seedContractEvidence(process.env.DESK_DATA_DIR!,rows.map(r=>r.optionSymbol));
    const columns = Object.fromEntries(Object.keys(rows[0]!).map((k) => [k, rows.map((r) => k === "expiration" ? Date.parse(r.expiration) / 1000 : k === "updated" ? now / 1000 : r[k as keyof typeof r]) ]));
    return Response.json({ s: "ok", ...columns }, { headers: { "x-api-ratelimit-consumed": "1" } });
  }
  if (url.pathname.includes("/stocks/earnings/")) return Response.json({ s: "ok", reportDate: [Date.parse("2026-10-20T12:00:00Z") / 1000], fiscalYear: [2026], fiscalQuarter: [3], reportTime: ["after market close"], estimatedEPS: [1], reportedEPS: [null], currency: ["USD"] }, { headers: { "x-api-ratelimit-consumed": "1" } });
  if (url.pathname.includes("/options/quotes/")) return Response.json({ s: "ok", bid: [3], ask: [5], mid: [4], iv: [.2], delta: [.5], ...(mode === "calc" ? { underlyingPrice: [100] } : {}), updated: [now / 1000] }, { headers: { "x-api-ratelimit-consumed": "1" } });
  throw new Error("Unexpected synthetic request");
}) as unknown as typeof fetch;
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
if (mode === "retention") {
  const md = await import("../../src/data/marketdata");
  const first = md.optionRelativeValue("AAA", { current: quotes("2026-10-01", .2, .3, new Date(now).toISOString()).map((r) => ({ ...r, side: r.side as "call" | "put", multiplier: 100, multiplierSource: "standard_contract_filter" as const })) });
  now += 864e5;
  const second = md.optionRelativeValue("AAA", { current: quotes("2026-10-02", .2, .3, new Date(now).toISOString()).map((r) => ({ ...r, side: r.side as "call" | "put", multiplier: 100, multiplierSource: "standard_contract_filter" as const })) });
  const stored = md.optionRelativeValue("AAA");
  console.log(JSON.stringify({ first: first.referenceIV, second: second.referenceIV, stored: stored.referenceIV, retained: stored.coverage.retainedDeskSessions }));
} else await import("../../src/server");

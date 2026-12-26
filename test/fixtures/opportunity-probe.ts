import { mock } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "desk-opportunity-"));
// The frozen market clock must not consult real desk processes' SEC pacing timestamps.
process.env.TMPDIR = dir;
process.env.DESK_DATA_DIR = join(dir, "desk");
process.env.OML_DIR = join(dir, "oml");
process.env.MARKETDATA_API_TOKEN = "test-token";
// Synthetic settings belong to this isolated fixture, not the public defaults or owner settings.
mkdirSync(join(dir, "desk"), { recursive: true });
writeFileSync(join(dir, "desk", "desk.config.json"), JSON.stringify({ benchmark: "SPY", riskFreeRate: 0.04, marketdata: { dailyBudget: 100, reserveFloor: 0 } }));
let clock = Date.parse("2026-09-30T15:00:00Z");
const NativeDate = Date;
globalThis.Date = new Proxy(NativeDate, {
  construct: (target, args) => Reflect.construct(target, args.length ? args : [clock]),
  get: (target, key) => key === "now" ? () => clock : Reflect.get(target, key),
});
const history = join(dir, "oml", "data", "market-history");
mkdirSync(history, { recursive: true });
const daily = [{ date: "2026-09-24", close: 100 }, { date: "2026-09-25", close: 110 }, { date: "2026-09-28", close: 99 }, { date: "2026-09-29", close: 99 }];
for (const name of ["aaa", "spy"]) writeFileSync(join(history, `${name}.json`), JSON.stringify({ series: { TRADES: daily } }));
mock.module("../../src/data/ibkr", () => ({ liveSnapshot: async () => ({ fetchedAt: new Date().toISOString(), accounts: 1, baseCurrency: "EUR", netLiquidation: 1000, totalCash: 600, fx: { EUR: 1, USD: 0.8 }, fills: [], positions: [{ symbol: "AAA", secType: "STK", currency: "USD", quantity: 5, marketPrice: 100, marketValue: 500, avgCost: 100, unrealizedPnl: 0 }] }) }));
const mode = process.argv[2];
let requests = 0;
let reportRequests = 0;
let optionTime: number | undefined;
let quarter = 3;
let estimate = 1;
let actual: number | null = 1.2;
let reportDay = "2026-09-25";
const unix = (s: string) => Date.parse(s) / 1000;
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  requests++;
  if (url.hostname.includes("sec.gov")) return Response.json(url.pathname.includes("company_tickers") ? {} : { filings: { recent: {} } });
  if (url.pathname.includes("earnings")) {
    reportRequests++;
    return Response.json({ s: "ok", fiscalYear: [2026], fiscalQuarter: [quarter], reportDate: [unix(`${reportDay}T04:00:00Z`)], reportTime: ["before open"], estimatedEPS: [estimate], reportedEPS: [actual], currency: ["USD"], surpriseEPSpct: [999], updated: [clock / 1000] });
  }
  if (url.pathname.includes("chain")) return Response.json({ s: "ok", optionSymbol: ["AAA261016C00100000", "AAA261016C00100000", "AAA261016P00095000"], expiration: [1792180800, 1792180800, 1792180800], side: ["call", "call", "put"], strike: [100, 100, 95], volume: [10, 10, 30], openInterest: [20, 20, 0], updated: [(optionTime ?? clock) / 1000, (optionTime ?? clock) / 1000, (optionTime ?? clock) / 1000], underlyingPrice: [100, 100, 100] });
  if (url.pathname.includes("candles/D")) return Response.json({ s: "ok", t: daily.map((b) => unix(`${b.date}T04:00:00Z`)), c: daily.map((b) => b.close) });
  if (url.pathname.includes("candles/1")) {
    const date = url.searchParams.get("from")!;
    const v = date === "2026-09-30" ? 20 : 10;
    const count = date === "2026-09-30" ? 91 : 90;
    return Response.json({ s: "ok", t: Array.from({ length: count }, (_, i) => unix(`${date}T13:30:00Z`) + i * 60), v: Array(count).fill(v) });
  }
  throw new Error("Unexpected source path");
}) as typeof fetch;
if (mode === "mcp") {
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  await import("../../src/server");
} else {
  try {
    const tools = await import("../../src/tools");
    const md = await import("../../src/data/marketdata");
    let result: unknown;
    if (mode === "plan") {
      result = { plan: await tools.optionChainTool({ activity: true, symbols: ["aaa", "AAA", "BBB"] }), requests };
    } else if (mode === "activity") {
      const args = { activity: true, universe: "holdings" as const, fetch: true };
      const first = await tools.optionChainTool(args);
      await tools.optionChainTool(args);
      const files = readdirSync(join(dir, "desk", "cache", "options-activity", "AAA"));
      result = { first, files, requests };
    } else if (mode === "stale-activity") {
      clock += 60_000; optionTime = clock - 20_000;
      await md.optionActivity("AAA", "2026-09-30", "2026-11-13");
      clock += 60_000; optionTime -= 20_000;
      await md.optionActivity("AAA", "2026-09-30", "2026-11-14");
      const saved = JSON.parse(readFileSync(join(dir, "desk", "cache", "options-activity", "AAA", "2026-09-30.json"), "utf8"));
      result = { latest: saved.quoteTimes.latest, expiryEnd: saved.expiryRange.to };
    } else if (mode === "revision" || mode === "history") {
      const first = await md.earnings("AAA", { refresh: true });
      clock += 20 * 60_000;
      quarter = 4; estimate = 2; actual = null;
      const rolled = await md.earnings("AAA", { refresh: true });
      clock += 20 * 60_000;
      if (mode === "history") { quarter = 3; estimate = 1.25; } else estimate = 2.25;
      const revised = await md.earnings("AAA", { refresh: true });
      result = { first, rolled, revised, observations: readFileSync(join(dir, "desk", "cache", "earnings", "AAA-estimates.jsonl"), "utf8").trim().split("\n").length };
    } else if (mode === "ttl") {
      actual = null; reportDay = "2026-09-30";
      await md.earnings("AAA");
      clock += 16 * 60_000;
      actual = 1.2;
      result = { rows: await md.earnings("AAA"), reportRequests };
    } else if (mode === "earnings" || mode === "earnings-fallback") {
      if (mode === "earnings-fallback") rmSync(join(history, "aaa.json"));
      result = await tools.earningsTool({ symbols: ["AAA", "AAA"], recentDays: 10 });
    } else if (mode === "delayed") {
      clock += 30 * 60_000;
      const today = await md.intradayCandles("AAA", "2026-09-30");
      const history = await md.intradayCandles("AAA", "2026-09-29");
      result = { todayBars: today.length, todayLast: today.at(-1)?.time, historyBars: history.length };
    } else if (mode === "volume") {
      result = await tools.symbol({ symbol: "AAA", withVolume: true, volumeSessions: 2 });
    } else throw new Error("Unknown probe mode");
    console.log(JSON.stringify(result));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

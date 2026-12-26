import { mock } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LiveSnapshot } from "../../src/data/ibkr";

// An isolated process keeps provider stubs and the account/config caches out of other tests.
// Every symbol here is invented.
const dir = mkdtempSync(join(tmpdir(), "desk-earnings-flood-"));
const data = join(dir, "desk");
process.env.DESK_DATA_DIR = data;
process.env.OML_DIR = join(dir, "oml");
process.env.MARKETDATA_API_TOKEN = "test-token";
mkdirSync(data, { recursive: true });
mkdirSync(join(dir, "oml", "data", "market-history"), { recursive: true });
writeFileSync(join(data, "desk.config.json"), JSON.stringify({ benchmark: "SPY", riskFreeRate: 0.04, marketdata: { dailyBudget: 1000, reserveFloor: 0 } }));
// The results-dates cache stamps `new Date()`, which ignores a replaced Date.now, so the fixture's
// clock starts at the real time and only moves forward.
let clock = Date.now();
Date.now = () => clock;
const snapshot: LiveSnapshot = {
  fetchedAt: new Date(clock).toISOString(), accounts: 1, baseCurrency: "EUR", netLiquidation: 1000,
  totalCash: 500, fx: { EUR: 1, USD: 0.8 }, fills: [],
  positions: [
    { symbol: "AAA", secType: "STK", currency: "USD", quantity: 5, marketPrice: 100, marketValue: 500, avgCost: 100, unrealizedPnl: 0 },
    // Escrow-style line: a non-US-style symbol with no value.
    { symbol: "ZZZ.ESC", secType: "STK", currency: "USD", quantity: 40, marketPrice: 0, marketValue: 0, avgCost: 1, unrealizedPnl: -40 },
    // A US-style symbol with no value, so only the value test keeps it out.
    { symbol: "ZZZQ", secType: "STK", currency: "USD", quantity: 40, marketPrice: 0, marketValue: 0, avgCost: 1, unrealizedPnl: -40 },
  ],
};
mock.module("../../src/data/ibkr", () => ({ liveSnapshot: async () => snapshot }));
const mode = process.argv[2];
const requests: string[] = [];
let status = 400;
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  requests.push(url.pathname);
  if (url.pathname.includes("/earnings/")) {
    if (mode === "account") return Response.json({ s: "ok", reportDate: [] });
    // One invented future results date, more than ten days out, so the cache stays fresh for seven days.
    if (status === 200) return Response.json({ s: "ok", reportDate: [Math.floor((clock + 40 * 864e5) / 1000)], fiscalYear: [2027], fiscalQuarter: [1],
      reportTime: ["before market open"], estimatedEPS: [1.11], reportedEPS: [null], currency: ["USD"], updated: [Math.floor(clock / 1000)] });
    return Response.json({ s: "error", errmsg: `forced ${status}` }, { status });
  }
  return Response.json({ s: "ok" });
}) as typeof fetch;
const earningsRequests = () => requests.filter(p => p.includes("/earnings/"));
try {
  let result: unknown;
  if (mode === "account") {
    writeFileSync(join(data, "agreements.json"), "{}");
    const { account } = await import("../../src/tools/account");
    await account({});
    const withWeights = earningsRequests().slice();
    // No NAV: every weight is null, which today's filter lets through.
    // Eight days on, the saved results dates of the real holding are due again.
    requests.length = 0; clock += 8 * 864e5; snapshot.netLiquidation = 0;
    const view = await account({});
    result = { withWeights, nullWeights: earningsRequests(), weights: view.holdings.map(h => [h.symbol, h.weightPct]) };
  } else if (mode === "refusal") {
    status = Number(process.argv[3]);
    const { earnings } = await import("../../src/data/marketdata");
    const attempt = async (refresh = false) => { try { await earnings("ZZZQ", { refresh }); return "ok"; } catch (e) { return (e as Error).message; } };
    const first = await attempt();
    const second = await attempt(true);
    const afterSecond = earningsRequests().length;
    clock += 6 * 864e5;
    const sixDays = await attempt();
    const afterSixDays = earningsRequests().length;
    clock += 864e5 + 60_000;
    await attempt();
    const file = join(data, "cache", "earnings-refused.json");
    let mode600: boolean | undefined;
    try { mode600 = (statSync(file).mode & 0o777) === 0o600; } catch { mode600 = undefined; }
    result = { first, second, sixDays, afterSecond, afterSixDays, afterSevenDays: earningsRequests().length, mode600,
      saved: (() => { try { return Object.keys(JSON.parse(readFileSync(file, "utf8"))); } catch { return []; } })() };
  } else if (mode === "cached") {
    // Good rows are cached, then a refresh is refused and remembered: cached rows still answer.
    const { earnings } = await import("../../src/data/marketdata");
    const { withCachedData } = await import("../../src/data/access");
    status = 200;
    const fetched = (await earnings("ZZZQ")).length;
    status = 400;
    let refused = "ok";
    try { await earnings("ZZZQ", { refresh: true }); } catch (e) { refused = (e as Error).message; }
    const afterRefusal = earningsRequests().length;
    clock += 864e5;
    const fresh = (await earnings("ZZZQ")).length;
    const cacheOnly = (await withCachedData(() => earnings("ZZZQ"))).length;
    let again = "ok";
    try { await earnings("ZZZQ", { refresh: true }); } catch (e) { again = (e as Error).message; }
    result = { fetched, refused, fresh, cacheOnly, again, afterRefusal, requests: earningsRequests().length };
  } else throw new Error("Unknown probe mode");
  console.log(JSON.stringify(result));
} finally {
  rmSync(dir, { recursive: true, force: true });
}

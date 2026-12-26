import { mock } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import recorded from "./ibkr-market-ticks.json";

const dir = process.argv[2]!;
process.env.DESK_DATA_DIR = dir;
process.env.OML_DIR = join(dir, "sources");
process.env.MARKETDATA_API_TOKEN = "synthetic-token";
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ marketdata: { dailyBudget: 100 }, ibkr: { timeoutMs: 1000 } }));
const now = Date.parse("2026-10-01T14:00:00Z");
const NativeDate = Date;
globalThis.Date = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [now]), get: (target, key) => key === "now" ? () => now : Reflect.get(target, key) });
const original = { ...await import("@stoqey/ib") };
const { EventName: E, SecType } = original;
let brokenFarm = false, stallConnects = 0;
let active = 0, maximumLines = 0, connects = 0, disconnects = 0, paid = 0, marketRequests = 0;
const clientIds: number[] = [], historical: unknown[][] = [], optionLocalSymbols: string[] = [];
class FixtureIB extends EventEmitter {
  subscriptions = new Set<number>();
  connect(id: number) { clientIds.push(id); connects++; if (stallConnects > 0) { stallConnects--; return this; } queueMicrotask(() => { this.emit(E.nextValidId, 1); if (brokenFarm) this.emit(E.info, "HMDS data farm connection is broken:ushmds", 2105); }); return this; }
  disconnect() { disconnects++; this.emit(E.error, new Error("Synthetic socket shutdown"), 504, -1); return this; }
  reqMarketDataType() { return this; }
  reqMktData(id: number, c: any, generic: string, snapshot: boolean, regulatory: boolean) {
    if (regulatory || snapshot) throw new Error("No fee-bearing or unsupported generic snapshot");
    this.subscriptions.add(id); active++; maximumLines = Math.max(maximumLines, active); marketRequests++;
    if (c.secType === SecType.OPT) optionLocalSymbols.push(String(c.localSymbol));
    setTimeout(() => {
      if (c.symbol === "LINES") { this.emit(E.error, new Error("Synthetic market-data line limit"), 101, id); return; }
      if (c.symbol === "NONE") { this.emit(E.error, new Error("Synthetic permission missing"), 354, id); return; }
      this.emit(E.marketDataType, id, c.symbol === "DELAY" ? 3 : c.symbol === "FROZEN" ? 2 : 1);
      const opt = c.secType === SecType.OPT;
      for (const [field, value] of c.symbol === "ZERO" ? [[1, 0], [2, 0], [4, -1]] : opt && c.symbol === "NOQUOTE" ? [[1, -1], [2, -1]] : opt ? recorded.option : recorded.stock) this.emit(E.tickPrice, id, field, value);
      for (const [field, value] of recorded.sizes) this.emit(E.tickSize, id, field, c.symbol === "ZERO" ? 0 : value);
      this.emit(E.tickString, id, 45, "1790863140");
      if (opt && c.symbol !== "NOIV") this.emit(E.tickOptionComputation, id, ...recorded.model);
      if (opt && ["LASTONLY", "REVOKED"].includes(c.symbol)) {
        this.emit(E.tickPrice, id, 1, -1);
        this.emit(E.tickPrice, id, 2, -1);
      }
    }, 5);
    return this;
  }
  cancelMktData(id: number) { if (this.subscriptions.delete(id)) active--; return this; }
  reqContractDetails(id: number, c: any) {
    queueMicrotask(() => {
      if (c.secType === SecType.STK) this.emit(E.contractDetails, id, { contract: { ...c, conId: 11 } });
      else for (const [n, strike] of [90, 95, 100, 105, 110].entries()) this.emit(E.contractDetails, id, { contract: { ...c, conId: 100 + n, strike, multiplier: 100, localSymbol: `${c.symbol} 261002C${String(strike * 1000).padStart(8, "0")}` } });
      if (c.secType === SecType.OPT) this.emit(E.contractDetails, id, { contract: { ...c, conId: 777, strike: 100, multiplier: 100, localSymbol: `${c.symbol}1 261002C00100000` } }); // Adjusted deliverable, despite a 100 multiplier.
      this.emit(E.contractDetailsEnd, id);
    });
    return this;
  }
  reqSecDefOptParams(id: number) { queueMicrotask(() => { this.emit(E.securityDefinitionOptionParameter, id, "SMART", 11, "TESTCO", "100", ["20261002", "20261030"], [90, 95, 100, 105, 110]); this.emit(E.securityDefinitionOptionParameterEnd, id); }); return this; }
  reqHistoricalData(...args: any[]) {
    historical.push(args); const [id, , , , barSize] = args;
    queueMicrotask(() => { for (const row of barSize === "1 day" ? recorded.daily : recorded.minute) this.emit(E.historicalData, id, ...row); this.emit(E.historicalData, id, "finished", -1, -1, -1, -1, -1); });
    return this;
  }
  cancelHistoricalData() { return this; }
}
mock.module("@stoqey/ib", () => ({ ...original, IBApi: FixtureIB }));
globalThis.fetch = (async (input: string | URL | Request) => {
  paid++;
  const path = new URL(String(input)).pathname;
  const chainSymbol = path.includes("NOQUOTE") ? "NOQUOTE" : "NOIV";
  if (path.includes("chain")) return Response.json({ s: "ok", optionSymbol: [90, 95, 100, 105, 110].map((k) => `${chainSymbol}261002C${String(k * 1000).padStart(8, "0")}`), expiration: [1790899200, 1790899200, 1790899200, 1790899200, 1790899200], dte: [1, 1, 1, 1, 1], side: ["call", "call", "call", "call", "call"], strike: [90, 95, 100, 105, 110], iv: [.3, .3, .3, .3, .3], delta: [.4, .4, .4, .4, .4], underlyingPrice: [100, 100, 100, 100, 100], updated: [now / 1000, now / 1000, now / 1000, now / 1000, now / 1000] }, { headers: { "x-api-ratelimit-consumed": "1" } });
  return Response.json({ s: "ok", last: [90], bid: [89], ask: [91], updated: [now / 1000] }, { headers: { "x-api-ratelimit-consumed": "1" } });
}) as typeof fetch;
const md = await import("../../src/data/marketdata");
if (process.argv[3] === "audit") {
  process.env.DESK_IBKR_CLIENT_ID = "93";
  const { config } = await import("../../src/config"); config();
  const { withCachedData, withSymbolRefresh } = await import("../../src/data/access");
  const before = JSON.stringify(readdirSync(dir, { recursive: true }).sort());
  await withCachedData(() => md.quote("TESTCO")).catch(() => undefined);
  md.cachedQuote("ABSENT");
  const after = JSON.stringify(readdirSync(dir, { recursive: true }).sort());
  const cachedConnects = connects;
  await withSymbolRefresh("POST", () => md.quote("POST"));
  const postConnects = connects - cachedConnects;
  process.env.DESK_DEMO = "1";
  const { ibkrQuote } = await import("../../src/data/ibkr-market");
  await ibkrQuote("DEMOGUARD");
  const demoConnects = connects - cachedConnects - postConnects;
  delete process.env.DESK_DEMO;
  const lastOnly = await md.optionQuote("LASTONLY261002C00100000");
  const underlying = await md.optionChain("NOIV", { dte: 0, side: "call", strikeRange: [100, 100] });
  console.log(JSON.stringify({ cachedConnects, postConnects, demoConnects, unchanged: before === after, lastOnlySource: lastOnly.source, underlyingAt: underlying[0]?.fieldTimes?.underlyingPrice, ids: [...new Set(clientIds)] }));
  process.exit(0);
}
if (process.argv[3] === "stall") {
  // Frozen Date.now keeps any backoff in force, so this mode runs in its own process.
  const option = await md.optionQuote("QQQ261002P00100000");
  let before = connects; stallConnects = 1;
  const retried = await md.quote("RETRIED"); const retriedConnects = connects - before;
  before = connects; stallConnects = 2;
  const stalled = await md.quote("STALLED"); const stalledConnects = connects - before;
  before = connects;
  const held = await md.quote("HELD"); const heldConnects = connects - before;
  const { createHash } = await import("node:crypto");
  const { existsSync } = await import("node:fs");
  const refusalSaved = existsSync(join(dir, "cache", "ibkr-market", createHash("sha1").update("unavailable:quote:STALLED").digest("hex") + ".json"));
  console.log(JSON.stringify({ optionLocalSymbols, optionSymbol: option.optionSymbol, optionSource: option.source, retried: retried.source, retriedConnects, stalled: [stalled.source, stalled.fallbackReason], stalledConnects, held: [held.source, held.fallbackReason], heldConnects, refusalSaved }));
  process.exit(0);
}
const live = await md.quote("TESTCO"); const cached = await md.quote("TESTCO");
const delayed = await md.quote("DELAY"), frozen = await md.quote("FROZEN"), none = await md.quote("NONE"), zero = await md.quote("ZERO");
const chain = await md.optionChain("TESTCO", { dte: 0, side: "call", strikeRange: [90, 110] });
const option = await md.optionQuote("TESTCO261002C00100000");
const hybrid = await md.optionChain("NOIV", { dte: 0, side: "call", strikeRange: [90, 110] });
const emptyChain = await md.optionChain("NOQUOTE", { dte: 0, side: "call", strikeRange: [90, 110] });
const daily = await md.dailyCloses("TESTCO", "2026-09-29", "2026-09-30");
const minute = await md.intradayCandles("TESTCO", "2026-09-30");
brokenFarm = true;
const { ibkrBars } = await import("../../src/data/ibkr-market");
const farm = await ibkrBars("FARM", "2026-09-29", "2026-09-30");
const { reserveHistorical } = await import("../../src/data/ibkr-market");
let sameRequestBlocked = false, budgetBlocked = false;
try { reserveHistorical("bars:TESTCO:2026-09-29:2026-09-30:false", now); } catch { sameRequestBlocked = true; }
for (let n = 0; n < 53; n++) reserveHistorical(`synthetic:${n}`, now);
try { reserveHistorical("overflow", now); } catch { budgetBlocked = true; }
const beforeLines = connects;
const lines = await md.quote("LINES"), skipped = await md.quote("SKIPPED");
const lineConnections = connects - beforeLines;
console.log(JSON.stringify({ lines, skipped, lineConnections, live, cached, delayed, frozen, none, zero, chain, option, hybrid, emptyChain, daily, minute, farm, paid, connects, disconnects, marketRequests, maximumLines, active, clientIds, historical: historical.map(([id, c, end, duration, size, what, rth, format]) => ({ end, duration, size, what, rth, format })), sameRequestBlocked, budgetBlocked }));

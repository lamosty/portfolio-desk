import { mock } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { EventName as E } from "@stoqey/ib";
import { contractEvidence, seedContractEvidence } from "./option-contract-evidence";
import type { BetSpreadLeg } from "../../src/calc/bet-card";

const mode = process.argv[2] ?? "bracket";
const spreadCase = mode.startsWith("spread-") || mode.startsWith("registration-spread");
const suppliedSpread = mode === "spread-supplied" || mode.startsWith("spread-order-") || mode === "spread-price-conflict" || mode === "spread-price-undated";
const partialSpread = mode.startsWith("spread-partial");
const deltaCase = mode.startsWith("delta-");
const deltaHorizon = mode === "delta-subday" ? "2026-06-18" : "2026-11-20";
const backoff = mode.startsWith("backoff");
const offHours = mode.startsWith("off-hours") || backoff || mode === "spread-off-hours", busy = mode.startsWith("busy");
const useBroker = mode === "broker" || offHours || busy;
const wideChain = mode === "wide-chain" || spreadCase;
const root = mkdtempSync(join(tmpdir(), "bet-card-"));
process.env.DESK_DATA_DIR = root;
process.env.OML_DIR = join(root, "source");
process.env.HOME = root;
process.env.DESK_ENV_FILE = join(root, "absent.env");
if (!useBroker) process.env.DESK_DEMO = "1";
process.env.MARKETDATA_API_TOKEN = "synthetic-test-token";
const now = Date.parse(deltaCase ? mode === "delta-subday" ? "2026-06-18T19:59:00Z" : "2026-10-21T21:00:00Z" : offHours ? "2026-10-22T08:00:00Z" : "2026-10-21T18:00:00Z"), NativeDate = Date;
const quoteAt = offHours ? Date.parse("2026-10-21T19:59:00Z") : now;
globalThis.Date = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [now]), get: (target, key) => key === "now" ? () => now : Reflect.get(target, key) });
// Exercise the entire 75-second lock deadline without making the test wait in real time.
// Other timers retain their duration, so a subscription cannot masquerade as lock waiting.
let waitedMs = 0, releasedLock = false, sawWanted = false;
const nativeSetTimeout = globalThis.setTimeout, nativeNow = performance.now.bind(performance);
const lock = join(root, "cache", "ibkr-market", "market.lock");
if (busy) {
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: process.pid }));
  performance.now = () => nativeNow() + waitedMs;
  globalThis.setTimeout = ((callback: (...args: any[]) => void, ms?: number, ...args: any[]) => {
    if (ms !== undefined && ms > 0 && ms <= 250) return nativeSetTimeout(() => {
      const marker = join(root, "cache", "ibkr-market", "market.want");
      if (existsSync(marker)) sawWanted = JSON.parse(readFileSync(marker, "utf8")).pid === process.pid;
      waitedMs += ms;
      if (mode === "busy-release" && !releasedLock && waitedMs >= 1000 && existsSync(lock)) {
        rmSync(lock, { recursive: true }); releasedLock = true;
      }
      callback(...args);
    }, 0);
    return nativeSetTimeout(callback, ms, ...args);
  }) as typeof setTimeout;
}
writeFileSync(join(root, "desk.config.json"), JSON.stringify({ riskFreeRate: deltaCase ? 0 : .04, marketdata: { mode: "live", dailyBudget: mode === "budget" ? 0 : 20, reserveFloor: 100 } }));
if (mode === "archive-fail") mkdirSync(join(root, "bet-cards.jsonl"));
// Optional second argument: a fictional desk-view.json sign covering AAA, another symbol, or a broken store.
const signsCase = process.argv[3];
if (signsCase) {
  const { DESK_VIEW_FILE, writeDeskView } = await import("../../src/desk-view");
  if (signsCase === "broken") {
    writeFileSync(join(root, DESK_VIEW_FILE), "{corrupt", "utf8");
  } else {
    writeDeskView(root, {
      version: 1, updatedAt: "2026-10-01T12:00:00Z", view: { asOf: "2026-10-01", risk: "Hold", fact: "Calm", nextEuro: "Index" }, holdings: [], outside: [],
      signs: [{
        id: "aaa-supply", name: "Fictional supply squeeze", on: true, since: "2026-10-01",
        symbols: [signsCase === "other" ? "BBB" : "AAA"],
        summary: "A fictional supplier cut output", tripped: "A fictional supplier cut output",
        source: "https://example.com/fic", clears: "Output returns", updatedAt: "2026-10-01",
      }],
    });
  }
}
const brokerSymbols = Array.from({ length: 81 }, (_, i) => `AAA261120C${String((60 + i) * 1000).padStart(8, "0")}`);
let subscriptions = 0, active = 0, stockDetails = 0, optionDetails = 0, triggerBackoff = false;
let backoffQuote: unknown;
class FakeBroker extends EventEmitter {
  reqMarketDataType() {}
  reqMktData(id: number, c: any) {
    subscriptions++; active++;
    queueMicrotask(() => {
      if (triggerBackoff) { this.emit(E.error, new Error("Synthetic line limit"), 101, id); return; }
      if (mode === "spread-off-hours" && c.secType === "OPT") { this.emit(E.marketDataType, id, 3); return; }
      this.emit(E.marketDataType, id, 1);
      if (offHours && c.secType === "OPT") return;
      if (mode === "off-hours-no-stock-ticks" && c.secType === "STK") {
        this.emit(E.error, new Error("Synthetic quote permission denied"), 354, id); return;
      }
      this.emit(E.tickPrice, id, 1, c.secType === "STK" ? 99 : 4);
      this.emit(E.tickPrice, id, 2, c.secType === "STK" ? 101 : 6);
      if (c.secType === "STK") this.emit(E.tickPrice, id, 4, 100);
      else this.emit(E.tickOptionComputation, id, 13, 0, .3, .5, 5, 0, .1, .1, -1, 100);
    });
  }
  cancelMktData() { active--; }
  reqContractDetails(id: number, c: any) {
    queueMicrotask(() => {
      if (c.secType === "STK") {
        stockDetails++;
        const details = contractEvidence(brokerSymbols[0]!).underlyings[0]!;
        if (mode === "off-hours-adr") { details.stockType = "ADR"; details.contract.primaryExch = "NYSE"; }
        if (mode === "off-hours-wrong-identity") details.contract.currency = "CAD";
        this.emit(E.contractDetails, id, details);
      } else {
        optionDetails++;
        for (const symbol of brokerSymbols) this.emit(E.contractDetails, id, contractEvidence(symbol).option);
      }
      this.emit(E.contractDetailsEnd, id);
    });
  }
  reqSecDefOptParams(id: number) {
    queueMicrotask(() => {
      this.emit(E.securityDefinitionOptionParameter, id, "SMART", 101, "AAA", "100", ["20261120"], []);
      this.emit(E.securityDefinitionOptionParameterEnd, id);
    });
  }
}
const broker = new FakeBroker();
mock.module("../../src/data/ibkr", () => ({ ...(useBroker ? { withIBKRClient: (run: (ib: FakeBroker) => unknown) => run(broker) } : {}), liveSnapshot: async () => ({ fetchedAt: new Date().toISOString(), accounts: 1,
  baseCurrency: deltaCase ? "USD" : "EUR", netLiquidation: deltaCase ? 100000 : 10000, totalCash: 5000, fx: { USD: .9 }, positions: [
    { symbol: "AAA", secType: "STK", currency: "USD", quantity: 10, marketPrice: 100, marketValue: 1000, avgCost: 100, unrealizedPnl: 0 },
  ], fills: [] }) }));
const paths: string[] = [];
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input)); paths.push(url.pathname + url.search);
  const headers = { "x-api-ratelimit-consumed": "1", "x-api-ratelimit-remaining": "1000" };
  // As the provider does: cached mode is refused outside quote endpoints.
  if (url.pathname.includes("/expirations/") && url.searchParams.has("mode")) return Response.json({ s: "error", errmsg: "Cached mode is only available for quote endpoints." }, { headers });
  if (url.pathname.includes("/expirations/")) return Response.json({ s: mode === "no-options" ? "no_data" : "ok", expirations: mode === "no-options" ? [] : deltaCase ? [deltaHorizon] : ["2026-11-13", "2026-11-20"] }, { headers });
  if (url.pathname.includes("/chain/")) {
    const expiration = url.searchParams.get("expiration")!, side = url.searchParams.get("side")!;
    const rows = (deltaCase ? [90, 100, 100.1, 120] : mode === "spread-moved-atm" ? [80, 90, 100, 105, 110, 120] : wideChain ? [80, 90, 100, 110, 120] : [80, 100, 120]).map(strike => ({ optionSymbol: `AAA${expiration.slice(2).replaceAll("-", "")}${side === "call" ? "C" : "P"}${String(Math.round(strike * 1000)).padStart(8, "0")}`,
      expiration: Date.parse(expiration) / 1000, dte: 30, side, strike, iv: deltaCase ? mode === "delta-missing" && strike === 90 ? undefined : strike === 90 ? 1 : .2 : .3, delta: deltaCase ? mode === "delta-native" && strike === 90 ? -.42 : undefined : spreadCase ? strike === 90 ? .8 : strike === 110 ? .3 : .5 : .5, underlyingPrice: 100, updated: (mode === "options-spot-moved" ? now - 60_000 : quoteAt) / 1000 }));
    if (mode.startsWith("spread-order-") || mode === "spread-price-conflict") for (const row of rows) {
      if (row.strike === 90) { row.underlyingPrice = 97; row.updated = (now - (mode === "spread-price-conflict" ? 60000 : 120000)) / 1000; }
      if (row.strike === 110) { row.underlyingPrice = 103; row.updated = (now - 60000) / 1000; }
    }
    if (mode === "spread-price-undated") for (const row of rows) row.updated = undefined as any;
    if (mode === "spread-moved-atm") for (const row of rows) row.updated = (now - 60000) / 1000;
    if (!useBroker) {
      const file = seedContractEvidence(root, rows.filter(r => mode !== "partial-identity" || r.strike !== 120).map(r => r.optionSymbol));
      if (mode === "spread-identity" || mode === "spread-partial-identity") {
        const evidence = JSON.parse(readFileSync(file, "utf8"));
        const e = evidence.value.find((r: any) => r.optionSymbol.endsWith(mode === "spread-partial-identity" ? "00090000" : "00110000")).resolution;
        e.underlyings[0].contract.conId = 777; e.option.underConId = 777; e.optionAlternatives[0].underConId = 777; e.definitions[0].underConId = 777;
        writeFileSync(file, JSON.stringify(evidence));
      }
      if (deltaCase) {
        const evidence = JSON.parse(readFileSync(file, "utf8")); evidence.at = now;
        for (const row of evidence.value) {
          row.resolution.observedAt = new Date(now - 60000).toISOString();
          for (const detail of [row.resolution.option, ...row.resolution.optionAlternatives]) detail.contract.conId = 100000 + Math.round(detail.contract.strike * 1000);
        }
        writeFileSync(file, JSON.stringify(evidence));
      }
    }
    return Response.json({ s: "ok", ...Object.fromEntries(Object.keys(rows[0]!).map(key => [key, rows.map(row => row[key as keyof typeof row])])) }, { headers });
  }
  if (url.pathname.includes("/stocks/quotes/")) return Response.json({ s: "ok", symbol: ["AAA"], last: [100], updated: [now / 1000] }, { headers });
  if (url.pathname.includes("/options/quotes/")) {
    const long = url.pathname.includes("00090000"), mid = mode === "options-spot-moved" ? 12 : mode === "spread-moved-atm" ? long ? 17 : 4 : spreadCase ? long ? 12 : 3 : 5;
    if (partialSpread && long) throw new Error("No market premium exists for the supplied leg.");
    return Response.json({ s: "ok", bid: [mid - 1], ask: [mid + 1], underlyingPrice: [mode === "options-spot-moved" ? 110 : mode.startsWith("spread-stock-refresh") ? 103 : mode === "spread-moved-atm" ? 105 : 100], updated: [mode === "spread-price-undated" ? undefined : ((mode === "off-hours-options" || mode === "spread-off-hours") ? quoteAt : now - (mode === "options-stale" || mode === "spread-stale" && !long || mode === "spread-stock-refresh-missing" ? 15 * 60 * 1000 : 0)) / 1000] }, { headers });
  }
  throw new Error("Unexpected synthetic request");
}) as typeof fetch;
const lookups: { expiration: string; strike: number }[][] = [];
if (wideChain) {
  const market = await import("../../src/data/ibkr-market");
  const read = market.cachedOptionResolution;
  mock.module("../../src/data/ibkr-market", () => ({ ...market,
    cachedOptionResolution(rows: Parameters<typeof read>[0] | Parameters<typeof read>[0][], symbol: string, options: { diagnostics: true }) {
      const selected = Array.isArray(rows) ? rows : [rows];
      lookups.push(selected.map(({ expiration, strike }) => ({ expiration, strike })));
      return Array.isArray(rows) ? read(rows, symbol, options) : read(rows, symbol, options);
    },
  }));
}
if (mode.startsWith("spread-stock-refresh")) {
  const market = await import("../../src/data/marketdata"), read = market.betCardChains;
  mock.module("../../src/data/marketdata", () => ({ ...market,
    async betCardChains(...args: Parameters<typeof read>) {
      const result = await read(...args);
      for (const row of result.chains.flat().filter(row => row.strike === 90 || row.strike === 110)) {
        const mid = row.strike === 90 ? 12 : 3;
        row.bid = mid - 1; row.ask = mid + 1;
        row.fieldSources = { ...row.fieldSources, bid: "marketdata", ask: "marketdata" };
        row.fieldTimes = { ...row.fieldTimes, bid: new Date(now).toISOString(), ask: new Date(now).toISOString(),
          underlyingPrice: new Date(now - 15 * 60 * 1000).toISOString() };
      }
      return result;
    },
  }));
}
try {
  if (mode === "broker") {
    const { ibkrBetCardChain, ibkrOptionChain } = await import("../../src/data/ibkr-market");
    const opts = { expiration: "2026-11-20", side: "call" as const, strikeRange: [60, 140] as [number, number] };
    const bounded = await ibkrBetCardChain("AAA", opts, [80, 120]);
    const original = await ibkrOptionChain("AAA", opts);
    console.log(JSON.stringify({ strikes: bounded.value?.map(row => row.strike).sort((a, b) => a - b), original: original.unavailable, subscriptions, active, paths }));
  } else if (mode === "registration" || mode.startsWith("registration-spread")) {
    let registered: any;
    mock.module("@modelcontextprotocol/sdk/server/mcp.js", () => ({ McpServer: class {
      // The server asks its client's name to decide whether a large result goes out in parts.
      server = { getClientVersion: () => undefined };
      registerTool(name: string, settings: unknown, handler: unknown) { if (name === "bet_card") registered = { settings, handler }; }
      async connect() {}
    } }));
    await import("../../src/server");
    const { z } = await import("zod/v4");
    const schema = z.object(registered.settings.inputSchema);
    const position = spreadCase ? { kind: "vertical_spread", expiration: "2026-11-20", contracts: 2, legs: [
      { action: "buy", right: "call", strike: 90 }, { action: "sell", right: "call", strike: 110, ...(mode === "registration-spread-symbol" ? { symbol: "BBB" } : {}) },
    ] } : { kind: "long_call", strike: 100, expiration: "2026-11-20", contracts: 2 };
    const checked = schema.safeParse({ symbol: "AAA", horizon: "2026-11-20", target: 120, exit: 80,
      position, lean: { action: "buy-when", reason: "Only after the results." } });
    if (!checked.success) console.log(JSON.stringify({ rejected: true, paths }));
    else {
      const parsed = checked.data;
      const response = await registered.handler(parsed);
      console.log(JSON.stringify({ registered: !!registered, parsed, result: JSON.parse(response.content[0].text), lookups, paths }));
    }
  } else {
  if (backoff) {
    const { ibkrBetCardContractDetails, ibkrQuote } = await import("../../src/data/ibkr-market");
    if (mode !== "backoff-missing") {
      await ibkrBetCardContractDetails("AAA", { expiration: "2026-11-20", side: "call" });
      const file = join(root, "cache", "ibkr-market", createHash("sha1").update("bet-card-contracts:AAA:2026-11-20:call").digest("hex") + ".json");
      const cached = JSON.parse(readFileSync(file, "utf8"));
      cached.at = mode === "backoff-aged" ? now - 3 * 86_400_000 : mode === "backoff-future" ? now + 1 : now - 86_400_000 + 1;
      cached.value.observedAt = new Date(cached.at).toISOString();
      if (mode === "backoff-conflict") cached.value.underlyings[0].contract.currency = "CAD";
      writeFileSync(file, JSON.stringify(cached));
    }
    await ibkrQuote("AAA"); // Even this recent quote must stay unavailable during backoff.
    triggerBackoff = true;
    await ibkrQuote("BBB");
    backoffQuote = await ibkrQuote("AAA");
  }
  const { betCard } = await import("../../src/tools");
  const horizon = deltaCase ? deltaHorizon : useBroker || spreadCase || ["exact", "options", "options-stale", "options-spot-moved"].includes(mode) ? "2026-11-20" : "2026-11-18";
  const spreadLegs: [BetSpreadLeg, BetSpreadLeg] = [
    { action: "buy", right: "call", strike: 90, ...(suppliedSpread || partialSpread ? { premium: 12 } : {}) },
    { action: "sell", right: "call", strike: 110, ...(suppliedSpread ? { premium: 3 } : {}) },
  ];
  if (mode === "spread-order-reversed") spreadLegs.reverse();
  const recordBear = mode === "record-bear" || mode === "record-hedge", recordFund = mode === "record-deploy" || mode === "record-hedge";
  const result = await betCard({ symbol: recordFund ? "SPY" : "AAA", horizon, target: recordBear ? 80 : 120, exit: recordBear ? 120 : 80,
    ...(mode === "lean" || mode.startsWith("record-") ? { lean: { action: mode === "lean" ? "dont-buy" as const : "buy" as const, reason: mode === "lean" ? "Cash evidence is weak." : "Synthetic card case." } } : {}),
    position: recordBear ? { kind: "long_put", strike: 100, expiration: horizon, contracts: 2, premium: 5 }
      : spreadCase ? { kind: "vertical_spread", expiration: horizon, contracts: 2, legs: spreadLegs }
      : deltaCase ? {kind: mode === "delta-subday" ? "long_call" : "short_put", strike: mode === "delta-subday" ? 100.1 : 90, expiration: horizon, contracts: 10, premium: 5} : mode.startsWith("options") || mode === "off-hours-options" ? { kind: "long_call", strike: 100, expiration: horizon, contracts: 2 } : { kind: "shares", quantity: 100 } });
  let archived: unknown;
  try { archived = JSON.parse(readFileSync(join(root, "bet-cards.jsonl"), "utf8").trim()); } catch { /* expected in unavailable/failed-archive modes */ }
  console.log(JSON.stringify({ result, archived, lookups, paths, waitedMs, subscriptions, active, stockDetails, optionDetails, backoffQuote, sawWanted, wantedRemains: existsSync(join(root, "cache", "ibkr-market", "market.want")), lockRemains: existsSync(lock) }));
  }
} finally { rmSync(root, { recursive: true, force: true }); }

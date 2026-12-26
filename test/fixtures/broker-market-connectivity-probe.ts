import {seedContractEvidence} from "./option-contract-evidence";
import { mock } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [dir, mode] = process.argv.slice(2);
process.env.DESK_DATA_DIR = dir; process.env.OML_DIR = join(dir!, "source");
process.env.MARKETDATA_API_TOKEN = "synthetic-fixture-token";
const now = Date.parse("2026-10-05T14:00:00Z"), NativeDate = Date;
globalThis.Date = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [now]), get: (target, key) => key === "now" ? () => now : Reflect.get(target, key) });
writeFileSync(join(dir!, "desk.config.json"), JSON.stringify({ benchmark: "SPY", ibkr: { timeoutMs: 3000 }, marketdata: { dailyBudget: 20, reserveFloor: 0 } }));
mkdirSync(join(dir!, "market-history"));
for (const symbol of ["AAA", "SPY"]) writeFileSync(join(dir!, "market-history", symbol.toLowerCase() + ".json"), JSON.stringify({ series: { TRADES: [{ date: "2026-10-02", close: 100, open: 100, high: 100, low: 100, complete: true }] } }));
mkdirSync(join(dir!, "flex"));
writeFileSync(join(dir!, "flex/latest.xml"), '<FlexStatement toDate="20261002"><EquitySummaryInBase currency="USD" total="1000" cash="1000"/></FlexStatement>');
const original = { ...await import("@stoqey/ib") }, E = original.EventName;
let disconnected = mode === "core-farm", connects = 0, marketRequests = 0;
const stats = () => writeFileSync(join(dir!, "market-stats.json"), JSON.stringify({ connects, marketRequests }));
class FixtureIB extends EventEmitter {
  connect() { connects++; stats(); queueMicrotask(() => {
    this.emit(E.nextValidId, 1);
    if (disconnected) { this.emit(E.info, "Connectivity between Trader Workstation and server is broken", 2110); if (mode === "core-farm") this.emit(E.info, "Sec-def data farm connection is OK:secdefil", 2158); }
  }); return this; }
  disconnect() { return this; }
  reqMarketDataType() { return this; }
  cancelMktData() { return this; }
  reqMktData(id: number, contract: any) {
    marketRequests++; stats(); setTimeout(() => {
      const option = contract.secType === "OPT";
      this.emit(E.marketDataType, id, 1);
      if (option && mode === "cache-leak") { disconnected = true; this.emit(E.info, "Connectivity between Trader Workstation and server is broken", 2110); }
      for (const [field, value] of option ? [[1, 2], [2, 4], [4, 3]] : [[1, 99], [2, 101], [4, 100]]) this.emit(E.tickPrice, id, field, value);
      if (option) this.emit(E.tickOptionComputation, id, 13, 0, .2, .5, 3, 0, .01, .1, -.1, 100);
    }, 5); return this;
  }
  reqContractDetails(id: number, contract: any) { queueMicrotask(() => { this.emit(E.contractDetails, id, { contract: contract.secType === "STK" ? { ...contract, conId: 11 } : { ...contract, conId: 100, strike: 100, multiplier: "100", localSymbol: "AAA 261016C00100000" } }); this.emit(E.contractDetailsEnd, id); }); return this; }
  reqSecDefOptParams(id: number) { queueMicrotask(() => { this.emit(E.securityDefinitionOptionParameter, id, "SMART", 11, "AAA", "100", ["20261016"], [100]); this.emit(E.securityDefinitionOptionParameterEnd, id); }); return this; }
  reqManagedAccts() { queueMicrotask(() => this.emit(E.managedAccounts, "SYNTHETIC")); return this; }
  reqAccountUpdates(on: boolean) { if (on) queueMicrotask(() => { this.emit(E.updateAccountValue, "NetLiquidation", "1000", "USD"); this.emit(E.accountDownloadEnd, "SYNTHETIC"); }); return this; }
  reqExecutions() { queueMicrotask(() => this.emit(E.execDetailsEnd, 9101)); return this; }
}
mock.module("@stoqey/ib", () => ({ ...original, IBApi: FixtureIB }));
seedContractEvidence(process.env.DESK_DATA_DIR!,['AAA261016C00100000']);
globalThis.fetch = (async (input: string | URL | Request) => {
  const path = new URL(String(input)).pathname;
  const data = path.includes("/chain/") ? { optionSymbol: ["AAA261016C00100000"], expiration: [NativeDate.parse("2026-10-16") / 1000], dte: [11], side: ["call"], strike: [100], iv: [.2], delta: [.5], underlyingPrice: [100], bid: [7], ask: [9] }
    : path.includes("/options/quotes/") ? { optionSymbol: ["AAA261016C00100000"], bid: [7], ask: [9], mid: [8], iv: [.2], delta: [.5], underlyingPrice: [100] }
    : path.includes("/earnings/") ? { reportDate: [], reportedEPS: [] } : { last: [90], bid: [89], ask: [91] };
  return Response.json({ s: "ok", ...data, updated: [now / 1000] }, { headers: { "x-api-ratelimit-consumed": "1" } });
}) as typeof fetch;
await import("../../src/server");

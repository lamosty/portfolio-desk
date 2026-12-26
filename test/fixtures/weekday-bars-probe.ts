import { mock } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as sdk from "@stoqey/ib";
const mode = process.argv[2]!, dir = mkdtempSync(join(tmpdir(), "weekday-bars-"));
process.env.DESK_DATA_DIR = join(dir, "desk"); process.env.OML_DIR = join(dir, "absent");
process.env.MARKETDATA_API_TOKEN = "synthetic";
const dates = mode === "venue-holiday" ? ["2026-04-30", "2026-05-01"] : mode === "ny-holiday" ? ["2026-11-25", "2026-11-26"] : ["2026-09-29", "2026-09-30"];
const now = Date.parse(`${dates[1]}T22:00:00Z`), NativeDate = Date;
globalThis.Date = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [now]), get: (target, key) => key === "now" ? () => now : Reflect.get(target, key) });
const put = (path: string, data: unknown) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, JSON.stringify(data)); };
put(join(dir, "desk/desk.config.json"), { benchmark: "BENCH", universesFile: "universes.json", ibkr: { timeoutMs: 40 }, marketdata: { dailyBudget: 20, reserveFloor: 0 } });
put(join(dir, "desk/universes.json"), { universes: { synthetic: ["AAA"] } });
const bar = (date: string, close: number, currency = "USD") => ({ date, open: close, high: close, low: close, close, volume: 100, complete: true, volumeComplete: true, provenance: { source: "synthetic", currency, adjustment: "split-adjusted price; dividends unadjusted", fetchedAt: `${dates[0]}T22:00:00Z` } });
put(join(dir, "desk/market-history/bench.json"), { series: { TRADES: dates.map((d,i)=>bar(d,100+i)) } });
put(join(dir, "desk/market-history/aaa.json"), { series: { TRADES: [bar(dates[0]!,100,"EUR")] } });
const flex = await import("../../src/data/flex");
const readings = await import("../../src/data/account-readings");
mock.module("../../src/data/public-bars", () => ({ publicDailyBars: async () => { throw new Error("Synthetic public source unavailable"); } }));
mock.module("../../src/data/flex", () => ({ ...flex, flexPositions: () => ({ account: "SYNTH", asOf: dates[0], positions: [{ symbol: "AAA", assetClass: "STK", currency: "EUR", quantity: 1 }] }) }));
mock.module("../../src/data/account-readings", () => ({ ...readings, lastAccountReading: () => ({ account: "SYNTH", fetchedAt: `${dates[0]}T22:00:00Z`, positions: [{ symbol: "AAA", secType: "STK", currency: "EUR", conId: 456, exchange: "SMART", primaryExchange: "AEB" }] }), readingNewerThanStatement: () => false }));
mock.module("../../src/data/ibkr", () => ({ liveSnapshot: async () => { throw new Error("Synthetic unavailable account"); } }));
mock.module("../../src/data/broker-endpoint", () => ({ requireBrokerOn: () => {}, brokerEndpoint: () => ({ host: "gateway.invalid", port: 4321 }), probeBrokerEndpoint: async () => ({ status: "connected" }) }));
const requests: unknown[] = []; let paid = 0;
class FakeIB extends EventEmitter {
 connect(){queueMicrotask(()=>this.emit(sdk.EventName.connected));return this;}
 disconnect(){return this;}
 cancelHistoricalData(id: number){this.emit(sdk.EventName.error,new Error("Synthetic completed cancellation"),366,id);return this;}
 reqHistoricalData(id: number, contract: sdk.Contract, end: string){
  requests.push({ symbol: contract.symbol, end, currency: contract.currency, conId: contract.conId });
  queueMicrotask(()=>{
   if (mode === "refusal" || end.includes(" ")) { this.emit(sdk.EventName.error,new Error("Invalid date; synthetic account and connection details must not be returned"),10314,id);return; }
   const rows = mode === "venue-holiday" ? [dates[0]!] : [...dates, "2026-12-31"];
   for(const d of rows){const c=d===dates[0]?100:101;this.emit(sdk.EventName.historicalData,id,d.replaceAll("-",""),c,c,c,c,100);}
   this.emit(sdk.EventName.historicalData,id,"finished");
   this.emit(sdk.EventName.error,new Error("Synthetic immediate completed cancel"),366,id);
  });return this;
 }
}
mock.module("@stoqey/ib",()=>({...sdk,IBApi:FakeIB}));
globalThis.fetch = (async()=>{paid++;throw new Error("Unexpected synthetic paid request");}) as unknown as typeof fetch;
try {
 const { collectBars } = await import("../../src/data/collect-bars"), bars = await import("../../src/data/bars");
 const result = await collectBars({ symbols: ["AAA"] });
 console.log(JSON.stringify({ result, requests, paid, rows: bars.deskHistoryBars("AAA"), coverage: bars.barHistoryStatus("AAA",dates), status: JSON.parse(readFileSync(join(dir,"desk/logs/collect-bars-status.json"),"utf8")) }));
} finally { rmSync(dir,{recursive:true,force:true}); }

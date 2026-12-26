import { mock } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as sdk from "@stoqey/ib";
// Synthetic basket: 20 members and a benchmark, flat at 100 for 60 weekdays to Monday Nov 16.
const mode = process.argv[2]!, dir = mkdtempSync(join(tmpdir(), "close-breadth-"));
process.env.DESK_DATA_DIR = join(dir, "desk"); process.env.OML_DIR = join(dir, "absent");
process.env.MARKETDATA_API_TOKEN = "synthetic";
let now = Date.parse("2026-11-17T23:00:00Z"); const NativeDate = Date;
globalThis.Date = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [now]), get: (target, key) => key === "now" ? () => now : Reflect.get(target, key) });
const put = (path: string, data: unknown) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, JSON.stringify(data)); };
const members = Array.from({ length: 20 }, (_, i) => `S${String(i).padStart(2, "0")}`);
const cap = mode === "off" ? undefined : mode === "cap" ? 5 : mode === "budget" ? 50 : 25;
put(join(dir, "desk/desk.config.json"), { benchmark: "BENCH", universesFile: "universes.json", ibkr: { timeoutMs: 40 }, marketdata: { dailyBudget: 40, reserveFloor: 0 }, ...(cap === undefined ? {} : { breadth: { closeCollect: { maxCredits: cap } } }) });
put(join(dir, "desk/universes.json"), { universes: { basket: members, _theme_etfs: ["BENCH"] } });
const dates: string[] = [];
for (let t = NativeDate.parse("2026-11-16T12:00:00Z"); dates.length < 60; t -= 864e5) { const d = new NativeDate(t); if (d.getUTCDay() % 6) dates.unshift(d.toISOString().slice(0, 10)); }
const bar = (date: string, close: number) => ({ date, open: close, high: close, low: close, close, volume: 100, complete: true, volumeComplete: true, provenance: { source: "ibkr", currency: "USD", adjustment: "split-adjusted price; dividends unadjusted", fetchedAt: `${date}T23:00:00Z` } });
// Low coverage: two members have no stored history, so 18 of 20 can be read at the close.
for (const s of ["BENCH", ...members]) if (!(mode === "low" && ["S18", "S19"].includes(s))) put(join(dir, `desk/market-history/${s.toLowerCase()}.json`), { series: { TRADES: dates.map(d => bar(d, 100)) } });
// The first five members close above their flat 50-day average; S19's provider row is the previous session.
const close = (s: string) => members.indexOf(s) >= 0 && members.indexOf(s) < 5 ? 101 : 99;
const midnightNY = (d: string) => NativeDate.parse(`${d}T05:00:00Z`) / 1000;
const calls: { symbols: string[]; date: string; credits: number }[] = [];
const candles = async (symbols: string[], date: string, credits: number) => {
  calls.push({ symbols, date, credits });
  return { fetchedAt: new NativeDate(now).toISOString(), columns: { symbol: symbols, o: symbols.map(close), h: symbols.map(close), l: symbols.map(close), c: symbols.map(close), v: symbols.map(() => 1000),
    t: symbols.map(s => midnightNY(s === "S19" ? "2026-11-16" : date)) } };
};
const readings = await import("../../src/data/account-readings");
mock.module("../../src/data/public-bars", () => ({ publicDailyBars: async () => { throw new Error("Synthetic public source unavailable"); } }));
mock.module("../../src/data/account-readings", () => ({ ...readings, lastAccountReading: () => ({ account: "SYNTH", fetchedAt: "2026-11-16T22:00:00Z", positions: ["S00", "BENCH"].map((symbol, i) => ({ symbol, secType: "STK", currency: "USD", conId: 100 + i, exchange: "SMART", primaryExchange: "ARCA" })) }), readingNewerThanStatement: () => false }));
mock.module("../../src/data/ibkr", () => ({ liveSnapshot: async () => { throw new Error("Synthetic unavailable account"); } }));
mock.module("../../src/data/broker-endpoint", () => ({ requireBrokerOn: () => {}, brokerEndpoint: () => ({ host: "gateway.invalid", port: 4321 }), probeBrokerEndpoint: async () => ({ status: "connected" }) }));
// The next night's broker history repeats the provisional close and adds Nov 18.
class FakeIB extends EventEmitter {
  connect() { queueMicrotask(() => this.emit(sdk.EventName.connected)); return this; }
  disconnect() { return this; }
  cancelHistoricalData(id: number) { this.emit(sdk.EventName.error, new Error("Synthetic completed cancellation"), 366, id); return this; }
  reqHistoricalData(id: number, contract: sdk.Contract) {
    queueMicrotask(() => {
      for (const d of [...dates.slice(-5), "2026-11-17", "2026-11-18"]) { const c = d === "2026-11-17" ? close(contract.symbol!) : 100; this.emit(sdk.EventName.historicalData, id, d.replaceAll("-", ""), c, c, c, c, 1000); }
      this.emit(sdk.EventName.historicalData, id, "finished");
      this.emit(sdk.EventName.error, new Error("Synthetic immediate completed cancel"), 366, id);
    }); return this;
  }
}
mock.module("@stoqey/ib", () => ({ ...sdk, IBApi: FakeIB }));
let paid = 0;
globalThis.fetch = (async () => { paid++; throw new Error("Unexpected synthetic paid request"); }) as unknown as typeof fetch;
try {
  const { closeBreadth } = await import("../../scripts/close-breadth");
  const { readBreadthWatch } = await import("../../src/breadth-watch");
  const { sentimentCycleInputs } = await import("../../src/data/sentiment-read");
  const bars = await import("../../src/data/bars");
  const brief = (b: any) => ({ asOf: b?.latest?.asOf, pct: b?.latest?.pctAbove50d, unknown: b?.pctAbove50dUnknown });
  let result: unknown, error: string | undefined;
  try { result = await closeBreadth({ candles }); } catch (e) { error = (e as Error).message; }
  const out: Record<string, unknown> = { result, error, calls, paid, s00: bars.deskHistoryBars("S00").at(-1), s19: bars.deskHistoryBars("S19").at(-1),
    saved: existsSync(join(dir, "desk/breadth-close-reading.json")) ? JSON.parse(readFileSync(join(dir, "desk/breadth-close-reading.json"), "utf8")) : null,
    watch: readBreadthWatch(join(dir, "desk")), sentiment: brief(sentimentCycleInputs(join(dir, "desk")).breadth) };
  if (mode === "sweep") {
    // The next evening the settled sweep fetches Nov 17 again as overlap and adds Nov 18.
    now = Date.parse("2026-11-18T23:00:00Z");
    out.staleSentiment = brief(sentimentCycleInputs(join(dir, "desk")).breadth);
    const { collectBars } = await import("../../src/data/collect-bars");
    const sweep = await collectBars({ symbols: ["S00", "BENCH"] }) as any;
    out.sweep = { replacedHistories: sweep.replacedHistories, rescaledHistories: sweep.rescaledHistories, newGaps: sweep.newGaps, results: sweep.results };
    out.after = bars.deskHistoryBars("S00").slice(-2);
  }
  console.log(JSON.stringify(out));
} finally { rmSync(dir, { recursive: true, force: true }); }

import { mock } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const dir = mkdtempSync(join(tmpdir(), "desk-daily-price-"));
process.env.DESK_DATA_DIR = dir; process.env.OML_DIR = join(dir, "source"); process.env.MARKETDATA_API_TOKEN = "synthetic-fixture-token";
let now = Date.parse("2026-10-02T16:45:00Z"); const NativeDate = Date;
globalThis.Date = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [now]), get: (target, key) => key === "now" ? () => now : Reflect.get(target, key) });
writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ marketdata: { dailyBudget: 4, reserveFloor: 0 } }));
const unavailable = async () => ({ unavailable: "Synthetic unavailable" });
// marketdata eagerly imports bet-card discovery even when this probe never calls it.
mock.module("../../src/data/ibkr-market", () => ({ waitForIBKRMarket: async <T>(run: () => Promise<T>) => run(), cachedOptionResolution: () => undefined, ibkrBetCardChain: unavailable, ibkrBetCardContractDetails: unavailable, ibkrOptionExpirations: unavailable, cachedIBKRQuote: () => undefined, ibkrQuote: unavailable, ibkrEuroQuote: unavailable, ibkrOptionQuote: unavailable, ibkrOptionChain: unavailable,
  ibkrBars: async () => ({ value: [{ date: "2026-10-01", close: 10, source: "ibkr", receivedAt: "2026-10-02T16:45:00.000Z" }, { date: "2026-10-02", close: 99, volume: 200, source: "ibkr", receivedAt: "2026-10-02T16:45:00.000Z" }] }) }));
let requests = 0;
globalThis.fetch = (async () => { requests++; return Response.json({ s: "ok", t: [NativeDate.parse("2026-10-01T04:00:00Z")/1000, NativeDate.parse("2026-10-02T04:00:00Z")/1000], o: [10, 99], h: [10, 99], l: [10, 99], c: [10, 99], v: [100, 200] }, { headers: { "x-api-ratelimit-consumed": "1" } }); }) as unknown as typeof fetch;
try {
  const { dailyOHLCV, dailyCloses, marketDataDailyCloses } = await import("../../src/data/marketdata");
  const raw = await dailyOHLCV("DATA", "2026-10-01", "2026-10-02");
  const broker = await dailyCloses("LIVE", "2026-10-01", "2026-10-02");
  now = NativeDate.parse("2026-10-02T22:00:00Z");
  const cached = await marketDataDailyCloses("DATA", "2026-10-01", "2026-10-02");
  console.log(JSON.stringify({ raw, broker, cached, requests }));
} finally { rmSync(dir, { recursive: true, force: true }); }

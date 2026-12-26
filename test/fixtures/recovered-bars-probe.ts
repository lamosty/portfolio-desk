import { mock } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const mode = process.argv[2]!, dir = mkdtempSync(join(tmpdir(), "desk-outage-bars-"));
process.env.DESK_DATA_DIR = join(dir, "desk"); process.env.OML_DIR = join(dir, "absent"); process.env.MARKETDATA_API_TOKEN = "synthetic";
const now = Date.parse("2026-10-12T21:52:00Z"), NativeDate = Date, reset = "2026-10-13T13:30:00.000Z";
globalThis.Date = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [now]), get: (target, key) => key === "now" ? () => now : Reflect.get(target, key) });
const put = (path: string, body: unknown) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, JSON.stringify(body)); };
const names = ["BENCH", ...Array.from({ length: mode === "healthy" ? 1 : 164 }, (_, i) => `SYN${String(i).padStart(3, "0")}`)];
put(join(dir, "desk/desk.config.json"), { benchmark: "BENCH", universesFile: "universes.json", marketdata: { dailyBudget: 1000, reserveFloor: 3 }, ibkr: { timeoutMs: 40 } });
put(join(dir, "desk/universes.json"), { universes: { synthetic: names } });
const bar = (date: string, close: number) => ({ date, open: close, high: close, low: close, close, volume: 100, provenance: { source: "synthetic", fetchedAt: "2026-10-09T22:00:00Z", adjustment: "split-adjusted price; dividends unadjusted" } });
for (const symbol of names) put(join(dir, `desk/market-history/${symbol.toLowerCase()}.json`), { series: { TRADES: [bar("2026-10-09", 100)] } });
const log = join(dir, "desk/logs/marketdata.jsonl"); mkdirSync(join(log, ".."), { recursive: true });
let balance = 5000;
appendFileSync(log, JSON.stringify({ at: "2026-10-12T21:00:00Z", consumed: 1, remaining: balance, reset }) + "\n");
mock.module("../../src/data/public-bars", () => ({ publicDailyBars: async () => { throw new Error("Synthetic public source unavailable"); } }));
mock.module("../../src/data/ibkr", () => ({ liveSnapshot: async () => { throw new Error("Synthetic disconnected account"); } }));
const { EventEmitter } = await import("node:events");
const net = await import("node:net");
let tcpProbes = 0, socketsClosed = 0, apiWrites = 0, apiConnections = 0;
const endpoints: unknown[] = [];
class FakeSocket extends EventEmitter {
  closed = false;
  destroy() { if (!this.closed) { this.closed = true; socketsClosed++; } return this; }
  write() { apiWrites++; return true; }
}
mock.module("node:net", () => ({ ...net, createConnection: (endpoint: unknown) => {
  tcpProbes++; endpoints.push(endpoint); const socket = new FakeSocket();
  queueMicrotask(() => {
    const refused = mode === "no-connection" || (mode === "restart-before-cap" && requests < 1) || (["restart-after-cap", "restart-timeout", "restart-error"].includes(mode) && requests < 155);
    if (mode === "tcp-timeout" || (mode === "restart-timeout" && requests >= 155)) return;
    if (refused || mode === "tcp-error" || (mode === "restart-error" && requests >= 155)) socket.emit("error", Object.assign(new Error("Synthetic endpoint"), { code: refused ? "ECONNREFUSED" : "EHOSTUNREACH" }));
    else if (["tcp-mixed-refusal", "tcp-all-refused"].includes(mode)) socket.emit("error", Object.assign(new AggregateError([
      Object.assign(new Error("Synthetic IPv4"), { code: "ECONNREFUSED" }),
      Object.assign(new Error("Synthetic IPv6"), { code: mode === "tcp-all-refused" ? "ECONNREFUSED" : "ETIMEDOUT" }),
    ]), { code: "ECONNREFUSED" }));
    else socket.emit("connect");
  }); return socket;
} }));
process.env.IBKR_TWS_HOST = "gateway.invalid"; process.env.IBKR_TWS_PORT = "4321";
const sdk = await import("@stoqey/ib");
let historicalCalls = 0;
// The real historical adapter receives synthetic SDK events; no socket can be opened.
class FakeIB extends EventEmitter {
  connect() {
    apiConnections++;
    if (["listening-handshake", "tcp-timeout", "tcp-error", "tcp-mixed-refusal"].includes(mode)) { apiWrites++; return this; }
    queueMicrotask(() => {
      if (["no-connection", "restart-before-cap", "restart-after-cap"].includes(mode)) { this.emit(sdk.EventName.info, "Connection refused", 502); return; }
      this.emit(sdk.EventName.connected);
      if (mode === "restore1101") this.emit(sdk.EventName.info, "Connectivity restored - data lost", 1101);
      if (["restore2106", "farm-down", "core-with-farm-restored"].includes(mode)) this.emit(sdk.EventName.info, "Historical farm disconnected", 2105);
      if (["core-down", "core-with-farm-restored"].includes(mode)) this.emit(sdk.EventName.info, "Connectivity lost", 1100);
      if (["restore2106", "core-with-farm-restored"].includes(mode)) this.emit(sdk.EventName.info, "Historical farm connected", 2106);
    });
    return this;
  }
  disconnect() { return this; }
  cancelHistoricalData() { return this; }
  reqHistoricalData(id: number) {
    historicalCalls++;
    queueMicrotask(() => {
      for (const [date, close] of [["20261009", 100], ["20261012", 101]] as const)
        this.emit(sdk.EventName.historicalData, id, date, close, close, close, close, 100);
      this.emit(sdk.EventName.historicalData, id, "finished");
    });
    return this;
  }
}
mock.module("@stoqey/ib", () => ({ ...sdk, IBApi: FakeIB }));

let requests = 0;
globalThis.fetch = (async () => {
  requests++; balance--;
  return Response.json({ s: "ok", t: [Date.parse("2026-10-09T04:00:00Z") / 1000, Date.parse("2026-10-12T04:00:00Z") / 1000], o: [100, 101], h: [100, 101], l: [100, 101], c: [100, 101], v: [100, 100] }, { headers: { "x-api-ratelimit-consumed": "1", "x-api-ratelimit-remaining": String(balance), "x-api-ratelimit-reset": String(Date.parse(reset) / 1000) } });
}) as unknown as typeof fetch;
try {
  const { collectBars } = await import("../../src/data/collect-bars"), md = await import("../../src/data/marketdata");
  const first = await collectBars({ symbols: names });
  const savedStatus = JSON.parse(readFileSync(join(dir, "desk/logs/collect-bars-status.json"), "utf8"));
  console.log(JSON.stringify({ savedStatus: { paidFallback: savedStatus.paidFallback, summary: savedStatus.summary }, tcpProbes, socketsClosed, apiWrites, apiConnections, endpoints, historicalCalls, first, requests, beforeAnalyst: md.budgetStatus() }));
} finally { rmSync(dir, { recursive: true, force: true }); }

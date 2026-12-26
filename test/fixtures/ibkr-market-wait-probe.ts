import { mock } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { EventName as E } from "@stoqey/ib";

const root = process.argv[2]!, mode = process.argv[3]!;
process.env.DESK_DATA_DIR = root;
process.env.OML_DIR = join(root, "sources");
process.env.MARKETDATA_API_TOKEN = "synthetic-token";
writeFileSync(join(root, "desk.config.json"), JSON.stringify({ marketdata: { dailyBudget: 100 } }));
const directory = join(root, "cache", "ibkr-market"), marker = join(directory, "market.want"), lock = join(directory, "market.lock");
mkdirSync(directory, { recursive: true });
let waitedMs = 0, paid = 0, sawWanted = false;
const startedAt = Date.parse("2026-10-28T18:00:00Z"), NativeDate = Date;
globalThis.Date = new Proxy(NativeDate, {
  construct: (target, args) => Reflect.construct(target, args.length ? args : [startedAt + waitedMs]),
  get: (target, key) => key === "now" ? () => startedAt + waitedMs : Reflect.get(target, key),
});
const nativeSetTimeout = globalThis.setTimeout;
performance.now = () => waitedMs;
// Advance only lock polling, so the deadline is tested without a real 20-second delay.
globalThis.setTimeout = ((callback: (...args: any[]) => void, ms?: number, ...args: any[]) => {
  if (ms !== undefined && ms > 0 && ms <= 250) return nativeSetTimeout(() => {
    sawWanted ||= existsSync(marker);
    waitedMs += ms;
    if (mode === "quote-release" && waitedMs === 1000) rmSync(lock, { recursive: true });
    callback(...args);
  }, 0);
  return nativeSetTimeout(callback, ms, ...args);
}) as typeof setTimeout;

class FakeBroker extends EventEmitter {
  connect() { queueMicrotask(() => this.emit(E.nextValidId, 1)); return this; }
  disconnect() { return this; }
  reqMarketDataType() {}
  reqMktData(id: number) { queueMicrotask(() => {
    if (mode === "quote-denied") { this.emit(E.error, new Error("Synthetic permission denied"), 354, id); return; }
    this.emit(E.marketDataType, id, 1);
    this.emit(E.tickPrice, id, 4, 100);
  }); }
  cancelMktData() {}
}
const original = { ...await import("@stoqey/ib") };
mock.module("@stoqey/ib", () => ({ ...original, IBApi: FakeBroker }));
globalThis.fetch = (async () => {
  paid++;
  return Response.json({ s: "ok", last: [90], updated: [Date.now() / 1000] }, { headers: { "x-api-ratelimit-consumed": "1" } });
}) as unknown as typeof fetch;
const { waitForIBKRMarket, ibkrMarketWanted } = await import("../../src/data/ibkr-market");
const busy = { unavailable: "IBKR market reader busy" };
const readMarker = () => JSON.parse(readFileSync(marker, "utf8"));

if (mode.startsWith("quote-")) {
  if (mode !== "quote-denied") {
    mkdirSync(lock);
    writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: process.pid, nonce: "synthetic-lease" }));
  }
  const result = mode === "quote-immediate"
    ? await (await import("../../src/data/marketdata")).quote("AAA")
    : (await (await import("../../src/tools")).quotes({ symbols: ["AAA"] })).quotes[0];
  console.log(JSON.stringify({ quote: result, waitedMs, paid, sawWanted, wantedRemains: existsSync(marker), lockRemains: existsSync(lock) }));
} else if (mode === "validation") {
  const valid = { pid: process.pid, nonce: "synthetic-waiter", expiresAt: Date.now() + 90_000 };
  const check = (value: unknown) => { writeFileSync(marker, JSON.stringify(value)); return ibkrMarketWanted(root); };
  const missing = ibkrMarketWanted(root), live = check(valid), expired = check({ ...valid, expiresAt: Date.now() });
  // Reap our own short-lived child, so its PID is known to be dead.
  const child = Bun.spawn([process.execPath, "-e", ""], { stdout: "ignore", stderr: "ignore" });
  await child.exited;
  const dead = check({ ...valid, pid: child.pid }), invalidPid = check({ ...valid, pid: 0 }), invalidNonce = check({ ...valid, nonce: "" });
  writeFileSync(marker, "{");
  console.log(JSON.stringify({ missing, live, expired, dead, invalidPid, invalidNonce, malformed: ibkrMarketWanted(root) }));
} else {
  let calls = 0;
  const markers: unknown[] = [];
  const foreign = { pid: mode === "foreign-pid" ? process.pid + 1 : process.pid, nonce: "another-waiter", expiresAt: Date.now() + 90_000 };
  let result: unknown;
  try {
    result = await waitForIBKRMarket(async () => {
      calls++;
      if (existsSync(marker)) markers.push(readMarker());
      if (calls === 1 || mode === "marker" && calls === 2) return busy;
      if (mode.startsWith("foreign-")) {
        if (mode === "foreign-pid") foreign.nonce = readMarker().nonce;
        writeFileSync(marker, JSON.stringify(foreign));
      }
      if (mode === "error") throw new Error("Synthetic read failure");
      return { value: "done" };
    }, 1000);
  } catch (error) { if (mode !== "error") throw error; }
  console.log(JSON.stringify({ result, pid: process.pid, startedAt, markers, foreign, remaining: existsSync(marker) ? readMarker() : undefined, wantedRemains: existsSync(marker) }));
}

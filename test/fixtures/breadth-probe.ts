import { mock } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const mode = process.argv[2], counterFile = process.argv[3]!;
const dir = mkdtempSync(join(tmpdir(), "desk-breadth-fixture-"));
process.env.DESK_DATA_DIR = join(dir, "desk"); process.env.OML_DIR = join(dir, "source");
const now = Date.parse("2026-10-01T15:00:00Z"), NativeDate = Date;
globalThis.Date = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [now]), get: (target, key) => key === "now" ? () => now : Reflect.get(target, key) });
mkdirSync(join(dir, "desk"), { recursive: true });
writeFileSync(join(dir, "desk", "desk.config.json"), JSON.stringify({ benchmark: "BENCH", universesFile: "universes.json" }));
writeFileSync(join(dir, "desk", "universes.json"), JSON.stringify({ universes: { basket: ["AAA", "BBB", "CCC", "DDD", "EEE", "FFF", "GGG", "HHH", "AAA"], _theme_etfs: ["BENCH"], inverse: ["INV"] }, universeMeta: { basket: { label: "Synthetic basket" } } }));
const dates: string[] = [];
for (let day = "2026-09-30"; dates.length < 273; day = new NativeDate(Date.parse(day) - 864e5).toISOString().slice(0, 10)) {
  const weekday = new NativeDate(day).getUTCDay(); if (weekday > 0 && weekday < 6) dates.unshift(day);
}
const barDir = join(dir, "source", "data", "market-history"); mkdirSync(barDir, { recursive: true });
for (const [symbol, close] of [["AAA", 110], ["BBB", 50], ["CCC", 100], ["DDD", 140], ["EEE", 90], ["FFF", 100], ["GGG", 120], ["HHH", 99], ["BENCH", 100]] as const) {
  let bars: { date: string; close: number }[] = dates.map((date) => ({ date, close: date === "2026-09-30" ? close : 100 }));
  if (symbol === "DDD") bars = bars.slice(-2);
  if (symbol === "EEE") bars.splice(bars.length - 10, 1);
  if (symbol === "FFF") bars.pop();
  if (mode === "gaps" && symbol === "AAA") bars.splice(bars.length - 2, 1);
  if (mode === "coverage-only") bars = bars.map(b => ({ ...b, close: b.date >= "2026-09-29" && symbol === "AAA" ? 110 : b.date === "2026-09-29" && symbol === "FFF" ? 50 : 100 }));
  if (mode === "short") bars = bars.slice(-2);
  if (mode === "empty" && symbol === "BENCH") bars = [];
  if (mode === "duplicate" && symbol === "BENCH") bars.push({ ...bars.at(-1)! });
  if (symbol === "CCC") bars.push({ date: "2026-10-01", close: 99999 }); // outside the benchmark calendar
  writeFileSync(join(barDir, `${symbol.toLowerCase()}.json`), JSON.stringify({ series: { TRADES: bars } }));
}
const counts = { brokerCalls: 0, networkCalls: 0 };
const save = () => writeFileSync(counterFile, JSON.stringify(counts)); save();
mock.module("../../src/data/ibkr", () => ({ liveSnapshot: async () => { counts.brokerCalls++; save(); throw new Error("Broker forbidden in local breadth reads"); } }));
// A module mock replaces every export, so it must name each one the server imports.
mock.module("../../src/data/crypto", () => ({
  cryptoMarket: async () => ({ unavailable: "Unrelated crypto source suppressed in local-bar tests" }),
  cryptoSpot: async () => ({ unavailable: true, source: "test", error: "Unrelated crypto source suppressed in local-bar tests" }),
}));
// market reads the live euro rate (IBKR, then Kraken); like crypto it is unrelated to these local-bar reads.
mock.module("../../src/data/euro-live", () => ({
  EURO_SYMBOL: /^(?:EURUSD|EUR\.USD|EURUSD=X|EUR\/USD)$/i,
  euroNow: async () => ({ unavailable: "Unrelated euro source suppressed in local-bar tests", reasons: [] }),
  euroQuoteRow: async (symbol: string) => ({ symbol, error: "Unrelated euro source suppressed in local-bar tests", reasons: [] }),
}));
// market also reads Asia's sessions live from Yahoo; like the euro rate it is unrelated to these local-bar reads.
mock.module("../../src/data/asia-overnight", () => ({
  asiaOvernight: async () => ({ unavailable: "Unrelated Asia source suppressed in local-bar tests" }),
}));
globalThis.fetch = (async () => { counts.networkCalls++; save(); throw new Error("Network forbidden in local breadth reads"); }) as unknown as typeof fetch;
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
await import("../../src/server");

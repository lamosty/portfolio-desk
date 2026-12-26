import { mock } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as sdk from "@stoqey/ib";
const requestedMode = process.argv[2]!;
const mode = requestedMode.startsWith("invalid-idea") ? "universe" : requestedMode === "rescale" ? "split" : ["fallback-cap-cache", "open-idea-cap", "plan-benchmark-cap"].includes(requestedMode) ? "fallback-cap" : requestedMode;
const dir = mkdtempSync(join(tmpdir(), "desk-owned-bars-"));
process.env.DESK_DATA_DIR = join(dir, "desk"); process.env.OML_DIR = join(dir, "source");
process.env.MARKETDATA_API_TOKEN = "synthetic-fixture-token";
let now = Date.parse("2026-09-30T22:00:00Z"); const NativeDate = Date;
globalThis.Date = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [now]), get: (target, key) => key === "now" ? () => now : Reflect.get(target, key) });
mkdirSync(join(dir, "desk"), { recursive: true });
writeFileSync(join(dir, "desk/desk.config.json"), JSON.stringify({ benchmark: "BENCH", wealth: { comparators: { currency: "USD", primary: { symbol: "ZZZA", currency: "USD" }, nasdaq: { symbol: "ZZZB", currency: "USD" }, secondary: { symbol: "SPY", currency: "USD" } } }, universesFile: "universes.json", ibkr: { timeoutMs: 40 }, marketdata: { dailyBudget: mode === "fallback-cap" ? 1000 : ["gap-budget", "public-deep-tail"].includes(mode) ? 0 : mode === "budget" ? 1 : 20, reserveFloor: 0 } }));
writeFileSync(join(dir, "desk/universes.json"), JSON.stringify({ universes: { basket: ["AAA", "BBB", "AAA"], _theme_etfs: ["CCC"] } }));
const row = (date: string, close: number) => ({ date, open: close - 1, high: close + 2, low: close - 2, close, volume: 1234 });
let provider = [row("2026-09-28", 10), row("2026-09-29", 11), row("2026-09-30", 12), row("2026-10-01", 999)];
const put = (path: string, value: unknown) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, JSON.stringify(value)); };
if (mode !== "standalone") {
  put(join(dir, "source/data/market-history/bench.json"), { series: { TRADES: provider.slice(0, 3) } });
  if (!["batch", "batchwide"].includes(mode)) put(join(dir, "source/data/market-history/aaa.json"), { series: { TRADES: [row("2026-09-28", 999), row("2026-09-29", 999)] } });
}
if (mode === "universe" || mode === "dry") {
  writeFileSync(join(dir, "source/data/latest.xml"), '<FlexStatement toDate="20260929"><OpenPosition symbol="HHH" assetCategory="STK" currency="USD" position="1" positionValue="10" fxRateToBase="1"/><CashReportCurrency currency="BASE_SUMMARY" endingCash="90"/></FlexStatement>');
}
if (["batch", "batchwide"].includes(mode)) writeFileSync(join(dir, "desk/universes.json"), JSON.stringify({ universes: { basket: Array.from({ length: 60 }, (_, i) => `SYN${String(i).padStart(3, "0")}`) } }));
if (mode === "held") { writeFileSync(join(dir, "desk/desk.config.json"), JSON.stringify({ benchmark: "", universesFile: "universes.json", ibkr: { timeoutMs: 40 }, marketdata: { dailyBudget: 20 } })); writeFileSync(join(dir, "desk/universes.json"), JSON.stringify({ universes: {} })); }
const provenance = { source: "synthetic-owned", fetchedAt: "2026-09-29T22:00:00.000Z", adjustment: "split-adjusted price; dividends unadjusted" };
if (mode === "imported-wide") put(join(dir, "desk/market-history/wide.json"), { series: { TRADES: [{ ...row("2026-09-29", 11), provenance }] } });
if (mode === "reader") put(join(dir, "source/data/market-history/ccc.json"), { series: { TRADES: [row("2026-09-28", 22)] } });
if (["reader", "standalone", "incremental", "invalid", "split", "cached", "public-tail", "public-minute-reference"].includes(mode)) put(join(dir, "desk/market-history/aaa.json"), { series: { TRADES: [{ ...row("2026-09-29", 11), provenance }] } });
if (mode === "incremental") put(join(dir, "desk/market-history/aaa.json"), { series: { TRADES: [{ ...row("2026-09-28", 10), provenance }, { ...row("2026-09-29", 11), provenance }] } });
if (requestedMode === "rescale") put(join(dir, "desk/market-history/aaa.json"), { series: { TRADES: [row("2026-09-28", 10), row("2026-09-29", 11)].map(b => ({ ...b, provenance })) } });
if (mode === "split") provider = [row("2026-09-28", 5), row("2026-09-29", 5.5), row("2026-09-30", 6)];
if (["matching-partial-revision", "contradicting-partial-revision"].includes(mode)) {
  put(join(dir, "desk/market-history/aaa.json"), { series: { TRADES: [row("2025-09-29", 8), row("2026-09-29", 11)].map(b => ({ ...b, provenance: { ...provenance, adjustment: "unknown" } })) } });
  provider = [row("2026-09-29", mode === "matching-partial-revision" ? 11 : 5.5), row("2026-09-30", 12)];
  put(join(dir, "source/data/market-history/bench.json"), { series: { TRADES: [row("2025-09-29", 8), row("2026-09-29", 11), row("2026-09-30", 12)] } });
}
if (["penny-overlap", "outside-tolerance", "basis-overlap"].includes(mode)) {
  put(join(dir, "desk/market-history/aaa.json"), { series: { TRADES: [row("2026-09-28", 100), row("2026-09-29", 100)].map(b => ({ ...b, provenance: { ...provenance, ...(mode === "basis-overlap" ? { adjustment: "split and dividend adjusted" } : {}) } })) } });
  provider = [row("2026-09-29", mode === "outside-tolerance" ? 100.11 : 100.04), row("2026-09-30", 101)];
}
if (mode.startsWith("duplicate-")) {
  put(join(dir, "desk/market-history/aaa.json"), { series: { TRADES: [row("2026-09-28", 10), row("2026-09-29", 11)].map(b => ({ ...b, provenance })) } });
  provider = [row("2026-09-29", 11), row("2026-09-29", mode.endsWith("conflict") ? 11.001 : 11), row("2026-09-30", 12)];
}
if (["partial-revision", "missing-overlap"].includes(mode)) {
  put(join(dir, "desk/market-history/aaa.json"), { series: { TRADES: [{ ...row("2026-09-28", 10), provenance }, { ...row("2026-09-29", 11), provenance }] } });
  provider = mode === "partial-revision" ? [row("2026-09-29", 5.5), row("2026-09-30", 6)] : [row("2026-09-30", 6)];
}
if (["long", "long-resume"].includes(mode)) provider.unshift(row("2023-10-02", 8));
if (mode === "wide-fallback") {
  provider.unshift(row("2022-09-30", 8));
  put(join(dir, "source/data/market-history/aaa.json"), { series: { TRADES: [row("2022-09-30", 8), row("2026-09-28", 10), row("2026-09-29", 11)] } });
}
if (mode === "benchmark-lag") { provider = [row("2026-09-28", 10), row("2026-09-29", 11)]; put(join(dir, "source/data/market-history/bench.json"), { series: { TRADES: provider } }); }
if (["partial-backfill", "prefix-repair"].includes(mode)) provider = [row("2026-09-30", 12)];
if (mode === "invalid") provider[2]!.high = 1;
if (mode === "catchup") { put(join(dir, "desk/market-history/aaa.json"), { series: { TRADES: [{ ...row("2024-09-30", 10), provenance }] } }); provider = [row("2024-09-30", 10), row("2025-09-30", 11)]; }
if (["internal-gap", "gap-failure", "gap-budget"].includes(mode)) {
  put(join(dir, "desk/market-history/aaa.json"), { series: { TRADES: ["2026-09-28", "2026-09-30"].map((date, i) => ({ ...row(date, i ? 12 : 10), provenance: { ...provenance, fetchedAt: "2026-09-30T22:00:00.000Z" } })) } });
  if (mode === "gap-budget") put(join(dir, "desk/market-history/aaa.json"), { series: { TRADES: [{ ...row("2026-09-28", 10), provenance }] } });
  if (["gap-failure", "gap-budget"].includes(mode)) provider = [row("2026-09-28", 10), row("2026-09-30", 12)];
}
if (["deep-gap", "deep-split", "deep-gap-tail", "public-deep-tail"].includes(mode)) {
  const dated = ["2023-09-28", "2023-09-29", "2023-10-02", "2024-10-01", "2025-10-01", "2026-09-28", "2026-09-29", "2026-09-30"];
  const original = dated.filter(d => d !== "2023-09-29" && !(["deep-gap-tail", "public-deep-tail"].includes(mode) && d === "2026-09-30")).map(date => ({ ...row(date, 10), provenance: { ...provenance, fetchedAt: "2026-09-30T22:00:00.000Z" } }));
  put(join(dir, "desk/market-history/aaa.json"), { series: { TRADES: original } });
  put(join(dir, "source/data/market-history/bench.json"), { series: { TRADES: dated.map(d => row(d, 10)) } });
  provider = dated.map(d => row(d, mode === "deep-split" ? 5 : 10));
}
if (mode === "partial-reader") {
  put(join(dir, "source/data/market-history/aaa.json"), { meta: { perSeriesStatus: { TRADES: { source: "synthetic-provider", fetchedAt: "2026-09-30T15:00:00Z" } } },
    series: { TRADES: [row("2026-09-28", 10), row("2026-09-29", 11), { ...row("2026-09-30", 999), partial: true }, row("2026-10-01", 888)] } });
}
if (["status-new", "status-migrate", "status-scoped"].includes(mode)) provider = provider.slice(0, 3);
if (mode === "partial-cache") {
  put(join(dir, "desk/market-history/aaa.json"), { series: { TRADES: [{ ...row("2026-09-29", 11), provenance }, { ...row("2026-09-30", 999), partial: true, provenance }] } });
}
if (mode === "cached-rebase") {
  now = Date.parse("2025-10-01T22:00:00Z");
  provider = ["2024-09-30", "2025-03-31", "2025-09-30", "2025-10-01"].map(d => row(d, 100));
  put(join(dir, "source/data/market-history/bench.json"), { series: { TRADES: provider } });
  put(join(dir, "desk/market-history/aaa.json"), { series: { TRADES: provider.slice(0, 3).map(b => ({ ...b, provenance: { ...provenance, fetchedAt: "2025-09-30T22:00:00.000Z" } })) } });
}
if (mode === "fallback-cap") {
  rmSync(join(dir, "source/data/market-history/aaa.json"));
  const names = [...Array.from({ length: 160 }, (_, i) => `AAA${String(i).padStart(3, "0")}`), "ZZHELD", "ZZSTALE"];
  put(join(dir, "desk/universes.json"), { universes: { basket: names } });
  for (const symbol of ["BENCH", ...names]) put(join(dir, `desk/market-history/${symbol.toLowerCase()}.json`), { series: { TRADES: provider.slice(0, symbol === "ZZSTALE" ? 1 : 2).map(b => ({ ...b, provenance })) } });
  put(join(dir, "desk/logs/collect-bars-status.json"), { through: "2026-09-29", completeSymbols: ["BENCH", ...names.filter(s => s !== "ZZSTALE")], unresolved: [{ symbol: "ZZSTALE" }] });
  if (["open-idea-cap", "plan-benchmark-cap"].includes(requestedMode)) {
    const idea = (id: string, symbol: string, extra = {}) => ({ id, symbol, createdAt: "2026-09-29T18:00:00Z", source: "background", action: "buy", direction: "long", horizonDays: 30, thesis: "Synthetic collector priority", ...extra });
    const ideas = [idea("old", "ZZOLD"), idea("amended", "ZZAMENDED", { amends: "old" }),
      idea("pending", "ZZPENDING", { entryMax: 10, fillBy: "2026-10-09" }), idea("live", "ZZLIVE"),
      idea("option", "ZZOPTION", { action: "long_call", pendingEntry: true, horizonDays: 1, createdAt: "2026-09-01T18:00:00Z", expiry: "2026-10-23" }),
      idea("expired-option", "ZZEXPIRED", { action: "long_call", expiry: "2026-09-29" }),
      idea("completed", "ZZCLOSED", { horizonDays: 1, createdAt: "2026-09-01T18:00:00Z" }),
      idea("intent", "ZZINTENT", { origin: "owner", action: "hold" }), idea("benchmark", "BENCH"), idea("held", "ZZHELD")];
    writeFileSync(join(dir, "desk/ideas.jsonl"), ideas.map(i => JSON.stringify(i)).join("\n") + "\n");
  }
}
if (["dry", "universe", "batch", "batchwide", "held", "imported-wide", "fallback-cap", "qqqe"].includes(mode)) {
  const { MARKET } = await import("../../src/data/market-universe");
  // Keep the default benchmark and leaders cross-asset sweep current so each
  // scenario requests only its deliberately missing histories.
  for (const symbol of new Set([...MARKET.map(([s]) => s), "GLD", "TLT", "IEF", "UUP", "HYG", "LQD", "ZZZA", "ZZZB"])) put(join(dir, `desk/market-history/${symbol.toLowerCase()}.json`), { series: { TRADES: provider.slice(0, 3).map(b => ({ ...b, provenance: { ...provenance, fetchedAt: "2026-09-30T22:00:00Z" } })) } });
}
if (mode === "qqqe") {
  rmSync(join(dir, "desk/market-history/qqqe.json"));
  for (const symbol of ["BENCH", "AAA", "BBB", "CCC", "LIVE"]) put(join(dir, `desk/market-history/${symbol.toLowerCase()}.json`), { series: { TRADES: provider.slice(0, 3).map(b => ({ ...b, provenance: { ...provenance, fetchedAt: "2026-09-30T22:00:00Z" } })) } });
}
if (requestedMode === "plan-benchmark-cap") {
  mkdirSync(join(dir, "desk/notes"), { recursive: true });
  for (const symbol of ["SPY", "QQQ", "IWM", "IEF", "UUP", "LQD", "ZZZA", "ZZZB"]) put(join(dir, `desk/market-history/${symbol.toLowerCase()}.json`), { series: { TRADES: provider.slice(0, 2).map(b => ({ ...b, provenance })) } });
  writeFileSync(join(dir, "desk/notes/2026-09-29-weekly.md"), '---\njob: "weekly"\ncreatedAt: 2026-09-29T21:00:00Z\nsymbols: ["ZZPLAN"]\n---\nSynthetic weekly plan.');
  writeFileSync(join(dir, "desk/notes/2026-09-28-weekly.md"), '---\njob: "weekly"\ncreatedAt: 2026-09-28T21:00:00Z\nsymbols: ["ZZOLDPLAN"]\n---\nSynthetic old plan.');
}
if (requestedMode.startsWith("invalid-idea")) {
  for (const symbol of ["BENCH", "BBB", "CCC", "LIVE"]) put(join(dir, `desk/market-history/${symbol.toLowerCase()}.json`), { series: { TRADES: provider.slice(0, 3).map(b => ({ ...b, provenance })) } });
  const ideas = ["HG=F", "SI=F", "^GSPC", "AAA"].map((symbol, i) => ({ id: `idea-${i}`, symbol, createdAt: "2026-09-29T18:00:00Z", source: "background", action: "buy", direction: "long", horizonDays: 30, thesis: "Synthetic symbol membership" }));
  writeFileSync(join(dir, "desk/ideas.jsonl"), ideas.map(i => JSON.stringify(i)).join("\n") + "\n");
  if (requestedMode === "invalid-idea-migrate") {
    put(join(dir, "desk/universes.json"), { universes: { basket: ["AAA", "BAD=CONFIG"] } });
    put(join(dir, "desk/market-history/bad=stored.json"), { series: { TRADES: provider.slice(0, 3).map(b => ({ ...b, provenance })) } });
    put(join(dir, "desk/logs/collect-bars-status.json"), { through: "2026-09-29" });
    mkdirSync(join(dir, "desk/notes"), { recursive: true });
    writeFileSync(join(dir, "desk/notes/2026-09-29-weekly.md"), '---\njob: "weekly"\ncreatedAt: 2026-09-29T21:00:00Z\nsymbols: ["BAD=WEEKLY"]\n---\nSynthetic weekly membership.');
  }
}
if (mode === "weekend-coverage") {
  now = Date.parse("2026-10-11T12:00:00Z");
  provider = [row("2026-10-05", 10), row("2026-10-06", 11), row("2026-10-07", 12)];
  for (const symbol of ["BENCH", "AAA"]) put(join(dir, `desk/market-history/${symbol.toLowerCase()}.json`), { series: { TRADES: provider.map(b => ({ ...b, provenance: { ...provenance, fetchedAt: "2026-10-07T22:00:00Z" } })) } });
  put(join(dir, "source/data/market-history/bench.json"), { series: { TRADES: provider } });
}
if (["cached-contract", "cached-old-contract", "cached-other-account", "cached-other-book", "cached-other-currency"].includes(mode)) {
  put(join(dir, "desk/desk.config.json"), { benchmark: "BENCH", wealth: { comparators: { currency: "USD", primary: { symbol: "ZZZA", currency: "USD" }, nasdaq: { symbol: "ZZZB", currency: "USD" }, secondary: { symbol: "SPY", currency: "USD" } } }, universesFile: "universes.json", ibkr: { account: "SYNTH", timeoutMs: 40 }, marketdata: { dailyBudget: 20, reserveFloor: 0 } });
  put(join(dir, "desk/account-readings/2026-09-30T21-00-00.000Z.json"), { account: "SYNTH", fetchedAt: "2026-09-30T21:00:00.000Z", accounts: 1, baseCurrency: "USD", netLiquidation: 100, totalCash: 90, fx: { USD: 1, EUR: 1.1 },
    positions: [{ symbol: "AAA", secType: "STK", currency: "EUR", conId: 456, exchange: "SMART", primaryExchange: "TESTEX", quantity: 1, marketPrice: 10, marketValue: 10, avgCost: 9, unrealizedPnl: 1 }], fills: [] });
}
if (["cached-old-contract", "cached-other-account", "cached-other-book", "cached-other-currency"].includes(mode)) {
  const file = join(dir, "desk/account-readings/2026-09-30T21-00-00.000Z.json"), reading = JSON.parse(readFileSync(file, "utf8"));
  rmSync(file); reading.fetchedAt = "2026-09-29T21:00:00.000Z";
  if (mode === "cached-other-account") reading.account = "OTHER";
  if (mode === "cached-other-currency") reading.positions[0].currency = "USD";
  put(join(dir, "desk/account-readings/2026-09-29T21-00-00.000Z.json"), reading);
  put(join(dir, "desk/flex/latest.xml"), null);
  writeFileSync(join(dir, "desk/flex/latest.xml"), `<FlexStatement accountId="${mode === "cached-other-book" ? "OTHER" : "SYNTH"}" toDate="20260930"><OpenPosition symbol="AAA" assetCategory="STK" currency="EUR" position="2" positionValue="20" fxRateToBase="1.1"/></FlexStatement>`);
}
const originalBytes = mode.startsWith("duplicate-") || requestedMode === "rescale" ? readFileSync(join(dir, "desk/market-history/aaa.json"), "utf8") : undefined;
if (mode.startsWith("foreign-revision")) {
  const originals = [row("2026-09-24", 8), row("2026-09-25", 9), row("2026-09-28", 10), row("2026-09-29", 11), row("2026-09-30", 12)];
  put(join(dir, "desk/market-history/aaa.json"), { series: { TRADES: originals.map(b => ({ ...b, provenance: { ...provenance, fetchedAt: "2026-09-30T22:00:00Z", currency: "EUR", calendar: "venue_unverified" } })) } });
  provider = originals.map((b, i) => row(b.date, b.close + (i >= 2 ? .1 : mode.endsWith("anchor") && i === 1 ? 1 : 0)));
  mkdirSync(join(dir, "desk/flex"), { recursive: true });
  writeFileSync(join(dir, "desk/flex/latest.xml"), '<FlexStatement accountId="SYNTHETIC" fromDate="20260930" toDate="20260930"><OpenPosition symbol="AAA" assetCategory="STK" currency="EUR" position="1" positionValue="12" fxRateToBase="1"/></FlexStatement>');
}
if (mode.startsWith("rename-")) {
  put(join(dir, "desk/market-history/sats.json"), { series: { TRADES: provider.slice(0, 2).map(b => ({ ...b, provenance })) } });
  put(join(dir, "desk/logs/collect-bars-status.json"), { through: "2026-09-29", completeSymbols: ["SATS"] });
}
const calls: any[] = [], requests: any[] = []; let connections = 0, disconnects = 0;
class FakeIB extends EventEmitter {
  connect() { connections++; setTimeout(() => { this.emit(sdk.EventName.connected); if (!mode.startsWith("foreign-revision") && !["rename-broker", "primary", "spacing", "incremental", "universe", "invalid", "split", "timeout", "pacing", "held", "catchup", "internal-gap", "gap-failure", "gap-budget", "partial-cache", "class-symbols", "cached-contract", "cached-old-contract", "cached-other-account", "cached-other-book", "cached-other-currency", "duplicate-broker-conflict", "duplicate-broker-same", "status-new", "status-migrate", "status-scoped"].includes(mode)) mode === "farm-error" ? this.emit(sdk.EventName.error, new Error("Synthetic farm disconnected"), 2105, -1) : this.emit(sdk.EventName.info, "Synthetic farm disconnected", 2105); }, 0); return this; }
  disconnect() { disconnects++; return this; }
  cancelHistoricalData() { return this; }
  reqHistoricalData(id: number, contract: any, end: string, duration: string, size: string, what: string, rth: boolean) {
    calls.push({ symbol: contract.symbol, conId: contract.conId, ...(mode.startsWith("cached-") ? { currency: contract.currency, exchange: contract.exchange, primaryExch: contract.primaryExch } : {}), end, duration, size, what, rth });
    if (mode === "rename-broker" && contract.symbol !== "ECHO") { setTimeout(() => this.emit(sdk.EventName.error, new Error("Retired ticker"), 200, id), 0); return this; }
    if (mode === "timeout") return this;
    if (mode === "pacing") { setTimeout(() => this.emit(sdk.EventName.error, new Error("Historical pacing"), 162, id), 0); return this; }
    setTimeout(() => { for (const b of provider) this.emit(sdk.EventName.historicalData, id, b.date.replaceAll("-", ""), b.open, b.high, b.low, b.close, b.volume); this.emit(sdk.EventName.historicalData, id, "finished"); }, 0); return this;
  }
}
mock.module("../../src/data/public-bars", () => ({ publicDailyBars: async (_symbol: string, _from: string, to: string) => {
  if (mode === "public-tail") return { rows: provider.slice(1, 3), source: "yahoo-chart-daily", fetchedAt: new Date().toISOString() };
  if (mode === "public-deep-tail") return { rows: [row("2026-09-29", 10), row("2026-09-30", 10)], source: "yahoo-chart-daily", fetchedAt: new Date().toISOString() };
  if (mode === "public-minute-reference") return { rows: to === "2026-09-29" ? [row("2026-09-29", 11)] : [row("2026-09-29", 11.02), row("2026-09-30", 12)],
    source: to === "2026-09-29" ? "yahoo-chart-daily" : "yahoo-chart-regular-minutes", fetchedAt: new Date().toISOString() };
  throw new Error("Synthetic public source unavailable");
} }));
mock.module("../../src/data/ibkr", () => ({ liveSnapshot: async () => ({ fetchedAt: "2026-09-30T22:00:00.000Z", positions: [{ symbol: mode === "fallback-cap" ? "ZZHELD" : "LIVE", secType: "STK", currency: "USD", conId: 123, exchange: "SMART", ...(mode === "fallback-cap" ? { primaryExchange: "NYSE" } : {}) }], fills: [], baseCurrency: "USD", accounts: 1, netLiquidation: 100, totalCash: 90, fx: { USD: 1 } }) }));
mock.module("../../src/data/broker-endpoint", () => ({ requireBrokerOn: () => {}, brokerEndpoint: () => ({ host: "gateway.invalid", port: 4321 }), probeBrokerEndpoint: async () => ({ status: "connected" }) }));
mock.module("@stoqey/ib", () => ({ ...sdk, IBApi: FakeIB }));
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input)); requests.push({ ...(mode === "fallback-cap" || mode.startsWith("rename-") ? { symbol: url.pathname.split("/").filter(Boolean).at(-1) } : {}), from: url.searchParams.get("from"), to: url.searchParams.get("to"), split: url.searchParams.get("adjustsplits"), dividend: url.searchParams.get("adjustdividends") });
  if (mode === "rename-fallback" && !url.pathname.includes("/ECHO/")) return Response.json({ s: "no_data" });
  return Response.json({ s: "ok", t: provider.map((b) => Date.parse(`${b.date}T04:00:00Z`) / 1000), o: provider.map((b) => b.open), h: provider.map((b) => b.high), l: provider.map((b) => b.low), c: provider.map((b) => b.close), v: provider.map((b) => b.volume) }, { headers: { "x-api-ratelimit-consumed": "1", "x-api-ratelimit-remaining": mode === "fallback-cap" ? "2000" : "100" } });
}) as unknown as typeof fetch;
try {
  const data = await import("../../src/data/bars"), collector = await import("../../src/data/collect-bars"), access = await import("../../src/data/access");
  let result: unknown;
  if (requestedMode === "fallback-cap-cache") {
    const md = await import("../../src/data/marketdata");
    await md.dailyOHLCV("AAA159", "2026-09-29", "2026-09-30");
  }
  if (mode === "reader") put(join(dir, "source/data/market-history/ccc.json"), { series: { TRADES: [row("2026-09-28", 22)] } });
  if (mode === "qqqe") {
    const first = await collector.collectBars();
    const again = await collector.collectBars();
    result = { first, again, own: data.deskHistoryBars("QQQE") };
  } else if (requestedMode.startsWith("invalid-idea")) {
    let first: unknown, error: string | undefined;
    try { first = await collector.collectBars({ dryRun: requestedMode === "invalid-idea-dry", ...(requestedMode === "invalid-idea-explicit" ? { symbols: ["AAA", "HG=F"] } : {}) }); }
    catch (e) { error = (e as Error).message; }
    const statusFile = join(dir, "desk/logs/collect-bars-status.json");
    result = { first, error, own: data.deskHistoryBars("AAA"), status: existsSync(statusFile) ? JSON.parse(readFileSync(statusFile, "utf8")) : null };
  } else if (mode.startsWith("foreign-revision")) {
    const first = await collector.collectBars({ symbols: ["AAA"] });
    const replacement = "results" in first ? first.results[0]?.historyReplacement : undefined;
    const before = replacement ? JSON.parse(readFileSync(join(dir, "desk", replacement.backupFile), "utf8")) : undefined;
    const second = await collector.collectBars({ symbols: ["AAA"] });
    result = { first, second, before, own: data.deskHistoryBars("AAA") };
  } else if (mode.startsWith("rename-")) {
    const first = await collector.collectBars({ symbols: ["SATS"] });
    result = { first, own: data.deskHistoryBars("SATS"), aliasFile: existsSync(data.deskBarFile("ECHO")) };
  } else if (mode === "partial-reader") {
    result = { rows: data.bars("AAA"), status: data.barHistoryStatus("AAA", ["2026-09-28", "2026-09-29", "2026-09-30"]) };
  } else if (["reader", "standalone"].includes(mode)) {
    result = { rows: data.bars("AAA"), history: data.historyBars("AAA"), owned: data.deskHistoryBars("AAA"), legacyOnly: data.bars("CCC"), symbols: data.allSymbols() };
  } else if (mode === "switch") {
    const before = data.bars("AAA").at(-1)!.close;
    put(join(dir, "desk/market-history/aaa.json"), { series: { TRADES: [{ ...row("2026-09-29", 11), provenance }] } });
    const after = data.bars("AAA").at(-1)!.close;
    rmSync(join(dir, "source/data/market-history"), { recursive: true });
    result = { before, after, withoutLegacy: data.bars("AAA").at(-1)!.close };
  } else if (mode === "cached") {
    let rejected = false; try { await access.withCachedData(() => collector.collectBars({ symbols: ["AAA"] })); } catch { rejected = true; }
    result = { rejected, rows: access.withCachedData(() => data.bars("AAA")) };
  } else if (mode === "earlier") {
    put(join(dir, "desk/market-history/aaa.json"), { series: { TRADES: [{ ...row("2026-09-29", 11), provenance }] } });
    let rejected = false; try { await collector.collectBars({ symbols: ["AAA"], from: "2023-10-01" }); } catch { rejected = true; }
    result = { rejected, own: data.deskHistoryBars("AAA") };
  } else if (["status-new", "status-migrate", "status-scoped"].includes(mode)) {
    const first = await collector.collectBars({ symbols: mode === "status-scoped" ? ["AAA", "BBB"] : ["AAA"] });
    const scoped = mode === "status-scoped" ? await collector.collectBars({ symbols: ["AAA"] }) : undefined;
    if (mode === "status-migrate") {
      const path = join(dir, "desk/logs/collect-bars-status.json"), old = JSON.parse(readFileSync(path, "utf8"));
      delete old.completeSymbols; put(path, old);
    }
    now = Date.parse("2026-10-01T22:00:00Z");
    put(join(dir, "source/data/market-history/bench.json"), { series: { TRADES: [...provider, row("2026-10-01", 13)] } });
    const second = await collector.collectBars({ symbols: mode === "status-scoped" ? ["BBB"] : ["AAA"] });
    const third = await collector.collectBars({ symbols: ["AAA"] });
    provider.push(row("2026-10-01", 13));
    now += 7 * 3600_000;
    const recovered = await collector.collectBars({ symbols: ["AAA"] });
    result = { first, scoped, second, third, recovered };
  } else if (mode === "dates") {
    result = ["2026-09-30T20:59:00Z", "2026-09-30T21:00:00Z", "2026-10-04T22:00:00Z", "2026-12-01T21:59:00Z", "2026-12-01T22:00:00Z"].map(collector.settledBarDate);
  } else if (mode === "cached-rebase") {
    const md = await import("../../src/data/marketdata");
    const cached = await md.dailyOHLCV("AAA", "2024-09-30", "2025-09-30");
    now += 240_000;
    provider = provider.map(b => row(b.date, 50));
    const first = await collector.collectBars({ symbols: ["AAA"] });
    result = { cached, first, own: data.deskHistoryBars("AAA") };
  } else if (mode === "cachetime") {
    const md = await import("../../src/data/marketdata");
    const first = await md.dailyOHLCV("AAA", "2026-09-28", "2026-09-30"); now += 300_000;
    const second = await md.dailyOHLCV("AAA", "2026-09-28", "2026-09-30");
    result = { first: first.fetchedAt, second: second.fetchedAt, rows: second.bars.length };
  } else {
    const symbols = ["dry", "universe", "batch", "batchwide", "held", "imported-wide", "fallback-cap"].includes(mode) ? undefined : ["budget", "timeout", "pacing"].includes(mode) ? ["AAA", "BBB"] : ["benchmark-lag", "weekend-coverage"].includes(mode) ? ["BENCH", "AAA"] : mode === "class-symbols" ? ["SYN-A", "SYN-B"] : ["AAA"];
    const from = mode === "long" ? "2023-10-01" : mode === "long-resume" ? "2023-09-30" : undefined;
    const first = await collector.collectBars({ symbols, from, dryRun: ["dry", "batch", "batchwide", "imported-wide"].includes(mode), limit: mode === "universe" ? 1 : mode === "batchwide" ? 20 : undefined });
    const own = data.deskHistoryBars("AAA");
    const replaced = "results" in first ? (first.results[0] as any)?.historyReplacement : undefined;
    const backup = replaced?.backupFile ? { bytes: readFileSync(join(dir,"desk",replaced.backupFile),"utf8"), mode: statSync(join(dir,"desk",replaced.backupFile)).mode & 0o777, directoryMode: statSync(join(dir,"desk",replaced.backupFile,"..")).mode & 0o777 } : null;
    if (mode === "catchup") provider = [row("2025-09-30", 11), row("2026-09-28", 10), row("2026-09-29", 11), row("2026-09-30", 12)];
    if (mode === "prefix-repair") { provider = [row("2026-09-28", 10), row("2026-09-29", 11), row("2026-09-30", 12)]; now += 7 * 3600_000; }
    const again = mode === "gap-failure" || mode === "prefix-repair" || mode === "long-resume" || mode === "catchup" || mode === "primary" || mode === "fallback" || mode === "farm-error" || mode === "incremental" ? await collector.collectBars({ symbols, from }) : undefined;
    result = { backup, first, again, own, legacy: existsSync(join(dir, "source/data/market-history/aaa.json")) ? JSON.parse(readFileSync(join(dir, "source/data/market-history/aaa.json"), "utf8")) : null, historyStatus: data.barHistoryStatus("AAA", ["2026-09-28", "2026-09-29", "2026-09-30"]), after: data.deskHistoryBars("AAA"), rows: data.bars("AAA"), symbols: data.allSymbols(), status: first.dryRun ? null : JSON.parse(readFileSync(join(dir, "desk/logs/collect-bars-status.json"), "utf8")), ...(originalBytes ? { originalBytes, finalBytes: readFileSync(data.deskBarFile("AAA"), "utf8") } : {}), file: own.length ? JSON.parse(readFileSync(data.deskBarFile("AAA"), "utf8")) : null };
  }
  console.log(JSON.stringify({ result, calls, requests, connections, disconnects, ...(mode.startsWith("cached-") ? { book: (await import("../../src/data/flex")).flexPositions()?.positions.map(p => [p.symbol, p.quantity]) } : {}) }));
} finally { rmSync(dir, { recursive: true, force: true }); }

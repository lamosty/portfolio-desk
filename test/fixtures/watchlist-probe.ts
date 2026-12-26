import { mock } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const dir = mkdtempSync(join(tmpdir(), "desk-watchlist-"));
process.env.DESK_DATA_DIR = dir; process.env.OML_DIR = join(dir, "legacy");
const NativeDate = Date, now = Date.parse("2026-10-16T12:00:00Z");
globalThis.Date = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [now]), get: (target, key) => key === "now" ? () => now : Reflect.get(target, key) });
const put = (file: string, data: unknown) => { mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, JSON.stringify(data)); };
put(join(dir, "desk.config.json"), { universesFile: "universes.json", benchmark: "SPY", marketdata: { dailyBudget: 0 } });
const themes = { universes: { semis: ["FICT02", "FICT02"], _theme_etfs: ["SPY"] } };
put(join(dir, "universes.json"), themes);
const us = (symbol: string) => ({ id: symbol, label: symbol, sourceSymbol: symbol, kind: "stock", venue: "US", currency: "USD", status: "supported", symbol, reason: "Explicit US fixture identity." });
const list = { version: 1, name: "Synthetic Favorites", source: { note: "source.md", asOf: "2026-10-15", sha256: "a".repeat(64), method: "saved_screenshot_transcription", omissions: ["Some rows were not captured."] },
  entries: [us("FICT01"), us("FICT02"), us("FICT03"), us("FICT04"), us("FICT05"), ...["FICT06", "FICT07", "FICT08"].map(symbol => ({ id: symbol, label: symbol, sourceSymbol: symbol, kind: "stock", venue: "Europe", currency: "EUR", status: "unsupported_route", reason: "Specified foreign venue not supported by this route." })),
    { id: "FICXUSD", label: "Bitcoin product", sourceSymbol: "FICXUSD", kind: "fund", venue: null, currency: null, status: "identity_unresolved", reason: "Listing not established." }] };
put(join(dir, "owner-watchlist.json"), list);
const { usRegularCloseMinute } = await import("../../src/data/volume");
const dates: string[] = [];
for (let t = Date.parse("2026-04-01T12:00:00Z"); t <= Date.parse("2026-10-15T12:00:00Z"); t += 864e5) { const day = new Date(t).toISOString().slice(0, 10); if (usRegularCloseMinute(day) !== undefined) dates.push(day); }
const rows = dates.map((date, i) => ({ date, open: 99+i, high: 102+i, low: 98+i, close: 100+i, volume: 10000+i,
  provenance: { source: "synthetic", fetchedAt: "2026-10-15T22:00:00Z", adjustment: "split-adjusted price; dividends unadjusted", session: "regular", currency: "USD" } }));
for (const symbol of ["SPY", "FICT02", "FICT06", "FICT07", "FICT08"]) put(join(dir, `market-history/${symbol.toLowerCase()}.json`), { series: { TRADES: rows } });
put(join(dir, "market-history/fict03.json"), { series: { TRADES: rows.slice(-10) } });
put(join(dir, "market-history/fict04.json"), { series: { TRADES: rows.slice(0,-1) } });
put(join(dir, "market-history/fict05.json"), { series: { TRADES: rows.map(b => ({ ...b, provenance: { ...b.provenance, currency: "EUR" } })) } });
const canonicalStatus = JSON.stringify({ through: "2026-10-15", completeSymbols: ["FICT02", "SPY"], marker: "whole-universe-evidence" });
mkdirSync(join(dir, "logs")); writeFileSync(join(dir, "logs/collect-bars-status.json"), canonicalStatus);
writeFileSync(join(dir, "logs/collect-bars.log"), "Whole-universe log evidence\n");
const requests: string[] = []; let accountRequests = 0;
mock.module("../../src/data/public-bars", () => ({ publicDailyBars: async () => { throw new Error("Synthetic public source unavailable"); } }));
mock.module("../../src/data/ibkr", () => ({ liveSnapshot: async () => { const { requireProviderAccess } = await import("../../src/data/access"); requireProviderAccess("IBKR"); accountRequests++; throw new Error("Fixture has no live account."); } }));
mock.module("../../src/data/broker-endpoint", () => ({ requireBrokerOn: () => {}, probeBrokerEndpoint: async () => ({ status: "connected" }), brokerEndpoint: () => ({ host: "invalid", port: 1 }) }));
mock.module("../../src/data/ibkr-bars", () => ({ IBKR_BAR_SPACING_MS: 1000, openIbkrBars: async () => ({ daily: async (symbol: string, from: string, through: string) => { requests.push(symbol); return rows.filter(b => b.date >= from && b.date <= through); }, close() {}, codes: [] }) }));
try {
  const { readWatchlist, watchlistSymbols, watchlistSchema } = await import("../../src/data/watchlist");
  const { collectBars } = await import("../../src/data/collect-bars");
  const { scan } = await import("../../src/tools");
  const { withCachedData } = await import("../../src/data/access");
  const before = await withCachedData(() => scan({ universe: "watchlist", preset: "momentum", limit: 40 }));
  const defaultsBefore = await withCachedData(() => scan({ preset: "momentum" }));
  const dry = await collectBars({ dryRun: true, watchlist: true, through: "2026-10-15" });
  const defaultDry = await collectBars({ dryRun: true, through: "2026-10-15" });
  const collected = await collectBars({ watchlist: true, symbols: ["FICT01", "FICT02"], through: "2026-10-15" });
  const after = await withCachedData(() => scan({ universe: "watchlist", preset: "momentum", limit: 1 }));
  const defaultsAfter = await withCachedData(() => scan({ preset: "momentum" }));
  let rejected = false; try { await collectBars({ watchlist: true, symbols: ["FICT06"] }); } catch { rejected = true; }
  const invalid = watchlistSchema.safeParse({ ...list, entries: [{ ...us("FICT08"), venue: "Paris", currency: "EUR" }] }).success;
  const members = watchlistSymbols(readWatchlist());
  rmSync(join(dir, "owner-watchlist.json"));
  const absent = await withCachedData(() => scan({ universe: "watchlist", preset: "momentum" }));
  writeFileSync(join(dir, "owner-watchlist.json"), '{"secret":"synthetic-sensitive-body"}');
  let invalidError = ""; try { readWatchlist(); } catch(e) { invalidError = (e as Error).message; }
  console.log(JSON.stringify({ before, after, dry, defaultDry, collected, members, requests, accountRequests, rejected, invalid,
    defaultUnchanged: JSON.stringify(defaultsBefore) === JSON.stringify(defaultsAfter), themesUnchanged: readFileSync(join(dir,"universes.json"),"utf8") === JSON.stringify(themes),
    canonicalStatusUnchanged: readFileSync(join(dir,"logs/collect-bars-status.json"),"utf8") === canonicalStatus,
    canonicalLogUnchanged: readFileSync(join(dir,"logs/collect-bars.log"),"utf8") === "Whole-universe log evidence\n", absent, invalidError }));
} finally { rmSync(dir, { recursive: true, force: true }); }

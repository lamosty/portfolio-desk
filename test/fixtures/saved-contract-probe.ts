import { mock } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// A sold fund listed outside the US keeps the broker identity the account saved, and a stopped
// history of a holding or comparison fund is reported. Modes: reading, trades, ambiguous, none,
// held-stale, watchlist.
const mode = process.argv[2] ?? "reading";
const dir = mkdtempSync(join(tmpdir(), "desk-saved-contract-"));
process.env.DESK_DATA_DIR = join(dir, "desk"); process.env.OML_DIR = join(dir, "absent"); process.env.MARKETDATA_API_TOKEN = "synthetic";
const now = Date.parse("2026-10-22T22:00:00Z"), NativeDate = Date;
globalThis.Date = new Proxy(NativeDate, { construct: (target, args) => Reflect.construct(target, args.length ? args : [now]), get: (target, key) => key === "now" ? () => now : Reflect.get(target, key) });
const put = (path: string, body: unknown) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body)); };
put(join(dir, "desk/desk.config.json"), { timeZone: "Europe/Berlin", benchmark: "BENCH", universesFile: "universes.json", ibkr: { account: "DEMOACCT" },
  wealth: { comparators: { currency: "EUR", primary: { symbol: "DEMOIDX", currency: "EUR" }, nasdaq: { symbol: "DEMONQ", currency: "USD" }, secondary: { symbol: "DEMOIDX", currency: "EUR" } } },
  marketdata: { dailyBudget: 1000, reserveFloor: 3 } });
put(join(dir, "desk/universes.json"), { universes: { synthetic: ["BENCH"] } });
const weekdays = (from: string, to: string) => {
  const out: string[] = [];
  for (let t = Date.parse(`${from}T12:00:00Z`); t <= Date.parse(`${to}T12:00:00Z`); t += 864e5) if (![0, 6].includes(new NativeDate(t).getUTCDay())) out.push(new NativeDate(t).toISOString().slice(0, 10));
  return out;
};
const bar = (date: string) => ({ date, open: 100, high: 100, low: 100, close: 100, volume: 100 });
const position = (symbol: string, conId: number) => ({ symbol, conId, exchange: "SMART", primaryExchange: "DEMOX", secType: "STK", currency: "EUR", quantity: 1, marketPrice: 100, marketValue: 100, avgCost: 100, unrealizedPnl: 0 });
const reading = (fetchedAt: string, positions: unknown[]) => put(join(dir, "desk/account-readings", `${fetchedAt.replaceAll(":", "-")}.json`),
  { account: "DEMOACCT", fetchedAt, accounts: 1, baseCurrency: "EUR", netLiquidation: 100, totalCash: 100, fx: { EUR: 1 }, positions, fills: [] });
const trade = (conid: number) => `<Trade accountId="DEMOACCT" symbol="DEMOIDX" conid="${conid}" assetCategory="STK" currency="EUR" buySell="BUY" quantity="1" tradePrice="100" fxRateToBase="1" tradeDate="20260901" levelOfDetail="EXECUTION"/>`;
const trades = (conids: number[]) => put(join(dir, "desk/flex/trades-latest.xml"), `<FlexStatement accountId="DEMOACCT" fromDate="20260101" toDate="20261021"><Trades>${conids.map(trade).join("")}</Trades></FlexStatement>`);
// The newest reading never holds the batch's fund: it was sold. An older one may.
if (mode === "reading" || mode === "watchlist") reading("2026-09-01T20:00:00Z", [position("DEMOIDX", 5151)]);
reading("2026-10-20T20:00:00Z", mode === "held-stale" || mode === "none" ? [position("DEMOHELD", 6161)] : []);
if (mode === "trades") trades([5252]);
if (mode === "ambiguous") trades([5252, 5353]);
if (mode === "watchlist") put(join(dir, "desk/owner-watchlist.json"), { version: 1, name: "Synthetic Favorites",
  source: { note: "source.md", asOf: "2026-10-15", sha256: "a".repeat(64), method: "saved_screenshot_transcription", omissions: ["Unshared lists absent."] },
  entries: [{ id: "DEMOIDX", label: "DEMOIDX", sourceSymbol: "DEMOIDX", kind: "fund", venue: "US", currency: "USD", status: "supported", symbol: "DEMOIDX", reason: "Explicit US fixture identity." }] });
mock.module("../../src/data/ibkr", () => ({ liveSnapshot: async () => ({ fetchedAt: "2026-10-22T22:00:00Z", positions: [] }) }));
mock.module("../../src/data/broker-endpoint", () => ({ requireBrokerOn: () => {}, probeBrokerEndpoint: async () => ({ status: "connected" }) }));
const asked: { symbol: string; contract?: unknown }[] = [];
// The broker answers only for a contract with a saved identity; in held-stale mode it has nothing after the sale date.
mock.module("../../src/data/ibkr-bars", () => ({ IBKR_BAR_SPACING_MS: 0, openIbkrBars: async () => ({
  daily: async (symbol: string, from: string, to: string, contract?: { conId?: number }) => {
    asked.push({ symbol, contract });
    return contract?.conId ? weekdays(from, mode === "held-stale" && to > "2026-09-30" ? "2026-09-30" : to).map(bar) : [];
  },
  codes: [], close: () => {} }) }));
globalThis.fetch = (async () => Response.json({ s: "no_data" })) as unknown as typeof fetch;
try {
  const { collectBars, BAR_ADJUSTMENT } = await import("../../src/data/collect-bars");
  const { deskHistoryBars } = await import("../../src/data/bars");
  const { sweepHealth } = await import("../../src/health-sweep");
  const stored = (symbol: string) => put(join(dir, "desk/market-history", `${symbol.toLowerCase()}.json`), { series: { TRADES: weekdays("2026-09-01", "2026-09-30").map(date => ({ ...bar(date),
    provenance: { source: "synthetic-owned", fetchedAt: "2026-09-30T22:00:00.000Z", adjustment: BAR_ADJUSTMENT, currency: "EUR", calendar: "venue_unverified" } })) } });
  if (mode !== "watchlist") stored(mode === "held-stale" ? "DEMOHELD" : "DEMOIDX");
  const symbol = mode === "held-stale" ? "DEMOHELD" : "DEMOIDX";
  const result = await collectBars(mode === "watchlist" ? { watchlist: true } : { symbols: [symbol] }) as { stalledHistories?: unknown; summary?: string };
  const health = sweepHealth(join(dir, "desk"), "2026-10-22T22:00:00Z", [], {}).filter(r => r.id.startsWith("stalled-history:"));
  console.log(JSON.stringify({ asked, stalledHistories: result.stalledHistories, summary: result.summary,
    lastBar: deskHistoryBars(symbol).filter(b => b.complete !== false).at(-1)?.date ?? null, health }));
} finally { rmSync(dir, { recursive: true, force: true }); }

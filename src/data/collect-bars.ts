import { randomUUID } from "node:crypto";
import { wealthComparators } from "../wealth";
import { MARKET } from "./market-universe";
import { readWatchlist, watchlistSymbols } from "./watchlist";
import { readPositioningSet } from "./positioning-record";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Contract } from "@stoqey/ib";
import { SecType } from "@stoqey/ib";
import { config, secret, type DeskConfig } from "../config";
import { loadThemes } from "../calc/themes";
import { allSymbols, historyBars, historyCoverageFrom, deskBarFile, deskHistoryBars, deskHistoryDir, type Bar, nonUSHistory, nonUSQueryThrough } from "./bars";
import { cachedDataOnly } from "./access";
import { flexPositions, flexTrades, type FlexTrade } from "./flex";
import { liveSnapshot, type LiveSnapshot } from "./ibkr";
import { lastAccountReading, readingNewerThanStatement, savedAccountReadings } from "./account-readings";
import { probeBrokerEndpoint, type BrokerEndpointStatus } from "./broker-endpoint";
import { IBKR_BAR_SPACING_MS, openIbkrBars } from "./ibkr-bars";
import { budgetStatus, outageBarBudget, OUTAGE_BAR_DAILY_LIMIT, dailyOHLCV, DAILY_PRICE_ADJUSTMENT } from "./marketdata";
import { settledUSSessionDate, expectedHistorySessions, usRegularCloseMinute } from "./volume";
import { readIdeas, readNotes } from "../store";
import { openIdeaMembership } from "../open-ideas";
import { nyDate } from "../grade";
import { standingPlanInstruments } from "../standing-plans";
import { politeFetch } from "./polite-http";
import { publicDailyBars } from "./public-bars";

const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
// Conservative at 17:00 NY: never save today's still-forming session. The benchmark response
// calendar independently supplies expected dates; missing dates never become prices.
export const settledBarDate = settledUSSessionDate;
export type CollectBarsArgs = { dryRun?: boolean; limit?: number; symbols?: string[]; from?: string; through?: string; watchlist?: boolean };
const validDate = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d) && new Date(`${d}T12:00:00Z`).toISOString().slice(0, 10) === d;
const validBar = (b: Bar) => validDate(b.date) && [b.open, b.high, b.low, b.close].every((v) => typeof v === "number" && Number.isFinite(v) && v > 0)
  && b.low! <= Math.min(b.open!, b.close) && b.high! >= Math.max(b.open!, b.close) && b.high! >= b.low!;
const uniqueSessions = (rows: Bar[]): Bar[] => {
  const dates = new Map<string, Bar>();
  const fields = ["open", "high", "low", "close", "volume", "complete", "volumeComplete"] as const;
  for (const bar of rows) {
    const prior = dates.get(bar.date);
    if (prior && fields.some(key => !Object.is(prior[key], bar[key])))
      throw new Error(`Provider returned conflicting duplicate session date ${bar.date}; retained existing bars.`);
    if (!prior) dates.set(bar.date, bar);
  }
  return [...dates.values()];
};
const availableCredits = () => {
  const b = budgetStatus();
  return Math.max(0, Math.floor(Math.min(b.budget - b.usedLast24h - (b.analystInFlight ?? b.inFlight), b.providerRemaining === null ? Infinity : b.providerRemaining - b.reserveFloor - b.inFlight)));
};
export const BAR_ADJUSTMENT = DAILY_PRICE_ADJUSTMENT;
// EchoStar renamed SATS to ECHO on 2026-06-24. Query its current US ticker even
// for older windows, retaining the desk's symbol/history and overlap checks.
// https://ir.echostar.com/news-releases/news-release-details/echostar-changing-stocker-ticker-sats-echo-marking-companys-next
// This mapping is for historical data only, never account identities or orders.
export const marketDataBarSymbol = (symbol: string, currency = "USD") => symbol === "SATS" && currency === "USD" ? "ECHO" : symbol;

export type BasketBarRequest = { symbol: string; currency: string; from: string; through: string;
  conId?: number; exchange?: string; primaryExchange?: string; kind?: "stock" | "fx" | "bitcoin" };
type BasketBarDependencies = { dataDir?: string; history?: (symbol: string) => Bar[];
  pricing?: DeskConfig["tradesVsNothing"];
  broker?: () => Promise<Pick<Awaited<ReturnType<typeof openIbkrBars>>, "daily" | "close" | "unavailable">>;
  paid?: typeof dailyOHLCV; credits?: () => number; bitcoin?: (product: string, from: string, through: string) => Promise<Bar[]>; now?: () => number };

/** The same public Coinbase provider as crypto reads, in bounded UTC daily windows.
 * https://docs.cdp.coinbase.com/api-reference/exchange-api/rest-api/products/get-product-candles */
async function bitcoinProductBars(product: string, from: string, through: string): Promise<Bar[]> {
  const rows: Bar[] = [];
  for (let cursor = from; cursor <= through;) {
    const end = [addDays(cursor, 298), through].sort()[0]!;
    const query = new URLSearchParams({ granularity: "86400", start: `${cursor}T00:00:00Z`, end: `${addDays(end, 1)}T00:00:00Z` });
    const response = await politeFetch(`https://api.exchange.coinbase.com/products/${product}/candles?${query}`, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error("Bitcoin daily history unavailable.");
    const raw: unknown = await response.json();
    if (!Array.isArray(raw)) throw new Error("Bitcoin daily history is invalid.");
    for (const r of raw) {
      if (!Array.isArray(r) || r.length < 6 || !r.every(x => typeof x === "number" && Number.isFinite(x))) continue;
      const date = new Date(r[0] * 1000).toISOString().slice(0, 10);
      if (date >= cursor && date <= end && (r[0] * 1000 + 864e5) <= Date.now())
        rows.push({ date, low: r[1], high: r[2], open: r[3], close: r[4], volume: r[5] });
    }
    cursor = addDays(end, 1);
  }
  return rows;
}

/** Explicit basket membership never changes themes, Favorites or the site's symbol configuration.
 * Persist each dated attempt, including failures, so repeated scoreboard reads spend no credits. */
export async function collectBasketBars(requests: BasketBarRequest[], deps: BasketBarDependencies = {}) {
  if (cachedDataOnly()) return { deferred: true, results: [] };
  const dataDir = deps.dataDir ?? config().dataDir, history = deps.history ?? deskHistoryBars;
  const marker = join(dataDir, "logs", "trades-basket-backfill.json"), lock = `${marker}.lock`;
  mkdirSync(join(dataDir, "logs"), { recursive: true, mode: 0o700 });
  let fd: number;
  try { fd = openSync(lock, "wx", 0o600); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") return { deferred: true, results: [] }; throw e; }
  let broker: Awaited<ReturnType<NonNullable<BasketBarDependencies["broker"]>>> | undefined, tried = false;
  const results: { symbol: string; status: string }[] = [];
  const now = deps.now ?? Date.now, settled = settledUSSessionDate(new Date(now()).toISOString());
  try {
    const attempted: Record<string, string> = existsSync(marker) ? JSON.parse(readFileSync(marker, "utf8")) : {};
    for (const r of requests) {
      if (r.kind === "bitcoin" && (!/^BTC-[A-Z]{3}$/.test(r.symbol) || r.symbol !== `BTC-${r.currency}`)) {
        results.push({ symbol: r.symbol, status: "unavailable" }); continue;
      }
      if (!validDate(r.from) || !validDate(r.through) || r.from > r.through || r.through > settled) throw new Error("Basket backfill needs settled date bounds.");
      const basename = deskBarFile(r.symbol).split("/").pop()!, file = join(dataDir, "market-history", basename);
      // IBKR identifies configured pence-quoted contracts in GBP but quotes their historical
      // prices in pence. Retain those raw numbers with their actual quote unit.
      const quoteCurrency = (deps.pricing ?? config().tradesVsNothing)?.pencePrefixedGbp?.includes(r.symbol) && r.currency === "GBP" ? "GBX" : r.currency;
      const key = `${r.symbol}|${quoteCurrency}|${r.from}|${r.through}|${r.conId ?? ""}`, today = settled;
      // Bitcoin's daily close comes at 00:00 UTC, up to two hours after the US session settles at 17:00 New York.
      // An attempt in that gap cannot return the last day, so it is marked as made while the day was open and
      // gets one more try after the close. Otherwise Friday's bitcoin proxy would stay unpriced until Monday's close.
      const dayOpen = r.kind === "bitcoin" && now() < Date.parse(`${r.through}T00:00:00Z`) + 864e5;
      if (attempted[key] === today || dayOpen && attempted[key] === `${today} open`) { results.push({ symbol: r.symbol, status: "already_attempted" }); continue; }
      const old = history(r.symbol), dates = new Set(old.filter(b => b.complete !== false && (!b.provenance?.currency || b.provenance.currency === quoteCurrency)).map(b => b.date));
      const expected = new Set([r.from, r.through, ...expectedHistorySessions([], r.through, r.from)]);
      if ([...expected].every(d => dates.has(d))) { results.push({ symbol: r.symbol, status: "already_priced" }); continue; }
      attempted[key] = dayOpen ? `${today} open` : today;
      try {
        let rows: Bar[] = [], source = "ibkr-tws-historical-bars";
        if (r.kind === "bitcoin") { rows = await (deps.bitcoin ?? bitcoinProductBars)(r.symbol, r.from, r.through); source = "coinbase-daily-utc"; }
        else {
          if (!tried) { tried = true; try { broker = await (deps.broker ?? openIbkrBars)(); } catch { /* Budgeted US fallback remains available. */ } }
          if (broker && !broker.unavailable) try {
            const contract: Contract = r.kind === "fx" ? { symbol: "EUR", currency: r.currency, secType: SecType.CASH, exchange: "IDEALPRO" }
              : { symbol: r.symbol, currency: r.currency, secType: SecType.STK, exchange: r.exchange || "SMART",
                ...(r.conId ? { conId: r.conId } : {}), ...(r.primaryExchange ? { primaryExch: r.primaryExchange } : {}) };
            for (let cursor = r.from; cursor <= r.through;) {
              const end = [addDays(cursor, 365), r.through].sort()[0]!;
              rows.push(...await broker.daily(r.symbol, cursor, end, contract)); cursor = addDays(end, 1);
            }
          } catch { rows = []; }
          if (!rows.length && r.currency === "USD" && r.kind !== "fx" && (deps.paid || secret("MARKETDATA_API_TOKEN")) && (deps.credits ?? availableCredits)() > 0) {
            for (let cursor = r.from; cursor <= r.through;) {
              const end = [addDays(cursor, 365), r.through].sort()[0]!;
              const paid = await (deps.paid ?? dailyOHLCV)(r.symbol, cursor, end, { collectionBars: true });
              rows.push(...paid.bars); cursor = addDays(end, 1);
            }
            source = "marketdata";
          }
        }
        rows = uniqueSessions(rows).filter(b => b.date >= r.from && b.date <= r.through && b.complete !== false && validBar(b));
        if (!rows.length) throw new Error("No complete basket bars.");
        // The ordinary collector does not use this basket lock. Its completed writes during
        // our awaited fetch must survive; re-read both bars and coverage immediately here.
        const current = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as { series: { TRADES: Bar[] }; meta?: Record<string, unknown> } : undefined;
        const currentRows = (current?.series.TRADES ?? old).map(b => quoteCurrency === "GBX" && b.provenance?.source === "ibkr-tws-historical-bars" && b.provenance.currency === "GBP"
          ? { ...b, provenance: { ...b.provenance, currency: "GBX" } } : b);
        const fetchedAt = new Date().toISOString(), merged = new Map(currentRows.map(b => [b.date, b]));
        for (const b of rows) {
          const prior = merged.get(b.date);
          if (prior?.complete !== false && prior && (closeDifference(prior, b) > BAR_CLOSE_RELATIVE_TOLERANCE || prior.provenance?.currency && prior.provenance.currency !== quoteCurrency))
            throw new Error("Basket bar overlap disagrees; existing prices retained.");
          if (!prior || prior.complete === false) merged.set(b.date, { ...b, complete: true,
            provenance: { source, fetchedAt, adjustment: BAR_ADJUSTMENT, currency: quoteCurrency,
              session: r.kind === "bitcoin" ? "UTC daily close" : "regular", ...(r.currency !== "USD" || r.kind === "fx" ? { calendar: "venue_unverified" } : {}) } });
        }
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        const temp = `${file}.${randomUUID()}.tmp`;
        writeFileSync(temp, JSON.stringify({ symbol: r.symbol, series: { TRADES: [...merged.values()].sort((a, b) => a.date.localeCompare(b.date)) },
          meta: { ...current?.meta, schemaVersion: 2, coverageFrom: current?.meta?.coverageFrom ?? [...merged.keys()].sort()[0], lastSyncAt: fetchedAt } }), { mode: 0o600 });
        renameSync(temp, file);
        results.push({ symbol: r.symbol, status: rows.some(b => b.date === r.through) ? "updated" : "partial_history" });
      } catch { results.push({ symbol: r.symbol, status: "unavailable" }); }
      const temp = `${marker}.${randomUUID()}.tmp`;
      writeFileSync(temp, JSON.stringify(attempted), { mode: 0o600 }); renameSync(temp, marker);
    }
    return { deferred: false, results };
  } finally { broker?.close(); closeSync(fd); unlinkSync(lock); }
}
const adjustment = BAR_ADJUSTMENT;
const usExchanges = new Set(["NASDAQ", "NYSE", "ARCA", "AMEX", "BATS", "IEX", "ISLAND", "SMART"]);
const brokerFailure = (error: unknown) => {
  const value = (error as { code?: unknown })?.code;
  const code = typeof value === "number" && Number.isInteger(value) ? value : undefined;
  const reason = code === 10314 ? "Invalid historical end date/time." : code === 200 ? "No matching broker contract."
    : code === 162 ? "Historical data unavailable, not permitted, or paced." : code === 354 ? "Historical data permission unavailable."
    : code !== undefined ? "Broker historical request failed." : "Broker historical data unavailable.";
  return { ...(code !== undefined ? { code } : {}), reason };
};
// Measured cross-source overlaps differ by at most 0.0404%; allow only 0.05%.
// A known change in adjustment basis still requires a complete replacement.
export const BAR_CLOSE_RELATIVE_TOLERANCE = 0.0005;
const closeDifference = (a: Bar, b: Bar) => Math.abs(a.close - b.close) / a.close;
const basisDiffers = (a: Bar, b: Bar) => !!a.provenance?.adjustment && a.provenance.adjustment !== "unknown" && a.provenance.adjustment !== b.provenance?.adjustment;
// Daily candles cost at most one credit per bounded window. Ordinary broker fallback
// stays bounded; an outage refill has a separate provider-day ceiling and analyst reserve.
export const PAID_BAR_FALLBACK_LIMIT = 150;
type HistoryReplacement = { backupFile: string; retainedClosesChanged: number; largestChangePct: number;
  commonFactors: { factor: number; from: string; through: string; closes: number }[] };
const replacementChanges = (old: Bar[], next: Bar[]) => {
  const prices = new Map(next.map(b => [b.date,b.close]));
  let retainedClosesChanged = 0, largestChangePct = 0;
  const commonFactors: HistoryReplacement["commonFactors"] = [];
  let run: HistoryReplacement["commonFactors"][number] | undefined;
  const finish = () => { if (run && run.closes >= 2) commonFactors.push(run); run = undefined; };
  for (const bar of old.filter(b => b.complete !== false)) {
    const close = prices.get(bar.date);
    if (close === undefined || close === bar.close) { finish(); continue; }
    retainedClosesChanged++;
    const factor = close / bar.close;
    largestChangePct = Math.max(largestChangePct, Math.abs(factor - 1) * 100);
    if (run && Math.abs(factor / run.factor - 1) <= 1e-5) { run.through = bar.date; run.closes++; }
    else { finish(); run = { factor, from: bar.date, through: bar.date, closes: 1 }; }
  }
  finish();
  return { retainedClosesChanged, largestChangePct, commonFactors };
};

// Longer than any closing stretch of the US, European and Japanese venues; a week-long holiday elsewhere may trip it, which is accepted.
export const STALLED_HISTORY_DAYS = 7;

/** A sold stock's broker identity from the newest saved reading that held it, else from one statement conId. */
function savedContract(symbol: string, currency: string, readings: LiveSnapshot[], trades: FlexTrade[]): Contract | undefined {
  const matches = (c: string) => c === currency || currency === "GBX" && c === "GBP";
  for (const reading of [...readings].reverse()) {
    // A position without a conId or a primary exchange names no particular listing.
    const p = reading.positions.find(p => p.secType === "STK" && p.symbol.toUpperCase() === symbol && matches(p.currency) && (p.conId || p.primaryExchange));
    if (p) return { symbol, secType: SecType.STK, exchange: p.exchange || "SMART", currency: p.currency,
      ...(p.primaryExchange ? { primaryExch: p.primaryExchange } : {}),
      ...(p.conId ? { conId: p.conId } : {}) };
  }
  const rows = trades.filter(t => t.assetClass === "STK" && t.symbol.toUpperCase() === symbol && matches(t.currency));
  const ids = new Set(rows.flatMap(t => t.conId ? [t.conId] : []));
  if (ids.size !== 1) return undefined;
  const conId = [...ids][0]!;
  return { symbol, secType: SecType.STK, exchange: "SMART", currency: rows.find(t => t.conId === conId)!.currency, conId };
}

/** Bounded/resumable backfill, then dated missing closes. No analysis or trade rules. */
export async function collectBars(args: CollectBarsArgs = {}) {
  const startedMs = Date.now(), startedAt = new Date(startedMs).toISOString();
  if (cachedDataOnly() && !args.dryRun) throw new Error("Page reads cannot collect bars.");
  if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1)) throw new Error("limit must be a positive integer.");
  const through = args.through ?? settledBarDate();
  if (!validDate(through) || through > settledBarDate()) throw new Error("through must be a settled YYYY-MM-DD date.");
  if (args.from !== undefined && (!validDate(args.from) || args.from > through)) throw new Error("from must be a YYYY-MM-DD date at or before through.");
  const span = args.from ? 1095 : 365;
  const cfg = config(), flex = flexPositions(), configured = Object.values(loadThemes().universes).flat(), contracts = new Map<string, Contract>(), held = new Set<string>();
  const watchlist = readWatchlist(), favorites = watchlistSymbols(watchlist);
  // The positioning collector's last set, so its funds and peers have daily bars; absent until its first run.
  const positioningSet = readPositioningSet(), positioning = positioningSet?.names ?? [];
  if (args.watchlist && !watchlist) throw new Error("Private owner watchlist is absent.");
  if (args.watchlist && args.symbols?.some(s => !favorites.includes(s.trim().toUpperCase())))
    throw new Error("Watchlist batch contains an unrouted or absent member.");
  // A bounded Favorites backfill must not replace the last whole-universe run's
  // dated success/failure evidence. The shell wrapper also uses a separate log.
  const report = join(cfg.dataDir, "logs", args.watchlist ? "collect-bars-watchlist-status.json" : "collect-bars-status.json");
  type PreviousStatus = { through?: string; completeSymbols?: string[]; unresolved?: { symbol: string }[] };
  const previous = existsSync(report) ? JSON.parse(readFileSync(report, "utf8")) as PreviousStatus : undefined;
  const saved = lastAccountReading(flex?.account), lastLive = saved && readingNewerThanStatement(saved, flex?.asOf) ? saved : undefined;
  let brokerConnectionEstablished = false, initialEndpoint: BrokerEndpointStatus | undefined;
  let heldSource = lastLive ? "ibkr_last_live" : flex ? "flex_eod" : "unavailable", heldAsOf: string | null = lastLive?.fetchedAt ?? flex?.asOf ?? null;
  const localPositions = lastLive ? lastLive.positions.map(p => ({ ...p, assetClass: p.secType })) : flex?.positions ?? [];
  for (const p of localPositions) {
    if (!["STK", "OPT"].includes(p.assetClass)) continue;
    const symbol = (p.option?.underlying ?? p.symbol).toUpperCase(); held.add(symbol);
    // Contract identity survives a newer statement; quantities and membership do not.
    const bookAccount = lastLive?.account ?? flex?.account;
    const stock = saved?.account === bookAccount ? saved?.positions.find(position => position.secType === "STK" && position.symbol.toUpperCase() === symbol && position.currency === p.currency) : undefined;
    if (p.currency) contracts.set(symbol, { symbol, secType: SecType.STK, exchange: stock?.exchange || "SMART", currency: p.currency,
      ...(stock?.primaryExchange ? { primaryExch: stock.primaryExchange } : {}),
      ...(stock?.conId ? { conId: stock.conId } : {}) });
  }
  // Explicit symbol batches need no account subscription. Full collection includes current holdings.
  if (!args.dryRun && !args.symbols && !args.watchlist) {
    // Preserve listening/unknown startup evidence even if the subsequent account
    // handshake fails and the gateway disappears before the first history request.
    initialEndpoint = await probeBrokerEndpoint();
    if (initialEndpoint.status === "connected") brokerConnectionEstablished = true;
    if (initialEndpoint.status !== "refused") try {
      const snapshot = await liveSnapshot(); brokerConnectionEstablished = true; heldSource = "ibkr_live"; heldAsOf = snapshot.fetchedAt;
      held.clear(); contracts.clear();
      for (const p of snapshot.positions) {
        if (!["STK", "OPT"].includes(p.secType)) continue;
        const symbol = (p.option?.underlying ?? p.symbol).toUpperCase(); held.add(symbol);
        contracts.set(symbol, { symbol, secType: SecType.STK, exchange: p.exchange || "SMART", currency: p.currency,
          ...(p.primaryExchange ? { primaryExch: p.primaryExchange } : {}),
          ...(!p.option && p.conId ? { conId: p.conId } : {}) });
      }
    } catch { /* Newer local book remains a dated fallback, not claimed live coverage. */ }
  }
  // A standing plan keeps its instruments' broker identities after the account sells them. Without
  // one, a sold fund's symbol finds no broker contract and its history (a plan's weekly score) stops.
  const planInstruments = standingPlanInstruments();
  for (const instrument of planInstruments) {
    const symbol = instrument.symbol.toUpperCase();
    if (instrument.conId && !contracts.has(symbol)) contracts.set(symbol, { symbol, secType: SecType.STK, exchange: "SMART", currency: instrument.currency, conId: instrument.conId });
  }
  // Keep refreshing imported wide-universe history, including names outside today's themes.
  let stored: string[] = [];
  if (existsSync(deskHistoryDir()) || existsSync(join(cfg.omlDir, "data", "market-history"))) stored = allSymbols();
  // Match openIdeaFollowThrough's read-only membership rules: latest explicit amendment,
  // no owner holding instructions, and keep ending windows until their close is available.
  // Option idea symbols name the underlying, not an individual option contract.
  const today = nyDate(startedAt), benchmarkThrough = historyBars(cfg.benchmark).filter(b => b.date <= today).at(-1)?.date;
  const { latestIdeas, openIdeas } = openIdeaMembership(readIdeas(), today, benchmarkThrough);
  const comparators = wealthComparators();
  // Settled cross-asset leaders reuse this sweep and its existing provider budget.
  const benchmarks = [...new Set([cfg.benchmark, ...MARKET.map(([symbol]) => symbol), "GLD", "TLT", "IEF", "UUP", "HYG", "LQD", comparators.primary.symbol, comparators.nasdaq.symbol, comparators.secondary.symbol].filter(Boolean))];
  const benchmarkRank = (symbol: string) => { const rank = benchmarks.indexOf(symbol); return rank < 0 ? benchmarks.length : rank; };
  const weekly = readNotes().filter(note => note.job === "weekly" && note.createdAt <= startedAt).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  const weeklyIdeas = new Set(weekly?.ideaIds ?? []);
  const planSymbols = new Set([...(weekly?.symbols ?? []), ...[...latestIdeas.values()].filter(i => weeklyIdeas.has(i.id) || weeklyIdeas.has(i.rootId ?? i.id)).map(i => i.symbol)]
    .map(symbol => symbol.trim().toUpperCase()));
  const currentCalls = new Set([...openIdeas, ...planSymbols]);
  const candidates = [...new Set((args.symbols ?? (args.watchlist ? favorites : [...configured, ...held, ...benchmarks, ...currentCalls, ...stored, ...favorites, ...positioning])).map((s) => s.trim().toUpperCase()).filter(Boolean))];
  const skippedSymbols: { symbol: string; reason: string }[] = [];
  const supportedSymbol = (symbol: string) => {
    try { deskBarFile(symbol); return true; }
    catch (error) {
      if (!(error instanceof Error) || error.message !== "Invalid bar symbol.") throw error;
      if (!skippedSymbols.some(row => row.symbol === symbol)) skippedSymbols.push({ symbol, reason: "Invalid bar symbol." });
      return false;
    }
  };
  // An explicit batch is all-or-nothing. Unsupported symbols discovered in the
  // desk's own membership must not prevent the rest of the daily sweep.
  if (args.symbols) for (const symbol of candidates) deskBarFile(symbol);
  const symbols = args.symbols ? candidates : candidates.filter(supportedSymbol);
  // A screenshot's US listing cannot inherit another venue's held contract.
  // Foreign histories were excluded by watchlistSymbols, before selection.
  if (args.watchlist) for (const symbol of symbols) contracts.delete(symbol);
  // A contract's identity outlives the holding. Without it, a sold fund listed outside the US is
  // asked for as a US listing, the broker finds no such contract and its history (a comparison
  // fund's too) stops on the day of the sale. Take it from what the account already saved.
  const comparatorCurrency = new Map([comparators.primary, comparators.nasdaq, comparators.secondary].map(c => [c.symbol.toUpperCase(), c.currency]));
  let savedIdentities: { readings: LiveSnapshot[]; trades: FlexTrade[] } | undefined;
  if (!args.watchlist) for (const symbol of symbols) {
    if (contracts.has(symbol)) continue;
    const own = deskHistoryBars(symbol);
    if (!nonUSHistory(own) && (comparatorCurrency.get(symbol) ?? "USD") === "USD") continue;
    const currency = own.filter(b => b.complete !== false).at(-1)?.provenance?.currency ?? comparatorCurrency.get(symbol);
    if (!currency) continue;
    if (!savedIdentities) {
      // A missing or unreadable source only means no saved identity from it; the run goes on.
      let readings: LiveSnapshot[] = [], trades: FlexTrade[] = [];
      try { readings = savedAccountReadings(flex?.account); } catch { /* No saved readings. */ }
      try { trades = flexTrades("0000-00-00")?.trades ?? []; } catch { /* No statement trades. */ }
      savedIdentities = { readings, trades };
    }
    const contract = savedContract(symbol, currency, savedIdentities.readings, savedIdentities.trades);
    if (contract) contracts.set(symbol, contract);
  }
  // The saved readings can number thousands; free them before hours of fetching.
  savedIdentities = undefined;
  symbols.sort((a, b) => a === cfg.benchmark ? -1 : b === cfg.benchmark ? 1 : held.has(a) !== held.has(b) ? (held.has(a) ? -1 : 1) : a.localeCompare(b));
  const foreign = (symbol: string) => {
    const contract = contracts.get(symbol), exchange = contract?.primaryExch ?? contract?.exchange;
    return !!contract && (contract.currency !== "USD" || !!exchange && !usExchanges.has(exchange)) || nonUSHistory(deskHistoryBars(symbol));
  };
  const queryThrough = (symbol: string) => foreign(symbol) && !args.through ? nonUSQueryThrough() : through;
  const start = args.from ?? addDays(through, -365);
  let calendar = expectedHistorySessions(historyBars(cfg.benchmark).map(b => b.date), through);
  let benchmarkReady = deskHistoryBars(cfg.benchmark).some(b => b.date === through && b.complete !== false);
  const previouslyUnresolved = new Set(previous?.unresolved?.map(p => p.symbol));
  // Older status files lacked the complete membership list. Migrate only histories that
  // were already complete through that previous run's date, before making any requests.
  const previouslyComplete = new Set((previous?.completeSymbols ?? [...new Set([...stored, ...configured, ...held, cfg.benchmark])].filter(symbol => {
    if (!supportedSymbol(symbol) || !previous?.through || previouslyUnresolved.has(symbol) || foreign(symbol)) return false;
    const rows = deskHistoryBars(symbol).filter(b => b.complete !== false), dates = new Set(rows.map(b => b.date));
    const coverageFrom = historyCoverageFrom(symbol) ?? rows[0]?.date;
    return !!rows.length && rows.at(-1)!.date >= previous.through && calendar.every(d =>
      d < coverageFrom! || d > previous.through! || dates.has(d));
  })).filter(supportedSymbol));
  for (const symbol of previouslyComplete) if (foreign(symbol)) previouslyComplete.delete(symbol);
  const planFor = (symbol: string, end = queryThrough(symbol), refreshForeign = true) => {
    const own = deskHistoryBars(symbol), complete = own.filter(b => b.complete !== false), latest = complete.at(-1)?.date;
    const needsBasisRevision = own.some(b => b.provenance?.adjustment !== adjustment);
    if (args.from && own[0] && own[0].date > addDays(start, 7)) throw new Error("from predates owned history; use a fresh store for an earlier backfill.");
    const dates = new Set(complete.map(b => b.date));
    const coverageFrom = historyCoverageFrom(symbol);
    const missing = foreign(symbol) ? [] : calendar.filter(d => d >= (coverageFrom ?? own[0]?.date ?? start) && d <= end && !dates.has(d));
    const partial = own.filter(b => b.complete === false && b.date <= end).map(b => b.date);
    const repairDate = own.length ? [...missing, ...partial].sort()[0] : undefined;
    // Foreign venues can revise a published close days later. Re-read the latest
    // three observed sessions plus an older anchor, even when no tail is missing.
    const refresh = refreshForeign && foreign(symbol) ? complete.filter(b => b.date <= end).slice(-4) : [];
    if (latest && latest >= end && !repairDate && !needsBasisRevision && !refresh.length) return undefined;
    // Keep the original range when replacing an imported history. A new one-year tail must
    // never hide its older dates, nor splice dividend-adjusted legacy prices with TRADES.
    const imported = !own.length ? historyBars(symbol) : [];
    const overlap = repairDate ? complete.filter(b => b.date < repairDate).at(-1)?.date : latest;
    let from = overlap ?? (repairDate ? coverageFrom ?? own[0]!.date : args.from ? start : imported[0]?.date ?? start);
    if (refresh[0] && refresh[0].date < from) from = refresh[0].date;
    const to = imported.length && !args.from ? end : addDays(from, span) < end ? addDays(from, span) : end;
    const sessions = calendar.filter(d => d >= from && d <= to && !dates.has(d));
    let missingSessions = sessions.length;
    const exact = calendar.at(-1) === to && !!calendar[0] && calendar[0] <= addDays(from, 7);
    if (foreign(symbol)) missingSessions = 0;
    else if (!exact) { missingSessions = 0; for (let d = from; d <= to; d = addDays(d, 1)) if ((d >= "2026-01-01" && d <= "2028-12-31" ? usRegularCloseMinute(d) !== undefined : ![0, 6].includes(new Date(`${d}T12:00:00Z`).getUTCDay())) && !dates.has(d)) missingSessions++; }
    return { symbol, from, to, refreshForeign: refresh.length > 0, refreshAnchor: refresh.length === 4 ? refresh[0]!.date : undefined,
      backfill: !own.length, needsBasisRevision, missingSessions, sessionEstimate: exact ? "observed benchmark dates" : "weekday upper bound; holidays not fabricated", coverageFrom, own };
  };
  const pending = symbols.flatMap((s) => { const p = planFor(s); return p ? [{ ...p,
    lastComplete: p.own.filter(b => b.complete !== false).at(-1)?.date ?? historyBars(s).at(-1)?.date ?? "0000-00-00" }] : []; });
  // Protect the desk's current calls before spending the fallback cap on unrelated history.
  pending.sort((a, b) => benchmarkRank(a.symbol) - benchmarkRank(b.symbol)
    || Number(held.has(b.symbol)) - Number(held.has(a.symbol))
    || Number(currentCalls.has(b.symbol)) - Number(currentCalls.has(a.symbol))
    || a.lastComplete.localeCompare(b.lastComplete) || a.symbol.localeCompare(b.symbol));
  // A per-run limit is explicit. The daily default covers the entire maintenance universe,
  // rather than silently stranding new/missing members behind an initial fifty-name cap.
  const selected = pending.slice(0, args.limit ?? pending.length);
  const revisionWindows = (p: typeof pending[number]) => p.needsBasisRevision ? Math.ceil((Date.parse(p.to) - Date.parse(p.own[0]!.date) + 864e5) / (366 * 864e5)) : 0;
  const fallbackCredits = (p: typeof pending[number]) => Math.ceil((Date.parse(p.to) - Date.parse(p.from) + 864e5) / (366 * 864e5)) + revisionWindows(p);
  const priority = (symbol: string) => benchmarks.includes(symbol) || held.has(symbol) || currentCalls.has(symbol);
  const estimate = { paidFallbackLimit: PAID_BAR_FALLBACK_LIMIT, symbols: symbols.length, pendingSymbols: pending.length, backfillSymbols: pending.filter((p) => p.backfill).length,
    watchlistSymbols: symbols.filter(s => favorites.includes(s)).length,
    additionalWatchlistSymbols: symbols.filter(s => favorites.includes(s) && !configured.includes(s) && !held.has(s) && !benchmarks.includes(s) && !currentCalls.has(s) && !stored.includes(s)).length,
    weeklyPlanSymbols: symbols.filter(s => planSymbols.has(s)).length,
    openIdeaSymbols: symbols.filter(s => openIdeas.has(s)).length,
    additionalOpenIdeaSymbols: symbols.filter(s => openIdeas.has(s) && s !== cfg.benchmark && !held.has(s)).length,
    prioritySymbols: symbols.filter(priority).length,
    priorityFallbackCredits: pending.filter(p => priority(p.symbol)).reduce((n, p) => n + fallbackCredits(p), 0),
    incrementalSymbols: pending.filter((p) => !p.backfill).length, selectedSymbols: selected.length,
    basisRevisionSymbols: pending.filter(p => p.needsBasisRevision).length,
    missingSessions: pending.reduce((n, p) => n + p.missingSessions, 0), sessionEstimate: pending.every((p) => p.sessionEstimate === "observed benchmark dates") ? "observed benchmark dates" : "weekday upper bound; holidays not fabricated",
    ibkrMinimumSeconds: Math.max(0, pending.reduce((n, p) => n + Math.ceil((Date.parse(p.to) - Date.parse(p.from) + 864e5) / (366 * 864e5)) + revisionWindows(p), 0) - 1) * IBKR_BAR_SPACING_MS / 1000,
    marketdataFallbackCredits: pending.reduce((n, p) => n + fallbackCredits(p), 0), selectedFallbackCredits: selected.reduce((n, p) => n + fallbackCredits(p), 0), creditsAvailable: availableCredits(),
    note: "IBKR daily requests are serial, at least 1 second apart; response/timeout time adds to this lower bound. Fallback costs at most one credit per window (one year by default, up to three years with from); split/price-basis corrections can require a full-history refetch. Ordinary paid fallback is capped at 150 credits per sweep; only after explicit TCP refusal at the configured broker endpoint and with a known live provider balance, refill has a separate 2000-credit provider-day ceiling and preserves the reserve plus full analyst rolling allowance; market benchmarks, held names and open ideas/latest weekly plan go first, then the most stale. Before every paid request above 150, a fresh TCP check must explicitly refuse; any other outcome ends paid spending for the run and leaves remaining symbols deferred until the next run. Checks send no API traffic and close immediately. Free cache hits do not consume that cap. All pending symbols are selected by default; limit optionally bounds the batch. Rerun to resume deferred or failed symbols. Dry-run makes no provider requests; holding coverage comes from the newer local live reading or statement, with source and time shown." };
  if (args.dryRun) return { dryRun: true, through, skippedSymbols, heldSource, heldAsOf, estimate, budget: budgetStatus() };
  let paidSpent = 0, outageMode = false, outageStop: "cap" | "reserve" | undefined;
  const paidDeferred = new Set<string>();
  const brokerFailures = new Map<string, ReturnType<typeof brokerFailure>>();
  const results: { historyReplacement?: HistoryReplacement; brokerError?: ReturnType<typeof brokerFailure>; symbol: string; source?: string; added?: number; bars?: number; asOf?: string; status: string; error?: string; overlapMaxDifferencePct?: number }[] = [];
  let broker: Awaited<ReturnType<typeof openIbkrBars>> | undefined, brokerTried = false, brokerError: string | undefined;
  let expansionStopped: { at: string; spent: number; reason: string; endpoint: BrokerEndpointStatus } | undefined;
  // An API error/timeout cannot prove an absent listener. Only explicit TCP refusal can.
  const canExpand = () => initialEndpoint?.status === "refused" && !broker && !brokerConnectionEstablished && !expansionStopped;
  const providerSymbol = (symbol: string) => marketDataBarSymbol(symbol, contracts.get(symbol)?.currency);
  const retainResponse = (symbol: string, from: string, to: string, source: string, fetchedAt: string, rows: Bar[]) => {
    const dir = join(cfg.dataDir, "raw", "daily-bars", deskBarFile(symbol).split("/").pop()!.replace(/\.json$/, ""));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${fetchedAt.replace(/[:.]/g, "-")}-${from}-${to}.json`), JSON.stringify({ symbol, ...(providerSymbol(symbol) !== symbol ? { providerSymbol: providerSymbol(symbol) } : {}), from, to, source, fetchedAt, adjustment, rows }), { mode: 0o600 });
  };
  const fetch = async (symbol: string, from: string, to: string, forceFresh = false) => {
    let primary: { rows: Bar[]; source: string; fetchedAt: string } | undefined;
    if (!brokerTried) {
      brokerTried = true;
      initialEndpoint ??= await probeBrokerEndpoint();
      if (initialEndpoint.status === "refused") brokerError = initialEndpoint.code === "OFF" ? "IBKR is turned off in the configuration." : "IBKR endpoint explicitly refused the TCP connection.";
      else {
        if (initialEndpoint.status === "connected") brokerConnectionEstablished = true;
        try { broker = await openIbkrBars(); brokerConnectionEstablished = true; } catch (e) { brokerError = brokerFailure(e).reason; }
      }
    }
    if (broker) {
      try {
        const received: Bar[] = [];
        for (let cursor = from; cursor <= to;) {
          const end = addDays(cursor, 365) < to ? addDays(cursor, 365) : to;
          const contract = contracts.get(symbol), querySymbol = providerSymbol(symbol);
          const windowRows = uniqueSessions(await broker.daily(querySymbol, cursor, end, contract && querySymbol !== symbol ? { ...contract, symbol: querySymbol } : contract));
          retainResponse(symbol, cursor, end, "ibkr-tws-historical-bars", new Date().toISOString(), windowRows);
          received.push(...windowRows);
          cursor = addDays(end, 1);
        }
        const fetchedAt = new Date().toISOString();
        const unique = uniqueSessions(received);
        const rows = unique.filter(b => validBar(b) && b.complete !== false);
        if (!rows.length || rows.length !== unique.length) throw new Error("IBKR returned no complete OHLC bars.");
        const dates = new Set(rows.map(b => b.date));
        primary = { rows, source: "ibkr-tws-historical-bars", fetchedAt };
        if (!foreign(symbol) && calendar.some(d => d >= from && d <= to && !dates.has(d)))
          throw new Error("IBKR omitted benchmark sessions; trying the budgeted fallback.");
        return primary;
      } catch (e) { const failure = brokerFailure(e); brokerFailures.set(symbol, failure); brokerError = failure.reason; }
    }
    // Repair recent US tails through the already-used free public chart source
    // before consuming the bounded paid allowance. Existing overlap and full-basis
    // replacement checks below apply equally to these rows. Long/new histories
    // retain the broker/paid route; a public outage never authorizes extra spend.
    if (!foreign(symbol) && Date.parse(to) - Date.parse(from) <= 90 * 864e5) {
      try {
        const publicRows = await publicDailyBars(providerSymbol(symbol), from, to);
        const dates = new Set(publicRows.rows.map(b => b.date));
        if (publicRows.rows.length && calendar.filter(d => d >= from && d <= to).every(d => dates.has(d))) return publicRows;
      } catch { /* The existing budgeted fallback and durable gap evidence remain. */ }
    }
    try {
      const contract = contracts.get(symbol);
      const usListing = new Set(["NASDAQ", "NYSE", "ARCA", "AMEX", "BATS", "IEX", "ISLAND"]);
      if (contract && (contract.currency !== "USD" || (!args.symbols && !configured.includes(symbol) && !usListing.has(contract.primaryExch ?? contract.exchange ?? ""))))
        throw new Error("No verified US MarketData fallback for this held contract; retained existing bars.");
      if (!secret("MARKETDATA_API_TOKEN")) throw new Error("MarketData fallback is not configured; retained existing bars.");
      const rows: Bar[] = []; let fetchedAt = "";
      // Imported histories can be older than the fallback's three-year request limit.
      // Split the request without dropping the prefix or relabelling a partial cached candle.
      for (let cursor = from; cursor <= to;) {
        const end = addDays(cursor, 1095) < to ? addDays(cursor, 1095) : to;
        // Recompute eligibility; broker service messages cannot authorize expanded spending.
        const activeExpanded = canExpand() && !!budgetStatus().providerResetsAt;
        outageMode ||= activeExpanded;
        const received = await dailyOHLCV(providerSymbol(symbol), cursor, end, { forceFresh, collectionBars: true, outageBars: canExpand() ? (activeExpanded ? true : "bootstrap") : false,
          beforeRequest: async () => {
            const stop = () => {
              paidDeferred.add(symbol);
              throw new Error(`Expanded paid refill stopped after ${expansionStopped!.spent} credits because ${expansionStopped!.reason}; retained existing bars for the next run.`);
            };
            if (expansionStopped) stop();
            if (activeExpanded) {
              // Cache hits do not enter this hook. Every additional paid request above the
              // ordinary cap requires fresh refusal evidence; no API retry occurs mid-run.
              if (paidSpent >= PAID_BAR_FALLBACK_LIMIT) {
                const endpoint = await probeBrokerEndpoint();
                if (endpoint.status !== "refused") {
                  const reason = endpoint.status === "connected" ? "the broker endpoint accepted a TCP connection"
                    : endpoint.status === "timeout" ? "the broker endpoint check timed out"
                    : "the broker endpoint could no longer be verified absent";
                  expansionStopped = { at: new Date().toISOString(), spent: paidSpent, reason, endpoint };
                  stop();
                }
              }
              const b = outageBarBudget();
              if (!b.creditsAvailable) {
                paidDeferred.add(symbol); outageStop = b.usedToday + b.inFlight >= b.limit ? "cap" : "reserve";
                throw new Error(outageStop === "cap" ? "Outage collection provider-day cap reached; retained existing bars for later refill."
                  : "Outage collection stopped to preserve the provider reserve and full analyst allowance; retained existing bars for later refill.");
              }
              return;
            }
            if (paidSpent >= PAID_BAR_FALLBACK_LIMIT) {
              paidDeferred.add(symbol);
              throw new Error("Paid fallback sweep cap reached; retained existing bars for later refill.");
            }
            if (!availableCredits()) throw new Error("MarketData fallback budget exhausted; retained existing bars.");
          }, onCredits: credits => {
            paidSpent += credits;
            outageMode ||= canExpand() && !!budgetStatus().providerResetsAt;
          } });
        const unique = uniqueSessions(received.bars);
        retainResponse(symbol, cursor, end, "marketdata-app", received.fetchedAt, unique);
        const valid = unique.filter(b => validBar(b) && b.date <= settledBarDate(received.fetchedAt));
        if (!valid.length || valid.length !== unique.length) throw new Error("MarketData returned no complete OHLC bars; retained existing bars.");
        rows.push(...valid.map(b => ({ ...b, provenance: { source: "marketdata-app", fetchedAt: received.fetchedAt, adjustment } }))); if (received.fetchedAt > fetchedAt) fetchedAt = received.fetchedAt;
        cursor = addDays(end, 1);
      }
      return { rows, source: "marketdata-app", fetchedAt };
    } catch (error) {
      // Another sweep can take the last credit between the preflight and atomic reservation.
      const message = (error as Error).message;
      if (message.startsWith("Outage collection provider-day cap reached") || message.startsWith("Outage collection stopped to preserve")) {
        outageMode ||= canExpand() && !!budgetStatus().providerResetsAt; paidDeferred.add(symbol);
        outageStop = message.startsWith("Outage collection provider-day cap reached") ? "cap" : "reserve";
      }
      // A paid-budget limit must not discard usable broker closes. The durable coverage
      // boundary keeps omitted sessions visible and retries them on the next collection.
      if (primary) return primary;
      throw error;
    }
  };
  try {
    for (const selectedPlan of selected) {
      const p = planFor(selectedPlan.symbol);
      if (!p) { results.push({ symbol: selectedPlan.symbol, status: "up_to_date", added: 0 }); continue; }
      try {
        // Once benchmark history is refreshed, do not spend credits asking every member for
        // a holiday or a session the provider has not yet published.
        const calendarEnd = benchmarkReady && cfg.benchmark && calendar.length && p.symbol !== cfg.benchmark && !foreign(p.symbol) ? calendar.at(-1)! : p.to;
        let end = calendarEnd < p.to ? calendarEnd : p.to, fetchFrom = p.from;
        const latestOwned = p.own.filter(b => b.complete !== false).at(-1)?.date;
        let response: Awaited<ReturnType<typeof fetch>>;
        try { response = await fetch(p.symbol, fetchFrom, end, p.refreshForeign); }
        catch (error) {
          // A blocked older repair must not strand a cheap, verifiable recent tail.
          // Keep the old gap and its coverage boundary; the normal overlap/basis
          // checks still decide whether these new observations can be merged.
          if (!latestOwned || fetchFrom >= latestOwned || latestOwned >= queryThrough(p.symbol)) throw error;
          fetchFrom = latestOwned; end = queryThrough(p.symbol);
          response = await fetch(p.symbol, fetchFrom, end);
          if (!response.rows.some(b => b.date === latestOwned))
            throw new Error("Provider omitted the overlap needed to verify the price basis; retained existing bars.");
        }
        const dated = (b: Bar, response: { source: string; fetchedAt: string }): Bar => ({ ...b, complete: true, volumeComplete: b.volume !== undefined,
          provenance: { ...(foreign(p.symbol) ? { calendar: "venue_unverified" as const } : {}), source: response.source, fetchedAt: b.provenance?.fetchedAt ?? response.fetchedAt, adjustment, session: "regular", currency: contracts.get(p.symbol)?.currency ?? "USD",
            volumeBasis: response.source === "ibkr-tws-historical-bars" ? "IBKR filtered trades" : "provider reported trades" } });
        let received = response.rows.map(b => dated(b, response));
        // Keep the newest session moving while an older, bounded repair remains pending.
        if (latestOwned && latestOwned >= end && latestOwned < queryThrough(p.symbol)) {
          const tail = await fetch(p.symbol, latestOwned, queryThrough(p.symbol));
          if (!tail.rows.some(b => b.date === latestOwned))
            throw new Error("Provider omitted the overlap needed to verify the price basis; retained existing bars.");
          received.push(...tail.rows.map(b => dated(b, tail)));
        }
        const old = new Map(p.own.map((b) => [b.date, b]));
        // The last regular minute can differ from the closing auction. Before treating
        // that difference as a split, verify historical overlaps against official daily
        // bars. Keep the current, independently validated minute tail and the same strict
        // basis checks below; this must never authorize a paid whole-history repair.
        if (response.source === "yahoo-chart-regular-minutes" && received.some(b => b.date < end && old.get(b.date)?.complete !== false && old.has(b.date)
          && closeDifference(old.get(b.date)!, b) > BAR_CLOSE_RELATIVE_TOLERANCE)) {
          const referenceEnd = calendar.filter(d => d >= fetchFrom && d < end).at(-1);
          if (referenceEnd) {
            const reference = await fetch(p.symbol, fetchFrom, referenceEnd);
            received = [...reference.rows.map(b => dated(b, reference)), ...received.filter(b => b.date > referenceEnd)];
          }
        }
        received = uniqueSessions(received);
        if (p.own.some(b => b.date === p.from && b.complete !== false) && !received.some(b => old.get(b.date)?.complete !== false && old.has(b.date)))
          throw new Error("Provider omitted the overlap needed to verify the price basis; retained existing bars.");
        const overlaps = received.filter(b => old.has(b.date) && old.get(b.date)!.complete !== false);
        const overlapMaxDifferencePct = overlaps.length ? Math.max(...overlaps.map(b => closeDifference(old.get(b.date)!, b))) * 100 : undefined;
        const anchor = p.refreshAnchor ? overlaps.find(b => b.date === p.refreshAnchor) : undefined;
        // A stable older anchor distinguishes recent closing-print revisions from
        // a changed adjustment basis. Otherwise retain the full-history safeguards.
        const recentForeignRevision = p.refreshForeign && response.source === "ibkr-tws-historical-bars"
          && overlaps.every(b => !basisDiffers(old.get(b.date)!, b)
            && (!old.get(b.date)!.provenance?.currency || old.get(b.date)!.provenance!.currency === b.provenance?.currency))
          && (anchor ? overlaps.filter(b => b.date <= anchor.date).every(b => closeDifference(old.get(b.date)!, b) <= BAR_CLOSE_RELATIVE_TOLERANCE)
            : !p.refreshAnchor && p.own.every(b => received.some(r => r.date === b.date)));
        // Try a fresh whole-history replacement when the price basis changes.
        // A provider entitlement can clip that replacement; only agreeing overlaps may merge.
        if (p.needsBasisRevision || overlaps.some(b => (!recentForeignRevision && closeDifference(old.get(b.date)!, b) > BAR_CLOSE_RELATIVE_TOLERANCE) || basisDiffers(old.get(b.date)!, b))) {
          const receivedEnd = received.at(-1)!.date;
          received = [];
          // An old gap may be repaired in a bounded window before the existing tail.
          // Rebase through that tail too; never mix newly adjusted prices with older ones.
          const retainedEnd = p.own.filter(b => b.complete !== false).at(-1)?.date ?? end;
          const revisionEnd = [retainedEnd, end, receivedEnd].sort().at(-1)!;
          for (let from = p.own[0]!.date; from <= revisionEnd;) {
            const to = addDays(from, 365) < revisionEnd ? addDays(from, 365) : revisionEnd;
            // Every window must reflect the detected revision, including a still-warm prefix cache.
            const revision = await fetch(p.symbol, from, to, true);
            received.push(...revision.rows.map(b => dated(b, revision)));
            from = addDays(to, 1);
          }
          received = uniqueSessions(received);
          const revisedDates = new Set(received.map(b => b.date));
          const partialRevision = p.own.some(b => b.complete !== false && b.date <= revisionEnd && !revisedDates.has(b.date));
          if (partialRevision) {
            const overlaps = received.filter(b => old.get(b.date)?.complete !== false && old.has(b.date));
            if (!overlaps.length || overlaps.some(b => closeDifference(old.get(b.date)!, b) > BAR_CLOSE_RELATIVE_TOLERANCE || basisDiffers(old.get(b.date)!, b)))
              throw new Error("Partial history revision contradicts retained closes or has no verified overlap; retained existing bars.");
            // Keep every omitted bar, including its original source and adjustment basis.
          } else old.clear();
        }
        const previousDates = new Set(p.own.filter(b => b.complete !== false).map((b) => b.date));
        for (const b of received) {
          // Agreeing sources verify the tail; they do not rewrite a settled observation.
          if (!old.has(b.date) || old.get(b.date)!.complete === false || recentForeignRevision && (!anchor || b.date > anchor.date)) old.set(b.date, b);
        }
        const merged = [...old.values()].filter(b => b.complete !== false).sort((a, b) => a.date.localeCompare(b.date));
        mkdirSync(deskHistoryDir(), { recursive: true });
        const file = deskBarFile(p.symbol), temp = `${file}.${process.pid}.tmp`;
        const changes = replacementChanges(p.own, merged);
        let historyReplacement: HistoryReplacement | undefined;
        if (changes.retainedClosesChanged && existsSync(file)) {
          const relativeDir = join("history-replacements", file.split("/").pop()!.replace(/\.json$/, ""));
          const backupDir = join(cfg.dataDir, relativeDir); mkdirSync(backupDir, { recursive: true, mode: 0o700 });
          const backupFile = join(relativeDir, `${new Date().toISOString().replace(/[:.]/g,"-")}-${randomUUID()}.json`);
          // Keep the exact replaced file before the atomic canonical write. A failed backup
          // prevents overwrite; it is evidence/recovery, never a price quarantine.
          writeFileSync(join(cfg.dataDir,backupFile), readFileSync(file), { mode: 0o600, flag: "wx" });
          historyReplacement = { backupFile, ...changes };
        }
        // A hole must not suppress a real recent close, or disappear when an omitted prefix
        // becomes the first stored row. Legacy evidence and raw responses remain untouched.
        const coverageFrom = p.coverageFrom ?? merged[0]!.date;
        const missing = foreign(p.symbol) ? [] : calendar.filter(d => d >= coverageFrom && d <= (merged.at(-1)!.date > end ? merged.at(-1)!.date : end) && !merged.some(b => b.date === d));
        writeFileSync(temp, JSON.stringify({ symbol: p.symbol, series: { TRADES: merged }, meta: { schemaVersion: 2, coverageFrom, sources: [...new Set(merged.map(b => b.provenance?.source))], adjustment, session: "regular", lastSyncAt: new Date().toISOString() } }));
        renameSync(temp, file);
        if (p.symbol === cfg.benchmark) { calendar = expectedHistorySessions(merged.map(b => b.date), through); benchmarkReady = merged.some(b => b.date === through); }
        results.push({ ...(historyReplacement ? { historyReplacement } : {}), symbol: p.symbol, status: foreign(p.symbol) ? "venue_calendar_unverified" : merged.at(-1)!.date < end ? "provider_lag" : missing.length ? "partial_history" : merged.at(-1)!.date >= through ? "updated" : "catching_up", source: response.source, added: received.filter((b) => !previousDates.has(b.date)).length, bars: merged.length, asOf: merged.at(-1)!.date, ...(overlapMaxDifferencePct !== undefined ? { overlapMaxDifferencePct } : {}) });
      } catch (e) { results.push({ symbol: p.symbol, status: "unavailable", error: (e as Error).message }); }
    }
  } finally { broker?.close(); }
  for (const row of results) if (brokerFailures.has(row.symbol)) row.brokerError = brokerFailures.get(row.symbol);
  const after = budgetStatus();
  const unresolved = symbols.flatMap(symbol => {
    const p = planFor(symbol, queryThrough(symbol), false);
    if (!p) return [];
    const dates = new Set(p.own.filter(b => b.complete !== false).map(b => b.date));
    const missingSessions = foreign(symbol) ? 0 : calendar.at(-1) === through
      ? calendar.filter(d => d >= (p.coverageFrom ?? p.own[0]?.date ?? p.from) && !dates.has(d)).length
      : p.missingSessions;
    return [{ symbol, from: p.from, through: queryThrough(symbol), ...(foreign(symbol) ? { calendarVerified: false } : {}), missingSessions, needsBasisRevision: p.needsBasisRevision }];
  });
  const unresolvedNames = new Set(unresolved.map(p => p.symbol));
  const completeInScope = symbols.filter(symbol => !unresolvedNames.has(symbol) && !foreign(symbol));
  // A manual symbol batch must not erase the baseline for the next full daily sweep.
  const completeSymbols = args.symbols
    ? [...new Set([...previouslyComplete].filter(symbol => !symbols.includes(symbol)).concat(completeInScope))]
    : completeInScope;
  const newlyMissing = unresolved.filter(p => previouslyComplete.has(p.symbol) && p.missingSessions > 0).map(p => p.symbol);
  // Intentional cap deferrals remain real missing sessions, without reporting a job failure.
  const newGaps = newlyMissing.filter(symbol => !paidDeferred.has(symbol));
  const knownGaps = unresolved.length - newlyMissing.length;
  const outage = outageBarBudget();
  const paidFallback = { limit: outageMode ? OUTAGE_BAR_DAILY_LIMIT : PAID_BAR_FALLBACK_LIMIT, spent: paidSpent, outageMode,
    mode: expansionStopped ? "expanded_stopped" : outageMode ? "expanded" : "ordinary",
    ...(expansionStopped ? { expansionStopped } : {}),
    ...(!outageMode && outageStop === "cap" ? { providerDayLimitReached: true } : {}),
    ...(outageMode ? { usedToday: outage.usedToday, providerDay: outage.providerDay, reserveReached: outageStop === "reserve" } : {}),
    limitReached: outageMode ? outage.usedToday + outage.inFlight >= outage.limit : paidSpent >= PAID_BAR_FALLBACK_LIMIT, deferredSymbols: [...paidDeferred] };
  const rescaledHistories = results.filter(r => r.historyReplacement?.commonFactors.length).length;
  const replacedHistories = results.filter(r => r.historyReplacement).length;
  const updatedSymbols = results.filter(r => r.asOf && r.asOf >= through).length;
  const count = (n: number) => `${n} symbol${n === 1 ? "" : "s"}`;
  // Lists only this run's symbols: a manual batch replaces the full sweep's status file and must
  // not claim that histories it never looked at are fresh or stalled.
  const watched = new Set([...held, comparators.primary.symbol, comparators.nasdaq.symbol, comparators.secondary.symbol, ...planInstruments.map(i => i.symbol)].map(s => s.toUpperCase()));
  const stalledBefore = addDays(through, -STALLED_HISTORY_DAYS);
  const stalledHistories = symbols.filter(symbol => watched.has(symbol))
    .map(symbol => ({ symbol, lastBar: deskHistoryBars(symbol).filter(b => b.complete !== false).at(-1)?.date ?? null }))
    .filter(h => h.lastBar === null || h.lastBar < stalledBefore);
  const stalledClause = stalledHistories.length ? ` ${stalledHistories.length} price histor${stalledHistories.length === 1 ? "y of holdings or comparison funds has" : "ies of holdings or comparison funds have"} had no new bar for more than ${STALLED_HISTORY_DAYS} days: ${stalledHistories.map(h => h.symbol).join(", ")}.` : "";
  const summary = `Daily bars updated ${count(updatedSymbols)} through ${through}; ${count(knownGaps)} ${knownGaps === 1 ? "has" : "have"} known gaps and ${count(newGaps.length)} ${newGaps.length === 1 ? "has" : "have"} new gaps${newGaps.length ? ` (${newGaps.join(", ")})` : ""}${replacedHistories ? `; ${replacedHistories} histor${replacedHistories === 1 ? "y changed" : "ies changed"}, ${rescaledHistories} histor${rescaledHistories === 1 ? "y" : "ies"} rescaled` : ""}${expansionStopped ? `; expanded paid refill stopped after ${expansionStopped.spent} credits because ${expansionStopped.reason}, and ${count(paidDeferred.size)} ${paidDeferred.size === 1 ? "was" : "were"} deferred for the next run` : !outageMode && outageStop === "cap" ? `; the ${OUTAGE_BAR_DAILY_LIMIT}-credit provider-day collection cap was reached and ${count(paidDeferred.size)} ${paidDeferred.size === 1 ? "was" : "were"} deferred for refill` : paidFallback.limitReached ? `; the ${paidFallback.limit}-credit ${outageMode ? "provider-day " : ""}paid fallback cap was reached and ${count(paidDeferred.size)} ${paidDeferred.size === 1 ? "was" : "were"} deferred for refill` : outageStop === "reserve" ? `; paid refill stopped to preserve the provider reserve and full analyst allowance, and ${count(paidDeferred.size)} ${paidDeferred.size === 1 ? "was" : "were"} deferred for refill` : ""}.${stalledClause}`;
  const result = { dryRun: false, through, skippedSymbols, startedAt, durationMs: Date.now() - startedMs, completeSymbols, newGaps, newlyMissing, knownGaps, paidFallback, updatedSymbols, rescaledHistories, replacedHistories, stalledHistories, summary, heldSource, heldAsOf, estimate, results, deferredSymbols: pending.length - selected.length,
    coverage: { symbols: symbols.length, completeSymbols: completeInScope.length, ...(symbols.some(foreign) ? { unverifiedCalendarSymbols: symbols.filter(foreign) } : {}), unresolvedSymbols: unresolved.length,
      missingSessions: unresolved.reduce((n, p) => n + p.missingSessions, 0), calendarThrough: calendar.at(-1) ?? null }, unresolved,
    broker: { endpoint: initialEndpoint ?? null, unavailable: broker?.unavailable ?? brokerError ?? null, codes: broker?.codes ?? [] }, creditsUsed: paidSpent, budget: after };
  // Retain failures/deferred work as a dated data fact, including when the scheduler exits nonzero.
  const temp = `${report}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify({ fetchedAt: new Date().toISOString(), ...result }, null, 2), { mode: 0o600 });
  renameSync(temp, report);
  return result;
}

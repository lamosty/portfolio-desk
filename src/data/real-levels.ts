import { TAPE_ROWS } from "../../web/js/market-tape.js";
import { politeFetch } from "./polite-http";
import { realHistory, saveRealHistory } from "../web/market-history";
import { settledUSSessionDate } from "./volume";
import type { Bar } from "./bars";

// The tape's real market levels (indices, futures, currencies) are saved Yahoo daily histories.
// The website's price loop used to be their only refresh, and it runs only while someone has the
// site open, so most of them went weeks without a new close while the market tool kept serving
// the old ones as current, an old oil price included. A plain schedule now refreshes them
// (scripts/refresh-real-levels.sh), and the market tool holds back any row that does not reach
// the last completed US session.

export type RealLevelTarget = { symbol: string; currency: string };
type Fetcher = (url: string, signal: AbortSignal) => Promise<unknown>;

const positive = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;

/** Every saved Yahoo history the tape reads. The VIX level comes from FRED and crypto from its
 * own sources, so neither is asked here. */
export function realLevelTargets(): RealLevelTarget[] {
  const seen = new Map<string, RealLevelTarget>();
  for (const row of TAPE_ROWS) {
    if (row.crypto) continue;
    if (row.realSymbol && row.realSymbol !== "^VIX") seen.set(row.realSymbol, { symbol: row.realSymbol, currency: row.currency });
    if (row.futuresSymbol) seen.set(row.futuresSymbol, { symbol: row.futuresSymbol, currency: "USD" });
  }
  return [...seen.values()];
}

const DAY_MS = 86_400_000;
const isWeekend = (date: string) => [0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay());
/** The next day currencies trade; Christmas and New Year's Day are the only weekdays without it. */
const nextCurrencyDay = (date: string) => {
  let at = Date.parse(`${date}T00:00:00Z`), next: string;
  do { at += DAY_MS; next = new Date(at).toISOString().slice(0, 10); } while (isWeekend(next) || /-(?:12-25|01-01)$/.test(next));
  return next;
};

/** Daily closes of a Yahoo currency pair (`=X`). Once such a day is over, Yahoo's bar for it holds the rate the day
 * began with, so read under its own date it is the close of the weekday before. A day's close here is therefore the
 * open of the next trading day's bar; a day whose next bar is missing is left out, never given an older rate. The
 * newest day has no next bar and takes the quote in the same answer, provisional until the venue's day ends. */
export function currencyCloses(result: any, now: string): { date: string; close: number; complete: boolean }[] {
  const meta = result?.meta ?? {}, opens: unknown[] = result?.indicators?.quote?.[0]?.open ?? [];
  const venueDay = (ms: number) => new Intl.DateTimeFormat("sv-SE", { timeZone: meta.exchangeTimezoneName ?? "Europe/London" }).format(new Date(ms));
  const openOf = new Map<string, number | undefined>();
  (result?.timestamp ?? []).forEach((t: unknown, i: number) => {
    if (typeof t !== "number" || !Number.isFinite(t)) return;
    const date = venueDay(t * 1000), open = opens[i];
    if (!isWeekend(date)) openOf.set(date, openOf.get(date) ?? (positive(open) ? open : undefined));
  });
  const dates = [...openOf.keys()].sort(), quoteDay = typeof meta.regularMarketTime === "number" ? venueDay(meta.regularMarketTime * 1000) : undefined;
  return dates.flatMap((date, i) => {
    const next = dates[i + 1], open = next && next <= nextCurrencyDay(date) ? openOf.get(next) : undefined;
    if (positive(open)) return [{ date, close: open, complete: true }];
    return !next && quoteDay === date && positive(meta.regularMarketPrice)
      ? [{ date, close: meta.regularMarketPrice, complete: venueDay(Date.parse(now)) > date }] : [];
  });
}

/** Daily closes up to the last completed US session, dated in the venue's own time zone.
 * After 17:00 New York the day's bar is kept for every venue: US indices and futures are
 * settled by then; currency and Brent bars are within about an hour of their venue's day end,
 * and remain provisional until the venue date ends, so the next run requests the final close.
 * A bar after that session is still trading. */
export function settledBars(result: any, target: RealLevelTarget, now: string): Bar[] | undefined {
  const meta = result?.meta;
  // Yahoo answers a one-currency rate such as JPY=X under its pair name, USDJPY=X.
  const sameSymbol = meta?.symbol === target.symbol || (/^[A-Z]{3}=X$/.test(target.symbol) && meta?.symbol === `USD${target.symbol}`);
  if (!sameSymbol || meta?.currency !== target.currency) return;
  const through = settledUSSessionDate(now), provenance = { source: "Yahoo", currency: target.currency, calendar: "venue_unverified" as const };
  if (target.symbol.endsWith("=X")) return currencyCloses(result, now).filter(b => b.date <= through).map(b => ({ ...b, provenance }));
  const closes: unknown[] = result.indicators?.quote?.[0]?.close ?? [];
  const venueDay = (t: number) => new Intl.DateTimeFormat("sv-SE", { timeZone: meta.exchangeTimezoneName ?? "America/New_York" }).format(new Date(t * 1000));
  const byDate = new Map<string, Bar>();
  (result.timestamp ?? []).forEach((t: unknown, i: number) => {
    const close = closes[i];
    if (typeof t !== "number" || !Number.isFinite(t) || !positive(close)) return;
    const date = venueDay(t);
    // Yahoo can repeat the newest day; the later observation stands.
    if (date <= through) byDate.set(date, { date, close,
      complete: !lateVenue(target.symbol) || venueDay(Date.parse(now) / 1000) > date, provenance });
  });
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

const yahooJSON: Fetcher = async (url, signal) => {
  const response = await politeFetch(url, { signal });
  if (!response.ok) throw new Error(`Yahoo answered ${response.status}.`);
  return response.json();
};

const lateVenue = (symbol: string) => symbol.endsWith("=X") || symbol === "BZ=F";

export type RefreshDeps = {
  now?: () => string; fetchJson?: Fetcher; targets?: RealLevelTarget[];
  read?: typeof realHistory; save?: typeof saveRealHistory;
  /** Per request, including the wait in the shared one-request-per-ten-seconds host queue. */
  requestMs?: number;
};
export type RefreshResult = { symbol: string; state: "current" | "refreshed" | "stale" | "failed"; asOf: string | null; error?: string };

/** Asks Yahoo again for each saved history that does not reach the last completed US session. */
export async function refreshRealLevels(deps: RefreshDeps = {}): Promise<{ through: string; results: RefreshResult[] }> {
  const now = deps.now ?? (() => new Date().toISOString()), fetchJson = deps.fetchJson ?? yahooJSON;
  const read = deps.read ?? realHistory, save = deps.save ?? saveRealHistory, through = settledUSSessionDate(now());
  const results: RefreshResult[] = [];
  for (const target of deps.targets ?? realLevelTargets()) {
    const saved = read(target.symbol), had = saved?.currency === target.currency ? saved.bars.at(-1)?.date ?? null : null;
    const final = saved?.bars.at(-1)?.complete;
    // Older currency/Brent files lack a completeness flag; refresh them once too.
    if (had && had >= through && (lateVenue(target.symbol) ? final === true : final !== false)) { results.push({ symbol: target.symbol, state: "current", asOf: had }); continue; }
    try {
      const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(target.symbol)}?interval=1d&range=3mo`;
      const data = await fetchJson(url, AbortSignal.timeout(deps.requestMs ?? 60_000)) as any;
      const rows = settledBars(data?.chart?.result?.[0], target, now());
      if (!rows?.length) throw new Error("Yahoo returned no usable daily closes for this symbol.");
      const at = now();
      save(target.symbol, target.currency, rows, new Intl.DateTimeFormat("sv-SE", { timeZone: "America/New_York" }).format(new Date(at)));
      const asOf = rows.at(-1)!.date;
      results.push({ symbol: target.symbol, state: asOf >= through ? "refreshed" : "stale", asOf });
    } catch (error) {
      // Only the desk's own wording is kept: a transport message may carry request details.
      const message = error instanceof Error && /^Yahoo (answered|returned)/.test(error.message) ? error.message : "Request failed.";
      results.push({ symbol: target.symbol, state: "failed", asOf: had, error: message });
    }
  }
  return { through, results };
}

type LevelRow = { symbol: string; source?: string; asOf?: string };
const STALE_NOTE = "Held back: the newest saved daily close for each of these is older than the last completed US session (expectedThrough), or there is none. Never quote them as current; read quotes() for the price now.";

/** The market tool's real levels split by date. The default read drops rows that miss the last
 * completed US session and lists them, dated, under staleLevels; the detailed read (the website's)
 * keeps every row and marks the old ones stale, so its own age labels still work. A foreign
 * market closed for its own holiday is listed too, with the date of its last close. */
export function realLevelsView<T extends LevelRow>(rows: T[], through: string, detail = false) {
  const isStale = (row: T) => !row.asOf || row.asOf < through;
  const stale = rows.filter(isStale);
  return {
    realLevels: detail ? rows.map(row => isStale(row) ? { ...row, stale: true as const } : row) : rows.filter(row => !isStale(row)),
    ...(stale.length ? { staleLevels: { note: STALE_NOTE, rows: stale.map(row => ({ symbol: row.symbol, source: row.source, lastCloseDate: row.asOf ?? null })) } } : {}),
  };
}

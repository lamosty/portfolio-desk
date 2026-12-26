import { BtcSeriesError, DAY, HOUR, dayStart, finiteNumber, isoDay, mergeSeries, positiveNumber, publicJson, readSeries, round, trailingMean,
  type FetchOptions, type MergeResult, type SeriesRow, type SeriesSpec } from "./btc-series";

// Coinbase premium: Coinbase's dollar price against the offshore Tether price, corrected to dollars.
// Terms read 2026-12-08, before any collection:
// - Coinbase Market Data Terms of Use (https://www.coinbase.com/legal/market_data, version of 2026-08-07; the page
//   refuses automated readers, its clauses were read through a quoting guide): a limited licence for personal or
//   research purposes; no redistribution, no indexes or benchmarks built on it. Private desk use only.
// - OKX API Agreement section 9.4 (https://www.okx.com/help/okx-api-agreement): market data, public endpoints and
//   readers without an account included, may be used "solely for your own personal, non-commercial trading" at a
//   rate reasonably necessary for it; no redistribution.
// - Binance is not used: the Binance Vision Dataset Terms of 2026-08-26 (https://data.binance.vision/Binance_Vision-Terms_of_Use.pdf)
//   cover its market-data host and limit use to non-production research, and its Product Terms page cannot be read.
//   Bybit and Kraken terms do not address keyless market data; they are not used either.
export const COINBASE_PRODUCTS = "https://api.exchange.coinbase.com/products";
export const OKX_API = "https://www.okx.com/api/v5";
export const PREMIUM_SPEC: SeriesSpec = { key: "coinbase-premium", source: "Coinbase BTC-USD against OKX BTC-USDT times Coinbase USDT-USD, hourly closes",
  link: "https://exchange.coinbase.com/trade/BTC-USD" };
/** The first day a backfill asks for unless told otherwise. */
export const BTC_FLOWS_BACKFILL_FROM = "2026-01-01";
/** A day with fewer matched hours than this is not stored: a thin day's mean would not be the day's. */
export const MIN_HOURS = 20;

export type Hour = { at: number; close: number; volume: number };

/** Coinbase rows are [start seconds, low, high, open, close, volume], newest first; volume is in the base coin. */
export function parseCoinbaseCandles(body: unknown, label: string): Hour[] {
  if (!Array.isArray(body)) throw new BtcSeriesError(`${label}: invalid candles.`);
  return body.flatMap(row => {
    if (!Array.isArray(row)) return [];
    const start = positiveNumber(row[0]), close = positiveNumber(row[4]), volume = finiteNumber(row[5]);
    if (start === undefined || close === undefined || volume === undefined || volume < 0 || (start * 1000) % HOUR) return [];
    return [{ at: start * 1000, close, volume }];
  });
}

/** OKX rows are [open ms, open, high, low, close, volume, ..., confirm]; only completed candles ("1") count. */
export function parseOkxCandles(body: unknown): Hour[] {
  const data = okxData(body, "OKX candles");
  return data.flatMap(row => {
    if (!Array.isArray(row) || row[8] !== "1") return [];
    const at = positiveNumber(row[0]), close = positiveNumber(row[4]), volume = finiteNumber(row[5]);
    if (at === undefined || close === undefined || volume === undefined || volume < 0 || at % HOUR) return [];
    return [{ at, close, volume }];
  });
}

export function okxData(body: unknown, label: string): unknown[] {
  const b = body as { code?: unknown; data?: unknown };
  if (!b || b.code !== "0" || !Array.isArray(b.data)) throw new BtcSeriesError(`${label}: the exchange reported an error.`);
  return b.data;
}

/** Hourly Coinbase candles for [from, to), at most 300 buckets a request. */
export async function coinbaseHours(product: string, from: number, to: number, options: FetchOptions = {}): Promise<Hour[]> {
  const out: Hour[] = [];
  for (let start = from; start < to; start += 300 * HOUR) {
    const end = Math.min(start + 299 * HOUR, to - HOUR);
    const url = `${COINBASE_PRODUCTS}/${product}/candles?${new URLSearchParams({ granularity: "3600", start: new Date(start).toISOString(), end: new Date(end).toISOString() })}`;
    out.push(...parseCoinbaseCandles(await publicJson(url, `Coinbase ${product} candles`, options), `Coinbase ${product} candles`));
  }
  return out.filter(h => h.at >= from && h.at < to);
}

/** Hourly OKX candles for [from, to), paging back from `to`, 100 a request. */
export async function okxHours(instrument: string, from: number, to: number, options: FetchOptions = {}): Promise<Hour[]> {
  const out: Hour[] = [], pages = Math.ceil((to - from) / (100 * HOUR)) + 2;
  let cursor = to;
  for (let page = 0; page < pages && cursor > from; page++) {
    const url = `${OKX_API}/market/history-candles?${new URLSearchParams({ instId: instrument, bar: "1H", limit: "100", after: String(cursor) })}`;
    const body = await publicJson(url, "OKX candles", options), rows = okxData(body, "OKX candles");
    const starts = rows.flatMap(r => Array.isArray(r) && positiveNumber(r[0]) !== undefined ? [positiveNumber(r[0])!] : []);
    out.push(...parseOkxCandles(body));
    if (!starts.length || Math.min(...starts) >= cursor) break;
    cursor = Math.min(...starts);
  }
  return out.filter(h => h.at >= from && h.at < to);
}

/** One row per complete UTC day in [from, to): the mean over matched hours of Coinbase / (OKX x Tether-dollar) - 1. */
export function premiumDays(coinbase: Hour[], tether: Hour[], offshore: Hour[], from: number, to: number): SeriesRow[] {
  const byHour = (rows: Hour[]) => new Map(rows.map(r => [r.at, r]));
  const cb = byHour(coinbase), usdt = byHour(tether), okx = byHour(offshore), rows: SeriesRow[] = [];
  for (let day = from; day + DAY <= to; day += DAY) {
    const premiums: number[] = [], tethers: number[] = [];
    let volume = 0, cbHours = 0, close: number | undefined;
    for (let at = day; at < day + DAY; at += HOUR) {
      const c = cb.get(at), u = usdt.get(at), o = okx.get(at);
      if (c) { volume += c.volume; cbHours++; close = c.close; }
      if (c && u && o) { premiums.push(c.close / (o.close * u.close) - 1); tethers.push(u.close); }
    }
    if (premiums.length < MIN_HOURS || cbHours < MIN_HOURS) continue;
    const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;
    rows.push({ date: isoDay(day), premiumPct: round(mean(premiums) * 100, 4), hours: premiums.length,
      coinbaseVolumeBtc: round(volume, 2), coinbaseCloseUsd: close!, usdtUsd: round(mean(tethers), 6) });
  }
  return rows;
}

/** Reads and stores complete UTC days from `from` (default: the last seven days) up to yesterday. */
export async function collectPremium(o: { root: string; now: number; from?: string } & FetchOptions): Promise<MergeResult & { days: number; stored: number }> {
  const to = dayStart(isoDay(o.now)), from = o.from ? dayStart(o.from) : to - 7 * DAY;
  if (!(from < to)) throw new BtcSeriesError("Coinbase premium: the start day must be before today.");
  // Coinbase reads share one host and its pacing; OKX runs beside them on its own.
  const [coinbase, offshore] = await Promise.all([
    (async () => ({ btc: await coinbaseHours("BTC-USD", from, to, o), usdt: await coinbaseHours("USDT-USD", from, to, o) }))(),
    okxHours("BTC-USDT", from, to, o),
  ]);
  const rows = premiumDays(coinbase.btc, coinbase.usdt, offshore, from, to);
  return { ...mergeSeries(o.root, PREMIUM_SPEC, rows, o.now), days: Math.round((to - from) / DAY), stored: rows.length };
}

const signed = (v: number, places: number) => `${v > 0 ? "+" : ""}${v.toFixed(places)}`;
const whole = (v: number) => Math.round(v).toLocaleString("en-US");
/** Stale after three days: a daily collector that has missed two runs is no longer today's read. */
export const staleAfterDays = 3;

// This threshold calls for a re-check, never a sale. A hit rate measured on another premium series does not transfer
// to this Coinbase-versus-offshore-Tether series; its event windows need their own evaluation.
export const PREMIUM_WARN_PCT = -0.005;
export const PREMIUM_WARN_DAYS = 5;

/** Days running, back from the latest stored day, with the premium below the warning line. A missing day ends the run:
 * an unread day is not a discount. */
export function premiumRunDays(rows: SeriesRow[]): number {
  let run = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    if (typeof row.premiumPct !== "number" || !(row.premiumPct < PREMIUM_WARN_PCT)) break;
    if (i < rows.length - 1 && dayStart(rows[i + 1]!.date) - dayStart(row.date) !== DAY) break;
    run++;
  }
  return run;
}

function runSentence(run: number): string {
  const line = `${PREMIUM_WARN_PCT}%`;
  if (run === 0) return `Not below ${line} on the latest day.`;
  if (run < PREMIUM_WARN_DAYS) return `Below ${line} for ${run} day${run === 1 ? "" : "s"} running.`;
  return `Below ${line} for ${run} days running: ${PREMIUM_WARN_DAYS} days or more asks for a same-day re-check of the bitcoin exposure, never a sell signal.`;
}

/** One plain line for the market tool, from the stored series only. */
export function premiumLine(root: string, now: number): string {
  let file;
  try { file = readSeries(root, PREMIUM_SPEC.key); } catch { return "Coinbase premium: the stored series cannot be read."; }
  const latest = file?.rows.at(-1);
  if (!file || !latest || typeof latest.premiumPct !== "number") return "Coinbase premium: not collected yet.";
  const avg = trailingMean(file.rows, "premiumPct", latest.date, 10), vol = trailingMean(file.rows, "coinbaseVolumeBtc", latest.date, 10);
  const stale = dayStart(isoDay(now)) - dayStart(latest.date) > staleAfterDays * DAY ? " (stale: the collector has not stored a newer day)" : "";
  const thin = avg && avg.count < 10 ? `, ${avg.count} of 10 days` : "";
  return `Coinbase premium ${latest.date}${stale}: ${signed(latest.premiumPct, 3)}%, ten-day average ${avg ? signed(avg.mean, 3) : "n/a"}%${thin}; `
    + `Coinbase volume ${typeof latest.coinbaseVolumeBtc === "number" ? whole(latest.coinbaseVolumeBtc) : "n/a"} BTC, ten-day average ${vol ? whole(vol.mean) : "n/a"} BTC. `
    + `${runSentence(premiumRunDays(file.rows))} `
    + "Mean of hourly Coinbase dollar closes against OKX Tether closes times the Tether dollar price; negative is a discount.";
}

import { politeFetch } from "./polite-http";
import { cachedDataOnly } from "./access";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config";
import { savedExchangeFlow } from "./btc-exchange-flow";
import { savedBtcHolders } from "./btc-holders";

// No keys: Coinbase USD spot and Deribit USD inverse derivatives, all production public APIs.
// Provider observation times survive the five-minute cache; read time is separate.
const COINBASE = "https://api.exchange.coinbase.com/products";
const DERIBIT = "https://www.deribit.com/api/v2/public";
const MINUTE = 60_000;
const DAY = 864e5;
type Metric = { value: number; asOf: string; source: string };
const numeric = (v: unknown): number | undefined => {
  if (typeof v !== "number" && (typeof v !== "string" || !v.trim())) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
};
const positive = (v: unknown) => { const n = numeric(v); return n !== undefined && n > 0 ? n : undefined; };
const round = (v: number) => Math.round(v * 1e6) / 1e6;
const metric = (value: number, at: number, source: string): Metric => ({ value, asOf: new Date(at).toISOString(), source });
const unavailable = (source: string, error: string) => ({ unavailable: true as const, source, error });

async function get(url: string): Promise<any> {
  let r: Response;
  try { r = await politeFetch(url, { signal: AbortSignal.timeout(15_000) }); }
  catch { throw new Error("Public market-data request failed"); }
  if (!r.ok) throw new Error(`Public market-data HTTP ${r.status}`);
  let data: any;
  try { data = await r.json(); } catch { throw new Error("Invalid public market-data JSON"); }
  if (url.startsWith(DERIBIT)) {
    if (data.error || data.result === undefined) throw new Error("Deribit returned no result");
    return data.result;
  }
  return data;
}

/** Coinbase close is index 4; buckets may be reversed, missing, or beyond the requested range. */
export function spotChange(spot: Metric, days: number, candles: unknown, source: string) {
  const at = Date.parse(spot.asOf), target = at - days * DAY;
  if (!Array.isArray(candles)) return unavailable(source, "Invalid Coinbase candles");
  const candidates = candles.flatMap((row: unknown) => {
    if (!Array.isArray(row)) return [];
    const start = positive(row[0]), price = positive(row[4]);
    if (start === undefined || price === undefined) return [];
    const end = start * 1000 + MINUTE;
    return end <= target && target - end < MINUTE ? [{ end, price }] : [];
  }).sort((a, b) => b.end - a.end);
  const baseline = candidates[0];
  if (!baseline) return unavailable(source, "No completed one-minute candle immediately before the lookback time");
  return { pct: round((spot.value / baseline.price - 1) * 100), asOf: spot.asOf, source: spot.source,
    fromAsOf: new Date(baseline.end).toISOString(), fromPriceUsd: baseline.price, baselineSource: source };
}

/** Basis always uses the contract's own simultaneous Deribit index, never another venue's spot. */
export function derivativeView(t: any, instrument: string, source: string, expiry?: number) {
  const at = positive(t?.timestamp), mark = positive(t?.mark_price), index = positive(t?.index_price);
  if (t?.instrument_name !== instrument || t?.state !== "open" || at === undefined || mark === undefined || index === undefined ||
      at > Date.now() + MINUTE || (expiry !== undefined && expiry <= at)) return unavailable(source, "Invalid, closed or expired Deribit contract quote");
  const basis = (mark / index - 1) * 100;
  const common = { instrument, markUsd: metric(mark, at, source), indexUsd: metric(index, at, source), basisPct: metric(round(basis), at, source) };
  if (expiry !== undefined) return { ...common, expiry: new Date(expiry).toISOString(),
    simpleAnnualizedBasisPct: metric(round(basis * 365 * DAY / (expiry - at)), at, source) };
  const funding = numeric(t.funding_8h), current = numeric(t.current_funding);
  return { ...common, reported8hFundingPct: funding !== undefined ? metric(round(funding * 100), at, source) : unavailable(source, "Funding not reported"),
    currentFundingPct: current !== undefined ? metric(round(current * 100), at, source) : unavailable(source, "Funding not reported") };
}

/** Choose three nearest active USD inverse expiries, not perpetuals, stablecoin or volatility futures. */
export function futureContracts(rows: unknown, currency: string, now: number) {
  if (!Array.isArray(rows)) throw new Error("Invalid Deribit instrument list");
  return rows.filter((r) => r.kind === "future" && r.base_currency === currency && r.quote_currency === "USD" &&
    r.settlement_currency === currency && r.instrument_type === "reversed" && r.is_active === true &&
    r.settlement_period !== "perpetual" && positive(r.expiration_timestamp) !== undefined && r.expiration_timestamp > now && typeof r.instrument_name === "string")
    .sort((a, b) => a.expiration_timestamp - b.expiration_timestamp).slice(0, 3)
    .map((r) => ({ instrument: r.instrument_name as string, expiry: r.expiration_timestamp as number }));
}

/** DVOL is already in volatility percentage points; use the last completed candle's close. */
export function dvolView(data: unknown, now: number, source: string) {
  if (!Array.isArray(data)) return unavailable(source, "Invalid Deribit DVOL candles");
  const rows = data.flatMap((r) => {
    if (!Array.isArray(r)) return [];
    const start = positive(r[0]), value = positive(r[4]);
    return start !== undefined && value !== undefined && start + MINUTE <= now ? [{ at: start + MINUTE, value }] : [];
  }).sort((a, b) => b.at - a.at);
  const latest = rows[0];
  return latest ? metric(latest.value, latest.at, source) : unavailable(source, "No completed BTC DVOL candle available");
}

/** Coinbase spot for one quote row: the ticker and the one-day candle only. Coinbase is paced across every
 * desk process, so each lookback is one more slow request; stored-only reads make none. */
export async function cryptoSpot(currency: "BTC" | "ETH") {
  if (cachedDataOnly()) return unavailable(`${COINBASE}/${currency}-USD/ticker`, "Stored-only read: no live Coinbase request is made.");
  return spot(currency, [1]);
}

export type DailyCandle = { date: string; low: number; high: number; close: number };
/** Completed Coinbase Exchange daily candles (UTC days; the candle dated D closes at 00:00 UTC on D+1) from
 * start through end, paged at 300 days a request through the same paced fetch. Throws on any failed page. */
export async function coinbaseDailyCandles(product: string, start: string, end: string): Promise<DailyCandle[]> {
  if (!/^[A-Z0-9]{2,10}-[A-Z0-9]{2,10}$/.test(product)) throw new Error("Invalid Coinbase product");
  if (cachedDataOnly()) throw new Error("Stored-only read: no live Coinbase request is made.");
  const out = new Map<string, DailyCandle>(), now = Date.now();
  for (let from = Date.parse(`${start}T00:00:00Z`), last = Date.parse(`${end}T00:00:00Z`); from <= last; from += 300 * DAY) {
    const to = Math.min(from + 299 * DAY, last);
    const url = `${COINBASE}/${product}/candles?${new URLSearchParams({ granularity: "86400", start: new Date(from).toISOString(), end: new Date(to).toISOString() })}`;
    const rows = await get(url);
    if (!Array.isArray(rows)) throw new Error("Invalid Coinbase candles");
    for (const row of rows) {
      if (!Array.isArray(row)) continue;
      const at = positive(row[0]), low = positive(row[1]), high = positive(row[2]), close = positive(row[4]);
      if (at === undefined || low === undefined || high === undefined || close === undefined || at * 1000 + DAY > now) continue;
      const date = new Date(at * 1000).toISOString().slice(0, 10);
      if (date >= start && date <= end) out.set(date, { date, low, high, close });
    }
  }
  return [...out.values()].sort((a, b) => a.date.localeCompare(b.date));
}

async function spot(currency: string, lookbacks: readonly number[] = [1, 7, 30]) {
  const url = `${COINBASE}/${currency}-USD/ticker`;
  try {
    const t = await get(url), price = positive(t?.price), at = typeof t?.time === "string" ? Date.parse(t.time) : NaN;
    if (price === undefined || !Number.isFinite(at) || at > Date.now() + MINUTE) throw new Error("Invalid Coinbase spot price/time");
    const priceUsd = metric(price, at, url);
    const changes: Record<string, ReturnType<typeof spotChange>> = {};
    for (const days of lookbacks) {
      const target = Math.floor((at - days * DAY) / MINUTE) * MINUTE;
      const history = `${COINBASE}/${currency}-USD/candles?${new URLSearchParams({ granularity: "60", start: new Date(target - 2 * MINUTE).toISOString(), end: new Date(target).toISOString() })}`;
      try { changes[`${days}d`] = spotChange(priceUsd, days, await get(history), history); }
      catch (e) { changes[`${days}d`] = unavailable(history, (e as Error).message); }
    }
    return { priceUsd, changes };
  } catch (e) { return unavailable(url, (e as Error).message); }
}

async function perpetual(currency: string) {
  const instrument = `${currency}-PERPETUAL`, url = `${DERIBIT}/ticker?instrument_name=${instrument}`;
  try { return derivativeView(await get(url), instrument, url); }
  catch (e) { return unavailable(url, (e as Error).message); }
}

async function futures(currency: string) {
  const source = `${DERIBIT}/get_instruments?currency=${currency}&kind=future&expired=false`;
  try {
    const selected = futureContracts(await get(source), currency, Date.now());
    const contracts = [];
    for (const c of selected) {
      const url = `${DERIBIT}/ticker?instrument_name=${encodeURIComponent(c.instrument)}`;
      try { contracts.push({ instrument: c.instrument, ...derivativeView(await get(url), c.instrument, url, c.expiry) }); }
      catch (e) { contracts.push({ instrument: c.instrument, ...unavailable(url, (e as Error).message) }); }
    }
    return { source, contracts, ...(selected.length ? {} : { note: "No active USD inverse dated futures reported" }) };
  } catch (e) { return unavailable(source, (e as Error).message); }
}

async function dvol() {
  const end = Date.now(), url = `${DERIBIT}/get_volatility_index_data?${new URLSearchParams({ currency: "BTC", start_timestamp: String(end - 3600_000), end_timestamp: String(end), resolution: "60" })}`;
  try { return dvolView((await get(url))?.data, end, url); }
  catch (e) { return unavailable(url, (e as Error).message); }
}

export async function cryptoMarket() {
  // Daily context has its own refresh job; always reread it, even when market prices are cached.
  const exchangeFlow = savedExchangeFlow(config().dataDir, Date.now());
  const holders = savedBtcHolders(config().dataDir, Date.now());
  const attachDaily = <T extends { assets: { symbol: string }[] }>(data: T) => ({ ...data,
    assets: data.assets.map(asset => asset.symbol === "BTC" ? { ...asset, exchangeFlow, holders } : asset) });
  const dir = join(config().dataDir, "cache", "crypto");
  if (!cachedDataOnly()) mkdirSync(dir, { recursive: true });
  const file = join(dir, "market.json");
  try {
    const c = JSON.parse(readFileSync(file, "utf8"));
    if (Array.isArray(c.data?.assets) && c.data.assets.length === 2 && c.at <= Date.now() && (cachedDataOnly() || Date.now() - c.at < 300_000)) return { ...attachDaily(c.data), cached: true };
  } catch { /* Missing or damaged cache: read the providers. */ }
  if (cachedDataOnly()) return { observedAt: null, assets: [], cached: true, unavailable: "No cached crypto coverage; page reads do not refresh providers." };
  const assets = await Promise.all(["BTC", "ETH"].map(async (symbol) => {
    const [spotData, perp, dated] = await Promise.all([spot(symbol), perpetual(symbol), futures(symbol)]);
    return { symbol, spot: spotData, perpetual: perp, futures: dated };
  }));
  const data = { observedAt: new Date().toISOString(), assets, btcDvolAnnualizedPct: await dvol(),
    note: "USD spot is Coinbase last trade. 1/7/30-day rolling changes use completed one-minute closes less than one minute before each lookback, not calendar-day returns. Deribit funding fractions are converted to percent; reported 8h funding is not a promised next payment. Futures basis is mark/index minus one; simple annualization uses remaining actual days and is not a yield forecast. BTC DVOL is the 30-day option-implied annualized volatility index, in percent. Five-minute cache; every metric retains its provider time and source. Failures are unavailable, never zero." };
  writeFileSync(file, JSON.stringify({ at: Date.now(), data }));
  return { ...attachDaily(data), cached: false };
}

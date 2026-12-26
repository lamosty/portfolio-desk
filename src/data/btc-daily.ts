import { politeFetch } from "./polite-http";
import { readFileSync } from "node:fs";
import type { BtcDailyClose } from "../calc/btc-bands";

export const BTC_DAILY_SOURCE = "https://community-api.coinmetrics.io/v4/timeseries/asset-metrics";
export const BTC_FIRST_CLOSE = "2010-07-18";
const plus = (d: string) => new Date(Date.parse(d + "T00:00:00Z") + 864e5).toISOString().slice(0, 10);

export function validateBtcDaily(rows: BtcDailyClose[], through: string): BtcDailyClose[] {
  if (!Array.isArray(rows)) throw new Error("Bitcoin daily closes: invalid saved series.");
  const retained = rows.filter(r => r.date <= through);
  let expected = BTC_FIRST_CLOSE;
  for (const r of retained) {
    if (r.date !== expected || !Number.isFinite(r.close) || r.close <= 0) throw new Error("Bitcoin daily closes: missing, duplicate or invalid daily observation.");
    expected = plus(expected);
  }
  if (retained.at(-1)?.date !== through) throw new Error("Bitcoin daily closes: the required UTC close is unavailable.");
  return retained;
}

export function savedBtcDaily(path: string, through: string): BtcDailyClose[] {
  const raw = JSON.parse(readFileSync(path, "utf8"));
  return validateBtcDaily(Array.isArray(raw) ? raw : raw.rows, through);
}

/** Coin Metrics PriceUSD 1d is the UTC end-of-day close dated by the API's
 * midnight timestamp, as in the frozen harness. Never shift it to Saturday. */
/** The leaders late run passes cacheMs 0: a cached answer without the newest day would be served again to its retry. */
export async function refreshBtcDaily(through: string, fetcher: typeof fetch = fetch, cacheMs = 3600_000): Promise<BtcDailyClose[]> {
  const url = new URL(BTC_DAILY_SOURCE);
  for (const [k, v] of Object.entries({ assets: "btc", metrics: "PriceUSD", start_time: BTC_FIRST_CLOSE, end_time: through, frequency: "1d", page_size: "10000" })) url.searchParams.set(k, v);
  let next: URL | null = url;
  const rows: BtcDailyClose[] = [];
  for (let pages = 0; next && pages < 10; pages++) {
    let response: Response;
    try { response = await politeFetch(next, { signal: AbortSignal.timeout(60_000), headers: { "Accept": "application/json" } }, { fetch: fetcher, cacheMs }); }
    catch { throw new Error("Bitcoin daily closes: free source request failed."); }
    if (!response.ok) throw new Error("Bitcoin daily closes: free source request failed.");
    const body = await response.json() as { data?: { time: string; PriceUSD?: string | null }[]; next_page_url?: string | null };
    if (!Array.isArray(body.data)) throw new Error("Bitcoin daily closes: free source returned invalid data.");
    for (const r of body.data) {
      if (!/^\d{4}-\d{2}-\d{2}T00:00:00(?:\.0{1,9})?Z$/.test(r.time)) throw new Error("Bitcoin daily closes: unexpected UTC timestamp.");
      // The API has pre-market-history rows with null prices; only the retained
      // daily-close interval is admissible, and gaps within it fail validation.
      if (r.PriceUSD !== null && r.PriceUSD !== undefined) rows.push({ date: r.time.slice(0, 10), close: Number(r.PriceUSD) });
    }
    next = body.next_page_url ? new URL(body.next_page_url, url) : null;
    if (next && (next.origin !== url.origin || next.pathname !== url.pathname)) throw new Error("Bitcoin daily closes: unexpected pagination destination.");
  }
  if (next) throw new Error("Bitcoin daily closes: free source pagination did not finish.");
  return validateBtcDaily(rows, through);
}

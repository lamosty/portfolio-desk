import { BtcSeriesError, DAY, HOUR, dayStart, failureText, finiteNumber, isoDay, mergeSeries, positiveNumber, publicJson, readSeries, round, trailingMean,
  type FetchOptions, type MergeResult, type SeriesFile, type SeriesRow, type SeriesSpec } from "./btc-series";
import { OKX_API, okxData, staleAfterDays } from "./btc-premium";

// Bitcoin futures leverage: perpetual funding and open interest by UTC day, and CME's weekly open interest.
// Terms read 2026-12-08, before any collection:
// - OKX API Agreement section 9.4 (https://www.okx.com/help/okx-api-agreement): public market data for personal,
//   non-commercial use at a reasonable rate; no redistribution.
// - Deribit public API: already read by the desk in crypto.ts under the same pacing.
// - CFTC Commitments of Traders (https://www.cftc.gov/WebPolicy/index.htm): United States government work, public
//   domain. Weekly: positions as of Tuesday, published Friday afternoon Eastern time.
// - Binance futures funding and open interest are not used: its data terms limit use to non-production research
//   (see btc-premium.ts). Bybit and Kraken terms do not address keyless market data.
export const DERIBIT_API = "https://www.deribit.com/api/v2/public";
export const CFTC_COT = "https://publicreporting.cftc.gov/resource/gpe5-46if.json";
export const OKX_SWAP_SPEC: SeriesSpec = { key: "okx-btc-usdt-swap", source: "OKX BTC-USDT perpetual: funding history and daily open interest",
  link: "https://www.okx.com/trade-swap/btc-usdt-swap" };
export const DERIBIT_SPEC: SeriesSpec = { key: "deribit-btc-perpetual", source: "Deribit BTC-PERPETUAL hourly funding history",
  link: "https://www.deribit.com/futures/BTC-PERPETUAL" };
export const CME_SPEC: SeriesSpec = { key: "cme-btc-weekly", source: "CFTC Commitments of Traders, futures only: CME Bitcoin (5 BTC) and Micro Bitcoin (0.1 BTC)",
  link: "https://publicreporting.cftc.gov/stories/s/r4w3-av2u" };
export const CME_CODES = { bitcoin: { code: "133741", btc: 5 }, micro: { code: "133742", btc: 0.1 } } as const;

export type Funding = { at: number; rate: number };

/** OKX funding settlements, newest first: fundingTime (ms) and fundingRate per settlement. */
export function parseOkxFunding(body: unknown): Funding[] {
  return okxData(body, "OKX funding").flatMap(row => {
    const r = row as { fundingTime?: unknown; fundingRate?: unknown; realizedRate?: unknown };
    const at = positiveNumber(r.fundingTime), rate = finiteNumber(r.fundingRate);
    return at === undefined || rate === undefined ? [] : [{ at, rate }];
  });
}

/** Deribit hourly funding records: timestamp (ms) and interest_8h, the 8-hour rate as a fraction. */
export function parseDeribitFunding(body: unknown): Funding[] {
  const result = (body as { result?: unknown })?.result;
  if (!Array.isArray(result)) throw new BtcSeriesError("Deribit funding: invalid reply.");
  return result.flatMap(row => {
    const r = row as { timestamp?: unknown; interest_8h?: unknown };
    const at = positiveNumber(r.timestamp), rate = finiteNumber(r.interest_8h);
    return at === undefined || rate === undefined ? [] : [{ at, rate }];
  });
}

/** OKX funding for each UTC day D, as % per 8 hours: the settlements in (D, D+1] summed, times 8/24. The
 *  settlement at the next midnight pays for D's last hours. A day counts only when the history reaches past
 *  both of its ends and contains BTC-USDT's 08:00, 16:00 and next 00:00 UTC settlements.
 *  Missing or off-schedule settlements leave the day absent rather than counting them as zero. */
export function okxFundingDays(events: Funding[], from: number, to: number): SeriesRow[] {
  if (!events.length) return [];
  const sorted = [...events].sort((a, b) => a.at - b.at), first = sorted[0]!.at, last = sorted.at(-1)!.at, rows: SeriesRow[] = [];
  for (let day = from; day + DAY <= to; day += DAY) {
    if (first > day || last < day + DAY) continue;
    const inside = sorted.filter(e => e.at > day && e.at <= day + DAY);
    const settlements = new Map(inside.map(e => [e.at, e.rate]));
    if (settlements.size !== 3 || ![8, 16, 24].every(hour => settlements.has(day + hour * HOUR))
      || inside.some(e => settlements.get(e.at) !== e.rate)) continue;
    rows.push({ date: isoDay(day), fundingPct8h: round([...settlements.values()].reduce((a, rate) => a + rate, 0) * 8 / 24 * 100, 5), fundingEvents: settlements.size });
  }
  return rows;
}

/** Deribit funding for each UTC day D: the mean 8-hour rate over the hourly records in (D, D+1], at least 20 of them. */
export function deribitFundingDays(records: Funding[], from: number, to: number): SeriesRow[] {
  const rows: SeriesRow[] = [];
  for (let day = from; day + DAY <= to; day += DAY) {
    const inside = new Map(records.filter(e => e.at > day && e.at <= day + DAY).map(e => [e.at, e.rate]));
    if (inside.size < 20) continue;
    rows.push({ date: isoDay(day), fundingPct8h: round([...inside.values()].reduce((a, b) => a + b, 0) / inside.size * 100, 5), hours: inside.size });
  }
  return rows;
}

/** OKX daily open interest rows: [ts ms, contracts, coins, dollars]. Stored on the UTC date of the snapshot time,
 *  which OKX sets at 16:00 UTC (midnight Hong Kong); `oiAt` keeps the exact time. */
export function parseOkxOpenInterest(body: unknown, now: number): SeriesRow[] {
  const byDate = new Map<string, SeriesRow>();
  for (const row of okxData(body, "OKX open interest")) {
    if (!Array.isArray(row)) continue;
    const at = positiveNumber(row[0]), coins = positiveNumber(row[2]), dollars = positiveNumber(row[3]);
    if (at === undefined || coins === undefined || dollars === undefined || at > now) continue;
    const date = isoDay(at), before = byDate.get(date);
    if (!before || (before.oiAt as string) < new Date(at).toISOString()) byDate.set(date, { date, oiBtc: round(coins, 2), oiUsd: Math.round(dollars), oiAt: new Date(at).toISOString() });
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

/** CFTC rows for the two CME bitcoin contracts; a report day is stored only when both contracts are in it. */
export function cmeWeeks(body: unknown): SeriesRow[] {
  if (!Array.isArray(body)) throw new BtcSeriesError("CFTC report: invalid reply.");
  const weeks = new Map<string, { bitcoin?: number; micro?: number }>();
  for (const row of body) {
    const r = row as { report_date_as_yyyy_mm_dd?: unknown; cftc_contract_market_code?: unknown; open_interest_all?: unknown };
    const date = typeof r.report_date_as_yyyy_mm_dd === "string" ? r.report_date_as_yyyy_mm_dd.slice(0, 10) : "";
    const contracts = finiteNumber(r.open_interest_all);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || contracts === undefined || contracts < 0) continue;
    const week = weeks.get(date) ?? {};
    if (r.cftc_contract_market_code === CME_CODES.bitcoin.code) week.bitcoin = contracts;
    else if (r.cftc_contract_market_code === CME_CODES.micro.code) week.micro = contracts;
    else continue;
    weeks.set(date, week);
  }
  return [...weeks].flatMap(([date, w]) => w.bitcoin === undefined || w.micro === undefined ? []
    : [{ date, contracts: w.bitcoin, microContracts: w.micro, oiBtc: round(w.bitcoin * CME_CODES.bitcoin.btc + w.micro * CME_CODES.micro.btc, 1) }])
    .sort((a, b) => a.date.localeCompare(b.date));
}

async function okxFunding(from: number, to: number, options: FetchOptions): Promise<Funding[]> {
  // Newest first, 100 settlements (about a month) a page; OKX keeps about three months, so a long backfill stops early.
  const out: Funding[] = [], pages = Math.ceil((to - from) / (100 * 4 * HOUR)) + 3;
  let cursor = to + DAY;
  for (let page = 0; page < pages && cursor > from; page++) {
    const url = `${OKX_API}/public/funding-rate-history?${new URLSearchParams({ instId: "BTC-USDT-SWAP", limit: "100", after: String(cursor) })}`;
    const rows = parseOkxFunding(await publicJson(url, "OKX funding", options));
    if (!rows.length) break;
    out.push(...rows);
    const oldest = Math.min(...rows.map(r => r.at));
    if (oldest >= cursor) break;
    cursor = oldest;
  }
  return out;
}

async function okxOpenInterest(from: number, now: number, options: FetchOptions): Promise<SeriesRow[]> {
  const out: SeriesRow[] = [];
  for (let start = from - DAY; start < now; start += 60 * DAY) {
    const end = Math.min(start + 60 * DAY, now);
    const url = `${OKX_API}/rubik/stat/contracts/open-interest-history?${new URLSearchParams({ instId: "BTC-USDT-SWAP", period: "1D", begin: String(start), end: String(end), limit: "100" })}`;
    out.push(...parseOkxOpenInterest(await publicJson(url, "OKX open interest", options), now));
  }
  const byDate = new Map(out.map(r => [r.date, r]));
  return [...byDate.values()].filter(r => r.date >= isoDay(from)).sort((a, b) => a.date.localeCompare(b.date));
}

async function deribitFunding(from: number, to: number, options: FetchOptions): Promise<Funding[]> {
  // Hourly records; 30 days a request keeps each reply under Deribit's 744-record page.
  const out: Funding[] = [];
  for (let start = from; start < to; start += 30 * DAY) {
    const end = Math.min(start + 30 * DAY, to) + HOUR;
    const url = `${DERIBIT_API}/get_funding_rate_history?${new URLSearchParams({ instrument_name: "BTC-PERPETUAL", start_timestamp: String(start), end_timestamp: String(end) })}`;
    out.push(...parseDeribitFunding(await publicJson(url, "Deribit funding", options)));
  }
  return out;
}

async function cmeReports(from: number, options: FetchOptions): Promise<SeriesRow[]> {
  const where = `cftc_contract_market_code in('${CME_CODES.bitcoin.code}','${CME_CODES.micro.code}') AND report_date_as_yyyy_mm_dd>='${isoDay(from)}T00:00:00'`;
  const url = `${CFTC_COT}?${new URLSearchParams({ $select: "report_date_as_yyyy_mm_dd,cftc_contract_market_code,open_interest_all", $where: where, $order: "report_date_as_yyyy_mm_dd", $limit: "1000" })}`;
  return cmeWeeks(await publicJson(url, "CFTC report", options));
}

export type LeverageResult = Record<"okx" | "deribit" | "cme", (MergeResult & { stored: number }) | { error: string }>;
const failure = (error: unknown) => ({ error: failureText(error) });

/** Reads funding, open interest and CME weeks from `from` (default: the last seven days, five weeks for CME)
 *  and stores what arrived. One source failing does not stop the others; each reports its own outcome. */
export async function collectLeverage(o: { root: string; now: number; from?: string } & FetchOptions): Promise<LeverageResult> {
  const to = dayStart(isoDay(o.now)), from = o.from ? dayStart(o.from) : to - 7 * DAY, cmeFrom = o.from ? from : to - 35 * DAY;
  if (!(from < to)) throw new BtcSeriesError("Bitcoin leverage: the start day must be before today.");
  const store = (spec: SeriesSpec, rows: SeriesRow[]) => ({ ...mergeSeries(o.root, spec, rows, o.now), stored: rows.length });
  // Different hosts run beside each other; OKX's two reads share one host and run in turn.
  const [okx, deribit, cme] = await Promise.allSettled([
    (async () => {
      const funding = okxFundingDays(await okxFunding(from, to, o), from, to), interest = await okxOpenInterest(from, o.now, o);
      const rows = new Map<string, SeriesRow>();
      for (const row of [...funding, ...interest]) rows.set(row.date, { ...rows.get(row.date), ...row });
      return store(OKX_SWAP_SPEC, [...rows.values()]);
    })(),
    (async () => store(DERIBIT_SPEC, deribitFundingDays(await deribitFunding(from, to, o), from, to)))(),
    (async () => store(CME_SPEC, await cmeReports(cmeFrom, o)))(),
  ]);
  const settle = <T,>(r: PromiseSettledResult<T>) => r.status === "fulfilled" ? r.value : failure(r.reason);
  return { okx: settle(okx), deribit: settle(deribit), cme: settle(cme) };
}

function latestWith(file: SeriesFile | null, field: string) {
  return file ? [...file.rows].reverse().find(r => typeof r[field] === "number") : undefined;
}
const pct = (v: number) => `${v > 0 ? "+" : ""}${v.toFixed(4)}%`;
const stale = (date: string, now: number, days: number) => dayStart(isoDay(now)) - dayStart(date) > days * DAY ? ", stale" : "";
function safeRead(root: string, key: string): SeriesFile | null | "unreadable" {
  try { return readSeries(root, key); } catch { return "unreadable"; }
}

/** One plain line on perpetual funding and open interest, from the stored series only. */
export function perpetualLine(root: string, now: number): string {
  const okx = safeRead(root, OKX_SWAP_SPEC.key), deribit = safeRead(root, DERIBIT_SPEC.key);
  if (okx === "unreadable" || deribit === "unreadable") return "Bitcoin perpetual funding: a stored series cannot be read.";
  const parts: string[] = [];
  for (const [name, file] of [["OKX", okx], ["Deribit", deribit]] as const) {
    const row = latestWith(file, "fundingPct8h");
    if (!row) continue;
    const avg = trailingMean(file!.rows, "fundingPct8h", row.date, 10);
    parts.push(`${name} ${pct(row.fundingPct8h as number)} per 8 hours on ${row.date}${stale(row.date, now, staleAfterDays)}, ten-day average ${avg ? pct(avg.mean) : "n/a"}`);
  }
  const oi = latestWith(okx, "oiBtc");
  if (oi) {
    const avg = trailingMean(okx!.rows, "oiBtc", oi.date, 10);
    parts.push(`OKX open interest ${Math.round(oi.oiBtc as number).toLocaleString("en-US")} BTC ($${((oi.oiUsd as number) / 1e9).toFixed(2)} billion) on ${oi.date}${stale(oi.date, now, staleAfterDays)}, ten-day average ${avg ? Math.round(avg.mean).toLocaleString("en-US") : "n/a"} BTC`);
  }
  return parts.length ? `Bitcoin perpetuals: ${parts.join("; ")}. Positive funding means longs pay shorts.` : "Bitcoin perpetual funding: not collected yet.";
}

/** One plain line on CME open interest from the weekly CFTC report, in coins and in dollars at that day's Coinbase close. */
export function cmeLine(root: string, now: number, closeOn: (date: string) => number | undefined): string {
  const file = safeRead(root, CME_SPEC.key);
  if (file === "unreadable") return "CME bitcoin open interest: the stored series cannot be read.";
  const row = latestWith(file, "oiBtc");
  if (!row) return "CME bitcoin open interest: not collected yet.";
  const btc = row.oiBtc as number, close = closeOn(row.date);
  const previous = [...file!.rows].reverse().find(r => r.date < row.date && typeof r.oiBtc === "number");
  const interval = previous && dayStart(row.date) - dayStart(previous.date) === 7 * DAY ? "on the week" : `since ${previous?.date}`;
  const change = previous ? `, ${btc >= (previous.oiBtc as number) ? "up" : "down"} ${Math.abs((btc / (previous.oiBtc as number) - 1) * 100).toFixed(1)}% ${interval}` : "";
  const dollars = close ? ` ($${(btc * close / 1e9).toFixed(2)} billion)` : "";
  return `CME bitcoin futures open interest, weekly report for ${row.date}${stale(row.date, now, 10)}: ${Math.round(btc).toLocaleString("en-US")} BTC${dollars}${change}.`;
}

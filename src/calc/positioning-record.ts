import type { OptionRow } from "../data/marketdata";
import { sessionClock, usRegularCloseMinute } from "../data/volume";
import { shiftDate } from "./wild-list";
import { sessionInstant } from "../price-watch-model";

export const PLAIN_US_SYMBOL = /^[A-Z]{1,5}$/;
export type PositioningPass = "close" | "evening" | "preopen" | "backfill";

export type ExpiryTotals = { expiry: string; callVolume: number; putVolume: number; callOpenInterest: number; putOpenInterest: number };
/** The two mid prices at the strike nearest the share price, added, as a percentage of the share price. */
export type PricedMove = { expiry: string; kind: "weekly" | "monthly"; strike: number; movePct: number };
export type PutCallContract = { strike: number; delta: number; iv: number; mid: number };
/** On the end-of-week expiry nearest 30 calendar days out: the put with delta nearest -0.25 against the call nearest 0.25. */
export type PutCallPrice = { expiry: string; put: PutCallContract; call: PutCallContract; ivDifference: number; midRatio: number };
/** A contract's whole-day volume, not single trades. Premium is volume times mid times the multiplier. */
export type BusiestContract = { expiry: string; side: "call" | "put"; strike: number; volume: number; openInterest?: number; premium: number };
export type OptionsMeasures = { price: number; callVolume: number; putVolume: number; callOpenInterest: number; putOpenInterest: number;
  expiries: ExpiryTotals[]; pricedMoves: PricedMove[]; putCall?: PutCallPrice; busiest: BusiestContract[] };
export type OptionsRow = { session: string; pass: "close" | "evening" | "backfill"; fetchedAt: string; source: "live" | "history"; newestQuoteAt?: string }
  & ({ empty: true } | ({ empty?: undefined } & OptionsMeasures));

/** Start minute in New York time; volume in shares. */
export type ExtendedBar = { minute: number; open: number; close: number; volume: number };
export type ExtendedRow = { session: string; pass: "evening" | "preopen" | "backfill"; fetchedAt: string; pre: ExtendedBar[]; post: ExtendedBar[];
  regularOpen?: number; regularClose?: number; eveningComplete: boolean };

/** The backfill's 88-day candle request answered with no bar for any missing session: that name is not asked again
 * for `EXTENDED_EMPTY_RETRY_DAYS` calendar days. Kept in the extended file but never read as a session row. */
export type ExtendedEmptyMarker = { session: string; pass: "backfill"; fetchedAt: string; empty: true };
export const EXTENDED_EMPTY_RETRY_DAYS = 7;

export type FundRow = { fund: string; underlying: string; leverage: number };
export type HoldingLinks = { peers: string[]; peerSource: "config" | "correlation"; funds: string[] };
/** `names` is the walk order. A set file from before the narrowing has `groups` instead; `readPositioningSet` reads its
 * group A, and the next run rewrites the file. */
export type PositioningSet = { builtAt: string; names: string[]; holdings: Record<string, HoldingLinks>; skippedHoldings: number };

const OPEN_MINUTE = 570, EXTENDED_END_MINUTE = 1200;
const round = (x: number, places: number) => Math.round(x * 10 ** places) / 10 ** places;
const weekday = (day: string) => new Date(`${day}T12:00:00Z`).getUTCDay();

/** The chain counts for the session only when its newest quote is at or after that session's regular close. */
export function freshChain(newestQuoteAt: string | undefined, session: string): boolean {
  const close = usRegularCloseMinute(session);
  return close !== undefined && !!newestQuoteAt && Date.parse(newestQuoteAt) >= sessionInstant(session, close);
}

/** The last trading day of its Monday-to-Friday week. */
export function endOfWeekExpiry(day: string): boolean {
  const wd = weekday(day);
  if (wd < 1 || wd > 5 || usRegularCloseMinute(day) === undefined) return false;
  for (let d = shiftDate(day, 1), w = wd + 1; w <= 5; d = shiftDate(d, 1), w++) if (usRegularCloseMinute(d) !== undefined) return false;
  return true;
}
/** In the week of the month's third Friday. */
export function monthlyWeek(day: string): boolean {
  const first = `${day.slice(0, 8)}01`, thirdFriday = shiftDate(first, (5 - weekday(first) + 7) % 7 + 14);
  return day >= shiftDate(thirdFriday, -4) && day <= thirdFriday;
}

const quoted = (r: OptionRow) => typeof r.bid === "number" && typeof r.ask === "number" && r.bid > 0 && r.ask >= r.bid;
const mid = (r: OptionRow) => (r.bid! + r.ask!) / 2;

export const calendarDays = (from: string, to: string) => (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 864e5;
const PUT_CALL_DAYS = 30;

/** The measures stored for one session, from a parsed chain; the raw chain is not kept. */
export function optionsMeasures(rows: OptionRow[], session: string): OptionsMeasures & { newestQuoteAt?: string } {
  const newest = rows.filter(r => r.updated).sort((a, b) => b.updated!.localeCompare(a.updated!))[0];
  const price = (newest ?? rows.find(r => r.underlyingPrice > 0))?.underlyingPrice ?? NaN;
  const byExpiry = new Map<string, ExpiryTotals>();
  for (const r of rows) {
    const t = byExpiry.get(r.expiration) ?? { expiry: r.expiration, callVolume: 0, putVolume: 0, callOpenInterest: 0, putOpenInterest: 0 };
    if (r.side === "call") { t.callVolume += r.volume ?? 0; t.callOpenInterest += r.openInterest ?? 0; }
    else { t.putVolume += r.volume ?? 0; t.putOpenInterest += r.openInterest ?? 0; }
    byExpiry.set(r.expiration, t);
  }
  const expiries = [...byExpiry.values()].sort((a, b) => a.expiry.localeCompare(b.expiry));
  const sum = (k: Exclude<keyof ExpiryTotals, "expiry">) => expiries.reduce((n, e) => n + e[k], 0);

  const ends = expiries.map(e => e.expiry).filter(e => e > session && endOfWeekExpiry(e));
  const weekly = ends.some(e => !monthlyWeek(e)) ? ends.slice(0, 2) : [];
  const monthly = ends.find(e => monthlyWeek(e) && (!weekly.length || e > weekly.at(-1)!));
  const pricedMoves: PricedMove[] = [];
  for (const [expiry, kind] of [...weekly.map(e => [e, "weekly"] as const), ...(monthly ? [[monthly, "monthly"] as const] : [])]) {
    const pairs = new Map<number, { call?: OptionRow; put?: OptionRow }>();
    for (const r of rows) if (r.expiration === expiry && quoted(r)) pairs.set(r.strike, { ...pairs.get(r.strike), [r.side]: r });
    const best = [...pairs.entries()].filter(([, p]) => p.call && p.put)
      .sort(([a], [b]) => Math.abs(a - price) - Math.abs(b - price) || a - b)[0];
    if (best && price > 0) pricedMoves.push({ expiry, kind, strike: best[0], movePct: round((mid(best[1].call!) + mid(best[1].put!)) / price * 100, 2) });
  }

  // The price ratio changes with the time left, so it is always taken about a month out; on a tie the later expiry.
  const distance = (e: string) => Math.abs(calendarDays(session, e) - PUT_CALL_DAYS);
  const putCallExpiry = ends.reduce<string | undefined>((best, e) => best === undefined || distance(e) <= distance(best) ? e : best, undefined);
  let putCall: PutCallPrice | undefined;
  if (putCallExpiry) {
    const nearest = (side: "call" | "put", target: number) => rows
      .filter(r => r.expiration === putCallExpiry && r.side === side && quoted(r) && typeof r.delta === "number" && typeof r.iv === "number")
      .sort((a, b) => Math.abs(a.delta! - target) - Math.abs(b.delta! - target) || a.strike - b.strike)[0];
    const put = nearest("put", -0.25), call = nearest("call", 0.25);
    const contract = (r: OptionRow): PutCallContract => ({ strike: r.strike, delta: r.delta!, iv: r.iv!, mid: round(mid(r), 4) });
    if (put && call) putCall = { expiry: putCallExpiry, put: contract(put), call: contract(call),
      ivDifference: round(put.iv! - call.iv!, 4), midRatio: round(mid(put) / mid(call), 3) };
  }

  const busiest = rows.filter(r => (r.volume ?? 0) > 0 && typeof r.bid === "number" && typeof r.ask === "number" && r.ask > 0)
    .map(r => ({ expiry: r.expiration, side: r.side, strike: r.strike, volume: r.volume!, ...(r.openInterest !== undefined ? { openInterest: r.openInterest } : {}),
      premium: Math.round(r.volume! * mid(r) * r.multiplier) }))
    .sort((a, b) => b.premium - a.premium || a.expiry.localeCompare(b.expiry) || a.strike - b.strike).slice(0, 5);

  return { ...(newest ? { newestQuoteAt: newest.updated } : {}), price, callVolume: sum("callVolume"), putVolume: sum("putVolume"),
    callOpenInterest: sum("callOpenInterest"), putOpenInterest: sum("putOpenInterest"), expiries, pricedMoves, ...(putCall ? { putCall } : {}), busiest };
}

/** 30-minute candles with extended hours for one session. Bars not yet finished at the fetch time are left out. */
export function extendedRow(c: { t?: number[]; o?: number[]; c?: number[]; v?: number[] }, session: string, pass: ExtendedRow["pass"], fetchedAt: string): ExtendedRow {
  const close = usRegularCloseMinute(session) ?? 960, fetched = Date.parse(fetchedAt);
  const pre: ExtendedBar[] = [], post: ExtendedBar[] = [], regular: ExtendedBar[] = [];
  (c.t ?? []).forEach((t, i) => {
    const at = t * 1000, open = c.o?.[i], last = c.c?.[i], volume = c.v?.[i];
    if (!Number.isFinite(at) || at + 30 * 60_000 > fetched) return;
    if (typeof open !== "number" || typeof last !== "number" || typeof volume !== "number" || !(open > 0) || !(last > 0) || !(volume >= 0)) return;
    const clock = sessionClock(new Date(at).toISOString());
    if (clock.date !== session) return;
    const bar = { minute: clock.minute, open, close: last, volume };
    (clock.minute < OPEN_MINUTE ? pre : clock.minute >= close ? post : regular).push(bar);
  });
  const byMinute = (a: ExtendedBar, b: ExtendedBar) => a.minute - b.minute;
  pre.sort(byMinute); post.sort(byMinute); regular.sort(byMinute);
  return { session, pass, fetchedAt, pre, post, ...(regular.length ? { regularOpen: regular[0]!.open, regularClose: regular.at(-1)!.close } : {}),
    eveningComplete: fetched >= sessionInstant(session, EXTENDED_END_MINUTE) };
}

export function correlation(xs: number[], ys: number[]) {
  const n = xs.length, mx = xs.reduce((a, b) => a + b, 0) / n, my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) { const dx = xs[i]! - mx, dy = ys[i]! - my; sxy += dx * dy; sxx += dx * dx; syy += dy * dy; }
  return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : NaN;
}

/** The six names whose daily returns over the holding's last 120 stored sessions correlate best with it,
 * each with at least 100 sessions in common. `returnsOf` gives date-ordered daily returns. */
export function pickPeers(holding: string, pool: string[], returnsOf: (symbol: string) => Map<string, number>): string[] {
  const own = [...returnsOf(holding)].slice(-120);
  return pool.filter(s => s !== holding).flatMap(symbol => {
    const theirs = returnsOf(symbol), common = own.filter(([date]) => theirs.has(date));
    if (common.length < 100) return [];
    const r = correlation(common.map(([, x]) => x), common.map(([date]) => theirs.get(date)!));
    return Number.isFinite(r) ? [{ symbol, r }] : [];
  }).sort((a, b) => b.r - a.r || a.symbol.localeCompare(b.symbol)).slice(0, 6).map(p => p.symbol);
}

/** Holdings, their peers and the leveraged funds on either, and nothing else: the watchlist and the themes' other
 * members and group funds are left out. Themes still give the pool a holding's peers are picked from.
 * Order, which is the priority when a guard stops a run: every holding, then for each holding its own funds, its peers
 * and the funds on those peers; a name already taken keeps its earlier place. */
export function buildPositioningSet(input: { builtAt: string; holdings: string[]; skippedHoldings: number;
  themes: Record<string, string[]>; funds: FundRow[]; peers: Record<string, string[]>;
  returnsOf: (symbol: string) => Map<string, number> }): PositioningSet {
  const plain = (xs: string[]) => [...new Set(xs.map(s => s.toUpperCase()).filter(s => PLAIN_US_SYMBOL.test(s)))];
  const themes = Object.entries(input.themes).map(([key, members]) => ({ key, members: plain(members) }));
  const holdings = plain(input.holdings).sort(), links: Record<string, HoldingLinks> = {};
  const everyMember = plain(themes.flatMap(t => t.members));
  const fundsOn = (underlying: string) => plain(input.funds.filter(f => f.underlying.toUpperCase() === underlying).map(f => f.fund));
  for (const holding of holdings) {
    const own = themes.filter(t => t.members.includes(holding));
    const configured = input.peers[holding];
    let peers: string[];
    if (configured) peers = plain(configured).filter(s => s !== holding);
    else {
      const small = plain(own.filter(t => t.members.length <= 150).flatMap(t => t.members)).filter(s => s !== holding);
      peers = pickPeers(holding, small.length ? small : everyMember, input.returnsOf);
    }
    links[holding] = { peers, peerSource: configured ? "config" : "correlation", funds: fundsOn(holding) };
  }
  // The funds on a peer are collected so their bars and record exist, but a holding's block names only its own funds.
  const names = [...new Set([...holdings, ...holdings.flatMap(h => [...links[h]!.funds, ...links[h]!.peers, ...links[h]!.peers.flatMap(fundsOn)])])];
  return { builtAt: input.builtAt, names, holdings: links, skippedHoldings: input.skippedHoldings };
}

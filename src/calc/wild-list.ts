import { horizonIV } from "./bet-card";
import { probAbove } from "./options";
import { quantile, reportHistoryValue, type reportMoves } from "./report-moves";
import { sessionInstant } from "../price-watch-model";
import { sessionClock, usRegularCloseMinute } from "../data/volume";
import type { OptionRow } from "../data/marketdata";
import { wildEntrySession } from "../wild";

export const ticketColumns = ["side", "targetOtmPct", "strike", "actualOtmPct", "bid", "ask", "beyondStrikePct", "medianPayoffMultiple", "p75PayoffMultiple", "historyValue", "historyValueToAsk", "historyN", "priceBasis", "costPerContractUsd", "maxContractsWithinCap", "overCap"];
type WildLogTemplate = {
  bucket: "wild";
  expiry: string; contracts: number; horizonDays: number;
};
type DatedAsk = { quotedAt: string; basis: string };
type TicketValue = string | number | boolean | null | DatedAsk;
const rounded = (x: number | null | undefined) => x == null || !Number.isFinite(x) ? null : Math.round(x * 10000) / 10000;
const positive = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x > 0;
const usable = (r: OptionRow) => !(r.bid !== undefined && (!Number.isFinite(r.bid) || r.bid < 0)) && !(r.ask !== undefined && (!positive(r.ask) || r.bid !== undefined && r.bid > r.ask));
export function wildExpiry(reportDate: string, expirations: string[]) {
  // Same ten-session expiry ceiling as the backtest. Unknown calendars do not
  // silently turn calendar days into sessions.
  if (reportDate < "2026-01-01" || reportDate > "2028-12-01") return undefined;
  const eligible: string[] = []; let day = reportDate;
  for (let n = 0; n < 10;) {
    day = shiftDate(day, 1); if (usRegularCloseMinute(day) !== undefined) { eligible.push(day); n++; }
  }
  return [...new Set(expirations)].sort().find(d => eligible.includes(d));
}
export function shiftDate(day: string, n: number) { return new Date(Date.parse(`${day}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10); }
export function nextWildWeek(today: string) {
  const weekday = new Date(`${today}T12:00:00Z`).getUTCDay(), from = shiftDate(today, (8 - weekday) % 7 || 7);
  return { from, to: shiftDate(from, 4) };
}

export function wildCandidate(rows: OptionRow[], reportDate: string, history: ReturnType<typeof reportMoves>, at: string, rate: number, closes: { date: string; close: number }[] = [], maxTicketUsd = 0) {
  const expiration = wildExpiry(reportDate, rows.map(r => r.expiration));
  if (!expiration) throw new Error("No standard expiry after the report within ten US sessions.");
  const chain = rows.filter(r => r.expiration === expiration && r.multiplier === 100 && positive(r.strike));
  const spots = chain.map(r => r.underlyingPrice).filter(positive), spot = quantile(spots, .5);
  if (!spot || spots.some(s => Math.abs(s / spot - 1) > .01)) throw new Error("Missing or inconsistent chain spot units; no historical strike conversion inferred.");
  const latest = chain.map(r => r.updated).filter((s): s is string => !!s && Number.isFinite(Date.parse(s))).sort().at(-1);
  if (latest) {
    const clock = sessionClock(latest), end = usRegularCloseMinute(clock.date), close = closes.find(b => b.date === clock.date)?.close;
    // Compare only closing observations with the same stored session. Corporate
    // action mismatches are never repaired with an inferred conversion factor.
    if (end !== undefined && clock.minute >= end - 1 && positive(close) && Math.abs(spot / close - 1) > .02)
      throw new Error("Missing or inconsistent chain/close basis: closing spot differs by more than 2%; prices withheld.");
  }
  const closeMinute = usRegularCloseMinute(expiration);
  if (closeMinute === undefined) throw new Error("Expiry session is outside the supported US calendar.");
  const years = (sessionInstant(expiration, closeMinute) - Date.parse(at)) / (365.25 * 864e5);
  if (years <= 0) throw new Error("Expiry is already past.");
  // Start the holding period at the first session that could fill this list, not
  // Friday night. The published calendar also handles holidays and early closes.
  const entryDay = wildEntrySession(at);
  const horizonDays = entryDay === undefined ? null : Math.round((Date.parse(expiration) - Date.parse(entryDay)) / 864e5);
  const forLogIdea: WildLogTemplate | null = horizonDays !== null && horizonDays > 0 ? {
    bucket: "wild", expiry: expiration, horizonDays, contracts: 1,
  } : null;
  const moves = history.reactions.map(r => r.move), warnings = new Set<string>(), tickets: TicketValue[][] = [];
  const quoteTimes: string[] = [];
  for (const side of ["call", "put"] as const) {
    const available = chain.filter(r => r.side === side && (side === "call" ? r.strike > spot : r.strike < spot));
    const directional = side === "call" ? history.up : history.down;
    for (const distance of [.10, .15, .20, .25]) {
      const target = spot * (1 + (side === "call" ? distance : -distance));
      const row = [...available].sort((a, b) => Math.abs(a.strike - target) - Math.abs(b.strike - target) || a.strike - b.strike)[0];
      if (!row) { warnings.add(`No ${side} out-of-the-money strikes.`); continue; }
      // Old archive units must never be mixed with today's split-adjusted bars.
      // This list uses only recent chain observations; it never reuses archives.
      const age = row.updated ? Date.parse(at) - Date.parse(row.updated) : Infinity;
      const fresh = age >= -60_000 && age <= 4 * 864e5; // Friday close remains visible on Monday, explicitly dated.
      const good = usable(row) && fresh;
      if (!good) warnings.add("Some quotes are missing, crossed, invalid or older than four days; their price comparisons are withheld.");
      const ask = good && positive(row.ask) ? row.ask : null;
      const price = ask, listedAsk = rounded(ask);
      const basis: DatedAsk | null = listedAsk && row.updated ? { quotedAt: row.updated, basis: "dated ask; not live" } : null;
      const costPerContractUsd = listedAsk ? Math.round(listedAsk * 100 * 1e6) / 1e6 : null;
      const maxContractsWithinCap = costPerContractUsd ? Math.floor(maxTicketUsd / costPerContractUsd) : 0;
      if (row.updated) quoteTimes.push(row.updated);
      let odds: number | null = null;
      try {
        const iv = horizonIV([{ expiration, years, rows: chain }], years, row.strike, spot).iv;
        const above = probAbove(spot, row.strike, years, rate, iv);
        odds = 100 * (side === "call" ? above : 1 - above);
      } catch { warnings.add("Some market odds lack usable volatility."); }
      const payoff = (movePct: number | null) => movePct === null ? null : Math.max(0, side === "call" ? spot * (1 + movePct / 100) - row.strike : row.strike - spot * (1 - movePct / 100));
      const median = payoff(directional.medianPct), p75 = payoff(directional.p75Pct);
      const value = reportHistoryValue(moves, spot, row.strike, side);
      tickets.push([side, distance * 100, row.strike, rounded(100 * Math.abs(row.strike / spot - 1)), rounded(good ? row.bid : null), rounded(ask), rounded(odds),
        rounded(price && median !== null ? median / price : null), rounded(price && p75 !== null ? p75 / price : null), rounded(value), rounded(value !== null && ask ? value / ask : null), moves.length, basis,
        costPerContractUsd, maxContractsWithinCap, costPerContractUsd !== null && costPerContractUsd > maxTicketUsd]);
    }
  }
  const atm = (side: "call" | "put") => [...chain].filter(r => r.side === side && usable(r) && positive(r.ask) && r.bid !== undefined && r.updated && Date.parse(at) - Date.parse(r.updated) >= -60_000 && Date.parse(at) - Date.parse(r.updated) <= 4 * 864e5).sort((a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot) || a.strike - b.strike)[0];
  const call = atm("call"), put = atm("put");
  const straddle = call && put && call.strike === put.strike ? ((call.bid! + call.ask!) + (put.bid! + put.ask!)) / 2 : null;
  return { expiration, spot: rounded(spot), quoteOldest: quoteTimes.sort()[0] ?? null, quoteNewest: quoteTimes.at(-1) ?? null,
    impliedMovePct: rounded(straddle === null ? null : 100 * straddle / spot), impliedMoveBasis: "ATM call+put bid/ask mid; indicative, not an executable price",
    history: { asOf: history.asOf, n: history.n, meanAbsPct: rounded(history.meanAbsPct), medianAbsPct: rounded(history.medianAbsPct), p75AbsPct: rounded(history.p75AbsPct),
      up: history.up, down: history.down, ambiguous: history.ambiguous, unavailable: history.unavailable },
    forLogIdea, ...(!forLogIdea ? { loggingUnavailableReason: "No supported entry session before expiry." } : {}),
    tickets, warnings: [...warnings, ...(history.n < 8 ? ["Fewer than eight earlier reactions: history value unavailable."] : [])] };
}

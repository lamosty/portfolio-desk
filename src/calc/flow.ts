import type { OptionRow } from "../data/marketdata";
import { sessionClock, usRegularCloseMinute } from "../data/volume";
import { shiftDate } from "./wild-list";
import { quantile } from "./report-moves";
import { sessionInstant } from "../price-watch-model";

export const FLOW_RULE_VERSION = 1;
export type FlowFlag = { date: string; symbol: string; side: "call" | "put"; optionSymbol: string; strike: number; expiry: string;
  volume: number; openInterest: number; bid: number; ask: number; mid: number; spot: number; chainTime: string;
  daysToExpiry: number; sessionsToExpiry: number; zeroOpenInterest: boolean; resultsInsideExpiry: boolean | null; ruleVersion: 1 };
export type FlowControl = { side: "call" | "put"; expiry: string; daysToExpiry: number; sessionsToExpiry: number; resultsInsideExpiry: boolean | null };
export type FlowReport = { date: string; status: string; timing?: string; source?: string; recordedAt?: string; releaseAt?: string };
export type FlowSweep = { type: "sweep"; runId: string; at: string; date: string; symbol: string; ruleVersion: 1;
  chainFetchedAt: string; snapshotAt: string; chainOldest: string | null; chainNewest: string | null; reports: FlowReport[]; calendarComplete: boolean;
  contracts: number; evaluable: number; incomplete: number; flags: FlowFlag[]; control: boolean; controlContracts: FlowControl[] };
export type FlowLogRow = FlowSweep | { type: "run"; runId: string; at: string; date: string; ruleVersion: 1; creditCap: number; names: string[]; calendarCoverage: unknown }
  | { type: "skip"; runId: string; at: string; date: string; symbol: string; reason: string; ruleVersion: 1 }
  | { type: "end"; runId: string; at: string; date: string; creditsSpent: number; swept: number; flagged: number; controls: number; skipped: number; ruleVersion: 1 }
  | { type: "error"; runId: string; at: string; date: string; reason: string; failed: number; attempted: number; ruleVersion: 1 };

export function nextFlowSessions(date: string, n: number): string[] {
  if (date < "2026-01-01" || date > "2028-12-01") throw new Error("Flow session calendar supports 2026 through November 2028.");
  const dates: string[] = []; let day = date;
  while (dates.length < n) {
    day = shiftDate(day, 1);
    if (day > "2028-12-31") throw new Error("Flow session calendar exhausted.");
    if (usRegularCloseMinute(day) !== undefined) dates.push(day);
  }
  return dates;
}

/** Live calendars are scheduled evidence, not retrospective SEC labels. Unknown
 * boundary clocks or missing/stale coverage must not become a no-results label.
 * The interval is strictly after the observation through expiry-session close. */
export function flowResultsInside(reports: FlowReport[], at: string, expiry: string, complete: boolean): boolean | null {
  const close = usRegularCloseMinute(expiry);
  if (close === undefined) return null;
  const end = sessionInstant(expiry, close), start = Date.parse(at), date = sessionClock(at).date;
  if (end <= start) return false; // A same-day contract has already expired.
  let uncertain = !complete;
  for (const report of reports) {
    if (report.releaseAt && Number.isFinite(Date.parse(report.releaseAt))) {
      if (Date.parse(report.releaseAt) > start && Date.parse(report.releaseAt) <= end) return true;
      continue;
    }
    if (report.date < date || report.date > expiry) continue;
    const timing = (report.timing ?? "").toLowerCase().replace(/[^a-z]/g, "");
    const before = ["beforeopen", "beforemarket", "beforemarketopen", "bmo"].includes(timing), after = ["afterclose", "aftermarket", "aftermarketclose", "amc"].includes(timing);
    if (report.date === date) { if (!before) uncertain = true; continue; }
    if (report.date === expiry) { if (before) return true; if (!after) uncertain = true; continue; }
    return true;
  }
  return uncertain ? null : false;
}

/** Version 1 is fixed before outcomes: volume >= 5 * open interest; volume >=
 * 100 contracts; OTM distance >= 15%; expiry on day 0 through session 10;
 * volume * bid/ask midpoint * 100 >= USD 10,000. Zero OI is valid, missing OI
 * is not. This is contract type only: no buyer/seller or aggressor inference.
 * Only same-day chain observations qualify; invalid fields are never replaced
 * by zero. Sweeps retain evaluable/incomplete counts beside no-flag controls. */
export function flowFlags(symbol: string, date: string, rows: OptionRow[], reports: FlowReport[], at: string, calendarComplete = false) {
  const expiries = new Set([date, ...nextFlowSessions(date, 10)]), selected = rows.filter(r => expiries.has(r.expiration));
  const spots = selected.map(r => r.underlyingPrice).filter(positive), spot = quantile(spots, .5);
  if (!spot || spots.some(s => Math.abs(s / spot - 1) > .01)) throw new Error("Missing or inconsistent chain spot.");
  let evaluable = 0; const flags: FlowFlag[] = [], seen = new Set<string>(), times: string[] = [], contracts: FlowControl[] = [];
  for (const row of selected) {
    if (seen.has(row.optionSymbol)) continue; seen.add(row.optionSymbol);
    const valid = !!row.optionSymbol && row.optionSymbol !== "undefined" && row.multiplier === 100 && positive(row.strike) && positive(row.underlyingPrice)
      && nonnegative(row.volume) && Number.isSafeInteger(row.volume) && nonnegative(row.openInterest) && Number.isSafeInteger(row.openInterest) && nonnegative(row.bid) && nonnegative(row.ask)
      && row.ask >= row.bid && row.ask > 0 && row.updated && Number.isFinite(Date.parse(row.updated))
      && sessionClock(row.updated).date === date && Date.parse(row.updated) <= Date.parse(at) + 60_000;
    if (!valid) continue;
    evaluable++; times.push(row.updated!);
    const daysToExpiry = Math.round((Date.parse(row.expiration) - Date.parse(date)) / 864e5), sessionsToExpiry = [...expiries].indexOf(row.expiration);
    const context = { side: row.side, expiry: row.expiration, daysToExpiry, sessionsToExpiry, resultsInsideExpiry: flowResultsInside(reports, at, row.expiration, calendarComplete) };
    contracts.push(context);
    const { volume, openInterest, bid, ask } = row as OptionRow & { volume: number; openInterest: number; bid: number; ask: number };
    const mid = (bid + ask) / 2, otm = row.side === "call" ? row.strike / spot - 1 : 1 - row.strike / spot;
    if (volume < 100 || volume < 5 * openInterest || otm < .15 - 1e-12 || volume * mid * 100 < 10000) continue;
    flags.push({ date, symbol, optionSymbol: row.optionSymbol, strike: row.strike,
      volume, openInterest, bid, ask, mid, spot, chainTime: row.updated!,
      ...context, zeroOpenInterest: openInterest === 0, ruleVersion: FLOW_RULE_VERSION });
  }
  const flaggedSides = new Set(flags.map(f => f.side)), uniqueControls = new Map<string, FlowControl>();
  for (const c of contracts.filter(c => !flaggedSides.has(c.side))) uniqueControls.set(`${c.side}:${c.expiry}`, c);
  return { flags, contracts: seen.size, evaluable, incomplete: seen.size - evaluable, controlContracts: [...uniqueControls.values()],
    chainOldest: times.sort()[0] ?? null, chainNewest: times.at(-1) ?? null };
}
const positive = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;
const nonnegative = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;

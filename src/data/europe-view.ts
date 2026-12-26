import { ownTerms } from "../config";
import { round } from "../calc/indicators";
import { macroSeriesSpec, readMacroSeries, type MacroRow } from "./macro-series";

// The `europe` part of macro(): Dutch gas and the euro rate, read only from the local macro
// store that scripts/collect-macro-series.ts fills. No network read happens here, so the
// part is the same whether or not FRED and Yahoo answer before macro()'s deadline.

type EuropeSeries = { key: string; label: string; decimals: number; historyFrom?: string };
const EUROPE: readonly EuropeSeries[] = [
  { key: "eu-gas", label: "Dutch gas (TTF front-month futures)", decimals: 2 },
  // The euro's range is read back to 2007; the store keeps the
  // ECB series from 1999, so the first stored day is shown beside the 2007 window.
  { key: "eurusd", label: "Euro rate (ECB reference rate)", decimals: 4, historyFrom: "2007-01-01" },
];

const dayMs = 864e5;
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / dayMs);
const pct = (now: number, then: number | undefined) => then === undefined || then === 0 ? undefined : round((now / then - 1) * 100, 2);

/** The same calendar date one year before `date` (Feb 29 falls back to Feb 28). */
function yearBefore(date: string) {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const back = new Date(Date.UTC(y - 1, m - 1, d));
  if (back.getUTCMonth() !== m - 1) back.setUTCDate(0);
  return back.toISOString().slice(0, 10);
}

/** Where the last value stands in `rows`: the lowest and highest close with their dates and
 *  the percentile rank, the share of the other closes that lie strictly below it (0 at the
 *  window's low, 100 at its high). */
function standing(rows: MacroRow[], last: MacroRow, decimals: number) {
  let low = rows[0]!, high = rows[0]!, below = 0;
  for (const r of rows) {
    if (r.value < low.value) low = r;
    if (r.value > high.value) high = r;
    if (r.value < last.value) below++;
  }
  return { since: rows[0]!.date, sessions: rows.length,
    low: { value: round(low.value, decimals), date: low.date }, high: { value: round(high.value, decimals), date: high.date },
    percentile: rows.length > 1 ? round(below / (rows.length - 1) * 100, 0) : undefined };
}

export type EuropeMissing = { id: string; reason: string };

/** Dutch gas and the euro rate from the store. A series that is absent, unreadable, empty or
 *  older than its stale-after days is "not available" with its reason, and the same reason is
 *  returned for macro()'s missing list; no value, old or zero, is shown for it. */
export function europeView(root: string, today: string) {
  const missing: EuropeMissing[] = [];
  const series = EUROPE.map(e => {
    const spec = macroSeriesSpec(e.key)!;
    const head = { key: e.key, label: e.label, unit: spec.unit };
    const unavailable = (reason: string) => { missing.push({ id: e.key, reason }); return { ...head, status: "not available" as const, reason }; };
    if (spec.source === "yahoo" && !ownTerms("yahoo")) return unavailable("Yahoo Finance is off in the source settings.");
    let rows: MacroRow[];
    try {
      const stored = readMacroSeries(root, e.key);
      if (!stored) return unavailable("not collected yet: no stored series");
      rows = stored.rows;
    } catch { return unavailable("the stored series could not be read"); }
    const last = rows.at(-1);
    if (!last) return unavailable("the stored series has no values");
    const age = daysBetween(last.date, today);
    if (age > spec.staleAfterDays) return unavailable(`stale: the last stored value is from ${last.date}, ${age} days old (stale after ${spec.staleAfterDays})`);
    const at = (sessionsBack: number) => rows[rows.length - 1 - sessionsBack]?.value;
    // The close on or before the same date a year earlier; none when the store starts later.
    const yearAgoDate = yearBefore(last.date);
    let yearAgo: number | undefined;
    for (let i = rows.length - 1; i >= 0; i--) if (rows[i]!.date <= yearAgoDate) { yearAgo = rows[i]!.value; break; }
    const window = e.historyFrom ? rows.filter(r => r.date >= e.historyFrom!) : rows;
    return { ...head, status: "current" as const, date: last.date, value: round(last.value, e.decimals),
      changePct: { sessions5: pct(last.value, at(5)), sessions20: pct(last.value, at(20)), sessions60: pct(last.value, at(60)), year1: pct(last.value, yearAgo) },
      firstStoredDate: rows[0]!.date,
      history: window.length ? standing(window, last, e.decimals) : undefined,
      source: spec.link };
  });
  return { series, missing };
}

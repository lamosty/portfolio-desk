import type { Bar } from "../data/bars";
import { expectedHistorySessions, settledUSSessionDate } from "../data/volume";
import { verifiedThemeBar } from "./theme-strength";

export const SECTOR_SYMBOL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 .^/\-]{0,31}$/;
const BENCHMARKS = ["SPY", "QQQ"] as const;
const WINDOWS = [20, 60] as const;
type WindowKey = "d20" | "d60";
type FundReturn = { returnPct: number | null; unavailable?: string };
type Measures = Record<WindowKey, { returnPct: number | null; vsSpyPp: number | null; vsQqqPp: number | null; eligibleMembers: number; totalMembers: number; unavailable?: string }>;
const round = (n: number) => Math.round(n * 100) / 100;
const median = (xs: number[]) => {
  const sorted = [...xs].sort((a, b) => a - b), mid = Math.floor(sorted.length / 2);
  return sorted.length ? (sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2) : null;
};

/** Keep one dated window for groups, stocks and both funds. Never compare an
 * index's median constituent return with a stock, or silently shorten a gap. */
export function sectorRelativeReturns(histories: ReadonlyMap<string, Bar[]>, now = new Date().toISOString()) {
  const settledThrough = settledUSSessionDate(now);
  const observed = [...new Set(BENCHMARKS.flatMap(s => (histories.get(s) ?? [])
    .filter(b => verifiedThemeBar(b) && b.date <= settledThrough).map(b => b.date)))].sort();
  const asOf = observed.at(-1) ?? null;
  const sessions = asOf ? expectedHistorySessions(observed, asOf).slice(-61) : [];
  const indexed = new Map([...histories].map(([symbol, rows]) => {
    const byDate = new Map<string, Bar>(), duplicates = new Set<string>();
    for (const b of rows) { if (byDate.has(b.date)) duplicates.add(b.date); byDate.set(b.date, b); }
    for (const d of duplicates) byDate.delete(d);
    return [symbol, byDate] as const;
  }));
  const datesFor = (n: number) => sessions.length >= n + 1 ? sessions.slice(-n - 1) : [];
  const result = (symbol: string, n: number) => {
    const dates = datesFor(n), rows = dates.map(d => indexed.get(symbol)?.get(d));
    if (!dates.length || rows.some(b => !b || !verifiedThemeBar(b))
      || new Set(rows.map(b => b!.provenance!.adjustment)).size !== 1)
      return { returnPct: null, unavailable: `Needs all ${n + 1} dated regular USD closes on one verified price basis.` };
    return { returnPct: (rows.at(-1)!.close / rows[0]!.close - 1) * 100 };
  };
  const benchmarks = Object.fromEntries(BENCHMARKS.map(s => [s, Object.fromEntries(WINDOWS.map(n => {
    const r = result(s, n);
    return [`d${n}`, { ...r, returnPct: r.returnPct === null ? null : round(r.returnPct) }];
  }))])) as Record<typeof BENCHMARKS[number], Record<WindowKey, FundReturn>>;
  const measure = (members: string[]) => Object.fromEntries(WINDOWS.map(n => {
    const basket = [...new Set(members)], returns = basket.flatMap(s => {
      const r = result(s, n); return r.returnPct === null ? [] : [r.returnPct];
    }), own = median(returns);
    const excess = (s: typeof BENCHMARKS[number]) => {
      const bench = result(s, n).returnPct;
      return own === null || bench === null ? null : round(own - bench);
    };
    return [`d${n}`, { returnPct: own === null ? null : round(own), vsSpyPp: excess("SPY"), vsQqqPp: excess("QQQ"),
      eligibleMembers: returns.length, totalMembers: basket.length,
      ...(own === null ? { unavailable: `No member has all ${n + 1} dated regular USD closes on one verified price basis.` } : {}) }];
  })) as Measures;
  return { measure, context: { asOf, settledThrough, stale: asOf !== settledThrough,
    windows: Object.fromEntries(WINDOWS.map(n => [`d${n}`, { sessions: n, from: datesFor(n)[0] ?? null, asOf }])), benchmarks,
    method: "20/60-session price returns on identical expected US dates. Groups use the median of eligible member returns; stocks use their own closes. SPY and QQQ use each fund's own daily closes, never constituent medians. Excess is group or stock return minus fund return in percentage points. Complete regular USD windows on one verified adjustment basis required; missing comparisons are null. Price rotation, not measured fund flows; dividends, fees and FX excluded." } };
}

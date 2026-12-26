import type { Bar } from "../data/bars";
import type { ThemeMember, ThemeMembership } from "../data/theme-strength-membership";
import { expectedHistorySessions, settledUSSessionDate } from "../data/volume";

export const STRENGTH_PARTS = ["return20dPct", "return60dPct", "return120dPct", "pctFromSma50", "pctFromSma200"] as const;
export const BREADTH_WINDOWS = [10, 20, 50, 100, 200] as const;
export const THEME_STRENGTH_METHOD = {
  version: "percentile5-aligned-v1",
  parts: STRENGTH_PARTS.map(name => ({ name, weight: 0.2 })),
  formula: "Equal mean of five cross-sectional percentiles over one complete common cohort: 20-, 60- and 120-session price returns and distance from the 50- and 200-session simple averages. Higher is stronger; not a forecast, probability or recommendation.",
  rounding: "Inputs and final scores rounded to two decimals, as in the original percentile5 formula. Percentile ties share their average position; a singleton scores 50. Final ranks break ties by symbol or basket key.",
  windows: "Every expected session must have a verified USD regular daily close on one adjustment basis. Returns require N+1 sessions; averages require N. No intersection of member dates and no substituted values.",
  breadth: "Close strictly above its own unrounded simple average, divided by members with a complete verified window; numerator, eligible denominator and full basket membership retained. Percentage rounded to one decimal.",
} as const;
type Part = typeof STRENGTH_PARTS[number];
type Window = typeof BREADTH_WINDOWS[number];
export type StrengthRow = {
  symbol: string; rank: number | null; score: number | null; close: number | null;
  metrics: Record<Part, number | null>; percentiles: Record<Part, number | null>;
  missing: Record<string, string>; aboveSma: Record<Window, boolean | null>;
};
export type StrengthMemberRow = ThemeMember & Omit<StrengthRow, "symbol">;
export type StrengthBasket = ThemeMembership & {
  rank: number | null; avgScore: number | null; medianScore: number | null;
  memberCount: number; observedMemberCount: number; rankedMemberCount: number;
  leaders: string[]; laggards: string[]; rows: StrengthMemberRow[];
  breadth: Record<Window, { above: number; eligible: number; total: number; pct: number | null }>;
};
export type ThemeStrengthSnapshot = {
  method: typeof THEME_STRENGTH_METHOD; asOfDate: string | null; settledThrough: string;
  calendarBasis: string; sessions: string[]; comparisonCohort: string[];
  coverage: { inputSymbols: number; observedSymbols: number; rankedSymbols: number; minCoverageFraction: number; selectedCoveragePct: number; selection: string; missingSymbols?: string[] };
  warnings: string[]; rankings: StrengthRow[]; baskets: StrengthBasket[];
};
const round = (x: number, digits = 2) => Math.round(x * 10 ** digits) / 10 ** digits;
const realDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
/** Same daily provenance boundary as the desk's whole-field technical windows.
 * Missing source, currency, venue calendar or adjustment evidence is not a close. */
export function verifiedThemeBar(b: Bar): boolean {
  const p = b.provenance;
  return realDate(b.date) && Number.isFinite(b.close) && b.close > 0 && b.complete !== false && p?.currency === "USD" && p.session === "regular"
    && p.calendar !== "venue_unverified" && !!p.source && !["unknown", "local-history-unknown"].includes(p.source) && !!p.adjustment && p.adjustment !== "unknown";
}
const blanks = () => Object.fromEntries(STRENGTH_PARTS.map(k => [k, null])) as Record<Part, number | null>;
const noAverages = () => Object.fromEntries(BREADTH_WINDOWS.map(k => [k, null])) as Record<Window, boolean | null>;
const unavailable = (symbol: string, reason: string): StrengthRow => ({ symbol, rank: null, score: null, close: null, metrics: blanks(), percentiles: blanks(), aboveSma: noAverages(), missing: { close: reason } });

export function computeThemeStrength(args: { baskets: ThemeMembership[]; histories: ReadonlyMap<string, Bar[]>; calendarBars: Bar[]; now?: string; minCoverageFraction?: number }): ThemeStrengthSnapshot {
  const through = settledUSSessionDate(args.now), minCoverageFraction = args.minCoverageFraction ?? 0.8;
  if (!Number.isFinite(minCoverageFraction) || minCoverageFraction <= 0 || minCoverageFraction > 1) throw new Error("Theme coverage fraction must be above zero and at most one.");
  const symbols = [...new Set(args.baskets.flatMap(b => b.members.flatMap(m => m.symbol ? [m.symbol] : [])))].sort();
  // The published desk calendar fills US gaps from 2026 onward. Earlier sessions
  // require actual verified benchmark observations, never member intersections.
  const observedCalendar = args.calendarBars.filter(verifiedThemeBar).map(b => b.date).filter(d => d <= through).sort();
  const expected = expectedHistorySessions(observedCalendar, through, observedCalendar[0] ?? "2026-01-01");
  const expectedSet = new Set(expected), indexed = new Map<string, Map<string, Bar>>();
  const counts = new Map<string, number>();
  for (const symbol of symbols) {
    const history = args.histories.get(symbol) ?? [], duplicates = new Set<string>(), byDate = new Map<string, Bar>();
    for (const b of history) { if (byDate.has(b.date)) duplicates.add(b.date); byDate.set(b.date, b); }
    for (const date of duplicates) byDate.delete(date); // conflicting or duplicate observations cannot certify a session
    indexed.set(symbol, byDate);
    for (const [date, bar] of byDate) if (date <= through && expectedSet.has(date) && verifiedThemeBar(bar)) counts.set(date, (counts.get(date) ?? 0) + 1);
  }
  const required = Math.max(1, Math.ceil(symbols.length * minCoverageFraction));
  const broad = [...counts].filter(([, n]) => n >= required).map(([d]) => d).sort();
  // An old maximum can pin the view forever when some members have no history.
  // Compare only recent sessions and allow at most 2% fewer closes than their best.
  const recent = expected.slice(-20), best = Math.max(0, ...recent.map(d => counts.get(d) ?? 0));
  const partial = recent.filter(d => best > 0 && (counts.get(d) ?? 0) >= best * 0.98);
  const asOfDate = broad.at(-1) ?? partial.at(-1) ?? null;
  const sessions = expected.filter(d => asOfDate !== null && d <= asOfDate).slice(-200);
  const observedSymbols = asOfDate ? counts.get(asOfDate)! : 0;
  const selectedCoveragePct = symbols.length ? round(observedSymbols / symbols.length * 100) : 0;
  const warnings: string[] = [];
  if (!asOfDate) warnings.push("No verified settled member close is available.");
  else if (!broad.length) warnings.push("No session meets the requested coverage; selected the newest verified settled date with at least 98% of the best coverage in the last 20 sessions. Partial coverage: inspect missing names.");
  if (asOfDate && asOfDate !== through) warnings.push(`Prices are aligned to ${asOfDate}; the latest settled US session is ${through}.`);
  const rankings = symbols.map(symbol => {
    const byDate = indexed.get(symbol)!, current = asOfDate ? byDate.get(asOfDate) : undefined;
    const row = unavailable(symbol, !current ? "No daily close on the selected session." : "Daily close lacks verified US USD regular-session provenance.");
    if (!current || !verifiedThemeBar(current)) return row;
    row.close = current.close; row.missing = {};
    const window = (n: number): Bar[] | null => {
      const dates = sessions.slice(-n);
      if (dates.length !== n || dates.at(-1) !== asOfDate) return null;
      const rows = dates.map(d => byDate.get(d));
      if (rows.some(b => !b || !verifiedThemeBar(b)) || new Set(rows.map(b => b!.provenance!.adjustment)).size !== 1) return null;
      return rows as Bar[];
    };
    const windows = new Map<number, Bar[] | null>();
    for (const n of [...BREADTH_WINDOWS, 21, 61, 121]) windows.set(n, window(n));
    for (const [n, key] of [[20, "return20dPct"], [60, "return60dPct"], [120, "return120dPct"]] as const) {
      const w = windows.get(n + 1);
      row.metrics[key] = w ? round((current.close / w[0]!.close - 1) * 100) : null;
      if (!w) row.missing[key] = `Needs all ${n + 1} expected sessions on one verified price basis.`;
    }
    for (const n of BREADTH_WINDOWS) {
      const w = windows.get(n), mean = w ? w.reduce((sum, b) => sum + b.close, 0) / n : null;
      row.aboveSma[n] = mean === null ? null : current.close > mean;
      if (mean === null) row.missing[`sma${n}`] = `Needs all ${n} expected sessions on one verified price basis.`;
      if (n === 50 || n === 200) row.metrics[n === 50 ? "pctFromSma50" : "pctFromSma200"] = mean === null ? null : round((current.close / mean - 1) * 100);
    }
    for (const key of STRENGTH_PARTS) if (row.metrics[key] === null && !row.missing[key]) row.missing[key] = "Complete verified average window unavailable.";
    return row;
  });
  const complete = rankings.filter(r => STRENGTH_PARTS.every(k => r.metrics[k] !== null));
  for (const part of STRENGTH_PARTS) {
    const sorted = [...complete].sort((a, b) => a.metrics[part]! - b.metrics[part]! || a.symbol.localeCompare(b.symbol));
    for (let i = 0; i < sorted.length;) {
      let end = i + 1;
      while (end < sorted.length && sorted[end]!.metrics[part] === sorted[i]!.metrics[part]) end++;
      const percentile = sorted.length === 1 ? 50 : (i + end - 1) / 2 / (sorted.length - 1) * 100;
      for (let j = i; j < end; j++) sorted[j]!.percentiles[part] = percentile;
      i = end;
    }
  }
  for (const row of complete) row.score = round(STRENGTH_PARTS.reduce((sum, p) => sum + row.percentiles[p]!, 0) / 5);
  complete.sort((a, b) => b.score! - a.score! || a.symbol.localeCompare(b.symbol)).forEach((r, i) => { r.rank = i + 1; });
  rankings.sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || a.symbol.localeCompare(b.symbol));
  const bySymbol = new Map(rankings.map(r => [r.symbol, r]));
  const baskets: StrengthBasket[] = args.baskets.map(b => {
    const rows: StrengthMemberRow[] = b.members.map(m => {
      const { symbol: _, ...r } = (m.symbol ? bySymbol.get(m.symbol) : undefined) ?? unavailable("", m.reason ?? "Identity or route is unsupported.");
      return { ...m, ...r };
    });
    const ranked = rows.filter((r): r is StrengthMemberRow & { score: number } => r.score !== null).sort((a, b) => b.score - a.score || a.symbol!.localeCompare(b.symbol!));
    const scores = ranked.map(r => r.score).sort((a, b) => a - b), mid = Math.floor(scores.length / 2);
    const medianScore = scores.length ? round(scores.length % 2 ? scores[mid]! : (scores[mid - 1]! + scores[mid]!) / 2) : null;
    return { ...b, rank: null, avgScore: scores.length ? round(scores.reduce((a, n) => a + n, 0) / scores.length) : null, medianScore,
      memberCount: rows.length, observedMemberCount: rows.filter(r => r.close !== null).length, rankedMemberCount: ranked.length,
      leaders: ranked.slice(0, 3).map(r => r.symbol!), laggards: ranked.slice(-3).reverse().map(r => r.symbol!), rows,
      breadth: Object.fromEntries(BREADTH_WINDOWS.map(n => {
        const eligible = rows.filter(r => r.aboveSma[n] !== null).length, above = rows.filter(r => r.aboveSma[n] === true).length;
        return [n, { above, eligible, total: rows.length, pct: eligible ? round(above / eligible * 100, 1) : null }];
      })) as StrengthBasket["breadth"] };
  });
  baskets.sort((a, b) => (b.avgScore ?? -Infinity) - (a.avgScore ?? -Infinity) || a.key.localeCompare(b.key));
  let rank = 0;
  for (const b of baskets) if (b.avgScore !== null) b.rank = ++rank;
  return { method: THEME_STRENGTH_METHOD, asOfDate, settledThrough: through,
    calendarBasis: "Published desk US calendar for 2026–2028 plus verified benchmark session observations outside that range. Foreign calendars unavailable.",
    sessions, comparisonCohort: complete.map(r => r.symbol).sort(),
    coverage: { inputSymbols: symbols.length, observedSymbols, rankedSymbols: complete.length, minCoverageFraction, selectedCoveragePct, selection: broad.length ? "latest meeting coverage" : asOfDate ? "newest within 98% of recent best" : "unavailable",
      missingSymbols: symbols.filter(s => !asOfDate || !indexed.get(s)?.get(asOfDate) || !verifiedThemeBar(indexed.get(s)!.get(asOfDate)!)) },
    warnings, rankings, baskets };
}

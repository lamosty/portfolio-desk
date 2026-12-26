import { relativeRegimeStudy, type RelativeRegimeArgs } from "./relative-regime";
import { config } from "../config";
import { historyBars, type Bar } from "../data/bars";
import { withCachedData } from "../data/access";
import { insiderStudyEvents } from "../data/event-insiders";
import { earnings, type EarningsRow } from "../data/marketdata";
import { loadThemes } from "./themes";
import { breadthRegimeEvents, REGIME_SYMBOLS, type RegimeArgs } from "./regime-study";

export const EVENT_PRESETS = ["earnings_surprises", "insider_clusters", "new_highs", "large_gaps", "breadth_regime", "relative_regime"] as const;
type Event = { symbol: string; date: string; after?: boolean; evidence?: Record<string, unknown> };
export type EventStudyArgs = RegimeArgs & RelativeRegimeArgs & {
  events?: { symbol: string; date: string }[]; preset?: typeof EVENT_PRESETS[number]; symbols?: string[];
  from?: string; to?: string; surpriseSign?: "positive" | "negative" | "zero" | "any";
  clusterDays?: number; gapPct?: number; gapDirection?: "up" | "down" | "either";
  detail?: boolean; offset?: number; limit?: number;
};
const HORIZONS = [1, 5, 20, 60] as const;
const rounded = (x: number) => Math.round(x * 10000) / 10000;
const dateOK = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
const number = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
export function statistics(values: number[]) {
  const xs = [...values].sort((a, b) => a - b), n = xs.length;
  const percentile = (p: number) => { const i = (n - 1) * p, a = Math.floor(i); return rounded(xs[a]! + (xs[Math.ceil(i)]! - xs[a]!) * (i - a)); };
  return { count: n, medianPct: n ? percentile(.5) : null, meanPct: n ? rounded(xs.reduce((a, b) => a + b, 0) / n) : null,
    hitRatePct: n ? rounded(xs.filter((x) => x > 0).length / n * 100) : null, p10Pct: n ? percentile(.1) : null, p90Pct: n ? percentile(.9) : null };
}

/** Thin once on the whole chronological sample, then partition that retained sample.
 * Restarting the cooldown in January would admit cases excluded by December entries. */
export function eventCohorts<T extends { symbol: string; index: number; date: string }>(sample: T[], sessions: number) {
  const last = new Map<string, number>(), retained: T[] = [], byYear = new Map<string, T[]>();
  for (const c of [...sample].sort((a, b) => a.index - b.index || a.symbol.localeCompare(b.symbol))) {
    if (c.index < (last.get(c.symbol) ?? -Infinity) + sessions) continue;
    last.set(c.symbol, c.index); retained.push(c);
    const year = c.date.slice(0, 4), group = byYear.get(year) ?? []; group.push(c); byYear.set(year, group);
  }
  return { retained, byYear };
}

/** Shared exact benchmark-session alignment. Missing symbol dates are never compressed. */
export function eventWindows(own: Bar[], benchmarkBars: Bar[]) {
  const calendar = [...new Set(benchmarkBars.map(b => b.date))].sort();
  const byDate = new Map(own.map(b => [b.date, b]));
  const benchmarkClose = new Map(benchmarkBars.map(b => [b.date, b.close]));
  const aligned = calendar.map(d => byDate.get(d)), missing = [0];
  for (const b of aligned) missing.push(missing.at(-1)! + (b ? 0 : 1));
  const baseIndex = (date: string, after = false) => !calendar.length || date < calendar[0]! ? -1 : calendar.findIndex(d => after ? d > date : d >= date);
  const outcome = (base: number, n: number): { through?: string; rawPct?: number; benchmarkPct?: number; relativePct?: number; unavailable?: string } => {
    const end = base + n, first = aligned[base], last = aligned[end];
    const unavailable = !calendar.length ? "benchmark_history_unavailable" : base < 0 || !first ? "base_close_unavailable" : end >= calendar.length ? "insufficient_forward_sessions" : missing[end + 1]! - missing[base]! > 0 ? "missing_symbol_session" : undefined;
    if (unavailable) return { unavailable };
    const raw = (last!.close / first!.close - 1) * 100, bench = (benchmarkClose.get(calendar[end]!)! / benchmarkClose.get(calendar[base]!)! - 1) * 100;
    return { through: calendar[end], rawPct: raw, benchmarkPct: bench, relativePct: raw - bench };
  };
  return { calendar, aligned, baseIndex, outcome };
}

/** Local-only descriptive samples. No refreshed providers, ranking, or trading decisions. */
export async function eventStudy(args: EventStudyArgs) {
  if (!!args.events === !!args.preset) throw new Error("Provide either events or preset.");
  if (args.events && (!args.events.length || args.events.length > 2000 || args.symbols)) throw new Error("Custom events accept 1–2000 rows, without symbols.");
  if ([args.from, args.to, ...(args.events ?? []).map((e) => e.date)].some((d) => d !== undefined && !dateOK(d))) throw new Error("Dates must be YYYY-MM-DD.");
  if (args.from && args.to && args.from > args.to) throw new Error("from must not follow to.");
  if (args.preset && !EVENT_PRESETS.includes(args.preset)) throw new Error("Unknown event preset.");
  const clusterDays = args.clusterDays ?? 30, gapPct = args.gapPct ?? 5;
  if (!Number.isInteger(clusterDays) || clusterDays < 1 || clusterDays > 90 || !number(gapPct) || gapPct <= 0) throw new Error("Invalid clusterDays or gapPct.");
  const limit = args.limit ?? 100, offset = args.offset ?? 0;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500 || !Number.isInteger(offset) || offset < 0) throw new Error("Invalid detail pagination.");
  if (args.preset === "relative_regime") {
    if (args.symbols || args.breadthMaxPct !== undefined || args.spySma50WithinPct !== undefined) throw new Error("relative_regime uses fixed ETF outcomes and its own lag/high parameters.");
    return relativeRegimeStudy(args);
  }
  if (args.rspMaxRelativePct !== undefined) throw new Error("rspMaxRelativePct requires relative_regime.");
  if (args.preset !== "breadth_regime" && [args.breadthMaxPct, args.spyHighWithinPct, args.spySma50WithinPct].some((v) => v !== undefined)) throw new Error("Regime parameters require breadth_regime.");
  const themes = Object.entries(loadThemes().universes).filter(([k]) => !k.startsWith("_") && k !== "inverse").flatMap(([, s]) => s);
  const requested = args.symbols?.map((s) => s.trim().toUpperCase());
  const insider = args.preset === "insider_clusters" ? insiderStudyEvents(requested, themes, clusterDays, args.to) : undefined;
  const symbols = [...new Set((args.events?.map((e) => e.symbol) ?? requested ?? insider?.symbols ?? (args.preset === "breadth_regime" ? REGIME_SYMBOLS : themes)).map((s) => s.trim().toUpperCase()))].sort();
  if (symbols.length > 2000 || symbols.some((s) => !/^[A-Z0-9][A-Z0-9 .^/\-]{0,31}$/.test(s))) throw new Error("Invalid symbols.");
  const benchmark = config().benchmark, benchmarkBars = historyBars(benchmark), calendar = [...new Set(benchmarkBars.map((b) => b.date))].sort();
  const regime = args.preset === "breadth_regime" ? breadthRegimeEvents(themes, calendar, args) : undefined;
  const horizons = regime ? [5, 20, 60] : HORIZONS;
  const coverage = { symbolsRequested: symbols.length, symbolsWithEvents: 0, missingEarningsCaches: 0, missingSurpriseValues: 0, unknownEarningsTiming: 0 };
  const inRange = (d: string) => (!args.from || d >= args.from) && (!args.to || d <= args.to);
  const history: { symbol: string; sessions: number; from: string | null; to: string | null }[] = [];
  type Outcome = { through?: string; rawPct?: number; benchmarkPct?: number; relativePct?: number; unavailable?: string };
  const cases: { symbol: string; date: string; baseDate: string | null; baseIndex: number; evidence?: Record<string, unknown>; returns: Record<number, Outcome> }[] = [];
  let eventsFound = 0, duplicateEventsRemoved = 0;
  for (const symbol of symbols) {
    let events: Event[] = [];
    if (args.events) events = args.events.filter((e) => e.symbol.trim().toUpperCase() === symbol).map((e) => ({ symbol, date: e.date }));
    if (args.preset === "earnings_surprises") {
      let rows: EarningsRow[] = [];
      try { rows = await withCachedData(() => earnings(symbol)); } catch { coverage.missingEarningsCaches++; }
      for (const row of rows) {
        if (!dateOK(row.reportDate) || !inRange(row.reportDate) || row.reportedEPS === undefined) continue;
        if (!number(row.reportedEPS) || !number(row.estimatedEPS)) { coverage.missingSurpriseValues++; continue; }
        const surprise = row.reportedEPS - row.estimatedEPS, sign = surprise > 0 ? "positive" : surprise < 0 ? "negative" : "zero";
        if ((args.surpriseSign ?? "positive") !== "any" && sign !== (args.surpriseSign ?? "positive")) continue;
        const before = ["before market open", "before open"].includes(row.reportTime ?? ""), after = ["after market close", "after close"].includes(row.reportTime ?? "");
        if (!before && !after) { coverage.unknownEarningsTiming++; continue; }
        events.push({ symbol, date: row.reportDate, after, evidence: { surpriseSign: sign, surpriseEPS: rounded(surprise), reportTime: row.reportTime, observedAt: row.fetchedAt ?? null } });
      }
      if (!events.length) continue;
    }
    if (insider) {
      events = insider.events.filter((e) => e.symbol === symbol);
      if (!events.some((e) => inRange(e.date))) continue;
    }
    if (regime) events = regime.events.map((e) => ({ ...e, symbol }));
    const own = historyBars(symbol), windows = eventWindows(own, benchmarkBars);
    history.push({ symbol, sessions: own.length, from: own[0]?.date ?? null, to: own.at(-1)?.date ?? null });
    const { aligned } = windows;
    if (args.preset === "new_highs" || args.preset === "large_gaps") {
      const maxima: number[] = []; let absent = 0;
      for (let i = 0; i < calendar.length; i++) {
        const b = aligned[i], date = calendar[i]!;
        if (args.preset === "new_highs" && i >= 252 && absent === 0 && b && b.close > aligned[maxima[0]!]!.close)
          events.push({ symbol, date, evidence: { previousSessions: 252, close: b.close } });
        if (args.preset === "large_gaps" && i > 0 && b?.open && aligned[i - 1]) {
          const gap = (b.open / aligned[i - 1]!.close - 1) * 100, direction = args.gapDirection ?? "either";
          if (Math.abs(gap) >= gapPct && (direction === "either" || (direction === "up" ? gap > 0 : gap < 0))) events.push({ symbol, date, evidence: { gapPct: rounded(gap) } });
        }
        if (!b) absent++;
        else { while (maxima.length && aligned[maxima.at(-1)!]!.close <= b.close) maxima.pop(); maxima.push(i); }
        if (i >= 252) { if (!aligned[i - 252]) absent--; if (maxima[0] === i - 252) maxima.shift(); }
      }
    }
    const seen = new Set<string>();
    for (const event of events.filter((e) => inRange(e.date))) {
      eventsFound++; const key = `${event.date}:${!!event.after}:${event.evidence?.cik ?? ""}`;
      if (seen.has(key)) { duplicateEventsRemoved++; continue; } seen.add(key);
      // A date older than the calendar must not snap to its first available (later) close.
      const base = windows.baseIndex(event.date, event.after);
      const returns: Record<number, Outcome> = {};
      for (const n of horizons) returns[n] = windows.outcome(base, n);
      const baseDate = base >= 0 ? calendar[base]! : null;
      const evidence = event.evidence;
      if (args.preset === "earnings_surprises" && base > 0 && aligned[base] && aligned[base - 1])
        evidence!.reactionPct = rounded((aligned[base]!.close / aligned[base - 1]!.close - 1) * 100);
      cases.push({ symbol, date: event.date, baseDate, baseIndex: base, evidence, returns });
    }
  }
  cases.sort((a, b) => a.date.localeCompare(b.date) || a.symbol.localeCompare(b.symbol));
  coverage.symbolsWithEvents = new Set(cases.map((c) => c.symbol)).size;
  const summarize = (sample: typeof cases) => horizons.map((sessions) => {
    const complete = sample.filter((c) => number(c.returns[sessions]!.rawPct)), overlapping = new Set<typeof cases[number]>(); let overlappingPairs = 0;
    const active = new Map<string, typeof cases>();
    for (const c of [...complete].sort((a, b) => a.baseIndex - b.baseIndex)) {
      const prior = (active.get(c.symbol) ?? []).filter((p) => p.baseIndex + sessions > c.baseIndex);
      overlappingPairs += prior.length; for (const p of prior) { overlapping.add(p); overlapping.add(c); }
      active.set(c.symbol, [...prior, c]);
    }
    const unavailableCounts: Record<string, number> = {};
    for (const c of sample) { const reason = c.returns[sessions]!.unavailable; if (reason) unavailableCounts[reason] = (unavailableCounts[reason] ?? 0) + 1; }
    const dates = complete.map((c) => c.date).sort();
    return { sessions, fullForwardWindows: complete.length, incompleteForwardWindows: sample.length - complete.length, from: dates[0] ?? null, to: dates.at(-1) ?? null,
      ...(regime ? { fullForwardClusters: new Set(complete.map((c) => c.evidence?.clusterStart)).size } : {}),
      raw: statistics(complete.map((c) => c.returns[sessions]!.rawPct!)), relative: statistics(complete.map((c) => c.returns[sessions]!.relativePct!)),
      overlappingEvents: overlapping.size, overlappingPairs, unavailableCounts };
  });
  const regimeSample = (sample: typeof cases) => {
    const denominators = sample.map((c) => Number(c.evidence?.above50dDenominator));
    return { eventDays: new Set(sample.map((c) => c.date)).size,
      consecutiveClusters: new Set(sample.map((c) => c.evidence?.clusterStart)).size,
      breadthDenominator: { min: denominators.length ? Math.min(...denominators) : null, max: denominators.length ? Math.max(...denominators) : null },
      from: sample[0]?.date ?? null, to: sample.at(-1)?.date ?? null };
  };
  const dates = cases.map((c) => c.date).sort(), bases = cases.flatMap((c) => c.baseDate ? [c.baseDate] : []).sort();
  return { preset: args.preset ?? "custom", benchmark, creditsUsed: 0, source: "local_bars_and_cached_events", sample: { eventsFound, events: cases.length, duplicateEventsRemoved,
    from: dates[0] ?? null, to: dates.at(-1) ?? null, baseFrom: bases[0] ?? null, baseTo: bases.at(-1) ?? null, ...(regime ? regimeSample(cases) : {}) },
    parameters: { ...(regime?.parameters ?? {}), from: args.from ?? null, to: args.to ?? null, surpriseSign: args.preset === "earnings_surprises" ? args.surpriseSign ?? "positive" : null,
      clusterDays: args.preset === "insider_clusters" ? clusterDays : null, gapPct: args.preset === "large_gaps" ? gapPct : null, gapDirection: args.preset === "large_gaps" ? args.gapDirection ?? "either" : null },
    method: { horizons, ...(regime ? { breadth: "same exact-session SMA50 counts as market; compare unrounded count ratio", spyHigh: "maximum reported daily high across 252 benchmark sessions including event day; all highs required", spySma50: "mean of 50 benchmark-session closes including event day; all closes required", proximity: "inclusive; high is one-sided below peak, SMA50 is absolute percentage distance", clusters: "consecutive qualifying benchmark sessions; evaluated before event-date filters; all days retained" } : {}), entry: args.preset === "insider_clusters" ? "first close strictly after filing date" : args.preset === "earnings_surprises" ? "first reaction close: report day before-open, next session after-close" : "event-date close, next session for a non-session date",
      sessionCalendar: "benchmark", windowCoverage: "all symbol closes from base through horizon required", returns: "price returns as stored; dividends not added", currencyBasis: "stored prices; no FX conversion",
      relative: "symbol return minus benchmark return, percentage points", hit: "return > 0", percentiles: "linear interpolation at (count - 1) * percentile" },
    limits: { universeBasis: regime ? "today's configured theme universe for breadth; caller/default instruments for outcomes" : args.events ? "caller events" : args.symbols ? "caller symbols" : insider ? "current themes plus stored insider-history symbols" : "today's configured theme universe",
      survivorshipBiasPossible: true, historicalMembershipAvailable: false, eventSourcesPointInTime: false, cachedEventsOnly: true,
      benchmarkHistory: { sessions: calendar.length, from: calendar[0] ?? null, to: calendar.at(-1) ?? null },
      ...(regime ? { spyHistory: regime.spyHistory, breadthMemberHistory: { members: regime.memberHistory.length, missing: regime.memberHistory.filter((h) => !h.sessions).length, minSessions: regime.memberHistory.length ? Math.min(...regime.memberHistory.map((h) => h.sessions)) : null, maxSessions: regime.memberHistory.length ? Math.max(...regime.memberHistory.map((h) => h.sessions)) : null }, ...(args.detail ? { breadthHistoryBySymbol: regime.memberHistory } : {}) } : {}),
      historyBySymbol: history, historyScope: "event-bearing symbols; all requested symbols for bar presets", corporateActionBasisIndependentlyVerified: false, sameSymbolOverlapRetained: true, crossSymbolWindowsMayOverlap: true,
      insiderClusterDefinition: args.preset === "insider_clusters" ? "first filing-date crossing to two independent reporting groups buying code P within clusterDays; resets only below two; known amendments handled as of filing date" : null },
    coverage: { ...coverage, ...(insider ? { insiderHistory: insider.coverage, recentSinceBySymbol: insider.recentSinceBySymbol } : {}), ...(regime ? { breadthRegime: regime.coverage } : {}) },
    ...(regime ? { instruments: symbols.map((symbol) => {
      const sample = cases.filter((c) => c.symbol === symbol);
      return { symbol, ...regimeSample(sample), horizons: summarize(sample), bySpySma50: ["below", "at_or_above", "unavailable"].map((condition) => {
        const group = sample.filter((c) => condition === "unavailable" ? c.evidence?.spyBelowSma50 === null : c.evidence?.spyBelowSma50 === (condition === "below"));
        return { condition, ...regimeSample(group), horizons: summarize(group) };
      }) };
    }) } : { horizons: summarize(cases) }),
    ...(insider ? { byClusterSize: [2, 3].map((n) => {
      const sample = cases.filter((c) => n === 2 ? c.evidence?.independentPurchaseGroups === 2 : Number(c.evidence?.independentPurchaseGroups) >= 3);
      return { independentPurchaseGroups: n === 2 ? "2" : "3+", events: sample.length, horizons: summarize(sample) };
    }), byMarketCap: { available: false, reason: "point_in_time_market_cap_not_in_event_sources" } } : {}),
    ...(args.detail ? { cases: cases.slice(offset, offset + limit).map(({ baseIndex, ...c }) => ({ ...c, returns: Object.fromEntries(Object.entries(c.returns).map(([n, r]) => [n, r.unavailable ? r : { through: r.through, rawPct: rounded(r.rawPct!), benchmarkPct: rounded(r.benchmarkPct!), relativePct: rounded(r.relativePct!) }])) })),
      pagination: { offset, limit, total: cases.length, nextOffset: offset + limit < cases.length ? offset + limit : null } } : {}) };
}

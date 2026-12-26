import { historyBars } from "../data/bars";
import { REGIME_SYMBOLS } from "./regime-study";

export type RelativeRegimeArgs = { rspMaxRelativePct?: number; spyHighWithinPct?: number; from?: string; to?: string; detail?: boolean; offset?: number; limit?: number };
const round = (n: number) => Math.round(n * 10000) / 10000;
function stats(values: number[]) {
  const xs = [...values].sort((a, b) => a - b), n = xs.length;
  const q = (p: number) => { const i = (n - 1) * p; return round(xs[Math.floor(i)]! + (xs[Math.ceil(i)]! - xs[Math.floor(i)]!) * (i % 1)); };
  return { count: n, medianPct: n ? q(.5) : null, meanPct: n ? round(xs.reduce((a, b) => a + b, 0) / n) : null,
    hitRatePct: n ? round(xs.filter(x => x > 0).length / n * 100) : null, p10Pct: n ? q(.1) : null, p90Pct: n ? q(.9) : null };
}

/** Fixed ETF proxy, independent of today's theme membership. Uses event-day information only. */
export function relativeRegimeStudy(args: RelativeRegimeArgs) {
  const maxRelative = args.rspMaxRelativePct ?? -4, nearHigh = args.spyHighWithinPct ?? 3;
  if (!Number.isFinite(maxRelative) || !Number.isFinite(nearHigh) || nearHigh < 0 || nearHigh > 100) throw new Error("Invalid relative regime percentages.");
  const histories = REGIME_SYMBOLS.map(symbol => ({ symbol, bars: historyBars(symbol) }));
  const spy = histories[0]!.bars, calendar = spy.map(b => b.date);
  const aligned = new Map(histories.map(({ symbol, bars }) => { const map = new Map(bars.map(b => [b.date, b])); return [symbol, calendar.map(d => map.get(d))]; }));
  const missing = new Map([...aligned].map(([symbol, bars]) => { const p = [0]; for (const b of bars) p.push(p.at(-1)! + (b ? 0 : 1)); return [symbol, p]; }));
  type Day = { index: number; date: string; qualifies: boolean; clusterStart: string | null; evidence: { rsp20Pct: number; spy20Pct: number; rspVsSpy20Pct: number; iwm20Pct: number; iwmVsSpy20Pct: number; spyHigh252: number; spyFromHighPct: number } };
  const eligible: Day[] = []; let lastMatch = -2, clusterStart: string | null = null;
  for (let i = 251; i < calendar.length; i++) {
    // Shared eligibility for conditional and unconditional samples; no forward-window information.
    if (REGIME_SYMBOLS.some(s => !aligned.get(s)![i]) || ["SPY", "RSP", "IWM"].some(s => missing.get(s)![i + 1]! - missing.get(s)![i - 20]! > 0)) continue;
    const year = spy.slice(i - 251, i + 1); if (year.some(b => b.high === undefined)) continue;
    const trailing = (s: string) => (aligned.get(s)![i]!.close / aligned.get(s)![i - 20]!.close - 1) * 100;
    const spy20 = trailing("SPY"), rsp20 = trailing("RSP"), iwm20 = trailing("IWM"), high = Math.max(...year.map(b => b.high!)), close = spy[i]!.close;
    const relative = rsp20 - spy20, rsp = aligned.get("RSP")!, qualifies = 100 * (rsp[i]!.close * spy[i - 20]!.close - close * rsp[i - 20]!.close) <= maxRelative * rsp[i - 20]!.close * spy[i - 20]!.close && close >= high * (1 - nearHigh / 100) && close <= high;
    if (qualifies) { if (i !== lastMatch + 1) clusterStart = calendar[i]!; lastMatch = i; }
    if ((args.from && calendar[i]! < args.from) || (args.to && calendar[i]! > args.to)) continue;
    eligible.push({ index: i, date: calendar[i]!, qualifies, clusterStart: qualifies ? clusterStart : null,
      evidence: { rsp20Pct: round(rsp20), spy20Pct: round(spy20), rspVsSpy20Pct: round(relative), iwm20Pct: round(iwm20), iwmVsSpy20Pct: round(iwm20 - spy20), spyHigh252: high, spyFromHighPct: round((close / high - 1) * 100) } });
  }
  const selected = eligible.filter(d => d.qualifies), horizons = [5, 20, 60];
  const summary = (days: Day[]) => ({ eventDays: days.length, consecutiveClusters: new Set(days.map(d => d.clusterStart ?? d.date)).size, from: days[0]?.date ?? null, to: days.at(-1)?.date ?? null });
  const outcome = (symbol: string, d: Day, n: number) => {
    const rows = aligned.get(symbol)!, end = d.index + n;
    if (end >= calendar.length) return { unavailable: "insufficient_forward_sessions" };
    if (missing.get(symbol)![end + 1]! - missing.get(symbol)![d.index]! > 0) return { unavailable: "missing_symbol_session" };
    const rawPct = (rows[end]!.close / rows[d.index]!.close - 1) * 100, benchmarkPct = (spy[end]!.close / spy[d.index]!.close - 1) * 100;
    return { through: calendar[end]!, rawPct, benchmarkPct, relativePct: rawPct - benchmarkPct };
  };
  const summarize = (symbol: string, days: Day[], conditional: boolean) => horizons.map(sessions => {
    const complete = days.filter(d => outcome(symbol, d, sessions).rawPct !== undefined), unavailableCounts: Record<string, number> = {};
    for (const d of days) { const reason = outcome(symbol, d, sessions).unavailable; if (reason) unavailableCounts[reason] = (unavailableCounts[reason] ?? 0) + 1; }
    const distribution = (sample: Day[]) => ({ fullForwardWindows: sample.length, from: sample[0]?.date ?? null, to: sample.at(-1)?.date ?? null,
      raw: stats(sample.map(d => outcome(symbol, d, sessions).rawPct!)), relative: stats(sample.map(d => outcome(symbol, d, sessions).relativePct!)) });
    // Select entry dates before inspecting outcomes. Earliest entry per consecutive episode,
    // then discard entries whose forward interval overlaps the previously retained interval.
    const entries = days.filter((d, i) => !conditional || i === 0 || d.clusterStart !== days[i - 1]!.clusterStart);
    const independent: Day[] = []; let last = -Infinity;
    for (const d of entries) if (d.index >= last + sessions) { independent.push(d); last = d.index; }
    let overlappingPairs = 0; const overlapping = new Set<number>();
    for (let i = 0, start = 0; i < complete.length; i++) {
      while (complete[start]!.index + sessions <= complete[i]!.index && start < i) start++;
      overlappingPairs += i - start;
      if (i > start) { overlapping.add(i); for (let j = start; j < i; j++) overlapping.add(j); }
    }
    const fullIndependent = independent.filter(d => outcome(symbol, d, sessions).rawPct !== undefined);
    return { sessions, ...distribution(complete), incompleteForwardWindows: days.length - complete.length, ...(conditional ? { fullForwardClusters: new Set(complete.map(d => d.clusterStart)).size } : {}),
      overlappingEvents: overlapping.size, overlappingPairs, unavailableCounts,
      independentClusters: { entries: independent.length, ...distribution(fullIndependent), incompleteForwardWindows: independent.length - fullIndependent.length, overlappingPairs: 0 } };
  });
  return { preset: "relative_regime", benchmark: "SPY", creditsUsed: 0, source: "local_daily_bars", parameters: { rspMaxRelativePct: maxRelative, spyHighWithinPct: nearHigh, relativeLookbackSessions: 20, from: args.from ?? null, to: args.to ?? null },
    sample: summary(selected), unconditionalSample: { eventDays: eligible.length, from: eligible[0]?.date ?? null, to: eligible.at(-1)?.date ?? null },
    instruments: REGIME_SYMBOLS.map(symbol => ({ symbol, horizons: summarize(symbol, selected, true), unconditional: { horizons: summarize(symbol, eligible, false) } })),
    coverage: { calendarSessions: calendar.length, eligibleSessions: eligible.length, eligibleFrom: eligible[0]?.date ?? null, eligibleTo: eligible.at(-1)?.date ?? null,
      latest: eligible.at(-1) ? { asOf: eligible.at(-1)!.date, ...eligible.at(-1)!.evidence, qualifies: eligible.at(-1)!.qualifies } : null },
    method: { horizons, entry: "event-day close", relativeLookback: "RSP or IWM 20-session price return minus SPY 20-session price return, percentage points; all 21 dated closes required",
      spyHigh: "maximum reported daily high over 252 SPY sessions including event day", unconditional: "all dates with the same trailing-data and four ETF base-close eligibility, in the same requested date range; no lag or proximity filter",
      clusters: "consecutive qualifying SPY sessions; all days retained", independentClusters: "earliest in-range entry per episode; chronological thinning until forward intervals do not overlap, separately for each horizon; entries selected before forward availability, not statistical independence",
      sessionCalendar: "SPY observed sessions; gaps in another ETF never compressed", returns: "split-adjusted price returns; dividends not added", relative: "forward instrument return minus SPY return, percentage points", hit: "return > 0", percentiles: "linear interpolation at (count - 1) * percentile" },
    limits: { proxyIsThemedBreadth: false, universeBasis: "fixed SPY/RSP/IWM/TLT ETFs, not historical theme constituents", historicalMembershipAvailable: false, survivorshipBiasPossible: true,
      sameSymbolOverlapRetained: true, independentMeansNonOverlappingWindowsOnly: true, historyBySymbol: histories.map(({ symbol, bars }) => ({ symbol, sessions: bars.length, from: bars[0]?.date ?? null, to: bars.at(-1)?.date ?? null })), corporateActionBasisIndependentlyVerified: false },
    ...(args.detail ? { cases: selected.slice(args.offset ?? 0, (args.offset ?? 0) + (args.limit ?? 100)).map(d => ({ date: d.date, clusterStart: d.clusterStart, evidence: d.evidence, instruments: REGIME_SYMBOLS.map(symbol => ({ symbol, returns: Object.fromEntries(horizons.map(n => { const r = outcome(symbol, d, n); return [n, r.unavailable ? r : { through: r.through, rawPct: round(r.rawPct!), benchmarkPct: round(r.benchmarkPct!), relativePct: round(r.relativePct!) }]; })) })) })),
      pagination: { offset: args.offset ?? 0, limit: args.limit ?? 100, total: selected.length, nextOffset: (args.offset ?? 0) + (args.limit ?? 100) < selected.length ? (args.offset ?? 0) + (args.limit ?? 100) : null } } : {}) };
}

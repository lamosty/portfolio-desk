import { config } from "../config";
import { bars } from "../data/bars";
import { budgetStatus, dailyCloses, earnings } from "../data/marketdata";
import { EARNINGS_EPS_BASIS, earningsCoverage, earningsReaction, isPendingEarnings, recordEarningsConfirmation } from "../data/earnings";
import { sessionClock } from "../data/volume";
import { earningsReleaseLinks } from "../data/sec";
import { candidateSymbols, EARNINGS_DATE_NOTE } from "./shared";


export const confirmEarnings = recordEarningsConfirmation;

export async function earningsTool(args: { symbol?: string; symbols?: string[]; universe?: "holdings"; recentDays?: number; upcomingDays?: number; refresh?: boolean }) {
  const symbols = await candidateSymbols(args);
  if (!symbols.length) throw new Error("Earnings needs symbol, symbols or universe='holdings'.");
  const today = sessionClock(new Date().toISOString()).date;
  const since = new Date(Date.parse(`${today}T12:00:00Z`) - (args.recentDays ?? 10) * 864e5).toISOString().slice(0, 10);
  const until = new Date(Date.parse(`${today}T12:00:00Z`) + (args.upcomingDays ?? 30) * 864e5).toISOString().slice(0, 10);
  const batch = !!args.symbols || !!args.universe;
  const results = [];
  for (const sym of symbols) {
    try {
      const rows = await earnings(sym, { refresh: args.refresh });
      const upcoming = rows.filter((r) => r.reportDate >= today && isPendingEarnings(r) && (!batch || r.reportDate <= until))
        .sort((a, b) => a.reportDate.localeCompare(b.reportDate) || Number(b.dateSource === "issuer") - Number(a.dateSource === "issuer"));
      const reports = rows.filter((r) => r.reportDate <= today && (r.reportDate < today || !isPendingEarnings(r)));
      const selected = batch ? reports.filter((r) => r.reportDate >= since) : reports.slice(-4);
      let own: { date: string; close: number }[] = bars(sym);
      let sessions: { date: string; close: number }[] = bars(config().benchmark);
      let reactionSource = "Local daily bar store; adjustment basis unverified.";
      const timedActuals = selected.filter((row) => !isPendingEarnings(row) && ["before market open", "before open", "after market close", "after close"].includes(row.reportTime ?? ""));
      const reactionGaps = timedActuals.filter((row) => "unavailable" in earningsReaction(row, own, sessions));
      let reactionFetchError: string | undefined;
      if (reactionGaps.length) {
        // Fallback only for actual releases and settled prior dates; today's daily candle may be partial.
        const from = new Date(Date.parse(`${selected[0]!.reportDate}T12:00:00Z`) - 7 * 864e5).toISOString().slice(0, 10);
        const to = new Date(Date.parse(`${today}T12:00:00Z`) - 864e5).toISOString().slice(0, 10);
        try {
          const got = await dailyCloses(sym, from, to);
          const marketDates = await dailyCloses(config().benchmark, from, to);
          own = got;
          sessions = marketDates;
          reactionSource = `${[...new Set(own.map((b) => "source" in b && b.source === "ibkr" ? "IBKR TRADES" : "MarketData"))].join(" / ")} daily closes, split-adjusted, dividends unadjusted; prior dates only.`;
        } catch (e) { reactionFetchError = (e as Error).message; }
      }
      const recent = [];
      for (const row of selected) {
        let releaseLinks: Awaited<ReturnType<typeof earningsReleaseLinks>> = [];
        let releaseLookupError: string | undefined;
        if (!isPendingEarnings(row) || row.resultStatus === "past_date_no_provider_result") {
          try { releaseLinks = await earningsReleaseLinks(sym, row.reportDate); }
          catch (e) { releaseLookupError = (e as Error).message; }
        }
        recent.push({ ...row, priceReaction: { ...earningsReaction(row, own, sessions), source: reactionSource, ...(reactionFetchError ? { sourceError: reactionFetchError } : {}) }, releaseLinks, ...(releaseLookupError ? { releaseLookupError } : {}) });
      }
      results.push({ symbol: sym, upcoming, recent, ...earningsCoverage(rows), ...(upcoming.length ? { dateNote: EARNINGS_DATE_NOTE } : {}),
        providerDiscrepancies: rows.filter(r => r.providerDiscrepancy).map(r => ({ fiscal: r.fiscal, reportDate: r.reportDate, providerDate: r.providerDate, ...r.providerDiscrepancy })),
        estimateChangeNote: "Observed provider estimates for the same fiscal period only; changes with different reported currencies are excluded and missing EPS currency stays unverified; not a complete analyst revision history. Observation and provider update times are retained.",
        epsBasis: EARNINGS_EPS_BASIS,
        priceReactionWindow: "Prior close to first close after release: report day for before-open releases, next trading session for after-close releases. Event-study forward returns start at that reaction close and exclude this initial move.",
      });
    } catch (e) { results.push({ symbol: sym, unavailable: (e as Error).message }); }
  }
  return batch ? { rows: results, recentSince: since, upcomingThrough: until, costEstimate: { maxNewRequests: symbols.length * 3, maxNewCredits: symbols.length * 3, note: "One earnings request; up to two settled daily-close fallbacks per symbol when local reaction dates are missing; cache hits cost zero.", primaryFilings: "SEC; no MarketData credits" }, budget: budgetStatus() } : results[0]!;
}

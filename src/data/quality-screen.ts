import { withCachedData } from "./access";
import { saveWashoutSnapshot } from "./washout-snapshot";
export { readWashoutSnapshot, type WashoutSnapshot } from "./washout-snapshot";
import { config } from "../config";
import { allSymbols, historyBars, barHistoryStatus } from "./bars";
import { loadThemes } from "../calc/themes";
import { settledUSSessionDate, expectedHistorySessions, sessionClock } from "./volume";
import { earnings } from "./marketdata";
import { earningsCoverage, earningsDateEvidence } from "./earnings";
import { companyEconomics, type Companyfacts } from "./fundamentals";
import { EvidenceBudget, cachedSecEnvelope, parseEvidence, readFilingEvidence } from "./sec-evidence";
import { absent, acceptedFcf, annualYtdFcf, closingMeasures, comparativeAverageShares, qualifyPrice, qualityDefaults, reportedEquityEstimate, strictRatio, washoutGrowth, type QualitySettings, type QualityMetric } from "../calc/quality-screen";

export type QualityScreenArgs = QualitySettings & { symbols?: string[]; universe?: "themes" | "all"; expectedCloseDate?: string; detail?: boolean };
export function validateQualityArgs(args: QualityScreenArgs) {
  if (args.symbols && args.universe || args.symbols && (!args.symbols.length || args.symbols.length > 100 || args.symbols.some(s => !/^[A-Za-z0-9][A-Za-z0-9.-]{0,19}$/.test(s)))) throw new Error("Choose bounded symbols or universe, not both");
  if (args.universe && !["themes", "all"].includes(args.universe)) throw new Error("Invalid quality universe");
  for (const [name, value, min, max, integer] of [
    ["minMarketCap", args.minMarketCap, 1, 1e15, false], ["minBelowHighPct", args.minBelowHighPct, 0, 100, false], ["nearSma200Pct", args.nearSma200Pct, 0, 100, false],
    ["limit", args.limit, 1, 100, true], ["offset", args.offset, 0, 100_000, true],
  ] as const) if (value !== undefined && (!Number.isFinite(value) || value < min || value > max || integer && !Number.isInteger(value))) throw new Error(`Invalid quality ${name}`);
  if (args.expectedCloseDate && (!/^\d{4}-\d{2}-\d{2}$/.test(args.expectedCloseDate) || !Number.isFinite(Date.parse(args.expectedCloseDate)))) throw new Error("Invalid expected close date");
}
export async function qualityScreen(args: QualityScreenArgs = {}) {
  validateQualityArgs(args);
  return withCachedData(async () => {
    const evaluatedAt = new Date().toISOString(), expected = settledUSSessionDate(evaluatedAt);
    if (args.expectedCloseDate && args.expectedCloseDate !== expected) throw new Error("Quality screen supports the latest settled close only");
    const settings = qualityDefaults(args); const themes = args.symbols || args.universe === "all" ? undefined : loadThemes();
    let members: string[] = [];
    try { members = args.symbols ?? (args.universe === "all" ? allSymbols() : Object.entries(themes!.universes).filter(([key]) => !key.startsWith("_") && key !== "inverse").flatMap(([, symbols]) => symbols)); } catch { /* Explicit coverage below, no refresh. */ }
    const symbols = [...new Set(members.map(s => s.toUpperCase()))].sort();
    const observedSessions = historyBars(config().benchmark).map(b => b.date).filter(d => d <= expected);
    const sessions = expectedHistorySessions(observedSessions, expected, observedSessions[0] ?? expected);
    const rows: any[] = [], memberCoverage: { symbol: string; eligibility: string; reasons: string[] }[] = [];
    let priceCovered = 0, accountingCached = 0, eligible = 0, unknown = 0;
    const budget = new EvidenceBudget();
    try {
      for (const symbol of symbols) {
        const reasons: string[] = [];
        const history = historyBars(symbol), status = barHistoryStatus(symbol, sessions);
        const technical = closingMeasures(history, expected, sessions);
        let cap: ReturnType<typeof reportedEquityEstimate> = absent("primary_common_share_evidence_unavailable"), profit: QualityMetric = absent("reported_ttm_income_unavailable"), fcf: QualityMetric = absent("validated_fcf_unavailable"), change: QualityMetric = absent("comparative_basic_shares_unavailable");
        let economics: ReturnType<typeof companyEconomics> | undefined, secCache: unknown;
        if ('close' in technical) {
          priceCovered++;
          try {
            const primary = await readFilingEvidence(symbol, budget);
            if (primary.filed > evaluatedAt.slice(0, 10)) throw new Error("Future filing");
            cap = reportedEquityEstimate(primary, symbol, technical.close!, expected);
            change = comparativeAverageShares(primary);
            let data: Companyfacts | undefined, fetchedAt: string | undefined;
            // The warm publishes a bounded, dated accounting snapshot beside the
            // primary cover. Avoid rereading decades of raw facts for every row.
            if (primary.companyfacts && primary.factsFetchedAt) {
              data = primary.companyfacts; fetchedAt = primary.factsFetchedAt;
            } else {
              const envelope = await cachedSecEnvelope(`companyfacts-${primary.cik}.json`, budget);
              data = await parseEvidence(envelope.text, "json", budget); fetchedAt = envelope.fetchedAt;
            }
            if (!data || Number(data.cik) !== Number(primary.cik) || !data.facts || !fetchedAt || !Number.isFinite(Date.parse(fetchedAt)) || Date.parse(fetchedAt) > Date.parse(evaluatedAt)) throw new Error("Dated Companyfacts unavailable");
            accountingCached++;
            economics = companyEconomics(data, { value: technical.close!, currency: "USD", asOf: expected, source: technical.provenance!.source! }, evaluatedAt.slice(0, 10));
            secCache = { fetchedAt, stale: Date.parse(evaluatedAt) - Date.parse(fetchedAt) > 12 * 3600_000, filingFetchedAt: primary.fetchedAt, source: primary.source };
            const netRefs = economics.ttm.netIncome.facts.map(id => economics!.evidence[id]!);
            const compatible = economics.reportingCurrency === "USD" && economics.ttm.end !== null && economics.ttm.end <= expected && new Set(netRefs.map(f => f.concept)).size === 1;
            profit = compatible ? { ...economics.ttm.netIncome, references: netRefs } : absent("ttm_income_basis_incompatible");
            const quarter: QualityMetric = { ...economics.ttm.freeCashFlow, references: economics.ttm.freeCashFlow.facts.map(id => economics!.evidence[id]!) };
            const bridge = compatible ? annualYtdFcf(data, economics.ttm.end!, evaluatedAt.slice(0, 10)) : absent("ttm_fcf_basis_incompatible");
            const sameInterval = 'start' in bridge && bridge.start === economics.ttm.start && 'end' in bridge && bridge.end === economics.ttm.end;
            fcf = compatible ? acceptedFcf(quarter, sameInterval ? bridge : absent("bridge_ttm_interval_unmatched")) : absent("ttm_fcf_basis_incompatible");
          } catch { reasons.push("bounded_cached_sec_evidence_unavailable"); }
        } else reasons.push(technical.reason!);
        for (const metric of [cap, profit]) if (metric.value === null) reasons.push(metric.reason ?? "eligibility_input_unknown");
        const eligibility = qualifyPrice(technical, cap, profit, settings);
        if (eligibility === "unknown") unknown++;
        if (eligibility === "match" || eligibility === "eligible") eligible++;
        memberCoverage.push({ symbol, eligibility, reasons: [...new Set(reasons)] });
        if (eligibility !== "match" || !('close' in technical)) continue;
        let calendar: unknown = { status: "unavailable", reason: "cached_earnings_unavailable" };
        try {
          const reports = await earnings(symbol);
          const future = reports.filter(e => e.reportDate >= sessionClock(evaluatedAt).date && e.reportedEPS === undefined).sort((a, b) => a.reportDate.localeCompare(b.reportDate))[0];
          calendar = { next: future ? { ...earningsDateEvidence(future), reportDate: future.reportDate } : null, coverage: earningsCoverage(reports), overdue: reports.filter(e => e.resultStatus === "past_date_no_provider_result").map(e => e.reportDate) };
        } catch { /* Optional calendar never removes a match. */ }
        const pe = strictRatio(cap, profit), pfcf = strictRatio(cap, fcf);
        const comparativeMetric = (key: "revenueGrowthPct" | "operatingMarginTrendPp") => economics
          ? { ...economics.ttm[key], references: economics.ttm[key].facts.map(id => {
            const f = economics!.evidence[id]!; return { ...f, source: economics!.filings[f.accession]?.source };
          }) } : absent(`${key}_unavailable`);
        const growth = comparativeMetric("revenueGrowthPct"), marginTrend = comparativeMetric("operatingMarginTrendPp");
        // The displayed percentage is rounded; a small positive reported change
        // must still count as growth when deciding the boolean flag.
        const revenueChange = economics && growth.value !== null
          ? economics.ttm.revenue.value! - economics.quarters.slice(-8, -4).reduce((n, q) => n + q.revenue.value!, 0) : undefined;
        rows.push({ symbol, company: economics?.company ?? symbol, ...technical, marketCap: cap, ttmPeriod: { start: economics?.ttm.start, end: economics?.ttm.end }, reportedTtmNetIncome: profit,
          revenueGrowthPct: growth, operatingMarginPct: economics?.ttm.operatingMarginPct ?? absent("margin_unavailable"), operatingMarginTrendPp: marginTrend,
          washoutWithRevenueGrowth: washoutGrowth(technical.close!, technical.closingHigh!, growth, revenueChange),
          freeCashFlow: fcf, priceEarnings: pe, priceFreeCashFlow: pfcf, averageBasicSharesChangePct: change, earnings: calendar, secCache,
          ...(args.detail ? { historyCoverage: status, accounting: economics ? { start: economics.ttm.start, end: economics.ttm.end, reportingCurrency: economics.reportingCurrency, coverage: economics.coverage } : null } : {}) });
      }
    } finally { budget.close(); }
    rows.sort((a, b) => a.distanceHighPct - b.distanceHighPct || a.symbol.localeCompare(b.symbol));
    const page = rows.slice(settings.offset, settings.offset + settings.limit);
    const round = (x: any): any => typeof x === "number" ? Math.round(x * 100) / 100 : Array.isArray(x) ? x.map(round) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, k === "references" ? args.detail ? v : undefined : round(v)])) : x;
    const counts: Record<string, number> = {};
    for (const c of memberCoverage) for (const reason of c.reasons) counts[reason] = (counts[reason] ?? 0) + 1;
    let washoutWarning: string | undefined;
    try {
      saveWashoutSnapshot({ evaluatedAt, asOf: expected,
        scope: { universe: args.symbols ? "explicit" : args.universe ?? "themes", symbols,
          minMarketCap: settings.minMarketCap, minBelowHighPct: settings.minBelowHighPct, nearSma200Pct: settings.nearSma200Pct },
        rows: rows.filter(r => r.washoutWithRevenueGrowth.value === true).map(r => ({ symbol: r.symbol, company: r.company,
          close: r.close, distanceHighPct: r.distanceHighPct, revenueGrowthPct: r.revenueGrowthPct.value })),
        coverage: { requestedUniqueMembers: symbols.length, priceCovered, accountingCached, eligibilityUnknown: unknown } });
    } catch { washoutWarning = "Washout snapshot was not saved; the screen below is still available."; }
    return { methodVersion: 1, evaluatedAt, asOf: expected, settings, universe: args.symbols ? { kind: "explicit" } : { kind: args.universe ?? "themes", builtAt: themes?.builtAt, basis: "Current local/theme membership, not historical constituents; survivorship limitations apply." },
      ...(washoutWarning ? { washoutWarning } : {}),
      coverage: { requestedUniqueMembers: symbols.length, priceCovered, accountingCached, sizeProfitEligible: eligible, eligibilityUnknown: unknown, priceMatches: rows.length, returned: page.length, omitted: rows.length - page.length, reasonCounts: counts, ...(args.detail ? { members: memberCoverage } : {}) },
      nextOffset: settings.offset + page.length < rows.length ? settings.offset + page.length : null, rows: round(page), access: "cache-only; no account, broker, paid credits or provider refresh", secWork: { bytes: budget.bytes, requests: budget.requests } };
  });
}

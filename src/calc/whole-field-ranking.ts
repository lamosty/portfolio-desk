import type { Bar } from "../data/bars";
import { companyEconomics, type Companyfacts, type XbrlFact } from "../data/fundamentals";
import type { PrimaryShareEvidence } from "../data/whole-field-primary";
import { rankingReportedFacts, annualAccountingFallback, reportedFinancialGroup, type FinancialReportingFact } from "./whole-field-reporting";

const day = (s: string) => Date.parse(s) / 864e5;
const span = (start: string, end: string) => day(end) - day(start) + 1;
const after = (s: string) => new Date(Date.parse(s) + 864e5).toISOString().slice(0, 10);
const validDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
const positive = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;
export const wholeFieldRound = (n: number | null) => n === null || !Number.isFinite(n) ? null : Math.round(n * 10000) / 10000;
type Fact = XbrlFact & { concept: string };
export type FlowResult = { value: number | null; basis: string; facts: Fact[]; reason?: string };
const missing = (reason: string): FlowResult => ({ value: null, basis: "unavailable", facts: [], reason });
function pick(facts: Fact[]): Fact | undefined {
  const filed = facts.map(f => f.filed).sort().at(-1), latest = facts.filter(f => f.filed === filed);
  return new Set(latest.map(f => f.val)).size === 1 ? latest[0] : undefined;
}
function reported(facts: Fact[]): FlowResult {
  const f = pick(facts);
  return f ? { value: f.val, basis: "reported", facts: [f] } : missing(facts.length ? "conflicting_reported_values" : "reported_period_unavailable");
}
function inputs(data: Companyfacts, tag: string, currency: string, asOf: string): Fact[] {
  return (data.facts["us-gaap"]?.[tag]?.units[currency] ?? []).filter(f => /^(10-K|10-Q|20-F|40-F|6-K)(\/A)?$/.test(f.form) && f.filed <= asOf && f.end <= asOf && Number.isFinite(f.val)
    && validDate(f.end) && validDate(f.filed) && (!f.start || validDate(f.start) && f.start <= f.end)).map(f => ({ ...f, concept: tag }));
}

/** Fiscal date arithmetic, never fy/fp/frame labels: a six/nine-month cash-flow
 * number is cumulative, and cannot be summed as if it were a single quarter. */
function quarterFlow(all: Fact[], start: string, end: string): FlowResult {
  const exact = all.filter(f => f.start === start && f.end === end);
  if (exact.length) return reported(exact);
  for (const longer of all.filter(f => f.start && f.start < start && f.end === end && span(f.start, f.end) <= 380).sort((a, b) => b.filed.localeCompare(a.filed))) {
    const long = pick(all.filter(f => f.start === longer.start && f.end === end));
    if (!long) return missing("conflicting_reported_values");
    const shorter = all.filter(f => f.start === long.start && after(f.end) === start && f.filed <= long.filed);
    const same = shorter.filter(f => f.accn === long.accn), short = pick(same.length ? same : shorter);
    if (!short) continue;
    if (!same.length && (new Set(shorter.map(f => f.val)).size > 1 || new Set(all.filter(f => f.start === long.start && f.end === end).map(f => f.val)).size > 1)) return missing("restated_cumulative_comparative_unmatched");
    return { value: long.val - short.val, basis: "cumulative difference", facts: [long, short] };
  }
  return missing("reported_quarter_unavailable");
}

export function wholeFieldTtmFlow(data: Companyfacts, tags: string[], currency: string | null, start: string | null, end: string | null, quarters: { start: string; end: string }[], asOf: string): FlowResult {
  if (!currency || !start || !end || span(start, end) < 350 || span(start, end) > 380) return missing("four_consecutive_quarters_unavailable");
  for (const tag of tags) {
    const all = inputs(data, tag, currency, asOf).filter(f => f.start);
    if (!all.some(f => f.end === end)) continue;
    const exact = all.filter(f => f.start === start && f.end === end);
    if (exact.length) return reported(exact);
    // TTM = prior full fiscal year + current YTD - matching prior YTD.
    let bridge: FlowResult | undefined;
    for (const cur of all.filter(f => f.end === end && f.start! > start).sort((a, b) => b.filed.localeCompare(a.filed))) {
      const current = pick(all.filter(f => f.start === cur.start && f.end === end));
      if (!current) { bridge = missing("conflicting_reported_values"); break; }
      const annuals = all.filter(f => f.start && span(f.start, f.end) >= 350 && span(f.start, f.end) <= 380 && after(f.end) === cur.start);
      for (const annualEnd of [...new Set(annuals.map(f => f.end))]) {
        const annual = pick(annuals.filter(f => f.end === annualEnd));
        if (!annual) continue;
        const priors = all.filter(f => f.start === annual.start && after(f.end) === start && f.filed <= current.filed);
        const same = priors.filter(f => f.accn === current.accn), prior = pick(same.length ? same : priors);
        if (!prior || Math.abs(span(current.start!, end) - span(prior.start!, prior.end)) > 10) continue;
        if (!same.length && (new Set(priors.map(f => f.val)).size > 1 || new Set(all.filter(f => f.start === current.start && f.end === current.end).map(f => f.val)).size > 1)) { bridge = missing("restated_cumulative_comparative_unmatched"); break; }
        bridge = { value: annual.val + current.val - prior.val, basis: "annual + current YTD - prior YTD", facts: [annual, current, prior] }; break;
      }
      if (bridge) break;
    }
    const qs = quarters.filter(q => q.start >= start && q.end <= end);
    const consecutive = qs.length === 4 && qs[0]!.start === start && qs.at(-1)!.end === end && qs.slice(1).every((q, i) => q.start === after(qs[i]!.end));
    const values = consecutive ? qs.map(q => quarterFlow(all, q.start, q.end)) : [];
    const sum = values.length === 4 && values.every(v => v.value !== null) ? values.reduce((n, v) => n + v.value!, 0) : null;
    if (bridge?.value !== undefined && bridge.value !== null) {
      if (sum !== null && Math.abs(sum - bridge.value) > Math.max(1, Math.abs(sum) * 1e-8)) return missing("quarter_annual_ytd_conflict");
      return bridge;
    }
    if (bridge?.reason === "restated_cumulative_comparative_unmatched" || bridge?.reason === "conflicting_reported_values") return bridge;
    if (sum !== null) return { value: sum, basis: "four consecutive fiscal quarters", facts: values.flatMap(v => v.facts) };
    return missing(values.find(v => v.reason)?.reason ?? "reported_ttm_period_unavailable");
  }
  return missing("reported_cash_flow_concept_unavailable");
}

export function financialExclusion(sic: string | null, evidence: FinancialReportingFact[] = []): string | null { return reportedFinancialGroup(sic,evidence); }

export function wholeFieldAccounting(original: Companyfacts, asOf: string, primary?: PrimaryShareEvidence | null) {
  if(primary&&primary.filed>asOf)primary=undefined;
  const prepared=rankingReportedFacts(original), data=prepared.data;
  const e = companyEconomics(data, undefined, asOf, { maxQuarterDays: 120, foreignForms:true }), latest = e.quarters.at(-1), period = e.ttm;
  const ocf = wholeFieldTtmFlow(data, ["NetCashProvidedByUsedInOperatingActivities", "NetCashProvidedByUsedInOperatingActivitiesContinuingOperations"], e.reportingCurrency, period.start, period.end, e.quarters, asOf);
  // ProductiveAssets is the SEC standard total for capital improvements,
  // equipment, software and intangibles. Prefer that reported total when active;
  // adding its PPE/software subcomponents again would double count spending.
  const capex = wholeFieldTtmFlow(data, ["PaymentsToAcquireProductiveAssets", "PaymentsToAcquirePropertyPlantAndEquipment"], e.reportingCurrency, period.start, period.end, e.quarters, asOf);
  const fcf = ocf.value !== null && capex.value !== null && capex.value >= 0 ? ocf.value - capex.value : null;
  const shares = ["dei", "us-gaap"].flatMap(ns => (data.facts[ns]?.[ns === "dei" ? "EntityCommonStockSharesOutstanding" : "CommonStockSharesOutstanding"]?.units.shares ?? []).map(f => ({ ...f, concept: `${ns}:outstanding` })))
    .filter(f => !f.start && validDate(f.end) && validDate(f.filed) && f.end <= asOf && f.filed <= asOf && /^(10-K|10-Q|20-F|40-F|6-K)(\/A)?$/.test(f.form) && positive(f.val));
  const countDate = shares.map(f => f.end).sort().at(-1), atDate = shares.filter(f => f.end === countDate), dei = atDate.filter(f => f.concept.startsWith("dei:"));
  const count = pick(dei.length ? dei : atDate);
  const primaryCount=primary?.count&&primary.count.date<=asOf&&primary.count.filed<=asOf?primary.count:null;
  const rawChange=e.ttm.shareCountChangePct.value;
  const extremeRaw=rawChange!==null&&Math.abs(rawChange)>50;
  const chosenCount=primaryCount?.count??(extremeRaw?null:count?.val??null);
  const foreign=Object.values(original.facts).flatMap(t=>Object.values(t)).some(c=>Object.values(c.units).some(fs=>fs.some(f=>/^(20-F|40-F|6-K)$/.test(f.form))));
  const ratio=primary?.conversionPublishedOn&&primary.conversionPublishedOn>asOf?null:primary?.ordinaryPerListedUnit??(foreign?null:1);
  const revenue = e.ttm.revenue.value, quarterGrowth = latest?.revenueGrowthPct.value ?? null, growth = e.ttm.revenueGrowthPct.value;
  const debt = e.valuation.debt.value, cash = e.valuation.cash.value;
  const factRefs = [...ocf.facts, ...capex.facts, ...(count ? [count] : [])];
  const evidence = [...new Set([...Object.values(e.filings).map(f => f.source), ...factRefs.map(f => `https://www.sec.gov/Archives/edgar/data/${Number(data.cik)}/${f.accn.replaceAll("-", "")}/${f.accn}-index.html`)])];
  const missingReasons: Record<string, string> = {};
  if (ocf.reason) missingReasons.operatingCashFlowTtm = ocf.reason;
  if (capex.reason) missingReasons.capitalSpendingTtm = capex.reason;
  for (const key of ["revenueGrowthPct", "operatingMarginPct", "shareCountChangePct"] as const) {
    const metric = e.ttm[key];
    if (metric.value === null) missingReasons[key] = metric.reason ?? "reported_comparative_unavailable";
  }
  if(primary?.changePct!==null&&primary?.changePct!==undefined) delete missingReasons.shareCountChangePct;
  if (debt === null || cash === null) missingReasons.netDebt = "matched_reported_debt_and_cash_unavailable";
  if (capex.value !== null && capex.value < 0) missingReasons.freeCashFlowTtm = "negative_capital_spending_sign";
  return { company: e.company, currency: e.reportingCurrency, filingPeriodStart: period.start, filingPeriodEnd: period.end, latestQuarterEnd: latest?.end ?? null,
    accountingBasis:prepared.basis,accountingFallback:period.end?null:annualAccountingFallback(original,asOf),
    reportedQuarters: e.quarters.filter(q => q.revenue.value !== null).length, sharesOutstanding:chosenCount,rawSharesOutstanding:count?.val??null,listedEquivalentShares:chosenCount!==null&&ratio!==null?chosenCount/ratio:null,ordinaryPerListedUnit:ratio,
    shareClasses:primaryCount?.classes??{},sharesBasis:primaryCount?.basis??"Companyfacts entity-wide reported count; primary verification unavailable",shareCountSources:[...(primaryCount?[primaryCount.source]:[]),...(primary?.conversionSource?[primary.conversionSource]:[])],listingUnitEvidenceDate:primary?.conversionPublishedOn??primary?.count?.filed??null,
    sharesDate: primaryCount?.date??count?.end ?? null, sharesFiled:primaryCount?.filed??count?.filed ?? null,
    revenueTtm: revenue, revenueGrowthPct: growth, latestQuarterRevenueGrowthPct: quarterGrowth, accelerationPctPoints: growth === null || quarterGrowth === null ? null : quarterGrowth - growth,
    operatingMarginPct: e.ttm.operatingMarginPct.value, operatingCashFlowTtm: ocf.value, capitalSpendingTtm: capex.value, freeCashFlowTtm: fcf,
    freeCashFlowMarginPct: fcf !== null && positive(revenue) ? 100 * fcf / revenue : null, reportedNetIncomeTtm: e.ttm.netIncome.value,
    netDebt: debt !== null && cash !== null ? debt - cash : null, shareCountChangePct: primary?primary.changePct:extremeRaw?null:rawChange,rawShareCountChangePct:rawChange, shareCountBasis: primary?primary.changeBasis:e.ttm.shareCountChangePct.basis,
    cashFlowBasis: `Operating cash flow minus reported ${capex.facts[0]?.concept === "PaymentsToAcquireProductiveAssets" ? "productive-asset capital spending, including software and intangibles" : "property, plant and equipment cash spending"}; ${ocf.basis}; capex: ${capex.basis}.`,
    missing: missingReasons,
    filingSources: evidence };
}
export type WholeFieldAccounting = ReturnType<typeof wholeFieldAccounting>;

/** Missing history is a visible column gap, never an additional financial gate. */
export function wholeFieldTechnicals(rows: Bar[], through: string, sessions: string[]) {
  const history = rows.filter(b => b.date <= through && b.complete !== false).sort((a, b) => a.date.localeCompare(b.date));
  const last = history.at(-1), missing: Record<string, string> = {};
  const priceOkay = last && positive(last.close) && last.provenance?.currency === "USD" && last.provenance?.session === "regular" && last.provenance.source && last.provenance.source !== "local-history-unknown" && last.provenance.calendar !== "venue_unverified";
  if (!priceOkay) missing.close = "dated_usd_regular_close_unavailable";
  const close = priceOkay ? last.close : null;
  const window = (n: number) => {
    const xs = history.slice(-n), dates = sessions.filter(d => d <= (last?.date ?? through)).slice(-n);
    if (!priceOkay || xs.length !== n || dates.length !== n || xs.some((b, i) => b.date !== dates[i] || !positive(b.close) || b.provenance?.session !== "regular" || b.provenance?.currency !== "USD" || b.provenance.calendar === "venue_unverified")
      || new Set(xs.map(b => b.provenance?.adjustment)).size !== 1 || !xs[0]?.provenance?.adjustment || xs[0]?.provenance?.adjustment === "unknown") return null;
    return xs;
  };
  const highWindow = window(252), ma20 = window(20), ma50 = window(50), maWindow = window(200), r20 = window(21), r60 = window(61);
  for (const [key, xs] of [["drawdownPct", highWindow], ["distanceSma20Pct", ma20], ["distanceSma50Pct", ma50], ["distanceSma200Pct", maWindow], ["return20Pct", r20], ["return60Pct", r60]] as const) if (!xs) missing[key] = "complete_comparable_session_window_unavailable";
  const high = highWindow?.reduce((a, b) => b.close > a.close ? b : a);
  const distance = (xs: Bar[] | null) => close !== null && xs ? 100 * (close / (xs.reduce((n, b) => n + b.close, 0) / xs.length) - 1) : null;
  return { close, closeDate: last?.date ?? null, priceCurrency: last?.provenance?.currency ?? null, priceSource: last?.provenance?.source ?? null,
    closingHighDate: high?.date ?? null, drawdownPct: close !== null && high ? 100 * (1 - close / high.close) : null,
    return20Pct: close !== null && r20 ? 100 * (close / r20[0]!.close - 1) : null, return60Pct: close !== null && r60 ? 100 * (close / r60[0]!.close - 1) : null,
    distanceSma20Pct: distance(ma20), distanceSma50Pct: distance(ma50), distanceSma200Pct: distance(maWindow),
    missing, staleClose: last?.date !== through };
}
export type WholeFieldTechnicals = ReturnType<typeof wholeFieldTechnicals>;

/** This is an anchored daily typical-price/observed-volume proxy, not an intraday
 * execution VWAP. After-close earnings start on the next session; unknown event
 * timing must not invent whether that day's trading precedes the announcement. */
export function wholeFieldAnchoredVwap(rows: Bar[], through: string | null, sessions: string[], anchorDate: string | null, timing: "before-open" | "after-close" | "session" | "unknown") {
  const unavailable = (reason: string, startDate: string | null = null) => ({ anchorDate, startDate, value: null as number | null, reason: reason as string | null });
  if (!anchorDate || !validDate(anchorDate) || !through || anchorDate > through) return unavailable("anchor_date_unavailable");
  if (timing === "unknown") return unavailable("anchor_timing_unavailable");
  const start = sessions.find(d => timing === "after-close" ? d > anchorDate : d >= anchorDate);
  if (!start || start > through || anchorDate < (sessions[0] ?? through)) return unavailable("anchor_session_unavailable");
  const dates = sessions.filter(d => d >= start && d <= through), bars = rows.filter(b => b.date >= start && b.date <= through);
  if (!dates.length || dates.at(-1) !== through || bars.length !== dates.length || bars.some((b, i) => b.date !== dates[i])) return unavailable("anchor_window_sessions_missing", start);
  if (new Set(bars.map(b => b.provenance?.adjustment)).size !== 1 || !bars[0]?.provenance?.adjustment || bars[0]?.provenance?.adjustment === "unknown") return unavailable("anchor_price_basis_unavailable", start);
  if (bars.some(b => b.complete === false || b.volumeComplete !== true || !positive(b.high) || !positive(b.low) || !positive(b.close) || b.high < Math.max(b.low!, b.close) || b.low! > b.close
    || typeof b.volume !== "number" || !Number.isFinite(b.volume) || b.volume < 0 || !b.provenance?.volumeBasis || b.provenance.volumeBasis === "unknown" || b.provenance?.currency !== "USD" || b.provenance.session !== "regular" || b.provenance.calendar === "venue_unverified")) return unavailable("anchor_observed_ohlcv_unavailable", start);
  const volume = bars.reduce((n, b) => n + b.volume!, 0);
  if (!positive(volume)) return unavailable("anchor_volume_nonpositive", start);
  return { anchorDate, startDate: start, value: bars.reduce((n, b) => n + (b.high! + b.low! + b.close) / 3 * b.volume!, 0) / volume, reason: null as string | null };
}

export function wholeFieldGate(cap: number | null, quarters: number | null, fcf: number | null): { status: "gated" | "excluded" | "gap"; reasons: string[] } {
  cap = cap !== null && Number.isFinite(cap) ? cap : null;
  quarters = quarters !== null && Number.isFinite(quarters) ? quarters : null;
  fcf = fcf !== null && Number.isFinite(fcf) ? fcf : null;
  const failed = [cap !== null && cap < 20e9 ? "market_value_below_20bn" : "", quarters !== null && quarters < 5 ? "fewer_than_five_reported_quarters" : "", fcf !== null && fcf <= 0 ? "nonpositive_ttm_free_cash_flow" : ""].filter(Boolean);
  const unknown = [cap === null ? "market_value_unavailable" : "", quarters === null ? "reported_quarters_unavailable" : "", fcf === null ? "ttm_free_cash_flow_unavailable" : ""].filter(Boolean);
  return { status: failed.length ? "excluded" : unknown.length ? "gap" : "gated", reasons: [...failed, ...unknown] };
}

/** Midrank percentiles: equal values get equal ranks; a singleton/all-tied field
 * gets 50. Null is never zero and never enters the percentile denominator. */
export function percentileRanks(values: (number | null)[]): (number | null)[] {
  const sorted = values.filter((n): n is number => n !== null && Number.isFinite(n)).sort((a, b) => a - b);
  const ranks = new Map<number, number>();
  for (let i = 0; i < sorted.length;) { let j = i + 1; while (sorted[j] === sorted[i] && j < sorted.length) j++; ranks.set(sorted[i]!, sorted.length === 1 ? 50 : 100 * ((i + j - 1) / 2) / (sorted.length - 1)); i = j; }
  return values.map(n => n === null ? null : ranks.get(n) ?? null);
}
export type Rankable = { symbol: string; revenueGrowthPct: number | null; freeCashFlowMarginPct: number | null; freeCashFlowYieldPct: number | null; drawdownPct: number | null };
export function rankWholeField<T extends Rankable>(rows: T[]) {
  const revenue = percentileRanks(rows.map(r => r.revenueGrowthPct)), margin = percentileRanks(rows.map(r => r.freeCashFlowMarginPct)), cheapness = percentileRanks(rows.map(r => r.freeCashFlowYieldPct)), drawdown = percentileRanks(rows.map(r => r.drawdownPct));
  return rows.map((row, i) => {
    const ranks = [revenue[i] ?? null, margin[i] ?? null, cheapness[i] ?? null, drawdown[i] ?? null];
    return { ...row, revenueGrowthRank: ranks[0] ?? null, freeCashFlowMarginRank: ranks[1] ?? null, cheapnessRank: ranks[2] ?? null, drawdownRank: ranks[3] ?? null, totalScore: ranks.every(n => n !== null) ? ranks.reduce<number>((s, n) => s + n!, 0) / 4 : null };
  }).sort((a, b) => (b.totalScore ?? -Infinity) - (a.totalScore ?? -Infinity) || a.symbol.localeCompare(b.symbol)).map((r, i, all) => ({ ...r, rank: r.totalScore === null ? null : all.findIndex(x => x.totalScore === r.totalScore) + 1 }));
}

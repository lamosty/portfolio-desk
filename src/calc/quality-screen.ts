import type { Bar } from "../data/bars";
import type { Companyfacts, XbrlFact } from "../data/fundamentals";
import type { FilingEvidence } from "../data/sec-evidence";
import type { EvidenceFact } from "../data/sec-evidence-worker";

export type QualityMetric = { value: number | null; reason?: string; basis?: string; references?: unknown[] };
export const absent = (reason: string): QualityMetric => ({ value: null, reason });
const validDate = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d;
const day = (d: string) => Date.parse(d) / 864e5;
const span = (start: string, end: string) => day(end) - day(start) + 1;
const after = (d: string) => new Date(Date.parse(d) + 864e5).toISOString().slice(0, 10);
const positive = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;
export function closingMeasures(rows: Bar[], expected: string, sessions: string[]) {
  const window = rows.slice(-252);
  if (window.length !== 252 || window.at(-1)?.date !== expected) return { reason: "252_complete_current_closes_unavailable" };
  const dates = window.map(b => b.date);
  const wanted = sessions.filter(d => d <= expected).slice(-252);
  if (wanted.length !== 252 || wanted.some((d, i) => d !== dates[i])) return { reason: "closing_window_sessions_missing" };
  if (window.some(b => !positive(b.close) || b.complete === false || b.provenance?.session !== "regular" || b.provenance?.currency !== "USD" || !b.provenance.source || b.provenance.source === "local-history-unknown" || b.provenance.calendar === "venue_unverified" || !b.provenance.adjustment || b.provenance.adjustment === "unknown")) return { reason: "closing_basis_unverified" };
  const sources = [...new Set(window.map(b => b.provenance!.source))];
  // These collectors declare the same price basis. A provider handoff is not
  // a corporate-action change; unidentified cross-provider splices still fail.
  const compatibleHandoff = sources.every(s => ["ibkr-tws-historical-bars", "marketdata-app"].includes(s))
    && window.every(b => b.provenance!.adjustment === "split-adjusted price; dividends unadjusted");
  if (new Set(window.map(b => b.provenance!.adjustment)).size !== 1 || sources.length !== 1 && !compatibleHandoff || new Set(dates).size !== 252) return { reason: "closing_basis_conflict" };
  const close = window.at(-1)!.close;
  const highBar = window.reduce((a, b) => b.close > a.close ? b : a);
  const mean = (n: number) => window.slice(-n).reduce((s, b) => s + b.close, 0) / n;
  const sma200 = mean(200), sma50 = mean(50);
  return { close, date: expected, closingHigh: highBar.close, highDate: highBar.date, belowHighPct: 100 * (1 - close / highBar.close), distanceHighPct: 100 * (close / highBar.close - 1), sma200, sma50,
    distanceSma200Pct: 100 * (close / sma200 - 1), distanceSma50Pct: 100 * (close / sma50 - 1), provenance: window.at(-1)!.provenance, window: { count: 252, first: dates[0], last: expected } };
}
export type PrimarySplit = { effectiveDate: string; newShares: number; oldShares: number; source: string; alreadyRestated?: boolean };
function sharesUnit(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const u = value as { kind?: unknown; numerator?: { namespace: string; name: string }[]; denominator?: unknown[] };
  return u.kind === "product" && Array.isArray(u.numerator) && u.numerator.length === 1 && Array.isArray(u.denominator) && u.denominator.length === 0
    && u.numerator[0]?.namespace === "http://www.xbrl.org/2003/instance" && u.numerator[0]?.name === "shares";
}
function facts(e: FilingEvidence, name: string) { return e.document.facts.filter(f => f.concept === name && !f.nil); }
function primaryDate(text: string): string | undefined {
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return validDate(text) ? text : undefined;
  const match = text.match(/^(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2}),\s+(\d{4})$/);
  if (!match) return undefined;
  const month = ["January","February","March","April","May","June","July","August","September","October","November","December"].indexOf(match[1]!) + 1;
  const value = `${match[3]}-${String(month).padStart(2,"0")}-${match[2]!.padStart(2,"0")}`;
  return validDate(value) ? value : undefined; // Civil filing dates never inherit the host time zone.
}
function commonTitle(value: string) {
  return /^(?:(?:class\s+\S+|(?:non-)?voting)\s+)*(?:common\s+(?:stock|shares)|ordinary\s+shares)\b/i.test(value.trim())
    && !/warrant|rights?\b|depositary|preferred|units?\b|convertible|notes?\b/i.test(value);
}
function plain(text: string) { return text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "); }
export function disclosedSplits(e: FilingEvidence): { splits: PrimarySplit[]; unresolved: boolean; unresolvedDates: (string | null)[]; invalidChronology: boolean } {
  const notes = e.document.facts.filter(f => typeof f.value === "string" && /split/i.test(String(f.value))).map(f => ({ text: plain(String(f.value)), primaryNote: /^us-gaap:(?:EarningsPerShare|StockSplit|StockholdersEquity|CommonStock).*TextBlock$/.test(f.concept) }));
  const splits: PrimarySplit[] = [], unresolvedDates: (string | null)[] = []; let invalidChronology = false;
  for (const note of notes) for (const sentence of note.text.split(/(?<=[.!?])\s+/)) {
    if (!/\b(?:effected|completed|effective)\b/i.test(sentence) || !/\b(?:stock\s+split|reverse\s+(?:stock\s+)?split)\b/i.test(sentence)) continue;
    const rawDates = [...sentence.matchAll(/\b(?:\d{4}-\d{2}-\d{2}|(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},\s+\d{4})\b/g)].map(m => m[0]);
    const dates = [...new Set(rawDates.map(d => primaryDate(d) ?? "").filter(validDate))];
    const ratios = [...sentence.matchAll(/\b(\d+)-for-(\d+)\b/gi)];
    const issuerAction = /\b(?:the company|the registrant|we)\s+(?:has\s+)?(?:effected|completed)\b/i.test(sentence);
    if (note.primaryNote && issuerAction && dates.length === 1 && (dates[0]! > e.filed || Date.parse(dates[0]!) > Date.parse(e.fetchedAt))) invalidChronology = true;
    if (note.primaryNote && issuerAction && dates.length === 1 && dates[0]! <= e.filed && Date.parse(e.filed) <= Date.parse(e.fetchedAt) && ratios.length === 1 && positive(Number(ratios[0]![1])) && positive(Number(ratios[0]![2]))) splits.push({ effectiveDate: dates[0]!, newShares: Number(ratios[0]![1]), oldShares: Number(ratios[0]![2]), source: e.source });
    else unresolvedDates.push(dates.length === 1 ? dates[0]! : null);
  }
  const unique = [...new Map(splits.map(s => [JSON.stringify([s.effectiveDate, s.newShares, s.oldShares]), s])).values()];
  return { splits: unique, unresolved: unresolvedDates.length > 0, unresolvedDates, invalidChronology };
}
export function reportedEquityEstimate(e: FilingEvidence, symbol: string, price: number, priceDate: string, splits = disclosedSplits(e).splits): QualityMetric & { count?: number; rawCount?: number; countDate?: string; countAgeDays?: number; filed?: string; currency?: string; caveat?: string } {
  if (!positive(price) || !validDate(priceDate) || !validDate(e.filed) || !Number.isFinite(Date.parse(e.fetchedAt)) || Date.parse(e.filed) > Date.parse(e.fetchedAt) || e.symbol !== symbol || !/^(10-K|10-Q)$/.test(e.form)) return absent("primary_cover_unavailable");
  const cs = e.document.contexts, units = e.document.units;
  if (Object.values(cs).some(c => Number(c.cik) !== Number(e.cik))) return absent("primary_cik_conflict");
  const named = (name: string) => facts(e, `dei:${name}`);
  const oneString = (name: string) => [...new Set(named(name).map(f => f.value))];
  if (oneString("DocumentType").length !== 1 || oneString("DocumentType")[0] !== e.form || oneString("EntityCentralIndexKey").some(v => Number(v) !== Number(e.cik))) return absent("cover_document_identity_unknown");
  if (oneString("EntityCentralIndexKey").length !== 1) return absent("cover_document_identity_unknown");
  if (e.document.facts.some(f => f.concept === "dei:EntityCommonStockSharesOutstanding" && f.nil)) return absent("outstanding_count_nil_conflict");
  const counts = named("EntityCommonStockSharesOutstanding");
  if (!counts.length || counts.some(f => !cs[f.context] || Object.keys(cs[f.context]!.dimensions).length || cs[f.context]!.start || !sharesUnit(units[f.unit ?? ""]) || !positive(f.value))) return absent("single_common_class_unverified");
  const latest = counts.map(f => cs[f.context]!.end).sort().at(-1)!;
  const current = counts.filter(f => cs[f.context]!.end === latest);
  if (oneString("DocumentPeriodEndDate").length !== 1 || !validDate(String(oneString("DocumentPeriodEndDate")[0])) || new Set(current.map(f => f.value)).size !== 1 || latest > priceDate || latest > e.filed || latest < String(oneString("DocumentPeriodEndDate")[0])) return absent("outstanding_count_date_or_value_conflict");
  const tickers = named("TradingSymbol").filter(f => f.value === symbol);
  const securityKey = (f: EvidenceFact) => JSON.stringify(Object.entries(cs[f.context]!.dimensions).sort());
  const matches = tickers.filter(t => {
    const key = securityKey(t);
    const titles = [...named("Security12bTitle"), ...named("Security12gTitle")].filter(f => securityKey(f) === key);
    const exchanges = named("SecurityExchangeName").filter(f => securityKey(f) === key);
    return titles.length > 0 && titles.every(f => commonTitle(String(f.value))) && exchanges.length > 0 && exchanges.every(f => /NASDAQ|New York Stock Exchange|NYSE|NYSE American|NYSE Arca/i.test(String(f.value)));
  });
  if (matches.length !== 1) return absent("requested_common_share_mapping_unverified");
  const allCommon = [...named("Security12bTitle"), ...named("Security12gTitle")].filter(f => commonTitle(String(f.value)));
  const titleIdentity = (f: EvidenceFact) => `${securityKey(f)}:${plain(String(f.value)).trim().toLowerCase()}`;
  if (new Set(allCommon.map(titleIdentity)).size !== 1) return absent("contradictory_common_class_titles");
  if (new Set(allCommon.map(securityKey)).size > 1 || allCommon.some(f => /depositary|preferred/i.test(String(f.value)))) return absent("multiple_common_classes_unsupported");
  let normalized = current[0]!.value as number;
  const used: PrimarySplit[] = [];
  if (disclosedSplits(e).invalidChronology) return absent("completed_split_chronology_impossible");
  if (disclosedSplits(e).unresolvedDates.some(d => d === null || d >= latest && d <= priceDate)) return absent("known_split_basis_unresolved");
  const events = new Map<string, PrimarySplit>();
  for (const s of splits) {
    const prior = events.get(s.effectiveDate);
    if (prior && (prior.newShares / prior.oldShares !== s.newShares / s.oldShares || !!prior.alreadyRestated !== !!s.alreadyRestated)) return absent("split_evidence_conflict");
    if (prior) continue;
    events.set(s.effectiveDate, s);
    if (!validDate(s.effectiveDate) || s.effectiveDate > e.filed || Date.parse(s.effectiveDate) > Date.parse(e.fetchedAt) || !positive(s.newShares) || !positive(s.oldShares) || !s.source.startsWith(`https://www.sec.gov/Archives/edgar/data/${Number(e.cik)}/`)) return absent("split_evidence_invalid");
    if (s.effectiveDate === latest) return absent("same_day_split_basis_ambiguous");
    if (s.effectiveDate > latest && s.effectiveDate <= priceDate && !s.alreadyRestated) { normalized *= s.newShares / s.oldShares; used.push(s); }
  }
  if (!positive(normalized) || !positive(normalized * price)) return absent("equity_estimate_invalid");
  return { value: normalized * price, count: normalized, rawCount: current[0]!.value as number, countDate: latest, countAgeDays: day(priceDate) - day(latest), filed: e.filed, currency: "USD", basis: "settled close × dated reported issuer-wide outstanding common shares", references: [e.source, ...current, ...used], caveat: "Reported-count estimate; later issuance/buybacks may change actual outstanding shares. Bounded evidence does not prove absence of every corporate action." };
}
export function comparativeAverageShares(e: FilingEvidence): QualityMetric {
  if (!validDate(e.filed) || !Number.isFinite(Date.parse(e.fetchedAt)) || Date.parse(e.filed) > Date.parse(e.fetchedAt) || disclosedSplits(e).invalidChronology) return absent("eps_presentation_chronology_unverified");
  const fs = facts(e, "us-gaap:WeightedAverageNumberOfSharesOutstandingBasic").filter(f => positive(f.value) && sharesUnit(e.document.units[f.unit ?? ""]) && !Object.keys(e.document.contexts[f.context]!.dimensions).length);
  const periods = fs.map(f => ({ f, c: e.document.contexts[f.context]! })).filter(x => x.c.start && span(x.c.start, x.c.end) >= 70 && span(x.c.start, x.c.end) <= 300);
  const end = periods.map(p => p.c.end).sort().at(-1);
  const candidates = periods.filter(p => p.c.end === end).sort((a, b) => span(a.c.start!, a.c.end) - span(b.c.start!, b.c.end));
  for (const p of candidates) {
    const epsNotes = e.document.facts.filter(f => /^us-gaap:EarningsPerShare.*TextBlock$/.test(f.concept) && !f.nil && typeof f.value === "string").filter(f => {
      const c = e.document.contexts[f.context];
      return c?.start && span(c.start, c.end) <= 380 && c.start <= p.c.start! && c.end === p.c.end && Number(c.cik) === Number(e.cik) && JSON.stringify(c.dimensions) === JSON.stringify(p.c.dimensions);
    }).map(f => plain(String(f.value)));
    const splitKnown = e.document.facts.some(f => /^us-gaap:(?:EarningsPerShare|StockSplit|StockholdersEquity|CommonStock).*TextBlock$/.test(f.concept) && typeof f.value === "string" && /split/i.test(f.value));
    if (splitKnown) {
      const issuerBasis = epsNotes.some(note => note.split(/(?<=[.!?])\s+/).some(sentence =>
        /^(?:the (?:company|registrant)(?:['’]s)?|our|we|all (?:prior|comparative)(?:[- ]period)?|shares and earnings per share|share and per-share)/i.test(sentence.trim())
        && /shares?|per[- ]share/i.test(sentence) && /(?:retrospectively|retroactively).{0,100}(?:revised|adjusted|restated)/i.test(sentence)
        && !/\b(?:customer|subsidiary|not|unestablished|other entity)\b/i.test(sentence)));
      if (!issuerBasis) continue;
    }
    const prior = periods.filter(x => x.c.start && day(p.c.end) - day(x.c.end) >= 350 && day(p.c.end) - day(x.c.end) <= 380 && Math.abs(span(p.c.start!, p.c.end) - span(x.c.start, x.c.end)) <= 8);
    if (prior.length === 1 && candidates.filter(x => x.c.start === p.c.start && x.c.end === p.c.end).every(x => x.f.value === p.f.value)) return { value: 100 * ((p.f.value as number) / (prior[0]!.f.value as number) - 1), basis: `${span(p.c.start!, p.c.end) <= 110 ? "quarterly" : "YTD"} reported comparative weighted-average basic shares change; same accession/presentation, not outstanding count or buyback attribution`, references: [e.source, p.f, prior[0]!.f] };
  }
  return absent("matched_same_filing_basic_share_comparison_unavailable");
}
export type FlowFact = XbrlFact & { concept: string; unit: string };
export function flowFacts(data: Companyfacts, asOf: string): FlowFact[] {
  const rows: FlowFact[] = [];
  for (const [concept, obj] of Object.entries(data.facts?.["us-gaap"] ?? {})) for (const [unit, fs] of Object.entries(obj.units)) for (const f of fs) if (f.start && validDate(f.start) && validDate(f.end) && validDate(f.filed) && f.filed <= asOf && f.end <= asOf && /^\d{10}-\d{2}-\d{6}$/.test(f.accn) && Number.isFinite(f.val) && /^(10-Q|10-K)(\/A)?$/.test(f.form)) rows.push({ ...f, concept, unit });
  return rows;
}
const OC = "NetCashProvidedByUsedInOperatingActivities", PPE = "PaymentsToAcquirePropertyPlantAndEquipment", SW = "PaymentsToDevelopSoftware";
export function annualYtdFcf(data: Companyfacts, targetEnd: string, asOf: string): QualityMetric & { start?: string; end?: string } {
  const all = flowFacts(data, asOf).filter(f => f.unit === "USD");
  const software = flowFacts(data, asOf).some(f => f.concept === SW);
  const current = all.filter(f => f.concept === OC && f.end === targetEnd && span(f.start!, f.end) >= 70 && span(f.start!, f.end) <= 300).sort((a, b) => a.start!.localeCompare(b.start!) || b.filed.localeCompare(a.filed));
  const pick = (concept: string, start: string, end: string, accession?: string) => {
    const fs = all.filter(f => f.concept === concept && f.start === start && f.end === end && (!accession || f.accn === accession));
    const filed = fs.map(f => f.filed).sort().at(-1); const last = fs.filter(f => f.filed === filed);
    if (!last.length || new Set(last.map(f => f.val)).size !== 1 || last.some(f => /\/A$/.test(f.form))) return undefined;
    return last[0];
  };
  for (const c of current) {
    const annuals = all.filter(f => f.concept === OC && span(f.start!, f.end) >= 350 && span(f.start!, f.end) <= 380 && after(f.end) === c.start).sort((a, b) => b.filed.localeCompare(a.filed));
    for (const a of annuals) {
      const old = all.filter(f => f.concept === OC && f.start === a.start && f.end < a.end && f.accn === c.accn && Math.abs(span(f.start!, f.end) - span(c.start!, c.end)) <= 8);
      if (old.length !== 1 || span(after(old[0]!.end), c.end) < 350 || span(after(old[0]!.end), c.end) > 380) continue;
      const refs: FlowFact[] = []; let total = 0, valid = true;
      for (const concept of [OC, PPE, ...(software ? [SW] : [])]) {
        const af = pick(concept, a.start!, a.end, a.accn), cf = pick(concept, c.start!, c.end, c.accn), pf = pick(concept, old[0]!.start!, old[0]!.end, c.accn);
        const history = all.filter(f => f.concept === concept && (f.start === a.start && f.end === a.end || f.start === old[0]!.start && f.end === old[0]!.end));
        // No hidden restatement bridge: changed cross-accession presentations stay unknown.
        if (!af || !cf || !pf || history.some(f => f.start === af.start && f.end === af.end && f.val !== af.val || f.start === pf.start && f.end === pf.end && f.val !== pf.val) || concept !== OC && [af, cf, pf].some(f => f.val < 0)) { valid = false; break; }
        const bridged = af.val + cf.val - pf.val;
        if (concept !== OC && bridged < 0) { valid = false; break; }
        refs.push(af, cf, pf); total += (concept === OC ? 1 : -1) * bridged;
      }
      if (valid && Number.isFinite(total)) return { value: total, start: after(old[0]!.end), end: c.end, references: refs, basis: `annual + current YTD − compatible same-filing prior YTD, componentwise; ${software ? "equipment/software cash payments" : "equipment-only; software cash spending absent in standard facts"}` };
    }
  }
  return absent("compatible_annual_ytd_fcf_bridge_unavailable");
}
export function acceptedFcf(quarter: QualityMetric, bridge: QualityMetric): QualityMetric {
  if (quarter.value !== null && bridge.value !== null && Math.abs(quarter.value - bridge.value) > Math.max(1e-8, Math.abs(quarter.value) * 1e-10)) return absent("quarter_bridge_fcf_conflict");
  return quarter.value !== null ? { ...quarter, basis: quarter.basis ?? "four compatible consecutive quarters" } : bridge;
}
export function strictRatio(cap: QualityMetric, denominator: QualityMetric): QualityMetric {
  if (!positive(cap.value) || !positive(denominator.value)) return absent("validated_positive_cap_and_denominator_required");
  return { value: cap.value / denominator.value, basis: "same displayed validated equity estimate / accepted compatible TTM denominator", references: [cap.references, denominator.references] };
}
export type QualitySettings = { minMarketCap?: number; minBelowHighPct?: number; nearSma200Pct?: number; limit?: number; offset?: number };
export function washoutGrowth(close: number, high: number, growth: QualityMetric, revenueChange?: number) {
  return growth.value === null ? { value: null, reason: growth.reason ?? "revenue_growth_unavailable" }
    : { value: close * 100 <= high * 75 && (revenueChange ?? growth.value) > 0, basis: "at least 25% below 252-session closing high and positive trailing-year revenue growth" };
}
export function qualityDefaults(args: QualitySettings) { return { minMarketCap: args.minMarketCap ?? 30e9, minBelowHighPct: args.minBelowHighPct ?? 15, nearSma200Pct: args.nearSma200Pct ?? 4, limit: args.limit ?? 20, offset: args.offset ?? 0 }; }
export function qualifyPrice(measures: ReturnType<typeof closingMeasures>, cap: QualityMetric, profit: QualityMetric, args: QualitySettings) {
  const s = qualityDefaults(args);
  if (!('close' in measures) || cap.value === null || profit.value === null) return "unknown" as const;
  if (!(cap.value > s.minMarketCap && profit.value > 0)) return "excluded" as const;
  const nearSma200 = measures.close! >= measures.sma200! * (1 - s.nearSma200Pct / 100)
    && measures.close! <= measures.sma200! * (1 + s.nearSma200Pct / 100);
  const belowHigh = measures.close! * 100 <= measures.closingHigh! * (100 - s.minBelowHighPct);
  return belowHigh || nearSma200 ? "match" as const : "eligible" as const;
}

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config";
import { withCachedData, cachedDataOnly } from "./access";
import { historyBars } from "./bars";
import { settledUSSessionDate, expectedHistorySessions } from "./volume";
import { earnings } from "./marketdata";
import { earningsDateEvidence } from "./earnings";
import { wholeFieldUniverse } from "./whole-field-universe";
import { cachedWholeFieldIssuer, collectWholeFieldIssuer, wholeFieldIssuerIndex, type WholeFieldIssuer } from "./whole-field-sec";
import { financialExclusion, rankWholeField, wholeFieldAccounting, wholeFieldAnchoredVwap, wholeFieldGate, wholeFieldRound, wholeFieldTechnicals } from "../calc/whole-field-ranking";
import { financialReportingFacts } from "../calc/whole-field-reporting";

export const WHOLE_FIELD_METHOD = {
  version: 2,
  gate: "Latest cached USD close times latest reported outstanding shares at least $20 billion; at least five reported revenue quarters; positive trailing operating cash flow less reported capital spending (productive-asset total when active, otherwise property, plant and equipment cash spending).",
  score: "Four equal percentile parts within the financially gated set: trailing revenue growth, free cash flow margin, free cash flow yield, and positive percent fall from the 252-session closing high. Midrank ties; singleton is 50. Missing values do not enter a part's denominator and leave total score unknown; no reweighting.",
  financials: "Financial SIC is only a candidate classification. Separate unscored banks require reported deposit plus loan/deposit-interest figures; brokers require reported customer and broker/clearing balances; insurers require explicit future insurance-policy benefit liabilities, or claims liabilities plus premiums/benefits. SIC alone never excludes an issuer.",
  prices: "Cached regular-session USD daily prices only. Latest available close, with its date and stale flag; complete comparable session windows are required only for the respective technical columns. QQQ reference uses each row's own close date.",
  accounts: "Latest dated standard facts including 20-F/6-K, with explicit IFRS mapping or annual-only fallback when applicable. Primary-filing outstanding common classes are summed once, excluding issued/treasury/preferred. Share comparisons use the same filing's restated presentation. Depositary conversion requires dated issuer evidence; unknown conversion stays unknown. No inferred split or ADR factor.",
  unscored: "Quarter growth, acceleration, operating margin, leverage, dilution, moving-average distances, daily anchored VWAPs, 20/60-session returns, earnings and membership flags are columns only. Share-count changes may reflect splits/conversions as well as dilution.",
  vwap: "Daily proxy: sum(((high + low + close) / 3) times observed volume) / sum(volume), from the anchor session through the row's close. Earnings before open include that session; after close begin next session. Unknown timing/anchor, incomplete OHLCV or unverified volume stays unknown. High anchor is the first occurrence of the 252-session closing high. No intraday VWAP claim.",
} as const;

type Member = ReturnType<typeof wholeFieldUniverse>["members"][number];
export async function wholeFieldRow(member: Member, issuer: WholeFieldIssuer | undefined, through: string, sessions: string[], acquisitionReason?: string) {
  const { symbol, held, favorite, themes, identityUnresolved } = member;
  const bars = identityUnresolved ? [] : historyBars(symbol), technical = wholeFieldTechnicals(bars, through, sessions);
  const missing: Record<string, string> = { ...technical.missing };
  let accounts: ReturnType<typeof wholeFieldAccounting> | undefined;
  if (issuer && !identityUnresolved) {
    try { accounts = wholeFieldAccounting(issuer.facts, technical.closeDate ?? through,issuer.primary); } catch { missing.accounting = "reported_accounting_unusable"; }
  }
  if (!accounts) missing.accounting = acquisitionReason ?? (identityUnresolved ? "favorite_identity_unresolved" : "cached_company_accounts_unavailable");
  const a = accounts, cap = a?.listedEquivalentShares !== null && a?.listedEquivalentShares !== undefined && technical.close !== null ? a.listedEquivalentShares * technical.close : null;
  const fcf = a?.freeCashFlowTtm ?? null, netIncome = a?.reportedNetIncomeTtm ?? null;
  const quarterCount = a && a.reportedQuarters > 0 ? a.reportedQuarters : null;
  const financialEvidence=issuer?financialReportingFacts(issuer.facts,technical.closeDate??through):[];
  const gate = wholeFieldGate(cap, quarterCount, fcf), financial = financialExclusion(issuer?.sic ?? null,financialEvidence);
  let status: "gated" | "excluded" | "gap" | "financial" = financial ? "financial" : gate.status;
  const reasons = financial ? [financial] : [...gate.reasons];
  if (!financial && !issuer?.sic) { if (status === "gated") status = "gap"; reasons.push("financial_classification_unavailable"); }
  if (acquisitionReason) missing.collection = acquisitionReason;
  if(issuer?.primaryReason)missing.primaryShares=issuer.primaryReason;
  Object.assign(missing, a?.missing ?? {});
  let nextEarnings: ReturnType<typeof earningsDateEvidence> | null = null;
  let earningsAnchorDate: string | null = null, anchorTiming: "before-open" | "after-close" | "unknown" = "unknown";
  try {
    const reports = await withCachedData(() => earnings(symbol));
    const next = reports.filter(r => r.reportDate > through && r.reportedEPS === undefined).sort((a, b) => a.reportDate.localeCompare(b.reportDate))[0];
    if (next) nextEarnings = earningsDateEvidence(next);
    const last = reports.filter(r => r.reportDate <= (technical.closeDate ?? through) && r.reportedEPS !== undefined).sort((a, b) => b.reportDate.localeCompare(a.reportDate))[0];
    if (last) {
      earningsAnchorDate = last.reportDate;
      const evidence = earningsDateEvidence(last), time = evidence.time;
      anchorTiming = time === "before market open" || time === "before open" || time === "before-open" ? "before-open"
        : time === "after market close" || time === "after close" || time === "after-close" ? "after-close" : "unknown";
      if (evidence.issuerTiming?.status === "ambiguous" || evidence.issuerTiming?.status === "unresolved") anchorTiming = "unknown";
    }
  } catch { missing.earnings = "cached_earnings_unavailable"; }
  const highVwap = wholeFieldAnchoredVwap(bars, technical.closeDate, sessions, technical.closingHighDate, "session");
  const earningsVwap = wholeFieldAnchoredVwap(bars, technical.closeDate, sessions, earningsAnchorDate, anchorTiming);
  if (highVwap.reason) missing.highAnchoredVwap = highVwap.reason;
  if (earningsVwap.reason) missing.earningsAnchoredVwap = earningsVwap.reason;
  const qqq = wholeFieldTechnicals(historyBars("QQQ"), technical.closeDate ?? through, sessions);
  const reference = qqq.closeDate === technical.closeDate ? qqq.drawdownPct : null;
  if (reference === null) missing.qqqDrawdownPct = "same_date_qqq_252_session_window_unavailable";
  const ratio = (numerator: number | null | undefined, denominator: number | null | undefined, scale = 1) => numerator !== null && numerator !== undefined && denominator !== null && denominator !== undefined && denominator > 0 ? numerator / denominator * scale : null;
  const row = { symbol, company: a?.company ?? issuer?.company ?? symbol, status, reasons, held, favorite, themes,
    close: technical.close, closeDate: technical.closeDate, priceCurrency: technical.priceCurrency, priceSource: technical.priceSource, staleClose: technical.staleClose,
    filingPeriodStart: a?.filingPeriodStart ?? null, filingPeriodEnd: a?.filingPeriodEnd ?? null, latestQuarterEnd: a?.latestQuarterEnd ?? null,
    reportedQuarters: quarterCount, marketValue: cap, sharesOutstanding: a?.sharesOutstanding ?? null, sharesDate: a?.sharesDate ?? null, sharesFiled: a?.sharesFiled ?? null, reportingCurrency: a?.currency ?? null,
    rawSharesOutstanding:a?.rawSharesOutstanding??null,listedEquivalentShares:a?.listedEquivalentShares??null,ordinaryPerListedUnit:a?.ordinaryPerListedUnit??null,listingUnitEvidenceDate:a?.listingUnitEvidenceDate??null,shareClasses:a?.shareClasses??{},sharesBasis:a?.sharesBasis??null,shareCountSources:a?.shareCountSources??[],accountingBasis:a?.accountingBasis??null,accountingFallback:a?.accountingFallback??null,
    revenueTtm: a?.revenueTtm ?? null, revenueGrowthPct: a?.revenueGrowthPct ?? null, latestQuarterRevenueGrowthPct: a?.latestQuarterRevenueGrowthPct ?? null, accelerationPctPoints: a?.accelerationPctPoints ?? null,
    operatingCashFlowTtm: a?.operatingCashFlowTtm ?? null, capitalSpendingTtm: a?.capitalSpendingTtm ?? null, freeCashFlowTtm: fcf, freeCashFlowMarginPct: a?.freeCashFlowMarginPct ?? null,
    operatingMarginPct: a?.operatingMarginPct ?? null, priceFreeCashFlow: ratio(cap, fcf), freeCashFlowYieldPct: ratio(fcf, cap, 100), netDebt: a?.netDebt ?? null, netDebtFreeCashFlow: ratio(a?.netDebt, fcf),
    reportedNetIncomeTtm: netIncome, priceEarnings: ratio(cap, netIncome), shareCountChangePct: a?.shareCountChangePct ?? null, rawShareCountChangePct:a?.rawShareCountChangePct??null,shareCountBasis: a?.shareCountBasis ?? null,
    drawdownPct: technical.drawdownPct, closingHighDate: technical.closingHighDate, qqqDrawdownPct: reference, qqqCloseDate: reference === null ? null : qqq.closeDate,
    return20Pct: technical.return20Pct, return60Pct: technical.return60Pct, distanceSma20Pct: technical.distanceSma20Pct, distanceSma50Pct: technical.distanceSma50Pct, distanceSma200Pct: technical.distanceSma200Pct,
    highAnchoredVwap: highVwap.value, highVwapAnchorDate: highVwap.anchorDate, highVwapStartDate: highVwap.startDate,
    earningsAnchoredVwap: earningsVwap.value, earningsVwapAnchorDate: earningsVwap.anchorDate, earningsVwapStartDate: earningsVwap.startDate, earningsAnchorTiming: anchorTiming,
    nextEarningsDate: nextEarnings?.date ?? null, nextEarningsStatus: nextEarnings?.dateStatus ?? null, nextEarnings,
    sic: issuer?.sic ?? null,financialReportingEvidence:financialEvidence, accountsFetchedAt: issuer?.fetchedAt ?? null, accountsStale: issuer ? Date.now() - Date.parse(issuer.fetchedAt) > 12 * 3600_000 : null,
    cashFlowBasis: a?.cashFlowBasis ?? null, filingSources: a?.filingSources ?? [], missing,
    flags: [...(technical.staleClose ? ["stale_close"] : []), ...(a?.accelerationPctPoints !== null && a?.accelerationPctPoints !== undefined && a.accelerationPctPoints < 0 ? ["revenue_growth_decelerating"] : []),
      ...(a?.shareCountChangePct !== null && a?.shareCountChangePct !== undefined && a.shareCountChangePct > 0 ? ["share_count_increased"] : []),
      ...(a?.shareCountChangePct!==null&&a?.shareCountChangePct!==undefined&&Math.abs(a.shareCountChangePct)>50?["share_count_change_above_50pct"]:[]),
      ...(a?.rawShareCountChangePct!==null&&a?.rawShareCountChangePct!==undefined&&Math.abs(a.rawShareCountChangePct)>50?["raw_share_count_change_above_50pct_basis_review"]:[]),
      ...(issuer?.sic&&Number(issuer.sic)>=6000&&Number(issuer.sic)<=6499&&!financial?["financial_sic_without_corresponding_reporting"]:[]),
      ...(a?.accountingFallback?["annual_accounting_fallback_not_ttm"]:[]),...(issuer&&!issuer.primary?.count?["primary_share_verification_unavailable"]:[]),...(issuer && issuer.tickers.length > 1 ? ["issuer_multiple_listings_market_value_is_reported_count_estimate"] : [])] };
  // Cash flow is expressed in the issuer's reporting currency. A USD share price
  // cannot price it without a sourced FX/depositary conversion; never assume one.
  if (a?.currency !== "USD") {
    row.priceFreeCashFlow = null; row.freeCashFlowYieldPct = null; row.priceEarnings = null;
    row.missing.currency = "usd_reporting_basis_unavailable";
    if (!row.reasons.includes("usd_reporting_basis_unavailable")) row.reasons.push("usd_reporting_basis_unavailable");
  }
  for (const key of ["marketValue", "revenueGrowthPct", "latestQuarterRevenueGrowthPct", "accelerationPctPoints", "freeCashFlowTtm", "freeCashFlowMarginPct", "operatingMarginPct", "priceFreeCashFlow", "netDebtFreeCashFlow", "shareCountChangePct", "nextEarningsDate"] as const) {
    if (row[key] === null && !row.missing[key]) row.missing[key] = key === "nextEarningsDate" ? "next_cached_earnings_date_unavailable" : "matched_reported_inputs_unavailable";
  }
  return row;
}
type BaseRow = Awaited<ReturnType<typeof wholeFieldRow>>;
type RankedRow = ReturnType<typeof rankWholeField<BaseRow>>[number];
export type WholeFieldSnapshot = { method: typeof WHOLE_FIELD_METHOD; generatedAt: string; closeDate: string; universe: { requested: number; storedMembers: number; heldSource: string; heldAsOf: string | null }; coverage: { requested: number; gated: number; scored: number; financials: number; excluded: number; gaps: number; reasonCounts: Record<string, number>; columnGapCounts: Record<string, number> }; rows: RankedRow[]; financials: RankedRow[]; coverageMembers: RankedRow[] };
const noRanks = (row: BaseRow): RankedRow => ({ ...row, rank: null, revenueGrowthRank: null, freeCashFlowMarginRank: null, cheapnessRank: null, drawdownRank: null, totalScore: null });
const safeReason = (e: unknown) => e instanceof Error && /^sec_[a-z0-9_]+$/.test(e.message) ? e.message : "sec_request_failed";

export async function buildWholeFieldRanking(args: { refresh?: boolean; signal?: AbortSignal } = {}): Promise<WholeFieldSnapshot> {
  if (args.refresh && cachedDataOnly()) throw new Error("Cached reads cannot collect whole-field accounts");
  const universe = wholeFieldUniverse(), signal = args.signal ?? new AbortController().signal, through = settledUSSessionDate();
  const observed = historyBars("QQQ").map(b => b.date).filter(d => d <= through);
  const sessions = expectedHistorySessions(observed, through, observed[0] ?? through);
  const issuers = new Map<string, WholeFieldIssuer>(), failures = new Map<string, string>();
  const indexFile = join(config().dataDir, "cache", "whole-field", "accounts", "index.json");
  let index: Awaited<ReturnType<typeof wholeFieldIssuerIndex>> | undefined;
  try { index = args.refresh ? await wholeFieldIssuerIndex(signal) : existsSync(indexFile) ? JSON.parse(readFileSync(indexFile, "utf8")) : undefined; }
  catch (e) { for (const m of universe.members) failures.set(m.symbol, safeReason(e)); }
  const byTicker = new Map(index?.companies.map(c => [c.ticker, c]) ?? []);
  const ciks = [...new Set(universe.members.filter(m => !m.identityUnresolved).flatMap(m => byTicker.has(m.symbol) ? [byTicker.get(m.symbol)!.cik] : []))];
  let next = 0;
  // Shared secFetch reserves starts across all desk processes. Four in flight
  // hides response latency without approaching the SEC's ten-start ceiling.
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < ciks.length) {
      if (signal.aborted) throw new Error("Whole-field collection cancelled");
      const cik = ciks[next++]!;
      try {
        const issuer = args.refresh ? await collectWholeFieldIssuer(cik, signal) : cachedWholeFieldIssuer(cik);
        if (issuer?.version===3) issuers.set(cik, issuer);
      } catch (e) {
        const old = cachedWholeFieldIssuer(cik); if (old?.version===3) issuers.set(cik, old);
        for (const m of universe.members) if (byTicker.get(m.symbol)?.cik === cik) failures.set(m.symbol, safeReason(e));
      }
    }
  }));
  const rows: BaseRow[] = [];
  for (const m of universe.members) {
    if (signal.aborted) throw new Error("Whole-field collection cancelled");
    const co = byTicker.get(m.symbol);
    rows.push(await wholeFieldRow(m, co ? issuers.get(co.cik) : undefined, through, sessions, failures.get(m.symbol) ?? (!co ? "sec_ticker_registration_unavailable" : undefined)));
  }
  const ranked = rankWholeField(rows.filter(r => r.status === "gated")), financials = rows.filter(r => r.status === "financial").map(noRanks), coverageMembers = rows.filter(r => r.status !== "gated" && r.status !== "financial").map(noRanks);
  for (const row of ranked) if (row.totalScore === null) row.missing.totalScore = "one_or_more_of_four_score_inputs_unavailable";
  const reasonCounts: Record<string, number> = {}, columnGapCounts: Record<string, number> = {};
  for (const row of rows) { for (const reason of row.reasons) reasonCounts[reason] = (reasonCounts[reason] ?? 0) + 1; for (const key of Object.keys(row.missing)) columnGapCounts[key] = (columnGapCounts[key] ?? 0) + 1; }
  return { method: WHOLE_FIELD_METHOD, generatedAt: new Date().toISOString(), closeDate: through, universe: { requested: universe.symbols.length, storedMembers: universe.storedMembers, heldSource: universe.heldSource, heldAsOf: universe.heldAsOf },
    coverage: { requested: rows.length, gated: ranked.length, scored: ranked.filter(r => r.totalScore !== null).length, financials: financials.length, excluded: coverageMembers.filter(r => r.status === "excluded").length, gaps: coverageMembers.filter(r => r.status === "gap").length, reasonCounts, columnGapCounts }, rows: ranked, financials, coverageMembers };
}

export const WHOLE_FIELD_CSV_COLUMNS = ["rank", "symbol", "company", "status", "closeDate", "filingPeriodStart", "filingPeriodEnd", "latestQuarterEnd", "close", "priceCurrency", "priceSource", "staleClose", "marketValue", "sharesOutstanding", "sharesDate", "sharesFiled", "reportedQuarters", "reportingCurrency", "revenueTtm", "revenueGrowthPct", "latestQuarterRevenueGrowthPct", "accelerationPctPoints", "operatingCashFlowTtm", "capitalSpendingTtm", "freeCashFlowTtm", "freeCashFlowMarginPct", "operatingMarginPct", "priceFreeCashFlow", "freeCashFlowYieldPct", "netDebt", "netDebtFreeCashFlow", "reportedNetIncomeTtm", "priceEarnings", "shareCountChangePct", "shareCountBasis", "drawdownPct", "closingHighDate", "qqqDrawdownPct", "qqqCloseDate", "return20Pct", "return60Pct", "distanceSma20Pct", "distanceSma50Pct", "distanceSma200Pct", "highAnchoredVwap", "highVwapAnchorDate", "highVwapStartDate", "earningsAnchoredVwap", "earningsVwapAnchorDate", "earningsVwapStartDate", "earningsAnchorTiming", "nextEarningsDate", "nextEarningsStatus", "held", "favorite", "themes", "revenueGrowthRank", "freeCashFlowMarginRank", "cheapnessRank", "drawdownRank", "totalScore", "sic", "accountsFetchedAt", "accountsStale", "cashFlowBasis", "flags", "reasons", "missing", "filingSources", "rawSharesOutstanding", "listedEquivalentShares", "ordinaryPerListedUnit", "shareClasses", "sharesBasis", "shareCountSources", "rawShareCountChangePct", "accountingBasis", "accountingFallback", "financialReportingEvidence", "listingUnitEvidenceDate"] as const satisfies readonly (keyof RankedRow)[];
export function wholeFieldCsv(snapshot: WholeFieldSnapshot) {
  const cell = (v: unknown) => { const s = v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : typeof v === "number" ? String(wholeFieldRound(v)) : String(v); return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s; };
  return [WHOLE_FIELD_CSV_COLUMNS.join(","), ...[...snapshot.rows, ...snapshot.financials, ...snapshot.coverageMembers].map(r => WHOLE_FIELD_CSV_COLUMNS.map(k => cell(r[k])).join(","))].join("\n") + "\n";
}
export function wholeFieldCoverageText(snapshot: WholeFieldSnapshot) {
  const c = snapshot.coverage;
  const labels: Record<string, string> = { market_value_below_20bn: "Market value below $20 billion", fewer_than_five_reported_quarters: "Fewer than five usable reported quarters", nonpositive_ttm_free_cash_flow: "Trailing free cash flow zero or negative", market_value_unavailable: "Market value unknown", reported_quarters_unavailable: "Quarter history unavailable", ttm_free_cash_flow_unavailable: "Trailing free cash flow unknown", bank_or_bank_holding_company: "Banks and bank holding companies", broker_or_securities_dealer: "Brokers and securities dealers", insurance: "Insurers", financial_classification_unavailable: "Industry classification unavailable", usd_reporting_basis_unavailable: "Comparable USD reporting basis unavailable" };
  const reasonLines = Object.entries(c.reasonCounts).sort((a, b) => b[1] - a[1]).map(([reason, n]) => `- ${labels[reason] ?? reason.replaceAll("_", " ")}: ${n}.`).join("\n");
  const source = snapshot.universe.heldSource === "saved_live" ? "saved broker reading" : snapshot.universe.heldSource === "saved_statement" ? "saved statement" : "unavailable saved book";
  return `Whole-field ranking at ${snapshot.closeDate}: ${c.requested} members; ${c.gated} financially gated (${c.scored} with all four score inputs); ${c.financials} financial companies unscored; ${c.excluded} fail a known gate; ${c.gaps} coverage gaps.\n\nHoldings came from the ${source}, dated ${snapshot.universe.heldAsOf ?? "unknown"}. No broker or paid data requests. All ${snapshot.universe.storedMembers} stored universe members remain present, joined with existing themes, Favorites and saved holdings. The CSV includes every member; the JSON separates gated companies, financial companies and remaining coverage.\n\nReasons overlap; a company may lack several inputs:\n\n${reasonLines}\n\nAmong all members, ${c.columnGapCounts.highAnchoredVwap ?? 0} lack a usable high-anchored daily VWAP and ${c.columnGapCounts.earningsAnchoredVwap ?? 0} lack a usable earnings-anchored daily VWAP. Missing anchors, timing, prices or observed volume stay unknown. Every unknown column has its reason in the data files.\n\nThe score has exactly four equal percentile parts: trailing revenue growth, free cash flow margin, free cash flow yield and fall from the 252-session closing high. Missing parts leave the total unknown. Acceleration, dilution, moving averages and daily anchored VWAPs do not affect the score.\n`;
}
function atomic(file: string, contents: string) { const temp = `${file}.${process.pid}.tmp`; writeFileSync(temp, contents, { mode: 0o600 }); renameSync(temp, file); }
export async function writeWholeFieldRanking(args: { outputDir?: string; refresh?: boolean; signal?: AbortSignal } = {}) {
  const result = await buildWholeFieldRanking(args), dir = args.outputDir ?? join(config().dataDir, "whole-field");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stem = join(dir, `whole-field-ranking-${result.closeDate}`), cacheDir = join(config().dataDir, "cache", "whole-field");
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  atomic(`${stem}.csv`, wholeFieldCsv(result)); atomic(`${stem}.json`, JSON.stringify(result, null, 2) + "\n"); atomic(`${stem}-coverage.md`, wholeFieldCoverageText(result));
  // The one-file pointer is replaced only after the complete dated artifacts exist.
  atomic(join(cacheDir, "latest.json"), JSON.stringify(result));
  return { closeDate: result.closeDate, coverage: result.coverage, files: { csv: `${stem}.csv`, json: `${stem}.json`, coverage: `${stem}-coverage.md` } };
}

/** Pure snapshot read: never rebuilds the universe, reads the book or calls SEC. */
export function wholeFieldRanking(args: { view?: "ranked" | "financials" | "coverage"; offset?: number; limit?: number } = {}) {
  const offset = args.offset ?? 0, limit = args.limit ?? 10, view = args.view ?? "ranked";
  if (!Number.isInteger(offset) || offset < 0 || offset > 100000 || !Number.isInteger(limit) || limit < 1 || limit > 100 || !["ranked", "financials", "coverage"].includes(view)) throw new Error("Invalid whole-field page");
  const file = join(config().dataDir, "cache", "whole-field", "latest.json");
  if (!existsSync(file)) return { available: false, reason: "No whole-field ranking snapshot. Run scripts/whole-field-ranking.ts --refresh once.", rows: [] };
  const data = JSON.parse(readFileSync(file, "utf8")) as WholeFieldSnapshot;
  if (data.method.version !== WHOLE_FIELD_METHOD.version) return { available: false, reason: "The prior whole-field snapshot is withdrawn pending corrected filing classification and share-count evidence.", rows: [] };
  const rows = view === "ranked" ? data.rows : view === "financials" ? data.financials : data.coverageMembers, page = rows.slice(offset, offset + limit);
  return { available: true, closeDate: data.closeDate, generatedAt: data.generatedAt, stale: data.closeDate !== settledUSSessionDate(), method: data.method, coverage: data.coverage, universe: data.universe, view, rows: page,
    presentation: { total: rows.length, returned: page.length, offset, nextOffset: offset + page.length < rows.length ? offset + page.length : null }, access: "Saved whole-field snapshot only; no account, SEC, broker or paid requests." };
}

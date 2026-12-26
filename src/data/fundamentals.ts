import { companyFacts, companyFor, filingUrl, fundamentalFilings } from "./sec";
import { quote } from "./marketdata";
import type { FundamentalFiling } from "./sec";

export type XbrlFact = { start?: string; end: string; val: number; accn: string; filed: string; form: string; fy?: number; fp?: string; frame?: string };
export type Companyfacts = { cik: number | string; entityName: string; facts: Record<string, Record<string, { units: Record<string, XbrlFact[]> }>> };
export type FundamentalPrice = { value: number; currency: string; asOf: string; source: string };
type Input = XbrlFact & { concept: string; unit: string };
type Metric = { value: number | null; facts: string[]; reason?: string; calculation?: string; basis?: string; deductions?: string[]; asOf?: string; stale?: boolean; warning?: string; warningSource?: string };
type Period = { start: string; end: string };
const DAY = 864e5;
const time = (date: string) => Date.parse(`${date}T00:00:00Z`);
const nextDay = (date: string) => new Date(time(date) + DAY).toISOString().slice(0, 10);
const length = (p: Period) => (time(p.end) - time(p.start)) / DAY + 1;
const annualLength = (n: number) => n >= 350 && n <= 380;
const revenueTags = ["RevenuesNetOfInterestExpense", "Revenues", "SalesRevenueNet", "RevenueFromContractWithCustomerExcludingAssessedTax", "RevenueFromContractWithCustomerIncludingAssessedTax"];

/** Entity-wide US GAAP only. Fiscal dates, not the filing's fy/fp or calendar frame,
 * identify periods. Each displayed fact refers back to its accession and filing date. */
export function companyEconomics(data: Companyfacts, price?: FundamentalPrice, asOf = new Date().toISOString().slice(0, 10), periodsPolicy: { maxQuarterDays?: 110 | 120; foreignForms?: boolean } = {}, recentFilings: FundamentalFiling[] = []) {
  // The whole-field ranking also covers 12/12/12/16-week retail years (17 in
  // a 53-week year). Existing symbol/screen reads retain their original window.
  const quarterLength = (n: number) => n >= 70 && n <= (periodsPolicy.maxQuarterDays ?? 110);
  const cik = Number(data?.cik);
  if (!data || !/^\d{1,10}$/.test(String(data.cik)) || !Number.isInteger(cik) || cik <= 0 || !data.facts) throw new Error("Invalid SEC Companyfacts response");
  const evidence: Record<string, { concept: string; unit: string; start?: string; end: string; value: number; accession: string }> = {};
  const filings: Record<string, { filed: string; form: string; source: string }> = {};
  const ids = new Map<string, string>();
  const inputs = (concept: string): Input[] => {
    const [taxonomy, tag] = concept.split(":");
    const units = data.facts[taxonomy!]?.[tag!]?.units ?? {};
    return Object.entries(units).flatMap(([unit, facts]) => facts.filter((f) =>
      (periodsPolicy.foreignForms ? /^(10-K|10-Q|20-F|40-F|6-K)(\/A)?$/ : /^(10-K|10-Q)(\/A)?$/).test(f.form) && f.filed <= asOf && f.end <= asOf && Number.isFinite(f.val) &&
      /^\d{4}-\d{2}-\d{2}$/.test(f.end) && /^\d{10}-\d{2}-\d{6}$/.test(f.accn) &&
      (!f.start || /^\d{4}-\d{2}-\d{2}$/.test(f.start))).map((f) => ({ ...f, concept, unit })));
  };
  const gaap = (tag: string) => inputs(`us-gaap:${tag}`);
  const ref = (f: Input) => {
    const key = JSON.stringify([f.concept, f.unit, f.start, f.end, f.accn, f.val]);
    let id = ids.get(key);
    if (!id) {
      id = `f${ids.size + 1}`; ids.set(key, id);
      evidence[id] = { concept: f.concept, unit: f.unit, ...(f.start ? { start: f.start } : {}), end: f.end, value: f.val, accession: f.accn };
      filings[f.accn] = { filed: f.filed, form: f.form,
        source: `https://www.sec.gov/Archives/edgar/data/${cik}/${f.accn.replace(/-/g, "")}/${f.accn}-index.html` };
    }
    return id;
  };
  const absent = (reason: string): Metric => ({ value: null, facts: [], reason });
  const chosen = (fs: Input[]): Input | undefined => {
    const last = fs.map((f) => f.filed).sort().at(-1);
    const same = fs.filter((f) => f.filed === last);
    if (new Set(same.map((f) => f.val)).size !== 1) return undefined;
    return same.sort((a, b) => a.accn.localeCompare(b.accn))[0];
  };
  const reported = (fs: Input[], missing: string): Metric => {
    const f = chosen(fs);
    if (f) return { value: f.val, facts: [ref(f)] };
    return fs.length ? { value: null, facts: fs.map(ref), reason: "Conflicting values in the latest filing date; inspect filings" } : absent(missing);
  };
  const combine = (a: Metric, b: Metric, op: (a: number, b: number) => number, calculation: string): Metric => ({
    value: a.value === null || b.value === null ? null : op(a.value, b.value), facts: [...new Set([...a.facts, ...b.facts])], calculation,
    ...(a.value === null || b.value === null ? { reason: [...new Set([a.reason, b.reason].filter(Boolean).flatMap((s) => s!.split("; ")))].join("; ") } : {}),
  });
  const sum = (ms: Metric[], calculation: string): Metric => ms.length ? ms.reduce((a, b) => combine(a, b, (x, y) => x + y, calculation)) : absent("No matching periods");
  const ratio = (a: Metric, b: Metric, scale = 1, calculation = "numerator / denominator"): Metric => {
    if (b.value !== null && b.value <= 0) return { value: null, facts: [...new Set([...a.facts, ...b.facts])], reason: "Denominator is zero or negative", calculation };
    const m = combine(a, b, (x, y) => scale * x / y, calculation);
    return { ...m, value: m.value === null ? null : Math.round(m.value * 100) / 100 };
  };
  const growth = (now: Metric, old: Metric) => {
    const r = ratio(now, old, 100, "100 × (current / year-ago - 1)");
    return { ...r, value: r.value === null ? null : Math.round((r.value - 100) * 100) / 100 };
  };
  const fiscalPeriods = (anchor: Input[]) => {
    const periods = new Map<string, Period>();
    const durationFacts = anchor.filter((f): f is Input & Period => !!f.start && length(f as Period) <= 380 && length(f as Period) >= 70);
    for (const f of durationFacts) {
      if (quarterLength(length(f))) periods.set(`${f.start}/${f.end}`, { start: f.start, end: f.end });
      for (const prev of durationFacts.filter((x) => x.concept === f.concept && x.unit === f.unit && x.start === f.start && x.end < f.end)) {
        const p = { start: nextDay(prev.end), end: f.end };
        if (quarterLength(length(p))) periods.set(`${p.start}/${p.end}`, p);
      }
    }
    // Different date ranges ending together cannot safely be treated as one quarter.
    const ends = [...new Set([...periods.values()].map((p) => p.end))].sort();
    const timeline = ends.flatMap((end) => {
      const ps = [...periods.values()].filter((p) => p.end === end);
      return ps.length === 1 ? ps : [];
    });
    return { periods, ends, timeline };
  };
  // A recent annual total alone cannot supply recent quarters. Rank each coherent
  // definition by its quarterly coverage, then its latest duration fact; retain
  // total-revenue priority on ties and never stitch concepts together.
  const candidates = revenueTags.map((tag) => {
    const facts = gaap(tag).filter((f) => f.start);
    const coverage = fiscalPeriods(facts);
    return { tag, facts, coverage, quarterEnd: coverage.timeline.at(-1)?.end ?? "", end: facts.map((f) => f.end).sort().at(-1) ?? "" };
  }).filter((c) => c.facts.length).sort((a, b) => b.quarterEnd.localeCompare(a.quarterEnd) || b.end.localeCompare(a.end));
  const selectedRevenue = candidates[0];
  const revenueTag = selectedRevenue?.tag;
  const revenueFacts = selectedRevenue?.facts ?? [];
  const units = [...new Set(revenueFacts.filter((f) => f.end === selectedRevenue?.end).map((f) => f.unit))];
  const currency = units.length === 1 && /^[A-Z]{3}$/.test(units[0]!) ? units[0]! : null;
  const { periods, ends, timeline } = selectedRevenue?.coverage ?? fiscalPeriods(["OperatingIncomeLoss", "NetIncomeLoss", "NetCashProvidedByUsedInOperatingActivities"].flatMap(gaap));
  const flow = (tags: string[], p: Period, unit = currency): Metric => {
    if (!unit) return absent("Reporting currency missing or ambiguous");
    for (const t of tags) {
      const all = gaap(t).filter((f) => f.unit === unit && f.start);
      const exact = all.filter((f) => f.start === p.start && f.end === p.end);
      if (exact.length) return reported(exact, "");
      const longer = all.filter((f) => f.end === p.end && f.start! < p.start && length(f as Period) <= 380);
      for (const start of [...new Set(longer.map((f) => f.start!))].sort().reverse()) {
        const long = chosen(longer.filter((f) => f.start === start));
        if (!long) continue;
        const shorter = all.filter((f) => f.start === start && nextDay(f.end) === p.start && f.filed <= long.filed);
        const sameFiling = shorter.filter((f) => f.accn === long.accn);
        const short = chosen(sameFiling.length ? sameFiling : shorter);
        if (!short) continue;
        // A changed cumulative value without matching comparatives in that filing
        // cannot safely be subtracted from a different presentation/restatement.
        const changedLong = new Set(longer.filter((f) => f.start === start).map((f) => f.val)).size > 1;
        const changedShort = new Set(shorter.map((f) => f.val)).size > 1;
        if (!sameFiling.length && (changedLong || changedShort)) return { value: null, facts: [ref(long), ref(short)], reason: "Changed cumulative facts lack same-filing comparative; quarter unavailable" };
        return combine(reported([long], ""), reported([short], ""), (a, b) => a - b, "matching cumulative period minus preceding cumulative period");
      }
    }
    return absent(`No matched ${unit} quarter for ${tags.join(" / ")}`);
  };
  const instant = (concepts: string[], end: string, unit: string): Metric => {
    for (const c of concepts) {
      const fs = inputs(c).filter((f) => !f.start && f.end === end && f.unit === unit);
      if (fs.length) return reported(fs, "");
    }
    return absent(`No matched ${unit} balance on ${end}: ${concepts.join(" / ")}`);
  };
  const basicShares = (p: Period) => reported(gaap("WeightedAverageNumberOfSharesOutstandingBasic").filter((f) => f.unit === "shares" && f.start === p.start && f.end === p.end), "No reported quarterly weighted-average basic shares");
  const commonShares = (end: string) => instant(["us-gaap:CommonStockSharesOutstanding", "dei:EntityCommonStockSharesOutstanding"], end, "shares");
  const netTags = ["NetIncomeLossAvailableToCommonStockholdersBasic", "NetIncomeLoss"];
  const latestNet = netTags.flatMap(gaap).map((f) => f.end).sort().at(-1);
  const netTag = netTags.find((t) => gaap(t).some((f) => f.end === latestNet));
  const quarter = (p: Period) => {
    const revenue = revenueTag ? flow([revenueTag], p) : absent("No standard total revenue concept");
    let gross = flow(["GrossProfit"], p);
    if (gross.value === null && !gross.facts.length) gross = combine(revenue, flow(["CostOfRevenue", "CostOfGoodsAndServicesSold"], p), (a, b) => a - b, "revenue minus reported cost of revenue");
    const operating = flow(["OperatingIncomeLoss"], p);
    const ocf = flow(["NetCashProvidedByUsedInOperatingActivities", "NetCashProvidedByUsedInOperatingActivitiesContinuingOperations"], p);
    const capex = flow(["PaymentsToAcquirePropertyPlantAndEquipment"], p);
    // Cash development payments, not software asset additions (which can include noncash
    // compensation/acquisitions). Missing matched periods remain unknown when reported.
    const softwareReported = gaap("PaymentsToDevelopSoftware").some(f => f.unit === currency && !!f.start);
    const software = softwareReported ? flow(["PaymentsToDevelopSoftware"], p) : undefined;
    const investment = software ? combine(capex, software, (a,b)=>a+b, "equipment purchases + capitalized software cash payments") : capex;
    const basis = softwareReported ? "Operating cash flow less equipment purchases and capitalized software development cash payments."
      : "Operating cash flow less equipment purchases; capitalized software cash spending is not reported in standard facts.";
    const deductions = softwareReported ? ["equipment purchases", "capitalized software development cash payments"] : ["equipment purchases"];
    const invalidSign = capex.value !== null && capex.value < 0 || software?.value !== null && software?.value !== undefined && software.value < 0;
    const fcf = { ...(invalidSign ? absent("Investment cash payment is negative; inspect sign/concept") : combine(ocf, investment, (a,b)=>a-b, basis)), basis, deductions };
    return { ...p, revenue, grossProfit: gross, operatingIncome: operating, freeCashFlow: fcf,
      profitBeforeTax: flow(["IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest", "IncomeLossFromContinuingOperationsBeforeIncomeTaxesMinorityInterestAndIncomeLossFromEquityMethodInvestments"], p),
      netIncome: netTag ? flow([netTag], p) : absent("No GAAP common/parent net income"),
      commonShares: commonShares(p.end), weightedAverageBasicShares: basicShares(p) };
  };
  const quarters = timeline.slice(-12).map(quarter);
  type Quarter = ReturnType<typeof quarter>;
  const previous = (q: Quarter) => quarters.find((p) => annualLength((time(q.end) - time(p.end)) / DAY) && Math.abs(length(q) - length(p)) <= 10);
  const shareChange = (q: Quarter, old?: Quarter) => {
    if (!old) return { ...absent("Year-ago share count unavailable"), basis: null };
    const periodEnd = q.commonShares.value !== null && old.commonShares.value !== null;
    return { ...growth(periodEnd ? q.commonShares : q.weightedAverageBasicShares, periodEnd ? old.commonShares : old.weightedAverageBasicShares),
      basis: periodEnd ? "period-end common shares" : "reported quarterly weighted-average basic shares" };
  };
  const displayed = quarters.slice(-8).map((q) => ({ ...q, revenueGrowthPct: growth(q.revenue, previous(q)?.revenue ?? absent("Year-ago quarter unavailable")),
    grossMarginPct: ratio(q.grossProfit, q.revenue, 100, "100 × gross profit / revenue"), operatingMarginPct: ratio(q.operatingIncome, q.revenue, 100, "100 × operating income / revenue"),
    shareCountChangePct: shareChange(q, previous(q)) }));
  const consecutive = (qs: Quarter[]) => qs.length === 4 && annualLength(length({ start: qs[0]!.start, end: qs[3]!.end })) && qs.slice(1).every((q, i) => nextDay(qs[i]!.end) === q.start);
  const totals = (qs: Quarter[]) => {
    const matched = consecutive(qs);
    const total = (key: "revenue" | "grossProfit" | "operatingIncome" | "freeCashFlow" | "netIncome" | "profitBeforeTax") => matched ? sum(qs.map((q) => q[key]), "sum of four consecutive fiscal quarters") : absent("Four consecutive quarters unavailable; no partial TTM");
    return { start: matched ? qs[0]!.start : null, end: matched ? qs[3]!.end : null, revenue: total("revenue"), grossProfit: total("grossProfit"),
      operatingIncome: total("operatingIncome"), freeCashFlow: { ...total("freeCashFlow"),
        basis: qs.some(q=>q.freeCashFlow.deductions.includes("capitalized software development cash payments"))
          ? "Operating cash flow less equipment purchases and capitalized software development cash payments."
          : "Operating cash flow less equipment purchases; capitalized software cash spending is not reported in standard facts.",
        deductions: [...new Set(qs.flatMap(q=>q.freeCashFlow.deductions))] }, profitBeforeTax: total("profitBeforeTax"), netIncome: total("netIncome") };
  };
  const ttm = totals(quarters.slice(-4)), priorTtm = totals(quarters.slice(-8, -4));
  const comparativeYears = ttm.start && priorTtm.end && nextDay(priorTtm.end) === ttm.start;
  const priorRevenue = comparativeYears ? priorTtm.revenue : absent("Adjacent year-ago trailing year unavailable");
  const priorOperating = comparativeYears ? priorTtm.operatingIncome : absent("Adjacent year-ago trailing year unavailable");
  // Subtract ratios of the two full-year sums, never average quarter margins
  // or subtract already rounded percentages.
  const rawMargin = (income: Metric, revenue: Metric) => revenue.value !== null && revenue.value <= 0
    ? absent("Denominator is zero or negative") : combine(income, revenue, (a, b) => a / b, "operating income / revenue");
  const marginTrend = combine(rawMargin(ttm.operatingIncome, ttm.revenue), rawMargin(priorOperating, priorRevenue),
    (a, b) => 100 * (a - b), "latest four-quarter operating margin minus prior four-quarter margin, percentage points");
  const latest = quarters.at(-1);
  const datedFilings = recentFilings.filter((f) => /^\d{4}-\d{2}-\d{2}$/.test(f.filed) && f.filed <= asOf);
  const newestPeriodic = datedFilings.filter((f) => /^(10-K|10-Q)(\/A)?$/.test(f.form) && /^\d{4}-\d{2}-\d{2}$/.test(f.reportDate ?? "") && f.reportDate! <= asOf)
    .sort((a, b) => b.reportDate!.localeCompare(a.reportDate!) || b.filed.localeCompare(a.filed))[0];
  const dateLabel = (date: string) => new Date(time(date)).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  // Compare report periods, not filing dates: the reporting delay itself is not a
  // missing quarter. Use the same maximum fiscal-quarter span as period matching.
  const staleRevenue = latest && newestPeriodic && (time(newestPeriodic.reportDate!) - time(latest.end)) / DAY > (periodsPolicy.maxQuarterDays ?? 110)
    ? `Revenue is stale: its last quarter ends ${dateLabel(latest.end)}, but the newer ${newestPeriodic.form} filed on ${dateLabel(newestPeriodic.filed)} covers the period ending ${dateLabel(newestPeriodic.reportDate!)}.` : undefined;
  if (staleRevenue) ttm.revenue = { ...ttm.revenue, stale: true, warning: staleRevenue, warningSource: filingUrl(String(cik), newestPeriodic!) };
  const priceValid = price && price.value > 0 && Number.isFinite(price.value) && Number.isFinite(Date.parse(price.asOf)) && price.currency === currency;
  let shares = absent("Current entity-wide shares outstanding unavailable");
  const shareFacts = ["dei:EntityCommonStockSharesOutstanding", "us-gaap:CommonStockSharesOutstanding"].flatMap(inputs).filter((f) => !f.start && f.unit === "shares");
  const shareEnd = shareFacts.map((f) => f.end).sort().at(-1);
  if (shareEnd && latest && shareEnd >= latest.end) {
    shares = { ...instant(["dei:EntityCommonStockSharesOutstanding", "us-gaap:CommonStockSharesOutstanding"], shareEnd, "shares"), asOf: shareEnd };
    // A supplement is a warning to inspect, not proof of completed issuance.
    // Keep the periodic cover count; prospectus sale figures can overlap it.
    const prospectus = datedFilings.filter((f) => /^424B\d*$/.test(f.form) && f.filed > shareEnd)
      .sort((a, b) => b.filed.localeCompare(a.filed) || b.accession.localeCompare(a.accession))[0];
    if (prospectus) shares = { ...shares,
      warning: `The company filed a ${prospectus.form} prospectus supplement on ${dateLabel(prospectus.filed)}, after this ${dateLabel(shareEnd)} share count, so the count may be too low; check the latest filing.`,
      warningSource: filingUrl(String(cik), prospectus) };
  }
  const equityValue = priceValid && shares.value !== null && shares.value > 0 ? { value: price!.value * shares.value, facts: shares.facts, calculation: "dated quote × entity-wide common shares outstanding" } : absent(!priceValid ? "Dated positive price in reporting currency unavailable" : shares.reason ?? "Positive entity-wide shares outstanding unavailable");
  const end = latest?.end;
  const cash = end && currency ? instant(["us-gaap:CashAndCashEquivalentsAtCarryingValue"], end, currency) : absent("Cash balance unavailable");
  let debt = absent("Matched total debt components unavailable; missing debt is not zero");
  if (end && currency) {
    const combined = instant(["us-gaap:DebtLongtermAndShorttermCombinedAmount"], end, currency);
    const current = instant(["us-gaap:DebtCurrent"], end, currency), noncurrent = instant(["us-gaap:LongTermDebtNoncurrent"], end, currency);
    if (combined.facts.length) debt = { ...combined, calculation: "reported combined short- and long-term debt, including current maturities" };
    else if (current.value !== null && noncurrent.value !== null) debt = combine(current, noncurrent, (a, b) => a + b, "current debt + noncurrent long-term debt");
    else {
      let long = instant(["us-gaap:LongTermDebt"], end, currency);
      if (long.value === null && !long.facts.length) long = combine(instant(["us-gaap:LongTermDebtCurrent"], end, currency), noncurrent, (a, b) => a + b, "current + noncurrent long-term debt");
      debt = combine(long, instant(["us-gaap:ShortTermBorrowings", "us-gaap:CommercialPaper"], end, currency), (a, b) => a + b, "long-term debt including current maturities + reported short-term borrowings");
    }
  }
  let enterpriseValue = combine(combine(equityValue, debt, (a, b) => a + b, "equity value + debt"), cash, (a, b) => a - b, "equity value + debt - cash and cash equivalents");
  if (end && currency) {
    const otherClaims = ["PreferredStockValue", "PreferredStockCarryingValue", "MinorityInterest", "RedeemableNoncontrollingInterestEquityCarryingAmount"]
      .map((t) => instant([`us-gaap:${t}`], end, currency)).filter((m) => m.value !== null && m.value !== 0);
    if (otherClaims.length) enterpriseValue = { value: null, facts: [...new Set([...enterpriseValue.facts, ...otherClaims.flatMap((m) => m.facts)])], reason: "Preferred/noncontrolling claims are reported; full EV cannot omit them or substitute book values for market values" };
  }
  const currentRevenue = staleRevenue ? { ...ttm.revenue, value: null, reason: staleRevenue } : ttm.revenue;
  const valuation = { price: price ?? null, commonShares: shares, cash, debt, equityValue, enterpriseValue,
    priceSales: ratio(equityValue, currentRevenue), evSales: ratio(enterpriseValue, currentRevenue), priceFreeCashFlow: ratio(equityValue, ttm.freeCashFlow), priceEarningsGaap: ratio(equityValue, ttm.netIncome),
    basis: "Common equity value / GAAP TTM amounts; P/E uses common-shareholder net income when available, otherwise parent net income. No adjusted profit. EV uses stated debt/cash components, excludes leases, investments, preferred equity and noncontrolling interests; it is not a full EV when those are material. Quote applies to the selected common class, not ADRs/preferred shares. No weighted-average-share market-cap substitute." };
  const result = { company: data.entityName, cik: String(data.cik).padStart(10, "0"), reportingCurrency: currency, latestQuarterEnd: end ?? null,
    revenueConcept: revenueTag ? `us-gaap:${revenueTag}` : null, quarters: displayed,
    ttm: { ...ttm, profitBeforeTaxGrowthPct: growth(ttm.profitBeforeTax, comparativeYears ? priorTtm.profitBeforeTax : absent("Adjacent year-ago trailing year unavailable")),
      netIncomeGrowthPct: growth(ttm.netIncome, comparativeYears ? priorTtm.netIncome : absent("Adjacent year-ago trailing year unavailable")), revenueGrowthPct: growth(ttm.revenue, priorRevenue), operatingMarginTrendPp: marginTrend, grossMarginPct: ratio(ttm.grossProfit, ttm.revenue, 100),
      operatingMarginPct: ratio(ttm.operatingIncome, ttm.revenue, 100), shareCountChangePct: latest ? shareChange(latest, previous(latest)) : { ...absent("Share count unavailable"), basis: null } },
    valuation, evidence, filings,
    coverage: { taxonomy: data.facts["us-gaap"] ? "us-gaap" : null, quartersReturned: displayed.length, requestedQuarters: 8, ambiguousQuarterEnds: ends.filter((end) => [...periods.values()].filter((p) => p.end === end).length > 1),
      gaps: timeline.slice(1).flatMap((p, i) => nextDay(timeline[i]!.end) < p.start ? [{ after: timeline[i]!.end, before: p.start }] : []),
      missing: displayed.flatMap((q) => Object.entries(q).filter(([, m]) => typeof m === "object" && m !== null && "value" in m && m.value === null).map(([metric, m]) => ({ end: q.end, metric, reason: (m as Metric).reason }))) },
    note: "US GAAP, 10-K/10-Q and amendments, latest filed values as of the read date. Metric facts refer to evidence IDs; each evidence accession identifies its dated document in filings. Companyfacts omits custom/dimensional facts; missing concepts, currency, comparatives or share classes stay absent. Quarter dates follow fiscal periods (including 52/53-week years), not fy/fp or calendar frames. Cumulative cash flows are differenced with matching starts/units; changed values require same-filing comparatives. FCF deducts cash equipment purchases and reported capitalized software development payments; equipment-only coverage is labelled when cash software spending is not reported, not adjusted for SBC, acquisitions or leases. Share-count change is year-over-year, not proof of buybacks/dilution cause: splits and IPO conversions affect counts; TTM uses the latest quarter's year-over-year endpoint/count. Ratios use raw sums, not averaged quarterly margins. Negative/zero earnings or FCF have no valuation multiple. Financial-company margins/FCF/EV often differ economically from industrial companies. Read the dated evidence and definitions." };
  // Calculating the older YoY comparison quarters creates intermediate facts. Only
  // provenance reachable from returned metrics belongs in the response.
  const used = new Set<string>();
  const visit = (x: unknown): void => {
    if (!x || typeof x !== "object") return;
    if ("facts" in x && Array.isArray(x.facts)) for (const id of x.facts) if (typeof id === "string") used.add(id);
    for (const [key, v] of Object.entries(x)) if (!["evidence", "filings"].includes(key)) visit(v);
  };
  visit(result);
  for (const id of Object.keys(evidence)) if (!used.has(id)) delete evidence[id];
  const accessions = new Set(Object.values(evidence).map((f) => f.accession));
  for (const accession of Object.keys(filings)) if (!accessions.has(accession)) delete filings[accession];
  return result;
}

/** Compact presentation only: full metric/provenance objects remain one call away. */
export function economicsView(result: ReturnType<typeof companyEconomics>, detail = false) {
  if (detail) return result;
  const keys = ["revenue", "revenueGrowthPct", "grossMarginPct", "operatingMarginPct", "freeCashFlow", "profitBeforeTax", "profitBeforeTaxGrowthPct", "netIncome", "netIncomeGrowthPct", "shareCountChangePct"];
  const select = (row: Record<string, unknown>) => Object.fromEntries(Object.entries(row).filter(([k]) => ["start", "end", ...keys].includes(k)));
  const slim = (x: any): any => Array.isArray(x) ? x.map(slim) : x && typeof x === "object"
    ? Object.fromEntries(Object.entries(x).filter(([k]) => k !== "calculation").map(([k, v]) => [k, slim(v)])) : x;
  const { evidence, filings, quarters, ttm, coverage, note, ...rest } = result;
  const view = slim({ ...rest, quarters: quarters.map(select), ttm: select(ttm) });
  const used = new Set<string>();
  const visit = (x: any): void => {
    if (!x || typeof x !== "object") return;
    if (Array.isArray(x.facts)) x.facts.forEach((id: string) => used.add(id));
    Object.values(x).forEach(visit);
  };
  visit(view);
  const concepts: Record<string, { concept: string; unit: string }> = {};
  const compactFacts: Record<string, (string | number | null)[]> = {};
  const accessions = new Set<string>();
  for (const [id, f] of Object.entries(evidence)) if (used.has(id)) {
    let c = Object.keys(concepts).find((c) => concepts[c]!.concept === f.concept && concepts[c]!.unit === f.unit);
    if (!c) { c = `c${Object.keys(concepts).length + 1}`; concepts[c] = { concept: f.concept, unit: f.unit }; }
    compactFacts[id] = [c, f.start ?? null, f.end, f.value, f.accession]; accessions.add(f.accession);
  }
  return { ...view, concepts, evidenceColumns: ["conceptId", "start (null for instant)", "end", "value", "accession"], evidence: compactFacts,
    filings: Object.fromEntries(Object.entries(filings).filter(([acc]) => accessions.has(acc))),
    coverage: { taxonomy: coverage.taxonomy, quartersReturned: coverage.quartersReturned, requestedQuarters: coverage.requestedQuarters,
      ambiguousQuarterEnds: coverage.ambiguousQuarterEnds, gaps: coverage.gaps },
    detail: { summarized: "Quarter/TTM profit, cash-flow and share-count components and calculations; repeated concept/unit metadata encoded once. Only evidence referenced by displayed metrics is returned. Missing metrics retain reasons.",
      request: "symbol({symbol, withFundamentals:true, detail:true}) returns all component metrics, calculation definitions and object-form provenance." },
    note: "US GAAP; dated accessions. FCF deducts equipment purchases and reported capitalized software cash payments; deductions are named. Unreported software spending is unknown. Fiscal quarters, matched cumulative differences, latest filings. YoY shares may reflect splits/IPO conversions or buybacks/dilution. TTM needs four consecutive quarters; financial-company definitions differ. Custom/dimensional/IFRS facts are absent. Definitions in full detail." };
}

export async function fundamentals(symbol: string, detail = false) {
  const co = await companyFor(symbol);
  if (!co) return { unavailable: "No SEC company registration found", symbol: symbol.toUpperCase() };
  const data = await companyFacts(co.cik) as Companyfacts;
  if (Number(data.cik) !== Number(co.cik)) throw new Error("SEC Companyfacts CIK does not match ticker issuer");
  if (!data.facts?.["us-gaap"]) return { symbol: symbol.toUpperCase(), source: `https://data.sec.gov/api/xbrl/companyfacts/CIK${co.cik}.json`, unavailable: "US GAAP facts unavailable; IFRS/custom facts are not substituted" };
  // Filing context is optional. A refusal or malformed list must not hide the
  // financial figures or manufacture a freshness/dilution warning from no data.
  const filingContext = fundamentalFilings(co.cik).then((filings) => ({ filings, note: undefined }), () => ({
    filings: [] as FundamentalFiling[], note: "The filing list is unavailable; revenue freshness and later prospectus supplements could not be checked." }));
  let price: FundamentalPrice | undefined, priceError: string | undefined;
  try {
    const q = await quote(symbol);
    if (q.last && q.updated) price = { value: q.last, asOf: q.updated, currency: "USD", source: `https://www.marketdata.app/api/v1/stocks/quotes/${encodeURIComponent(symbol.toUpperCase())}/` };
    else priceError = "Provider quote has no last price or timestamp";
  } catch (e) { priceError = (e as Error).message; }
  const context = await filingContext;
  const result = companyEconomics(data, price, undefined, {}, context.filings);
  // Preferred and depositary instruments cannot use issuer-wide common shares as their count.
  if (/[-/]/.test(symbol)) {
    for (const metric of [result.valuation.equityValue, result.valuation.enterpriseValue, result.valuation.priceSales, result.valuation.evSales, result.valuation.priceFreeCashFlow, result.valuation.priceEarningsGaap]) {
      metric.value = null; metric.reason = "Selected ticker may represent a distinct/preferred class; issuer-wide common share count cannot price it";
    }
  }
  return { symbol: symbol.toUpperCase(), observedAt: new Date().toISOString(), source: `https://data.sec.gov/api/xbrl/companyfacts/CIK${co.cik}.json`, ...economicsView(result, detail),
    ...(priceError ? { priceError } : {}), ...(context.note ? { filingListNote: context.note } : {}),
    cache: "SEC facts cached 12h; filing list cached 24h and limited to recent submissions; quotes use the existing provider cache and allowance" };
}

import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config, type WealthComparators } from "./config";
import { historyBars, type Bar } from "./data/bars";
import { flexWealth, wealthFlowCoverage, type FlexWealth, type WealthFlows } from "./data/flex";
import type { LiveSnapshot } from "./data/ibkr";
import { sessionClock, expectedHistorySessions, settledUSSessionDate } from "./data/volume";
import { tradesVsNothingWithBackfill } from "./trades-vs-nothing";
import { accountDrivers } from "./drivers";
import { adjustedCloses, benchmarkBasisLine, INDEX_FUNDS, readFundDistributions, WITHHOLDING_FOOTNOTE,
  type AdjustedCloses, type FundDistributions, type IndexKey } from "./data/fund-distributions";

export const wealthComparators = (): WealthComparators => config().wealth?.comparators ?? {
  currency: "USD", primary: { symbol: "SPY", currency: "USD" }, nasdaq: { symbol: "QQQ", currency: "USD" }, secondary: { symbol: "SPY", currency: "USD" },
};
export type WealthPrice = { value: number; currency: string; date: string; source: "account_mark" | "flex_mark" | "bar_close"; observedAt?: string; fxSource?: "account_fx" | "bar_fx" };
/** The headline benchmark level for one index: the US fund's close (dividends reinvested when the
 * distributions record allows) in the reporting currency at this statement's own rate. */
export type IndexLevel = { value: number; currency: string; date: string; basis: AdjustedCloses["basis"]; distributionsThrough?: string; reason?: string };
export type WealthPoint = {
  date: string; observedAt: string; valuationDate: string; source: "ibkr_live" | "flex_eod";
  accountKey: string; currency: string; nav: number;
  /** Configured euro comparator funds for price comparisons; kept as marks, not the headline index returns. */
  primary?: WealthPrice; nasdaq?: WealthPrice; secondary?: WealthPrice; flows: WealthFlows[];
  indexes?: Partial<Record<IndexKey, IndexLevel>>;
  returnBasis?: "broker_reported"; nativeReturn?: FlexWealth["dailyReturn"];
};
const finiteNav = (n: number | undefined): n is number => n !== undefined && Number.isFinite(n);
const positive = (n: number | undefined): n is number => n !== undefined && Number.isFinite(n) && n > 0;
const round = (n: number) => Math.round(n * 100) / 100;
const accountKey = (account: string) => createHash("sha256").update(account).digest("hex");
const dir = (dataDir?: string) => join(dataDir ?? config().dataDir, "wealth");

export function readWealthPoints(dataDir?: string): WealthPoint[] {
  const root = dir(dataDir);
  if (!existsSync(root)) return [];
  return readdirSync(root).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort()
    .map((f) => JSON.parse(readFileSync(join(root, f), "utf8")) as WealthPoint);
}

/** Atomic publication without replacing a date, including simultaneous desk processes. */
export function appendWealthPoint(point: WealthPoint): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(point.date) || !Number.isFinite(Date.parse(point.date)) || !finiteNav(point.nav) || !/^[A-Z]{3}$/.test(point.currency) || !point.accountKey) throw new Error("Wealth point needs a date, finite NAV, base currency and account identity.");
  mkdirSync(dir(), { recursive: true });
  const file = join(dir(), `${point.date}.json`), temp = `${file}.${crypto.randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(point));
  try { linkSync(temp, file); return true; }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") return false; throw e; }
  finally { unlinkSync(temp); }
}

/** Candidate point from the existing account snapshot and native statement, with no network calls. */
export function wealthObservation(live: LiveSnapshot | undefined, statements: FlexWealth[], now: string, history: (s: string) => Bar[] = historyBars): { point?: WealthPoint; reason?: string } {
  const clock = sessionClock(now);
  const eligible = (date: string) => date < clock.date || date === clock.date && clock.minute >= 960;
  const account = live?.account || config().ibkr.account || statements[0]?.account;
  if (!account) return { reason: "Selected account identity unavailable." };
  const selected = statements.filter((s) => s.account === account);
  const sessions = history("SPY").filter((b) => eligible(b.date)).map((b) => b.date);
  const target = clock.minute >= 960 ? clock.date : sessions.at(-1);
  const reported = selected.filter((s) => finiteNav(s.nav) && eligible(s.date) && (!live || !target || s.date >= target))
    .sort((a, b) => b.date.localeCompare(a.date))[0];
  if (!reported && (!live || clock.minute >= 570 && clock.minute < 960)) return { reason: "No reported EOD NAV; live NAV is recorded only after the US close or before the next open." };
  const date = reported?.date ?? sessions.at(-1);
  if (!date || !reported && clock.minute >= 960 && date !== clock.date) return { reason: "No current settled US-session date; refusing to date a live NAV against stale bars." };
  const currency = reported?.currency ?? live!.baseCurrency, nav = reported?.nav ?? live!.netLiquidation;
  if (!finiteNav(nav) || !reported && live?.netLiquidationAvailable === false || !/^[A-Z]{3}$/.test(currency)) return { reason: "Reported/live NAV or base currency unavailable." };
  const fx = reported?.fx ?? live!.fx;
  const comparators = wealthComparators();
  const fxRate = (c: string) => c === currency ? 1 : fx[c];
  const close = (symbol: string, nativeCurrency?: string) => history(symbol).find((b) => b.date === date
    && (!nativeCurrency || !b.provenance?.currency || b.provenance.currency === nativeCurrency))?.close;
  const marks = reported?.marks ?? live!.positions.filter((p) => p.secType === "STK").map((p) => ({ symbol: p.symbol, currency: p.currency, price: p.marketPrice }));
  const observedAt = reported ? now : live!.fetchedAt;
  const mark = (symbol: string, currency: string) => marks.find((p) => p.symbol === symbol && p.currency === currency && positive(p.price))?.price;
  const price = ({ symbol, currency: nativeCurrency }: { symbol: string; currency: string }): WealthPrice | undefined => {
    const held = mark(symbol, nativeCurrency), native = held ?? close(symbol, nativeCurrency);
    if (!positive(native)) return undefined;
    let rate = 1, fxSource: WealthPrice["fxSource"];
    if (nativeCurrency !== comparators.currency) {
      const nativeFx = fxRate(nativeCurrency), reportingFx = fxRate(comparators.currency);
      if (positive(nativeFx) && positive(reportingFx)) { rate = nativeFx / reportingFx; fxSource = "account_fx"; }
      else {
        const inverse = close(`${comparators.currency}${nativeCurrency}`);
        if (!positive(inverse)) return undefined;
        rate = 1 / inverse; fxSource = "bar_fx";
      }
    }
    return { value: native * rate, currency: comparators.currency, date, source: held !== undefined ? reported ? "flex_mark" : "account_mark" : "bar_close",
      ...(held !== undefined ? { observedAt } : {}), ...(fxSource ? { fxSource } : {}) };
  };
  return { point: { date, observedAt, valuationDate: reported ? date : sessionClock(live!.fetchedAt).date,
    source: reported ? "flex_eod" : "ibkr_live", accountKey: accountKey(account), currency, nav,
    primary: price(comparators.primary), nasdaq: price(comparators.nasdaq), secondary: price(comparators.secondary), flows: selected.map((s) => s.flows) } };
}

/** Rebuild returns from native statements on every read. Saved live observations
 * remain untouched and cannot override a statement NAV or freeze a revised close. */
export function statementWealthPoints(statements: FlexWealth[], account?: string, history: (s: string) => Bar[] = historyBars,
  distributions: (symbol: string) => FundDistributions | undefined = readFundDistributions): WealthPoint[] {
  const selected = statements.filter(s => s.account === (account ?? statements[0]?.account)
    && finiteNav(s.nav) && Date.parse(s.date) - Date.parse(s.flows.from) <= 4 * 864e5);
  const dates = new Map<string, WealthPoint>();
  const comparators = wealthComparators();
  // One dividend-adjusted series per index fund for the whole read; only complete US-dollar closes count.
  const series = Object.fromEntries((Object.keys(INDEX_FUNDS) as IndexKey[]).map(key => {
    const symbol = INDEX_FUNDS[key].symbol;
    const adjusted = adjustedCloses(history(symbol).filter(b => b.complete !== false && (!b.provenance?.currency || b.provenance.currency === "USD")), distributions(symbol));
    return [key, { ...adjusted, byDate: new Map(adjusted.closes.map(c => [c.date, c.close])) }];
  })) as Record<IndexKey, AdjustedCloses & { byDate: Map<string, number> }>;
  for (const s of selected) {
    // The statement's own rate, the same conversion as the comparator marks below, never today's rate.
    const level = (key: IndexKey): IndexLevel | undefined => {
      const { byDate, basis, distributionsThrough, reason } = series[key], close = byDate.get(s.date);
      const usdFx = s.currency === "USD" ? 1 : s.fx.USD;
      const reportingFx = comparators.currency === s.currency ? 1 : s.fx[comparators.currency];
      const rate = comparators.currency === "USD" ? 1 : positive(usdFx) && positive(reportingFx) ? usdFx / reportingFx : undefined;
      if (!positive(close) || !positive(rate)) return undefined;
      return { value: close * rate, currency: comparators.currency, date: s.date, basis,
        ...(distributionsThrough ? { distributionsThrough } : {}), ...(reason ? { reason } : {}) };
    };
    const indexes: WealthPoint["indexes"] = {};
    for (const key of Object.keys(INDEX_FUNDS) as IndexKey[]) { const l = level(key); if (l) indexes[key] = l; }
    const price = ({ symbol, currency }: { symbol: string; currency: string }): WealthPrice | undefined => {
      const held = s.marks.find(m => m.symbol === symbol && m.currency === currency && positive(m.price))?.price;
      const bar = history(symbol).find(b => b.date === s.date && b.complete !== false
        && (!b.provenance?.currency || b.provenance.currency === currency));
      const native = held ?? bar?.close;
      const nativeFx = currency === s.currency ? 1 : s.fx[currency];
      const reportingFx = comparators.currency === s.currency ? 1 : s.fx[comparators.currency];
      const rate = currency === comparators.currency ? 1 : positive(nativeFx) && positive(reportingFx) ? nativeFx / reportingFx : undefined;
      if (!positive(native) || !positive(rate)) return undefined;
      return { value: native * rate, currency: comparators.currency, date: s.date, source: held !== undefined ? "flex_mark" : "bar_close",
        ...(currency !== comparators.currency ? { fxSource: "account_fx" as const } : {}) };
    };
    const p: WealthPoint = { date: s.date, observedAt: s.date, valuationDate: s.date, source: "flex_eod",
      accountKey: accountKey(s.account), currency: s.currency, nav: s.nav!, returnBasis: "broker_reported", nativeReturn: s.dailyReturn,
      primary: price(comparators.primary), nasdaq: price(comparators.nasdaq), secondary: price(comparators.secondary), indexes, flows: [s.flows] };
    const previous = dates.get(s.date);
    if (previous && JSON.stringify({ ...previous, flows: [] }) !== JSON.stringify({ ...p, flows: [] }))
      throw new Error("Conflicting native daily wealth statements; returns unavailable until reconciled.");
    dates.set(s.date, previous ? { ...p, flows: [...previous.flows, ...p.flows] } : p);
  }
  return [...dates.values()].sort((a, b) => a.date.localeCompare(b.date));
}

export function recordWealth(live?: LiveSnapshot) {
  if (!live) return { status: "not_recorded", reason: "Fallback book; no new wealth observation." };
  const statements = flexWealth(live?.account || config().ibkr.account);
  const candidate = wealthObservation(live, statements, live?.fetchedAt ?? new Date().toISOString());
  if (!candidate.point) return { status: "unavailable", reason: candidate.reason };
  const p = candidate.point, recorded = appendWealthPoint(p);
  const stored = recorded ? p : JSON.parse(readFileSync(join(dir(), `${p.date}.json`), "utf8")) as WealthPoint;
  if (stored.accountKey !== p.accountKey) return { status: "unavailable", reason: "This date already has an observation for another selected account; it was not replaced." };
  return { status: recorded ? "recorded" : "already_recorded", date: stored.date, source: stored.source,
    externalFlowsAvailable: p.flows.some((f) => f.available), note: p.flows.some((f) => f.available) ? undefined : "Statements have no usable transaction-detail flow coverage; external flows unknown. NAV changes will not be assumed investment returns." };
}

/** Geometric linking of observed zero-flow periods and a separately labelled end-of-day-flow estimate. */
export function wealthSummary(points: WealthPoint[], sessions: string[], latest: WealthFlows[] = []) {
  const first = points[0], last = points.at(-1);
  const gaps: { from?: string; through?: string; reason: string }[] = [];
  const missingDays = first && last ? sessions.filter((d) => d > first.date && d <= last.date && !points.some((p) => p.date === d)) : [];
  if (missingDays.length) gaps.push({ reason: `${missingDays.length} US sessions lack a NAV observation.` });
  const evidence = [...points.flatMap((p) => p.flows), ...latest];
  let exact = 1, estimate = 1, exactKnown = true, estimateKnown = true;
  let flowDays = 0, unknownFlowIntervals = 0;
  const transactionDetailMissingDates = new Set<string>();
  for (let n = 1; n < points.length; n++) {
    const a = points[n - 1]!, b = points[n]!;
    if (a.accountKey !== b.accountKey || a.currency !== b.currency) {
      gaps.push({ from: a.date, through: b.date, reason: a.accountKey !== b.accountKey ? "Selected account changed." : "NAV base currency changed; returns not spliced across currencies." });
      exactKnown = estimateKnown = false; continue;
    }
    // Live overnight points can include next-day money. Need coverage of actual valuation dates,
    // including the starting boundary, before claiming an interval had no external flows.
    const start = a.valuationDate, end = b.valuationDate;
    if (b.returnBasis === "broker_reported" || a.returnBasis === "broker_reported") {
      const p = b.nativeReturn;
      const required = sessions.filter(d => d > a.date && d <= b.date);
      const valid = a.returnBasis === "broker_reported" && b.returnBasis === "broker_reported"
        && p && p.from > a.date && p.through === b.date && required.every(d => d >= p.from)
        && Math.abs(p.startingNav - a.nav) <= 1e-5 && Math.abs(p.endingNav - b.nav) <= 1e-5;
      if (!valid) {
        exactKnown = false;
        gaps.push({ from: a.date, through: b.date, reason: "Native return period or starting/ending NAV continuity is missing or conflicting." });
      } else exact *= 1 + p.twrPct / 100;
      // Native TWR already handles flow timing. Its availability does not certify
      // missing calendar-day transaction detail, and is not a NAV-change estimate.
      estimateKnown = false;
      let missingDetail = false;
      for (let d = new Date(Date.parse(start) + 864e5).toISOString().slice(0, 10); d <= end; d = new Date(Date.parse(d) + 864e5).toISOString().slice(0, 10)) {
        const cash = wealthFlowCoverage(evidence, d, d, b.currency);
        if (!cash) { transactionDetailMissingDates.add(d); missingDetail = true; }
        else if (cash.nonzeroFlowDates.length) flowDays++;
      }
      if (missingDetail) unknownFlowIntervals++;
      continue;
    }
    const coverage = wealthFlowCoverage(evidence, start, end, b.currency);
    if (!coverage) {
      unknownFlowIntervals++; exactKnown = estimateKnown = false;
      gaps.push({ from: a.date, through: b.date, reason: "External flows unknown; NAV change is not identified as an investment return." }); continue;
    }
    const boundaryFlow = coverage.nonzeroFlowDates.includes(start);
    const flowDates = coverage.nonzeroFlowDates.filter(date => date > start && date <= end);
    const flows = coverage.rows.filter((f) => f.date > start && f.date <= end && f.amount !== 0);
    if (boundaryFlow && a.source !== "flex_eod") {
      exactKnown = estimateKnown = false;
      gaps.push({ from: a.date, through: b.date, reason: "Date-only flow on the starting valuation date; ordering versus the snapshot unknown." }); continue;
    }
    if (flowDates.length) {
      flowDays += flowDates.length;
      exactKnown = false;
      gaps.push({ from: a.date, through: b.date, reason: "External flow without a valuation at the flow; exact TWR unavailable." });
      if (flowDates.some(date => date !== b.date) || b.source !== "flex_eod" || a.source !== "flex_eod" || b.valuationDate !== b.date || a.valuationDate !== a.date) {
        estimateKnown = false;
        gaps.push({ from: a.date, through: b.date, reason: "Flow without both EOD valuations, on a missing NAV day or overnight boundary; no daily flow estimate." }); continue;
      }
    }
    if (a.nav <= 0) { exactKnown = estimateKnown = false; gaps.push({ from: a.date, through: b.date, reason: "Return denominator is zero or negative NAV." }); continue; }
    const factor = (b.nav - flows.reduce((sum, f) => sum + f.amount, 0)) / a.nav;
    if (!Number.isFinite(factor)) { exactKnown = estimateKnown = false; gaps.push({ from: a.date, through: b.date, reason: "Flow-adjusted return is invalid." }); continue; }
    exact *= factor; estimate *= factor;
  }
  const twrPct = first && exactKnown ? round((exact - 1) * 100) : undefined;
  const dailyEstimatePct = first && estimateKnown ? round((estimate - 1) * 100) : undefined;
  const comparators = wealthComparators();
  const versus = (rawPct: number | undefined) => ({
    vsIndexPp: twrPct !== undefined && rawPct !== undefined && first?.currency === comparators.currency ? round((exact - 1) * 100 - rawPct) : undefined,
    dailyEstimateVsIndexPp: dailyEstimatePct !== undefined && rawPct !== undefined && first?.currency === comparators.currency ? round((estimate - 1) * 100 - rawPct) : undefined });
  // Headline: each index is its US fund at the US close with dividends reinvested, in the reporting
  // currency at each statement's rate. `symbol` stays the configured fund name, shown as the name only;
  // its own mark does not set the number.
  const index = (key: IndexKey) => {
    const begin = first?.indexes?.[key], end = last?.indexes?.[key];
    const rawPct = begin && end && begin.currency === comparators.currency && end.currency === comparators.currency ? (end.value / begin.value - 1) * 100 : undefined;
    const basis = end?.basis ?? "price";
    const line = benchmarkBasisLine(INDEX_FUNDS[key].index, INDEX_FUNDS[key].symbol, { basis, distributionsThrough: end?.distributionsThrough, reason: end?.reason }, comparators.currency, last?.date);
    return { symbol: comparators[key].symbol, currency: comparators.currency, index: INDEX_FUNDS[key].index, usFund: INDEX_FUNDS[key].symbol,
      basis, returnPct: rawPct !== undefined ? round(rawPct) : undefined, line,
      missingPoints: points.filter((p) => !p.indexes?.[key]).map((p) => p.date), ...versus(rawPct) };
  };
  // The secondary comparator is its configured fund's own price, as before.
  const secondary = () => {
    const begin = first?.secondary, end = last?.secondary;
    const rawPct = begin && end && begin.currency === comparators.currency && end.currency === comparators.currency ? (end.value / begin.value - 1) * 100 : undefined;
    return { symbol: comparators.secondary.symbol, currency: comparators.currency, basis: "price" as const, returnPct: rawPct !== undefined ? round(rawPct) : undefined,
      missingPoints: points.filter((p) => !p.secondary).map((p) => p.date),
      sources: [...new Set(points.flatMap((p) => p.secondary ? [p.secondary.source] : []))], ...versus(rawPct) };
  };
  return {
    startDate: first?.date, through: last?.date, points: points.length, currency: first?.currency,
    twrPct, dailyFlowAdjustedEstimatePct: dailyEstimatePct, flowDays, unknownFlowIntervals,
    primary: index("primary"), nasdaq: index("nasdaq"), secondary: secondary(), benchmarkFootnote: WITHHOLDING_FOOTNOTE,
    coverage: { missingDays, gaps, transactionDetailMissingDates: [...transactionDetailMissingDates].sort(), cashTransactionsAvailable: evidence.some((f) => f.available && f.transactionDetail),
      observations: points.map((p) => ({ date: p.date, observedAt: p.observedAt, valuationDate: p.valuationDate, source: p.source, currency: p.currency,
        primarySource: p.primary?.source, nasdaqSource: p.nasdaq?.source, secondarySource: p.secondary?.source,
        primaryFxSource: p.primary?.fxSource, nasdaqFxSource: p.nasdaq?.fxSource, secondaryFxSource: p.secondary?.fxSource })),
      note: !evidence.some((f) => f.available && f.transactionDetail) ? "Flex CashTransactions detail absent, summarized, unusable or captured before detail verification; deposits/withdrawals unknown. No jump threshold or zero-flow assumption is used." : undefined },
    method: first?.returnBasis === "broker_reported"
      ? "Native statement TWR linked geometrically from the baseline close, checking every period and starting/ending NAV continuity. Missing calendar-day cash detail remains disclosed; no zero-flow assumption is made. Saved live readings supply positions, never account returns. The S&P 500 and Nasdaq 100 figures are the US funds (SPY, QQQ) at the US close with dividends reinvested at the ex-date close, converted to the configured reporting currency at each statement's rate; when the distributions record is missing the figure is price only and says so. The configured euro funds provide separate price comparisons and do not set those figures. The secondary comparator is its fund's price, from the statement mark or the dated close. Currency/account changes and conflicting statements are not spliced. A single point is a zero-length baseline."
      : "Flow-verified NAV observation calculation; not the statement-based scoreboard. Exact returns require complete zero-flow evidence; the separate daily estimate assumes end-of-day flow timing. Unknown flows and account/currency changes remain unavailable. Index figures need statement points; saved observations carry only the configured comparators' prices.",
  };
}

/** Native broker periods stay separate from the local daily observation series. */
export function brokerReportedReturns(statements: FlexWealth[], account?: string) {
  const selected = statements.filter(s => s.account === (account ?? statements[0]?.account));
  const unique = new Map<string, { from: string; through: string; twrPct: number; currency: string } | null>();
  for (const s of selected) {
    if (!s.reportedReturn) continue;
    const p = { ...s.reportedReturn, currency: s.currency }, key = `${p.from}|${p.through}|${p.currency}`;
    if (!unique.has(key)) unique.set(key, p);
    else if (unique.get(key)?.twrPct !== p.twrPct) unique.set(key, null);
  }
  const periods = [...unique.values()].filter((p): p is NonNullable<typeof p> => !!p)
    .sort((a, b) => a.from.localeCompare(b.from) || b.through.localeCompare(a.through));
  if (!periods.length) return undefined;
  const from = periods[0]!.from, through = periods.map(p => p.through).sort().at(-1)!, currency = periods[0]!.currency;
  let next = from, factor = 1;
  const linkedPeriods: typeof periods = [];
  while (next <= through) {
    const p = periods.find(p => p.from === next && p.currency === currency);
    if (!p) break;
    linkedPeriods.push(p); factor *= 1 + p.twrPct / 100;
    next = new Date(Date.parse(p.through + "T00:00:00Z") + 864e5).toISOString().slice(0, 10);
  }
  const complete = next > through && periods.every(p => p.currency === currency) && ![...unique.values()].some(p => p === null);
  return { from, through, currency, periods, linkedPeriods,
    twrPct: complete && Number.isFinite(factor) ? round((factor - 1) * 100) : undefined,
    complete, cashFlows: { from, through, complete: !!wealthFlowCoverage(selected.map(s => s.flows), from, through, currency) },
    method: "IBKR-reported time-weighted returns in the account's base currency. Consecutive non-overlapping native periods are linked geometrically; gaps or conflicting reports leave the cumulative return unavailable. These annual endpoints do not reconstruct daily returns or benchmark comparisons." };
}

export async function wealthScoreboard() {
  const observations = readWealthPoints(), statements = flexWealth(config().ibkr.account);
  // Scope evidence to the persisted account; never use another statement's flows.
  const scope = config().ibkr.account ? accountKey(config().ibkr.account!) : observations.at(-1)?.accountKey;
  const expectedThrough = settledUSSessionDate();
  const sessions = expectedHistorySessions(historyBars("SPY").map(b => b.date), expectedThrough);
  const selected = statements.filter(s => !scope || accountKey(s.account) === scope);
  const points = statementWealthPoints(selected, config().ibkr.account).filter(p => p.date <= expectedThrough);
  const brokerReported = brokerReportedReturns(selected, config().ibkr.account);
  return { ...wealthSummary(points, sessions, selected.map(s => s.flows)), expectedThrough,
    brokerReported, drivers: accountDrivers(points, selected), tradesVsNothing: await tradesVsNothingWithBackfill({ points, statements: selected, account: config().ibkr.account,
      brokerPeriods: brokerReported?.periods ?? [], summarize: wealthSummary }) };
}

import { createHash } from "node:crypto";
import type { LiveSnapshot } from "../data/ibkr";

export type EvidencePlan = { planId?: string; name: string; confirmedOn: string; firstWeek: string; scoreSymbol: string;
  instruments: { symbol: string; currency: string; conId?: number }[]; weeklyBaseAmount: number; currency: string; timeZone: string; doneBand: [number, number] };
export type OriginalExecution = { account: string | null; symbol: string; currency: string; assetClass: string; conId: number | null;
  execId: string | null; date: string | null; side: "BUY" | "SELL" | null; quantity: number | null; price: number | null; fxRateToBase: number | null };
export type OriginalReport = { account: string | null; from: string | null; through: string | null; baseCurrency: string | null;
  generatedAt?: string | null; observationAt?: string | null; valid: boolean; executions: OriginalExecution[] };
export type UnverifiedExecution = Pick<OriginalExecution, "account" | "symbol" | "currency" | "assetClass" | "conId" | "execId" | "date"> & { observedAt?: string };
const day = (s: string | null): s is string => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
const positive = (v: number | null | undefined): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
const plus = (d: string, n: number) => new Date(Date.parse(d + "T12:00:00Z") + n * 864e5).toISOString().slice(0, 10);
const money = (n: number) => Math.round(n * 100) / 100;

/** Original explicit clock only. An unzoned Flex clock is retained, never guessed. */
export function reportObservationAt(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const native = raw.match(/^(\d{4})(\d{2})(\d{2});(\d{2})(\d{2})(\d{2})(Z| UTC| [+-]\d{2}:\d{2})$/);
  const iso = native ? `${native[1]}-${native[2]}-${native[3]}T${native[4]}:${native[5]}:${native[6]}${native[7] === " UTC" ? "Z" : native[7]!.trim()}` : raw;
  const match = iso.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/);
  if (!match || !day(match[1]!) || Number(match[2]) > 23 || Number(match[3]) > 59 || Number(match[4]) > 59 || !Number.isFinite(Date.parse(iso))) return null;
  return new Date(iso).toISOString();
}

/** Identity contains no account, amount, goal, current row or week. */
export function standingPlanIdentity(plan: EvidencePlan) {
  if (plan.planId !== undefined) return { planId: plan.planId, origin: "configured" as const };
  const instruments = plan.instruments.map(i => [i.symbol, i.currency, i.conId ?? null]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const identity = [plan.name, plan.confirmedOn, plan.firstWeek, plan.scoreSymbol, instruments];
  return { planId: "legacy-" + createHash("sha256").update(JSON.stringify(identity)).digest("hex"), origin: "legacy_derived" as const };
}

export function standingPlanBasePct(plan: EvidencePlan, reading: LiveSnapshot | undefined, account: string | undefined, now: string) {
  const no = (reason: string) => ({ weeklyBasePctPortfolio: null, weeklyBasePctEvidence: { available: false, asOf: null, reason } });
  if (!reading || !account || reading.account !== account) return no("reading_or_scope_unavailable");
  if (!Number.isFinite(Date.parse(now)) || !Number.isFinite(Date.parse(reading.fetchedAt)) || Date.parse(reading.fetchedAt) > Date.parse(now)) return no("reading_time_unavailable");
  if (reading.netLiquidationAvailable === false || !positive(reading.netLiquidation)) return no("nav_unavailable");
  const rate = reading.baseCurrency === plan.currency ? 1 : reading.fx[plan.currency];
  if (!positive(rate)) return no("conversion_unavailable");
  const pct = plan.weeklyBaseAmount * rate / reading.netLiquidation * 100;
  if (!positive(pct)) return no("numerical_base_unavailable");
  return { weeklyBasePctPortfolio: pct, weeklyBasePctEvidence: { available: true, asOf: reading.fetchedAt, reason: null } };
}

/** Strict facts are additive; they do not reinterpret the compatible historical ledger. */
export function standingPlanPurchaseFacts(plan: EvidencePlan, window: { week: string; through: string; scheduled: number | null },
  evidence: { account?: string; now: string; reports: OriginalReport[]; unverifiedExecutions: UnverifiedExecution[]; readingAsOf: string | null }) {
  const validWindow = day(window.week) && day(window.through) && window.through >= window.week && window.through <= plus(window.week, 6);
  const dates: string[] = []; if (validWindow) for (let d = window.week; d <= window.through; d = plus(d, 1)) dates.push(d);
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: plan.timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(evidence.now));
  const nativeToday = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(evidence.now));
  const fullDaysBefore = today < nativeToday ? today : nativeToday;
  const sourceDay = (r: OriginalReport, zone: string) => new Intl.DateTimeFormat("sv-SE", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(r.observationAt!));
  const sourceFullDaysBefore = (r: OriginalReport) => [sourceDay(r, plan.timeZone), sourceDay(r, "America/New_York")].sort()[0]!;
  const reports = evidence.reports.filter(r => r.valid && !!evidence.account && r.account === evidence.account && day(r.from) && day(r.through)
    && r.from <= r.through && r.through <= today && !!r.observationAt && !!reportObservationAt(r.generatedAt)
    && reportObservationAt(r.generatedAt) === reportObservationAt(r.observationAt)
    && Date.parse(r.observationAt) <= Date.parse(evidence.now) && r.through <= sourceDay(r, "America/New_York"));
  const related = reports.filter(r => r.through! >= window.week && r.from! <= window.through);
  const matching = (e: Pick<OriginalExecution, "symbol" | "currency" | "assetClass" | "conId">) => e.assetClass === "STK"
    && plan.instruments.some(i => i.currency === e.currency && (i.conId !== undefined ? e.conId === i.conId : i.symbol === e.symbol));
  // A missing contract cannot rule out an alias of a configured contract. Retain
  // it as uncertain evidence instead of certifying that no purchase occurred.
  const possible = (e: Pick<OriginalExecution, "symbol" | "currency" | "assetClass" | "conId">) => (!e.assetClass || e.assetClass === "STK")
    && plan.instruments.some(i => (!e.currency || i.currency === e.currency) && (i.conId !== undefined ? e.conId === null || e.conId === i.conId : i.symbol === e.symbol));
  const rows = reports.flatMap(report => report.executions.map(execution => ({ execution, report })));
  const ids = new Map<string, typeof rows>();
  for (const row of rows) if (row.execution.execId) ids.set(row.execution.execId, [...(ids.get(row.execution.execId) ?? []), row]);
  const knownSide = (e: OriginalExecution) => e.side === "BUY" || e.side === "SELL";
  const baseIdentity = (e: UnverifiedExecution, original: OriginalExecution | undefined) => !!original && e.account === original.account
    && e.currency === original.currency && e.assetClass === original.assetClass
    && (e.conId !== null && original.conId !== null ? e.conId === original.conId : e.symbol === original.symbol);
  const nativeIdentity = (e: OriginalExecution) => [e.currency, e.conId ?? e.symbol];
  const inWindow = (date: string | null) => day(date) && date >= window.week && date <= window.through;
  const readingConflicts = evidence.unverifiedExecutions.filter(e => e.account === evidence.account && e.execId)
    .flatMap(e => (ids.get(e.execId!) ?? []).filter(r => (possible(e) || possible(r.execution))
      && (!baseIdentity(e, r.execution) || day(e.date) && day(r.execution.date) && r.execution.date !== e.date))
      .map(r => ({ id: e.execId!, relevant: inWindow(e.date) || inWindow(r.execution.date) || !day(e.date) && related.includes(r.report) })));
  const conflictIds = new Set([...ids].filter(([, rs]) => {
    const known = rs.filter(r => knownSide(r.execution) && positive(r.execution.quantity) && positive(r.execution.price));
    return new Set(known.map(({ execution: e }) => JSON.stringify([e.account, nativeIdentity(e), e.assetClass, e.side, e.quantity, e.price]))).size > 1
      || new Set(rs.filter(r => day(r.execution.date)).map(r => r.execution.date)).size > 1;
  }).map(([id]) => id));
  for (const conflict of readingConflicts) conflictIds.add(conflict.id);
  const resolved = new Map(rows.filter(({ execution: e, report: r }) => !!e.execId && !conflictIds.has(e.execId) && e.account === evidence.account
    && matching(e) && day(e.date) && e.date >= r.from! && e.date <= r.through! && knownSide(e) && positive(e.quantity) && positive(e.price)).map(r => [r.execution.execId!, r.execution]));
  const sameIdentity = (e: UnverifiedExecution, original: OriginalExecution | undefined) => baseIdentity(e, original)
    && (e.date === null || day(e.date) && e.date === original!.date);
  let hasObservedGrossBuys = false, hasObservedSales = false, hasObservedUndatedBuys = false, hasObservedUndatedSales = false;
  let hasUndatedUnknownSideBlockers = false, hasUnresolvedMatchingUndatableFills = false,
    hasUnverifiedMatchingExecutions = !validWindow || !evidence.account || readingConflicts.some(c => c.relevant);
  let grossBuyConversionMissing = false, saleConversionMissing = false, bought = 0, sold = 0;
  const units = new Map<string, { buys: number; sales: number }>(), used = new Set<string>();
  for (const { execution: e, report } of rows) {
    if (possible(e) && related.includes(report) && day(e.date) && (e.date < report.from! || e.date > report.through!)) { hasUnverifiedMatchingExecutions = true; continue; }
    if (!possible(e) || e.account !== evidence.account || day(e.date) && (e.date < window.week || e.date > window.through)) continue;
    if (!day(e.date) && !related.includes(report)) continue;
    if (e.execId && conflictIds.has(e.execId)) {
      hasUnverifiedMatchingExecutions = true;
      if (!day(e.date)) hasUnresolvedMatchingUndatableFills = true;
      continue;
    }
    if (!day(e.date)) {
      if (e.execId && sameIdentity(e, resolved.get(e.execId))) continue;
      hasUnresolvedMatchingUndatableFills = true;
      if (!knownSide(e)) hasUndatedUnknownSideBlockers = true;
      if (matching(e) && knownSide(e) && positive(e.quantity) && positive(e.price)) {
        if (e.side === "BUY") hasObservedUndatedBuys = true; else hasObservedUndatedSales = true;
      } else hasUnverifiedMatchingExecutions = true;
      continue;
    }
    if (!matching(e) || !knownSide(e) || !positive(e.quantity) || !positive(e.price) || e.date < report.from! || e.date > report.through!) { hasUnverifiedMatchingExecutions = true; continue; }
    if (e.execId && used.has(e.execId)) continue;
    if (e.execId) used.add(e.execId);
    if (e.side === "BUY") hasObservedGrossBuys = true; else hasObservedSales = true;
    const key = JSON.stringify(nativeIdentity(e));
    const totals = units.get(key) ?? { buys: 0, sales: 0 };
    if (e.side === "BUY") totals.buys += e.quantity; else totals.sales += e.quantity;
    units.set(key, totals);
    const rate = e.currency === plan.currency ? 1 : report.baseCurrency === plan.currency ? e.fxRateToBase : null;
    const amount = positive(rate) ? e.quantity * e.price * rate : null;
    if (amount === null || !positive(amount)) {
      if (e.side === "BUY") grossBuyConversionMissing = true; else saleConversionMissing = true;
    } else if (e.side === "BUY") bought += amount; else sold += amount;
  }
  for (const e of evidence.unverifiedExecutions) {
    if (!possible(e) || e.account !== evidence.account || day(e.date) && (e.date < window.week || e.date > window.through)
      || e.execId && sameIdentity(e, resolved.get(e.execId))
      || !day(e.date) && e.observedAt && Number.isFinite(Date.parse(e.observedAt)) && new Intl.DateTimeFormat("sv-SE", { timeZone: plan.timeZone }).format(new Date(e.observedAt)) < window.week) continue;
    hasUnverifiedMatchingExecutions = true;
    if (!day(e.date)) { hasUnresolvedMatchingUndatableFills = true; hasUndatedUnknownSideBlockers = true; }
  }
  // A report-date label cannot certify the unfinished remainder of either clock's day.
  const missingDays = dates.filter(d => d >= fullDaysBefore || !reports.some(r => r.from! <= d && r.through! >= d && d < sourceFullDaysBefore(r)));
  const coveredDays = dates.filter(d => !missingDays.includes(d));
  let contiguousThroughDay: string | null = null;
  for (const d of dates) { if (missingDays.includes(d)) break; contiguousThroughDay = d; }
  const allRequiredDaysCovered = validWindow && missingDays.length === 0;
  // Match the unchanged ledger's explicit native-unit and cash precision.
  const roundedBought = money(bought), roundedSold = money(sold);
  grossBuyConversionMissing ||= !Number.isFinite(roundedBought); saleConversionMissing ||= !Number.isFinite(roundedSold);
  const values = [...units.values()].map(v => Math.round((v.buys - v.sales) * 1e8) / 1e8);
  const nativeUnitsAvailable = [...units.values()].every(v => Number.isFinite(v.buys) && Number.isFinite(v.sales)) && values.every(Number.isFinite);
  if (!nativeUnitsAvailable) hasUnverifiedMatchingExecutions = true;
  const roundedNet = money(roundedBought - roundedSold);
  const conversionMissing = grossBuyConversionMissing || saleConversionMissing || !Number.isFinite(roundedNet);
  const complete = allRequiredDaysCovered && !hasUnverifiedMatchingExecutions && !hasUnresolvedMatchingUndatableFills;
  const hasObservedPositiveNetUnits = nativeUnitsAvailable && values.some(v => v > 0), hasObservedNegativeNetUnits = nativeUnitsAvailable && values.some(v => v < 0);
  const net = !conversionMissing && nativeUnitsAvailable ? roundedNet : null;
  const netAdded = net !== null && hasObservedPositiveNetUnits ? net : net === null ? null : 0;
  const confirmedNetAdditionsPositive = complete && netAdded !== null ? netAdded > 0 : null;
  const scheduled = window.scheduled !== null && Number.isFinite(window.scheduled) && window.scheduled >= 0 ? money(window.scheduled) : null;
  const doneThreshold = scheduled !== null ? scheduled * plan.doneBand[0] / 100 : null;
  const confirmedDoneBandReached = complete && netAdded !== null && scheduled !== null && Number.isFinite(scheduled) && doneThreshold !== null && Number.isFinite(doneThreshold) && doneThreshold >= 0
    ? netAdded > 0 && (scheduled === 0 || netAdded >= doneThreshold) : null;
  return { hasObservedGrossBuys, hasObservedSales, hasObservedUndatedBuys, hasObservedUndatedSales, hasUndatedUnknownSideBlockers,
    hasObservedPositiveNetUnits, hasObservedNegativeNetUnits,
    observedNetUnitsState: hasUnverifiedMatchingExecutions || hasUnresolvedMatchingUndatableFills ? "unknown" : hasObservedPositiveNetUnits && hasObservedNegativeNetUnits ? "mixed"
      : hasObservedPositiveNetUnits ? "positive_some" : hasObservedNegativeNetUnits ? "negative_some" : "zero",
    observedBuysWithoutPositiveNetUnits: nativeUnitsAvailable && hasObservedGrossBuys && !hasObservedPositiveNetUnits,
    grossBuyConversionMissing, saleConversionMissing, conversionMissing, hasUnresolvedMatchingUndatableFills, hasUnverifiedMatchingExecutions,
    observedGrossBuyValueAvailable: !grossBuyConversionMissing, observedSaleValueAvailable: !saleConversionMissing,
    observedNetFlowValueAvailable: net !== null,
    observedNetFlowSign: net === null ? null : net > 0 ? "positive" : net < 0 ? "negative" : "zero",
    confirmedNetAdditionsPositive, confirmedDoneBandReached,
    canConfirmGrossBuyAbsence: complete && !hasObservedGrossBuys && !hasObservedUndatedBuys,
    canConfirmSalesAbsence: complete && !hasObservedSales && !hasObservedUndatedSales,
    coverage: { from: window.week, targetThroughDay: window.through, allRequiredDaysCovered, fullCalendarDaysComplete: allRequiredDaysCovered,
      contiguousThroughDay, latestCoveredDay: coveredDays.at(-1) ?? null, requiredDayCount: dates.length, coveredDayCount: coveredDays.length, missingDays,
      hasNoncontiguousCoveredDays: coveredDays.some(d => contiguousThroughDay === null || d > contiguousThroughDay),
      sourceKinds: coveredDays.length ? ["flex_execution_report" as const] : [], readingAsOf: evidence.readingAsOf,
      segments: related.map(r => ({ from: r.from! < window.week ? window.week : r.from!, throughDay: [r.through!, window.through, plus(fullDaysBefore, -1), plus(sourceFullDaysBefore(r), -1)].sort()[0]!,
        scope: "full_report_days" as const, source: "flex_execution_report" as const, throughAsOf: null })).filter(s => s.from <= s.throughDay) } };
}

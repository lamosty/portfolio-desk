import { savedFlexExecutionEvidence } from "./flex";
import { readingFillDate } from "./account-readings";
import { savedBarEvidence } from "./bars";
import { sessionClock } from "./volume";
import type { LiveSnapshot } from "./ibkr";
import type { StandingPlan } from "../standing-plans";
import { standingPlanBasePct, standingPlanPurchaseFacts, type UnverifiedExecution } from "../calc/standing-plan-evidence";
import type { NativeObservation, StepProduct } from "../calc/standing-plan-steps";

/** Saved inputs only. No broker, provider, new side tags or inferred empty-day coverage. */
export function savedStandingPlanEvidence(account: string | undefined, readings: LiveSnapshot[], now: string, dataDir?: string) {
  const valid = readings.filter(r => !!account && r.account === account && Number.isFinite(Date.parse(r.fetchedAt)) && Date.parse(r.fetchedAt) <= Date.parse(now));
  const latest = valid.toSorted((a, b) => a.fetchedAt.localeCompare(b.fetchedAt)).at(-1);
  const report = savedFlexExecutionEvidence(dataDir);
  const unverifiedExecutions: UnverifiedExecution[] = valid.flatMap(reading => reading.fills.map(fill => ({
    account: reading.account ?? null, symbol: fill.symbol, currency: fill.currency, assetClass: fill.secType, conId: null,
    execId: fill.execId ?? null, date: readingFillDate(fill), observedAt: reading.fetchedAt })));
  return { account, now, reports: report ? [report] : [], unverifiedExecutions, readingAsOf: latest?.fetchedAt ?? null, latest };
}
export function savedPlanRatios(plan: StandingPlan, saved: ReturnType<typeof savedStandingPlanEvidence>) {
  return standingPlanBasePct(plan, saved.latest, saved.account, saved.now);
}
export function savedPlanPurchaseFacts(plan: StandingPlan, window: { week: string; through: string; scheduled: number | null }, saved: ReturnType<typeof savedStandingPlanEvidence>) {
  return standingPlanPurchaseFacts(plan, window, saved);
}

/** A typed original observation; no USD/share/exposure guessed from plan membership. */
export function savedPlanNativeInputs(plan: StandingPlan, date: string | undefined, saved: ReturnType<typeof savedStandingPlanEvidence>, dataDir?: string) {
  const observe = (symbol: string, currency?: string, conId?: number): NativeObservation | undefined => {
    const evidence = savedBarEvidence(symbol, symbol === plan.scoreSymbol, dataDir), rows = evidence.rows.filter(r => r.date === date);
    if (rows.length !== 1) return;
    const row = rows[0]!, p = row.provenance;
    const contract = saved.latest?.positions.filter(pos => pos.symbol === symbol && pos.secType === "STK" && pos.currency === (currency ?? p.currency));
    const required = conId ?? plan.instruments.find(i => i.symbol === symbol && i.currency === p.currency)?.conId;
    const identityReason = required !== undefined && (contract?.length !== 1 || contract[0]!.conId !== required) ? "configured_native_identity_unavailable" : null;
    const unit = !identityReason && contract?.length === 1 && contract[0]!.currency === p.currency ? "share" : "";
    const fetch = p.fetchedAt && Number.isFinite(Date.parse(p.fetchedAt)) ? sessionClock(p.fetchedAt) : null;
    const validDate = /^\d{4}-\d{2}-\d{2}$/.test(row.date) && Number.isFinite(Date.parse(row.date)) && new Date(row.date).toISOString().slice(0, 10) === row.date;
    const settled = validDate && !!fetch && (row.date < fetch.date || row.date === fetch.date && fetch.minute >= 17 * 60);
    return { symbol, date: row.date, close: row.close, currency: p.currency ?? "", unit, source: p.source ?? "", adjustment: p.adjustment ?? "unknown", identityReason,
      affirmativeComplete: !identityReason && row.rawComplete === true && row.rawPartial !== true && p.session === "regular" && p.calendar !== "venue_unverified"
        && !!p.source && !!p.currency && !!p.adjustment && p.adjustment !== "unknown" && !!settled && Date.parse(p.fetchedAt!) <= Date.parse(saved.now) };
  };
  const referenceObservation = observe(plan.scoreSymbol);
  const products: StepProduct[] = plan.instruments.map(i => ({ symbol: i.symbol, currency: i.currency, observation: observe(i.symbol, i.currency, i.conId) }));
  // No retained common-exposure producer exists. Other product columns remain explicitly unavailable.
  return { referenceObservation, products };
}

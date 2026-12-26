import { currentFlexRecord, flexPositions, flexTrades } from "./data/flex";
import { establishedAccount, lastAccountReading, recentAccountFills } from "./data/account-readings";
import { actedOn, addDays, mergeTrades, type Trade } from "./mirror";
import { originOf, type Idea } from "./store";
import type { LiveSnapshot } from "./data/ibkr";

export type OwnerFill = { state: "seen" | "not-seen" | "unknown"; checkedAt: string; through?: string; premiumUsd?: number };
export type TradeEvidence = { trades: Trade[]; coveredFrom?: string; coveredUntil: string; ambiguous?: boolean };
export const ownerTrade = (idea: Pick<Idea, "origin" | "action">) => originOf(idea) === "owner" && /^(buy|bought|add|long|sell|sold|trim|short|exit|reduce|cut)\b/i.test(idea.action.replaceAll("_", " "));

/** Local evidence only: logging or a health check never refreshes the broker. */
export function savedTradeEvidence(since = ""): TradeEvidence {
  try {
    const raw = flexTrades(since), record = raw && currentFlexRecord(raw), statement = flexPositions();
    const scope = establishedAccount(statement?.account ?? record?.account), reading = lastAccountReading(scope);
    const current = record && scope && record.account === scope ? record : undefined;
    const fills = reading && scope && reading.account === scope ? recentAccountFills(reading, since).flatMap(f => f.date ? [{ ...f, date: f.date }] : []) : [];
    const merged = mergeTrades(current?.trades ?? [], fills, new Date().toISOString().slice(0, 10), current?.coveredUntil ?? "");
    return { trades: merged.trades, coveredFrom: current?.coveredFrom, coveredUntil: current?.coveredUntil ?? "", ambiguous: !!merged.tradeMerge || !!current?.mergeError };
  } catch { return { trades: [], coveredUntil: "", ambiguous: true }; }
}
function optionTicket(trade: Trade, idea: Idea) {
  if (trade.assetClass !== "OPT" || trade.side !== "BUY" || trade.currency !== "USD" || !trade.symbol || idea.legs?.length !== 1) return false;
  const occ = trade.symbol.replace(/\s/g, "").match(/^(.*?)\d{6}([CP])(\d{8})$/), leg = idea.legs[0]!;
  const expiry = trade.symbol.replace(/\s/g, "").match(/(\d{6})[CP]\d{8}$/)?.[1];
  return occ?.[1] === idea.symbol && occ[2] === (leg.right === "call" ? "C" : "P") && Number(occ[3]) / 1000 === leg.strike && expiry === idea.expiry?.replaceAll("-", "").slice(2);
}
export function reconcileOwnerFill(idea: Idea, evidence: TradeEvidence, now = new Date().toISOString()): OwnerFill {
  const match = evidence.ambiguous ? undefined : actedOn(idea, evidence.trades, evidence.coveredUntil);
  const start = addDays(new Date(idea.createdAt).toLocaleDateString("en-CA", { timeZone: "America/New_York" }), -3);
  const state = match === "candidate_match" ? "seen" : match === "no" && evidence.coveredFrom && evidence.coveredFrom <= start ? "not-seen" : "unknown";
  const result: OwnerFill = { state, checkedAt: now, ...(evidence.coveredUntil ? { through: evidence.coveredUntil } : {}) };
  if (idea.bucket === "wild" && !evidence.ambiguous) {
    const end = addDays(start, 8), fills = evidence.trades.filter(t => t.date >= start && t.date <= end && optionTicket(t, idea));
    if (fills.length && fills.every(t => t.price !== undefined && t.quantity !== undefined)) {
      result.state = "seen";
      result.premiumUsd = fills.reduce((n, t) => n + t.price! * t.quantity! * (t.multiplier ?? 100), 0);
    } else if (result.state === "seen") result.state = "unknown";
  }
  return result;
}

/** Only a fresh complete reading can disarm a sold holding's alarm. */
export function freshHeldSymbols(now: number): Set<string> | undefined {
  const statement = flexPositions(), scope = establishedAccount(statement?.account), reading = lastAccountReading(statement?.account);
  return freshHoldingSet(reading, scope, now);
}
export function freshHoldingSet(reading: LiveSnapshot | undefined, scope: string | undefined, now: number): Set<string> | undefined {
  if (!scope || reading?.account !== scope) return;
  const age = now - Date.parse(reading.fetchedAt);
  if (!Number.isFinite(age) || age < 0 || age > 10 * 60_000) return;
  return new Set(reading.positions.filter(p => p.quantity !== 0).map(p => p.option?.underlying ?? p.symbol));
}

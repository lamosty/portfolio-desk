import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config, ownTerms } from "../config";
import { cachedDataOnly, requireProviderAccess } from "./access";
import { beforeDeadline, valueAt, FED_PATH_SERIES, type Series } from "./fred";
import { fomcCalendar, FOMC_CALENDAR_SOURCE, FOMC_MEETINGS } from "./fomc-calendar";
import { politeFetch, PoliteRefusal } from "./polite-http";

const METHODOLOGY = "https://www.cmegroup.com/articles/2023/understanding-the-cme-group-fedwatch-tool-methodology.html";
const MONTH_CODES = "FGHJKMNQUVXZ";
export { FED_PATH_SERIES } from "./fred";
type Close = { date: string; close: number };
export type FedContract = { month: string; symbol: string; closes: Close[]; savedAt?: string; fromSavedCopy?: { reason: string }; missing?: string };
type MonthRate = { start?: number; end?: number; startAnchor?: string; endAnchor?: string; used: string[] };
const rounded = (n: number, digits = 6) => Number(n.toFixed(digits));
const nextMonth = (month: string) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 1)).toISOString().slice(0, 7);
export const fedContractSymbol = (month: string) => `ZQ${MONTH_CODES[Number(month.slice(5, 7)) - 1]}${month.slice(2, 4)}.CBT`;

export function fedPathWindow(today: string, observedFrom = today) {
  const through = new Date(Date.parse(`${today}T00:00:00Z`) + 365 * 864e5).toISOString().slice(0, 10);
  const calendar = fomcCalendar(today, through), decisions = calendar.events.map(e => e.date);
  const allDecisions = FOMC_MEETINGS.map(([, date]) => date);
  const meetingMonths = new Set(allDecisions.map(d => d.slice(0, 7)));
  const months: string[] = [];
  const treeDecisions = allDecisions.filter(date => date >= observedFrom && date <= through);
  if (decisions.length && treeDecisions.length) {
    const last = decisions.at(-1)!.slice(0, 7), knownThrough = calendar.coverage.through.slice(0, 7);
    // A full meeting-free month before the first decision also fixes its start.
    const first = treeDecisions[0]!.slice(0, 7), observedMonth = observedFrom.slice(0, 7);
    const from = observedMonth < first ? nextMonth(observedMonth) : first;
    for (let month = from; month <= knownThrough; month = nextMonth(month)) {
      months.push(month);
      if (month > last && !meetingMonths.has(month)) break;
    }
  }
  return { decisions, allDecisions, months, calendar };
}

const contractFile = (month: string) => join(config().dataDir, "cache", "fed-path", `${fedContractSymbol(month)}.json`);
function savedContract(month: string): FedContract | undefined {
  try {
    const saved = JSON.parse(readFileSync(contractFile(month), "utf8"));
    if (!Number.isFinite(saved.at) || saved.symbol !== fedContractSymbol(month) || !Array.isArray(saved.closes) || !saved.closes.length
      || saved.closes.some((c: Close) => !/^\d{4}-\d{2}-\d{2}$/.test(c.date) || !Number.isFinite(c.close) || c.close <= 0 || c.close > 100)) return;
    return { month, symbol: saved.symbol, closes: saved.closes, savedAt: new Date(saved.at).toISOString() };
  } catch { return; }
}

const inflight = new Map<string, Promise<FedContract>>();
function refreshContract(month: string, until: number): Promise<FedContract> {
  const symbol = fedContractSymbol(month);
  const pending = inflight.get(symbol);
  if (pending) return pending;
  const work = (async () => {
    requireProviderAccess("Yahoo");
    // Same public chart endpoint and polite host gate as CL=F; one request per month.
    const response = await politeFetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=3mo`, { signal: AbortSignal.timeout(Math.max(1, Math.min(60_000, until - Date.now()))) }, { deadline: Number.isFinite(until) ? until : undefined });
    if (!response.ok) throw new Error("Fed funds futures closes unavailable");
    const payload = await response.json(), result = payload?.chart?.result?.[0], meta = result?.meta;
    if (meta?.symbol !== symbol || meta.currency !== "USD" || meta.instrumentType !== "FUTURE"
      || typeof meta.exchangeTimezoneName !== "string" || !Array.isArray(result.timestamp)) throw new Error("Fed funds futures response invalid");
    const venueDay = new Intl.DateTimeFormat("sv-SE", { timeZone: meta.exchangeTimezoneName });
    const today = venueDay.format(new Date()), quotes = result.indicators?.quote?.[0]?.close;
    const closes: Close[] = result.timestamp.flatMap((stamp: unknown, index: number) => {
      if (typeof stamp !== "number" || !Number.isFinite(stamp) || stamp <= 0 || stamp * 1000 > Date.now()) return [];
      const date = venueDay.format(new Date(stamp * 1000)), close = quotes?.[index];
      // A current-day bar may still trade: use completed daily closes, never a live mark.
      return date < today && typeof close === "number" && Number.isFinite(close) && close > 0 && close <= 100 ? [{ date, close }] : [];
    }).sort((a: Close, b: Close) => a.date.localeCompare(b.date));
    if (!closes.length || new Set(closes.map(c => c.date)).size !== closes.length) throw new Error("Fed funds futures closes invalid");
    const at = Date.now(), file = contractFile(month);
    mkdirSync(join(config().dataDir, "cache", "fed-path"), { recursive: true });
    writeFileSync(file, JSON.stringify({ at, symbol, closes }));
    return { month, symbol, closes, savedAt: new Date(at).toISOString() };
  })().finally(() => inflight.delete(symbol));
  inflight.set(symbol, work);
  return work;
}

/** Only one monthly contract at a time. Never start refills beyond this tool call. */
export async function readFedContracts(months: string[], until: number): Promise<FedContract[]> {
  if (!ownTerms("yahoo")) return months.map(month => ({
    month, symbol: fedContractSymbol(month), closes: [], missing: "Yahoo Finance is off in the source settings.",
  }));
  const results: FedContract[] = [];
  for (const month of months) {
    const saved = savedContract(month);
    if (saved && (cachedDataOnly() || Date.now() - Date.parse(saved.savedAt!) < 12 * 3600_000)) {
      results.push(saved);
      continue;
    }
    const read = Date.now() >= until ? { late: true } : await beforeDeadline(refreshContract(month, until), until);
    if ("value" in read) { results.push(read.value); continue; }
    // Contracts with no remaining budget stay explicitly missing, even if the gate declined early.
    const reason = "late" in read || read.error instanceof Error && /pacing exceeds request deadline|request cancelled or expired/.test(read.error.message) ? "timed out" : read.error instanceof PoliteRefusal ? "paused by provider" : "futures refresh unavailable";
    results.push(saved ? { ...saved, fromSavedCopy: { reason } } : { month, symbol: fedContractSymbol(month), closes: [], missing: reason });
  }
  return results;
}

function fedPathAsOf(today: string, contracts: FedContract[]) {
  const available = contracts.filter(c => c.closes.length);
  const commonDates = available.length ? available[0]!.closes.map(c => c.date).filter(date => date < today && available.every(c => c.closes.some(x => x.date === date))) : [];
  return commonDates.sort().at(-1) ?? null;
}

/** Saved prices can precede a decision that today's initial window has skipped.
 * Backfill its contracts under the same deadline before building the tree. */
export async function readFedPathContracts(today: string, until: number) {
  let window = fedPathWindow(today);
  const contracts = await readFedContracts(window.months, until);
  for (let asOf = fedPathAsOf(today, contracts); asOf; asOf = fedPathAsOf(today, contracts)) {
    window = fedPathWindow(today, asOf);
    const months = window.months.filter(month => !contracts.some(c => c.month === month));
    if (!months.length) break;
    contracts.push(...await readFedContracts(months, until));
  }
  return { window, contracts: contracts.sort((a, b) => a.month.localeCompare(b.month)) };
}

export function fedPathView(today: string, decisions: string[], allDecisions: readonly string[], contracts: FedContract[], series: Map<string, Series>) {
  const missing = contracts.filter(c => c.missing).map(c => ({ id: c.symbol, reason: c.missing! }));
  // Every input must refer to the same futures close, including when one saved
  // contract lags the others. Never splice prices from different trading days.
  const asOf = fedPathAsOf(today, contracts);
  const obs = (id: string) => asOf ? valueAt(series.get(id)?.obs ?? [], asOf) : undefined;
  const lower = obs("DFEDTARL"), upper = obs("DFEDTARU"), effective = obs("EFFR");
  const lowerBefore = asOf ? series.get("DFEDTARL")?.obs.findLast(o => o.date < asOf) : undefined;
  const upperBefore = asOf ? series.get("DFEDTARU")?.obs.findLast(o => o.date < asOf) : undefined;
  const sameDayPending = lower && upper && lowerBefore && upperBefore
    && lower.value === lowerBefore.value && upper.value === upperBefore.value;
  const completedDecision = asOf ? allDecisions.findLast(date => date < asOf) : undefined;
  const completedEffectiveDate = completedDecision
    ? new Date(Date.parse(`${completedDecision}T00:00:00Z`) + 864e5).toISOString().slice(0, 10) : undefined;
  const rangeUnavailable = completedEffectiveDate && (!lower || !upper
    || lower.date < completedEffectiveDate || upper.date < completedEffectiveDate)
    ? `The saved FRED target-range bounds do not yet cover ${completedEffectiveDate}, when the completed Fed decision took effect` : undefined;
  const validCurrent = lower && upper && effective && [lower.value, upper.value, effective.value].every(Number.isFinite)
    && lower.value >= 0 && Math.abs(upper.value - lower.value - 0.25) < 1e-6 && effective.value >= 0;
  for (const id of FED_PATH_SERIES) {
    const observation = obs(id);
    if (!observation) missing.push({ id, reason: "No FRED observation on or before the futures close" });
    else if (id !== "EFFR" && completedEffectiveDate && observation.date < completedEffectiveDate)
      missing.push({ id, reason: rangeUnavailable! });
  }
  const byMonth = new Map(contracts.map(c => [c.month, c]));
  const meetingByMonth = new Map(allDecisions.map(date => [date.slice(0, 7), date]));
  const rates = new Map<string, MonthRate>();
  const avg = (month: string) => {
    const close = byMonth.get(month)?.closes.find(c => c.date === asOf)?.close;
    return close === undefined ? undefined : 100 - close;
  };
  const days = (month: string) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
  // CME FedWatch's anchor order, including its reverse propagation rule:
  // https://www.cmegroup.com/articles/2023/understanding-the-cme-group-fedwatch-tool-methodology.html
  // A decision changes EFFR the following day. Meeting-free full months anchor
  // the preceding month's end and following month's start. Forward propagation
  // stops after one month; backward propagation preserves a start already fixed
  // by the preceding anchor (October sets November's start in CME's example).
  for (let i = 0; i < contracts.length; i++) {
    const anchor = contracts[i]!.month, rate = avg(anchor);
    if (!asOf || meetingByMonth.has(anchor) || anchor <= asOf.slice(0, 7) || rate === undefined) continue;
    rates.set(anchor, { start: rate, end: rate, used: [anchor] });
    const preceding = contracts[i - 1]?.month;
    if (preceding && meetingByMonth.has(preceding)) {
      const existing = rates.get(preceding);
      rates.set(preceding, { ...existing, end: rate, endAnchor: anchor, used: [...new Set([...(existing?.used ?? []), anchor])] });
    }
    const following = contracts[i + 1]?.month;
    if (following && meetingByMonth.has(following)) {
      const existing = rates.get(following);
      rates.set(following, { ...existing, start: rate, startAnchor: anchor, used: [...new Set([anchor, ...(existing?.used ?? [])])] });
    }
  }
  for (const [month, rate] of rates) {
    if (!rate.startAnchor || rate.end !== undefined) continue;
    const average = avg(month), before = Number(meetingByMonth.get(month)!.slice(8)), after = days(month) - before;
    if (average !== undefined && after > 0) {
      rate.end = (average * days(month) - rate.start! * before) / after;
      rate.used = [rate.startAnchor, month];
    }
  }
  for (let i = 0; i < contracts.length; i++) {
    const anchor = contracts[i]!.month, rate = rates.get(anchor);
    if (meetingByMonth.has(anchor) || rate?.end === undefined) continue;
    let end = rate.end, used = [anchor];
    for (let j = i - 1; j >= 0 && meetingByMonth.has(contracts[j]!.month); j--) {
      const month = contracts[j]!.month, average = avg(month), existing = rates.get(month);
      if (existing?.endAnchor) { end = existing.end!; used = [existing.endAnchor]; }
      const before = Number(meetingByMonth.get(month)!.slice(8));
      const start = existing?.startAnchor ? existing.start : average === undefined ? undefined : (average * days(month) - end * (days(month) - before)) / before;
      used = [...new Set([existing?.startAnchor ?? month, ...used])].sort();
      rates.set(month, { ...existing, start, end, used: [...used] });
      if (start === undefined || existing?.startAnchor) break;
      end = start;
    }
  }
  let distribution = new Map([[0, 1]]), chainMissing = false;
  const treeDecisions = asOf ? allDecisions.filter(date => (date > asOf || date === asOf && sameDayPending)
    && date <= (decisions.at(-1) ?? "")) : decisions;
  const meetings = treeDecisions.map(date => {
    const rate = rates.get(date.slice(0, 7)), used = rate?.used ?? [date.slice(0, 7)];
    const contractMonths = used.map(month => {
      const c = byMonth.get(month);
      return { month, symbol: fedContractSymbol(month), close: c?.closes.find(x => x.date === asOf)?.close ?? null,
        asOf, source: `https://finance.yahoo.com/quote/${encodeURIComponent(fedContractSymbol(month))}/history/`,
        savedAt: c?.savedAt ?? null, ...(c?.fromSavedCopy ? { fromSavedCopy: c.fromSavedCopy } : {}) };
    });
    const reason = !asOf ? "No common dated futures closes" : rangeUnavailable ? rangeUnavailable
      : !validCurrent ? "Current target range or effective rate unavailable or invalid"
      : rate?.start === undefined || rate.end === undefined ? "A meeting contract or meeting-free anchor is unavailable"
      : !Number.isFinite(rate.start) || !Number.isFinite(rate.end) || rate.start < 0 || rate.end < 0 ? "Implied effective rate is invalid"
      : chainMissing ? "An earlier meeting's probabilities are unavailable" : undefined;
    if (reason) {
      chainMissing = true;
      return { date, missing: true as const, reason, contractMonths };
    }
    const change = rounded((rate!.end! - rate!.start!) / 0.25, 10), low = Math.floor(change), fraction = change - low;
    const next = new Map<number, number>();
    for (const [steps, probability] of distribution) {
      for (const [move, p] of [[low, 1 - fraction], [low + 1, fraction]]) {
        if (p! <= 1e-10) continue;
        next.set(steps + move!, (next.get(steps + move!) ?? 0) + probability * p!);
      }
    }
    if ([...next.keys()].some(steps => lower!.value + steps * 0.25 < -1e-6)) {
      chainMissing = true;
      return { date, missing: true as const, reason: "The 25-basis-point probability tree implies a negative target range", contractMonths };
    }
    distribution = next;
    return { date, expectedRate: rounded(rate!.end!), inferredStartRate: rounded(rate!.start!), expectedChangeBps: rounded(change * 25),
      probabilities: [...distribution].sort(([a], [b]) => a - b).map(([steps, probability]) => ({ lower: rounded(lower!.value + steps * 0.25), upper: rounded(upper!.value + steps * 0.25), probabilityPct: rounded(probability * 100, 4) })), contractMonths };
  }).filter(meeting => decisions.includes(meeting.date) && meeting.date >= today);
  return { asOf, currentRange: validCurrent ? { lower: lower!.value, upper: upper!.value, lowerDate: lower!.date, upperDate: upper!.date } : null,
    effectiveRate: effective ? { value: effective.value, date: effective.date } : null, meetings, missing,
    sources: [{ name: "Yahoo daily CBOT 30-Day Fed Funds futures closes", url: "https://finance.yahoo.com/quote/ZQ=F/" },
      { name: "CME FedWatch calculation methodology", url: METHODOLOGY }, { name: "Federal Reserve meeting calendar", url: FOMC_CALENDAR_SOURCE },
      ...FED_PATH_SERIES.map(id => ({ name: `FRED ${id}`, url: `https://fred.stlouisfed.org/series/${id}` }))],
    note: "Market pricing, not a forecast. Calculated from dated Yahoo daily contract closes, not an official CME FedWatch probability feed or verified exchange settlements. The model assumes 25-basis-point moves and a stable effective-to-target-rate relationship. The tree starts from the target range on the futures observation date, includes a same-day decision when FRED's range is still unchanged from before it, then includes every later decision before hiding past meetings for display." };
}

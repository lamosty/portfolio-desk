import type { SavedPageHistory } from "../data/bars";
import { sessionClock, usRegularCloseMinute, settledUSSessionDate } from "../data/volume";
import { isUSPrimaryListing } from "../data/account-readings";

export type PageInstrument = { name: string; kind: "company" | "fund" | "crypto" | "other"; currency: string; venue?: string };
export type NativePageIdentity = { symbol: string; secType: string; currency: string; conId?: number; primaryExchange?: string };
const positive = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;
const date = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
const previousDay = (day: string) => new Date(Date.parse(day + "T12:00:00Z") - 864e5).toISOString().slice(0, 10);
export function expectedPageWindow(through: string, count: number): string[] | null {
  if (!date(through) || usRegularCloseMinute(through) === undefined || count < 1 || count > 1000) return null;
  const dates: string[] = [];
  for (let d = through; dates.length < count; d = previousDay(d)) {
    if (d < "2026-01-01" || d > "2028-12-31") return null;
    if (usRegularCloseMinute(d) !== undefined) dates.unshift(d);
  }
  return dates;
}
export function pageCloseEvidence(history: SavedPageHistory, display: PageInstrument | undefined, identity: NativePageIdentity | undefined, now: string) {
  const contract = history.contract;
  const native = identity ?? (contract?.symbol && contract.secType && contract.currency ? { symbol: contract.symbol, secType: contract.secType,
    currency: contract.currency, conId: contract.conId, primaryExchange: contract.primaryExch } : undefined);
  const venue = native?.primaryExchange;
  const identityKnown = !!display && !!native && native.symbol === history.symbol && native.secType === "STK" && Number.isSafeInteger(native.conId) && native.conId! > 0
    && native.currency === display.currency && isUSPrimaryListing(venue) && (!display.venue || display.venue === venue)
    && (contract?.conId === undefined || native.conId === contract.conId) && (!contract?.symbol || contract.symbol === native.symbol)
    && (!contract?.secType || contract.secType === native.secType) && (!contract?.currency || contract.currency === native.currency)
    && (!contract?.primaryExch || contract.primaryExch === venue) && (!history.currency || history.currency === native.currency) && history.scopeMatches;
  const latest = settledUSSessionDate(now);
  const byDate = new Map<string, SavedPageHistory["rows"]>();
  for (const row of history.rows) byDate.set(row.date, [...(byDate.get(row.date) ?? []), row]);
  const at = (d: string) => {
    const rows = byDate.get(d) ?? [];
    if (!identityKnown || rows.length !== 1 || !date(d) || d > latest || usRegularCloseMinute(d) === undefined) return null;
    const r = rows[0]!, p = r.provenance, fetched = p.fetchedAt && /T.*(?:Z|[+-]\d{2}:\d{2})$/.test(p.fetchedAt) && Number.isFinite(Date.parse(p.fetchedAt)) ? sessionClock(p.fetchedAt) : null;
    if (r.rawComplete !== true || r.rawPartial === true || ![r.open, r.high, r.low, r.close].every(positive)
      || r.high! < Math.max(r.open!, r.low!, r.close) || r.low! > Math.min(r.open!, r.close)
      || p.calendar !== null || p.session !== "regular" || p.currency !== native!.currency || !p.source || ["unknown", "local-history-unknown"].includes(p.source)
      || !p.adjustment || p.adjustment === "unknown" || !fetched || Date.parse(p.fetchedAt!) > Date.parse(now)
      || d > fetched.date || d === fetched.date && fetched.minute < 1020) return null;
    return r;
  };
  const completed = history.rows.map(r => r.date).filter(date).filter(d => !!at(d)).sort().at(-1) ?? null;
  const window = (d: string, n: number) => {
    const dates = expectedPageWindow(d, n); if (!dates) return null;
    const rows = dates.map(at); if (rows.some(r => !r)) return null;
    if (new Set(rows.map(r => r!.provenance.adjustment)).size !== 1 || new Set(rows.map(r => r!.provenance.currency)).size !== 1) return null;
    // Sources may differ only on the same documented adjustment/unit basis.
    if (rows.some(r => !["split-adjusted price; dividends unadjusted", "unadjusted price; dividends unadjusted"].includes(r!.provenance.adjustment!))) return null;
    return rows as NonNullable<ReturnType<typeof at>>[];
  };
  const move = (d: string | null) => { const pair = d ? window(d, 2) : null; const value = pair ? (pair[1]!.close / pair[0]!.close - 1) * 100 : null; return value !== null && Number.isFinite(value) ? value : null; };
  const mean = (d: string, n: number) => { const rows = window(d, n); if (!rows) return null; let sum = 0, correction = 0;
    for (const row of rows) { const value = row.close - correction, next = sum + value; correction = (next - sum) - value; sum = next; }
    const value = sum / n; return positive(value) ? value : null; };
  const high = (d: string, n: number) => { const rows = window(d, n); return rows ? Math.max(...rows.map(r => r.close)) : null; };
  return { identityKnown, completed, at, window, move, mean, high, file: history.file };
}

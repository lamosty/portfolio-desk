import type { IntradayCandle, Quote } from "../data/marketdata";
import { quoteSession, sessionClock, usRegularCloseMinute } from "../data/volume";
export type AlarmInterval = { symbol: string; from: string; to: string; observedAt: string; source: "ibkr" | "marketdata"; currency: "USD"; adjustment: "splits"; rows: IntradayCandle[] };
export type MinuteCoverage = { from: string; to: string; coveredThrough: string; gaps: { from: string; to: string }[]; bars: IntradayCandle[]; source: AlarmInterval["source"]; delayed: boolean };
const price = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
/** No range/spot interpolation. Only complete native trade minutes, with exact
 * requested boundaries and explicit holes/right-tail, can supply a touch. */
export function minuteCoverage(e: AlarmInterval, now: number): MinuteCoverage | undefined {
  const from = Date.parse(e?.from), to = Date.parse(e?.to), at = Date.parse(e?.observedAt);
  if (!e || !Number.isFinite(now) || !Number.isFinite(from) || !Number.isFinite(to) || !Number.isFinite(at) || from >= to || to > at || at > now || e.currency !== "USD" || e.adjustment !== "splits" || !["ibkr","marketdata"].includes(e.source) || !Array.isArray(e.rows) || e.rows.length > 390 || sessionClock(e.from).date !== sessionClock(e.to).date) return;
  const date = sessionClock(e.from).date, close = usRegularCloseMinute(date);
  if (close === undefined) return;
  const start = Math.ceil(from / 60000) * 60000, end = Math.floor(to / 60000) * 60000;
  if (end-start > 390*60000) return;
  const seen = new Set<number>(), bars: IntradayCandle[] = [];
  for (const b of e.rows) {
    const t = Date.parse(b.time);
    if (!Number.isFinite(t) || t%60000 || t<start || t+60000>end || seen.has(t) || b.source!==e.source || ["open","high","low","close"].some(k=>b.fieldSources?.[k]!== (e.source==="ibkr"?"ibkr_trades":"marketdata")) || e.source==="ibkr" && b.marketDataType!==1 || quoteSession(b.time)!=="regular" || sessionClock(b.time).date!==date || ![b.open,b.high,b.low,b.close].every(price) || b.low!>b.high! || b.open!<b.low! || b.open!>b.high! || b.close!<b.low! || b.close!>b.high! || t+60000 > at-(e.source==="marketdata"?15*60000:0)) return;
    seen.add(t); bars.push(b);
  }
  bars.sort((a,b)=>a.time.localeCompare(b.time));
  let cursor=start, hole: number|undefined, covered=start; const gaps: MinuteCoverage["gaps"]=[];
  for (let t=start;t<end;t+=60000) {
    if (!seen.has(t)) { if(hole===undefined)hole=t; }
    else { if(hole!==undefined){gaps.push({from:new Date(hole).toISOString(),to:new Date(t).toISOString()});hole=undefined;} if(covered===t)covered=t+60000; }
    cursor=t+60000;
  }
  if(hole!==undefined)gaps.push({from:new Date(hole).toISOString(),to:new Date(cursor).toISOString()});
  if(end<to)gaps.push({from:new Date(end).toISOString(),to:e.to});
  return {from:e.from,to:e.to,coveredThrough:new Date(covered).toISOString(),gaps,bars,source:e.source,delayed:e.source==="marketdata"};
}
export function indicativeEvidence(q: Quote|undefined, now: number, after=0) {
  if(!Number.isFinite(now)||!Number.isFinite(after)||!q || q.source!=="marketdata" || q.priceEvidenceBasis!=="provider_smartmid_indicative" || !price(q.indicativeMid) || !q.indicativeAt || q.fieldSources?.indicativeMid!=="marketdata_smartmid")return;
  const at=Date.parse(q.indicativeAt);
  if(!Number.isFinite(at)||at<=after||at>now||now-at>300000||quoteSession(q.indicativeAt)!=="regular"||quoteSession(new Date(now).toISOString())!=="regular"||sessionClock(q.indicativeAt).date!==sessionClock(new Date(now).toISOString()).date)return;
  return {price:q.indicativeMid,at:q.indicativeAt,source:"marketdata" as const,basis:"provider_smartmid_indicative" as const};
}

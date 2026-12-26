import { namedEntities } from "./aliases";
import type { WatchConfig } from "./config";

export const HOUR = 3600000, DAY = 24 * HOUR;
export type Funding = { usdCashPct: number|null; usdPutObligationPct: number|null; usdCoverageRatio:number|null; marginHeadroomRatio:number|null; asOf:string|null };
export type Exposure = { freePct: number | null; tight: boolean; source: "saved" | "account" | "unavailable"; asOf: string | null; funding?:Funding };
export type Signal = { key: string; nativeKey?:string; source: string; title: string; link: string; time: string; detail: string; services: string[]; thresholds: string[]; regions?:string[]; institutions?:string[]; providers?:string[]; openedAt?: string; worse?: string[]; episode?:string; step?:number; attribution?:string };
export type Memory = { firstAt: number; wakeAt: number; lastSeenAt?:number; quietSince?:number; quietLastAt?:number; observationSources?:string[]; statusKeys?:{source:string;key:string}[]; sources: string[]; services: string[]; thresholds: string[]; duration: number; regions?:string[];institutions?:string[]; recovered?:boolean; recoveredAt?:number; step?:number };
export type SourceState = { checkedAt: number; okAt?: number; fetchedAt?:number; observationAt?:number; failingSince?: number; reported?: string; status: string; detail?: string; cache?: Signal[]; data?:unknown; observations?:Record<string,{since:number;last:number;direction?:"discount"|"premium"}> };
export type Dispatch = { at: number; startedAt?:number; deliveryDueAt?:number; lastVerdict?:string; lastDecision?:string; status: "pending" | "starting" | "started" | "uncertain" | "capped" | "merged"; mergedInto?:string; conversation?: string; verdictAfter?:number; delivery?: "sending" | "sent" | "uncertain" | "rejected" | "restored" };
export type State = { version: 1; stories: Record<string, Memory>; sources: Record<string, SourceState>; hits: Record<string, Dispatch>; starts: Record<string, number>; capReports: Record<string, string> };
export const emptyState = (): State => ({ version: 1, stories: {}, sources: {}, hits: {}, starts: {}, capReports: {} });
export function thresholds(c: WatchConfig, e: Exposure) { return { ...(e.tight ? c.thresholds.tight : c.thresholds.normal), bitcoinDrop: c.thresholds.bitcoinDrop }; }
export function contains(text: string, words: string[]) {
  return words.filter(w=>new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g,"\\$&")}s?\\b`,"i").test(text));
}
export function headline(source: string, title: string, summary: string, link: string, time: string, c: WatchConfig): Signal[] {
  const result: Signal[] = [];
  // A headline is one unit; a body must match within one sentence. Never join sentences.
  for (const sentence of [title, ...summary.split(/(?<=[.!?])\s+|\n+/)]) {
    const halt = contains(sentence, c.words.marketHalt), incidents = contains(sentence,c.words.incident), institutions = contains(sentence,c.words.institution),named=[...new Set([...namedEntities(sentence),...contains(sentence,c.words.namedInstitutions).map(n=>namedEntities(n)[0]??n.toLowerCase())])];
    const geo=contains(sentence,c.words.geopolitical),confirmed=contains(sentence,c.words.confirmedDisruption);
    if(geo.length&&!confirmed.length&&!institutions.length)continue;
    const people=named.length?named:institutions;
    // Unknown institutions retain their normalized headline, rather than merging
    // every unnamed bank in the world. Aliases and incident word variants collapse.
    const incident=incidents.some(w=>/hack|cyber|ransom/.test(w))?"cyber":incidents.some(w=>/halt/.test(w))?"halt":"outage";
    const fingerprint=people.length===0||named.length===0?sentence.toLowerCase().replace(/[^a-z0-9]+/g," ").replace(/\b(the|a|an|says|said|reports|report)\b/g,"").trim().slice(0,180):"";
    if (halt.length) result.push({ key: "headline:market-wide:circuit-breaker", source, title, link, time, detail: sentence.slice(0,1500), services: ["trading"], thresholds: ["market-wide-halt"] });
    else if(incidents.length&&(institutions.length||named.length)||geo.length&&confirmed.length)for(const inst of people.length?people:geo)result.push({key:`headline:${inst.toLowerCase()}:${geo.length&&confirmed.length?"supply-disruption":incident}${fingerprint?":"+fingerprint:""}`,source,title,link,time,detail:sentence.slice(0,1500),services:[incident],institutions:[inst.toLowerCase()],thresholds:[]});
  }
  return [...new Map(result.map(s=>[s.key,s])).values()];
}
export function newStories(signals: Signal[], state: State, now: number): Signal[] {
  const groups = new Map<string, Signal[]>();
  for (const s of signals) { if (!Number.isFinite(Date.parse(s.time)) || Date.parse(s.time)>now) continue; const a=groups.get(s.key)??[];a.push(s);groups.set(s.key,a); }
  const hits: Signal[] = [];
  for (const [key, rows] of groups) {
    const prior=state.stories[key],old=prior?.recovered?undefined:prior, sources=[...new Set(rows.flatMap(s=>s.providers??(s.key.startsWith("headline:")?[]:[s.source])))], services=[...new Set(rows.flatMap(s=>s.services))], levels=[...new Set(rows.flatMap(s=>s.thresholds))],regions=[...new Set(rows.flatMap(s=>s.regions??[]))],institutions=[...new Set(rows.flatMap(s=>s.institutions??[]))];
    const opened=rows.flatMap(s=>s.openedAt?[Date.parse(s.openedAt)]:[]).filter(Number.isFinite), hours=opened.length?(now-Math.min(...opened))/HOUR:0;
    const duration=hours>=24?24:hours>=6?6:0, worse: string[]=[];
    if (old) {
      for (const s of sources) if (!old.sources.includes(s)) worse.push(`New source: ${s}`);
      for (const s of services) if (!old.services.includes(s)) worse.push(`New service: ${s}`);
      for (const s of regions) if (!(old.regions??[]).includes(s)) worse.push(`New region: ${s}`);
      for (const s of institutions) if (!(old.institutions??[]).includes(s)) worse.push(`New institution: ${s}`);
      for (const s of levels) if (!old.thresholds.includes(s)) worse.push(`New threshold: ${s}`);
      if (duration>old.duration) worse.push(`Outage passed ${duration} hours`);
    }
    if(old){old.lastSeenAt=now;delete old.quietSince;delete old.quietLastAt;old.statusKeys=[...new Map([...(old.statusKeys??[]),...rows.filter(s=>s.nativeKey).map(s=>({source:s.source,key:s.nativeKey!}))].map(s=>[s.source+s.key,s])).values()];old.observationSources=[...new Set([...(old.observationSources??[]),...rows.map(s=>s.source)])];}
    // A continuing, unchanged story never wakes merely because another day passed.
    if (!old || worse.length) {
      const firstAt=old?.firstAt??now,step=(old?.step??0)+1;
      hits.push(...rows.map(s=>({...s,episode:`${key}@${firstAt}`,step,...(old?{worse}: {})})));
      state.stories[key]={ firstAt, step, wakeAt: now, lastSeenAt:now, statusKeys:[...new Map([...(old?.statusKeys??[]),...rows.filter(s=>s.nativeKey).map(s=>({source:s.source,key:s.nativeKey!}))].map(s=>[s.source+s.key,s])).values()], observationSources:[...new Set([...(old?.observationSources??[]),...rows.map(s=>s.source)])], sources:[...new Set([...(old?.sources??[]),...sources])],services:[...new Set([...(old?.services??[]),...services])], thresholds:[...new Set([...(old?.thresholds??[]),...levels])],regions:[...new Set([...(old?.regions??[]),...regions])],institutions:[...new Set([...(old?.institutions??[]),...institutions])],duration:Math.max(duration,old?.duration??0) };
    }
  }
  return hits;
}

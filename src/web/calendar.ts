import { readFileSync } from "node:fs";
import { join } from "node:path";
import { config, deskTimeZone } from "../config";
import published from "../../web/calendar.json";
import { sessionInstant } from "../price-watch-model";
import type { BookPlanStep } from "../agreement-types";
export type SiteEvent = { date:string; title:string; kind:string; at?:string; symbol?:string; source?:string; sourceTime?:string; estimated?:boolean; timing?:string };
type Results = { symbol:string; name?:string|null; date:string; confirmed:boolean; timing?:string; issuerTime?:string; issuerTimeZone?:string; source?:string };
type Schedule = { checkedAt:string; through:string; events:{ date:string; title:string; source:string; time?:string; timeZone?:string; sourceTime?:string }[] };
/** The demo stands on its own day, so it brings its own made-up schedule; the published one belongs to real dates. */
const schedule = ():Schedule => process.env.DESK_DEMO==='1' ? JSON.parse(readFileSync(join(config().dataDir,'calendar.json'),'utf8')) : published;
const localDate = (at:number) => new Intl.DateTimeFormat('sv-SE',{timeZone:deskTimeZone()}).format(at);
export function mergeCalendar(plan:BookPlanStep[], results:Results[], now=Date.now(), options:{symbol:string;name?:string;option?:{underlying:string;expiry:string}}[]=[]):SiteEvent[] {
  const today=localDate(now), through=localDate(now+30*864e5);
  const rows:SiteEvent[] = plan.map(s=>({date:s.date,title:s.title,kind:'plan',symbol:s.symbol}));
  for(const e of schedule().events) {
    const minute=e.time ? Number(e.time.slice(0,2))*60+Number(e.time.slice(3)) : undefined;
    rows.push({date:e.date,title:e.title,kind:'economy',source:e.source,sourceTime:e.sourceTime,
      ...(minute!==undefined && e.timeZone==='America/New_York' ? {at:new Date(sessionInstant(e.date,minute)).toISOString()} : {})});
  }
  for(const r of results) rows.push({date:r.date,title:`${r.name??r.symbol} results`,kind:'company',symbol:r.symbol,source:r.source,estimated:!r.confirmed,
    // Issuer labels are evidence, not a licence to reinterpret an ambiguous CET clock.
    timing:[r.issuerTime,r.issuerTimeZone,r.timing].filter(Boolean).join(' · ')});
  for(const holding of options) if(holding.option) {
    const date=holding.option.expiry.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3");
    rows.push({date,title:`Your ${holding.name??holding.option.underlying} option ends`,kind:'option',symbol:holding.option.underlying});
  }
  for(const zone of [deskTimeZone(),'America/New_York']) {
    const offset=(day:number)=>new Intl.DateTimeFormat('en',{timeZone:zone,timeZoneName:'longOffset'}).formatToParts(day).find(p=>p.type==='timeZoneName')?.value;
    for(let i=0;i<=30;i++) {const day=Date.parse(`${today}T12:00:00Z`)+i*864e5;if(offset(day)!==offset(day-864e5))rows.push({date:localDate(day),title:`${zone===deskTimeZone()?(zone.startsWith('Europe/')?'Europe':'Your region'):'The US'} changes clocks`,kind:'economy'});}
  }
  const unique = new Map(rows.filter(r=>r.date>=today&&r.date<=through).map(r=>[`${r.kind}:${r.date}:${r.title}:${r.symbol??''}`,r]));
  return [...unique.values()].sort((a,b)=>(a.at??`${a.date}T23:59`).localeCompare(b.at??`${b.date}T23:59`) || a.title.localeCompare(b.title));
}
export const calendarEvidence=()=>{const {checkedAt,through}=schedule();return {checkedAt,through};};

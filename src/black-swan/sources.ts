import { politeFetch, PoliteRefusal } from "../data/polite-http";
import { SaxesParser } from "saxes";
import { outboundIdentity } from "../data/outbound-identity";
import { fredObservations } from "../data/fred";
import { sessionInstant } from "../price-watch-model";
import { SourceHttpError } from "./failure";
import type { WatchConfig, Source } from "./config";
import { contains, headline, HOUR, DAY, type Signal, type Exposure, thresholds } from "./model";

export type Entry = { id: string; title: string; summary: string; link: string; time: string; fields?:Record<string,string> };
const plain = (s: string) => s.replace(/<[^>]*>/g," ").replace(/&nbsp;/g," ").replace(/\s+/g," ").trim();
export function feedEntries(xml: string, base: string): Entry[] {
  const p=new SaxesParser({xmlns:false}), entries: Entry[]=[], stack:string[]=[]; let row: Record<string,string>|undefined, field="", root="";
  p.on("doctype",()=>{throw new Error("DOCTYPE excluded");});
  p.on("opentag",t=>{const name=t.name.toLowerCase();stack.push(name);if(stack.length===1)root=name;if(name==="item"||name==="entry")row={};
    if(row){field=name;if(name==="link" && t.attributes.href && (!t.attributes.rel||t.attributes.rel==="alternate"))row.link=String(t.attributes.href);}});
  const text=(s:string)=>{if(row)row[field]=(row[field]??"")+s;};p.on("text",text);p.on("cdata",text);
  p.on("closetag",t=>{const name=t.name.toLowerCase();if(row&&(name==="item"||name==="entry")){
    const time=Date.parse(row.pubdate??row.published??row["dc:date"]??row.updated??""), rawLink=row.link?.trim();
    const url=new URL(rawLink??base,base),link=["http:","https:"].includes(url.protocol)?url.href:base;
    if(Number.isFinite(time))entries.push({id:row.guid??row.id??`${row.title}:${new Date(time).toISOString()}`,title:plain(row.title??""),summary:plain(row.description??row.summary??row.content??row["ndaq:message"]??""),link,time:new Date(time).toISOString(),fields:row});row=undefined;} stack.pop();field=stack.at(-1)??"";});
  p.write(xml).close();if(!["rss","feed","rdf:rdf"].includes(root))throw new Error("Not RSS/Atom");return entries;
}
export async function publicText(url:string, signal:AbortSignal, fetcher:typeof fetch=fetch) {
  const r=await politeFetch(url,{signal:AbortSignal.any([signal,AbortSignal.timeout(90000)]),headers:{Accept:"application/json, application/rss+xml, application/atom+xml, text/csv, text/xml", "User-Agent":outboundIdentity("oml-desk-black-swan/1.0","black-swan User-Agent")}}, {fetch:fetcher,cacheMs:9*60_000,deadline:Date.now()+90000});
  if(!r.ok)throw new SourceHttpError(r.status);
  if(!r.body)throw new Error("Public source unavailable");
  const reader=r.body.getReader(), chunks:Uint8Array[]=[];let size=0;
  try{for(;;){const q=await reader.read();if(q.done)break;size+=q.value.length;if(size>8*1024*1024)throw new Error("Source too large");chunks.push(q.value);}}finally{await reader.cancel().catch(()=>{});}
  const b=Buffer.concat(chunks), encoding=b[0]===254&&b[1]===255?"utf-16be":b[0]===255&&b[1]===254?"utf-16le":"utf-8";
  return new TextDecoder(encoding,{fatal:true}).decode(b);
}
type Incident = { id:string;title:string;detail:string;link:string;begin:number;end?:number;severity:string;services:string[];regions?:string[];published?:number };
function incidentSignal(i:Incident,source:Source,c:WatchConfig,now:number):Signal[] {
  if(!i.id||!Number.isFinite(i.begin)||i.begin>now||i.published!==undefined&&i.published>now||i.end!==undefined&&i.end<=now)return [];
  const text=`${i.title} ${i.detail} ${i.services.join(" ")}`, halt=contains(text,c.words.marketHalt).length>0;
  const severe=source.kind==="statuspage"?c.severityMap.statuspage.includes(i.severity):contains(i.severity,c.words.severe).length>0 || source.kind==="google"&&c.severityMap.google.some(v=>i.severity.toLowerCase().includes(v.toLowerCase().replaceAll("_"," ")));
  const withdrawal=source.withdrawalOnly&&contains(text,c.words.withdrawal).length>0;
  if(source.withdrawalOnly){
    if(!withdrawal||/\b(?:scheduled|routine|planned) maintenance\b|\bmaintenance (?:window|upgrade)\b/i.test(text))return [];
    // A single token or network delay is retained as source evidence, not a wake.
    const assets=new Set((text.match(/\b(?:BTC|Bitcoin|ETH|Ethereum|USDT|USDC|SOL|Solana|TON|XRP|DOGE|ADA|AVAX|DOT|LTC)\b/gi)??[]).map(a=>({BITCOIN:"BTC",ETHEREUM:"ETH",SOLANA:"SOL"}[a.toUpperCase()]??a.toUpperCase())));
    const exchangeWide=/exchange.wide|platform.wide|\ball (?:assets|currencies)\b/i.test(text);
    const broad=exchangeWide||/\b(?:multiple|several|many) (?:assets|currencies|tokens)\b/i.test(text)||/\ball withdrawals\b/i.test(text)&&assets.size===0&&!/\b(?:network|blockchain|token|asset)\b/i.test(text);
    if(assets.size<2&&!broad)return [];
    if(assets.size===1&&!exchangeWide&&!/\b(?:multiple|several|many) (?:assets|currencies|tokens)\b/i.test(text))return [];
  }
  if(!halt && !withdrawal && (now-i.begin<=c.outageHours*HOUR || !contains(text,c.words.core).length || c.severity==="strict"&&!severe))return [];
  return [{key:`${source.id}:${i.id}`,source:source.id,title:i.title,link:i.link,time:new Date(i.published??i.begin).toISOString(),detail:i.detail.slice(0,2000),services:i.services,regions:i.regions,thresholds:[halt?"market-wide-halt":withdrawal?"withdrawal-incident":"core-outage"],openedAt:new Date(i.begin).toISOString()}];
}
/** Keep narrow and maintenance incidents visible without spending a judge start. */
export function withdrawalExclusions(raw:string,s:Source,c:WatchConfig,now:number){
  if(!s.withdrawalOnly||s.kind!=="statuspage")return [];
  const body=JSON.parse(raw),qualified=new Set(statusSignals(raw,s,c,now).map(s=>s.key));
  if(!Array.isArray(body.incidents))throw new Error("Invalid status data");
  return body.incidents.filter((i:any)=>!i.resolved_at&&i.status!=="resolved"&&contains(`${i.name} ${(i.incident_updates??[]).map((u:any)=>u.body??"").join(" ")}`,c.words.withdrawal).length&&!qualified.has(`${s.id}:${i.id}`)).map((i:any)=>({key:`${s.id}:${i.id}`,reason:/maintenance/i.test(i.name+" "+(i.incident_updates?.[0]?.body??""))?"maintenance":"single asset, network or unconfirmed breadth"}));
}
/** Historical updates are selected as of the simulated clock, never from later reports. */
export function statusSignals(raw:string | object,s:Source,c:WatchConfig,now:number):Signal[] {
  const out:Signal[]=[];
  if(s.kind==="status-rss")for(const e of typeof raw==="string"?feedEntries(raw,s.url!):raw as Entry[]){
    if(Date.parse(e.time)>now||now-Date.parse(e.time)>7*DAY)continue;
    const text=`${e.title} ${e.summary}`;
    if(contains(text,c.words.resolved).length)continue;
    // Listing notices can name a "Critical" issuer and mention trading without
    // describing an incident. Nasdaq requires problem wording as well as the
    // existing duration/severity gates; other status feeds keep their policy.
    if(s.id==="nasdaq"&&(contains(text,c.words.nasdaqRoutine).length||!contains(text,c.words.nasdaqProblem).length))continue;
    out.push(...incidentSignal({id:e.id,title:e.title,detail:e.summary,link:e.link,begin:Date.parse(e.time),severity:text,services:contains(text,c.words.core)},s,c,now));
  }else{
    const body=typeof raw==="string"?JSON.parse(raw):raw,rows=s.kind==="statuspage"?(body as any).incidents:body;
    if(!Array.isArray(rows))throw new Error("Invalid status data");
    for(const r of rows){
      if(s.kind==="google"){
        if(Date.parse(r.begin)>now || r.end&&Date.parse(r.end)<=now)continue;
        const updates=(r.updates??[]).filter((u:any)=>Date.parse(u.created??u.when)<=now).sort((a:any,b:any)=>Date.parse(b.created??b.when)-Date.parse(a.created??a.when));
        const u=updates[0];if(!u)continue;
        out.push(...incidentSignal({id:r.id,title:r.external_desc,detail:u.text,link:`https://status.cloud.google.com/incidents/${r.id}`,begin:Date.parse(r.begin),end:r.end?Date.parse(r.end):undefined,published:Date.parse(r.created),severity:`${r.severity??""} ${(r.status_impact??"").replaceAll("_"," ")}`,regions:(u.affected_locations??[]).map((p:any)=>p.title??p.id),services:(r.affected_products??[]).map((p:any)=>p.title??p.id)},s,c,now));
      }else if(s.kind==="aws"){
        const logs=(r.event_log??[]).filter((u:any)=>Number(u.timestamp)*1000<=now).sort((a:any,b:any)=>Number(a.timestamp)-Number(b.timestamp)),u=logs.at(-1);if(!u)continue;
        // currentevents is the active set. Do not guess undocumented numeric enums.
        const closed=/^\s*\[?resolved\]?|^\s*service restored/i.test(u.summary??"");
        out.push(...incidentSignal({id:r.arn,title:`${r.service_name}: ${u.summary??r.summary}`,detail:u.message??"",link:"https://health.aws.amazon.com/health/status",begin:Number(logs[0].timestamp)*1000,end:closed?Number(u.timestamp)*1000:undefined,severity:c.severityMap.awsDisruptionStatus.includes(Number(u.status))?"service disruption":`${u.summary??""} ${u.message??""}`,regions:[r.region_name??r.region].filter(Boolean),services:[r.service_name??r.service]},s,c,now));
      }else{
        const updates=(r.incident_updates??[]).filter((u:any)=>Date.parse(u.created_at)<=now).sort((a:any,b:any)=>Date.parse(b.created_at)-Date.parse(a.created_at)),u=updates[0];if(!u)continue;
        out.push(...incidentSignal({id:r.id,title:r.name,detail:u.body??"",link:r.shortlink??`${s.url!.split("/api/")[0]}/incidents/${r.id}`,begin:Date.parse(r.started_at??r.created_at),end:r.resolved_at?Date.parse(r.resolved_at):undefined,severity:r.impact??"",services:(r.components??[]).map((p:any)=>p.name)},s,c,now));
      }
    }
  }return out;
}
export function incidentState(raw:string,s:Source,key:string):"active"|"restored"|"unknown"{
  const id=key.slice(s.id.length+1);
  if(s.kind==="status-rss"){
    const e=feedEntries(raw,s.url!).find(e=>e.id===id);if(!e)return "unknown";
    return /\b(resolved|restored|mitigated)\b/i.test(`${e.title} ${e.summary}`)?"restored":"active";
  }
  const data=JSON.parse(raw),rows=s.kind==="statuspage"?data.incidents:data;
  if(!Array.isArray(rows))throw new Error("Invalid incident snapshot");
  const row=rows.find((r:any)=>(r.id??r.arn)===id);
  if(!row)return s.kind==="aws"?"restored":"unknown";
  if(s.kind==="google")return row.end?"restored":"active";
  if(s.kind==="statuspage")return row.resolved_at||row.status==="resolved"?"restored":"active";
  return /^\s*\[?resolved\]?|^\s*service restored/i.test(row.event_log?.at(-1)?.summary??"")?"restored":"active";
}
export function haltSignals(raw:string,s:Source,c:WatchConfig,now:number):Signal[]{
  return feedEntries(raw,s.url!).filter(e=>e.fields&&c.haltCodes.includes(e.fields["ndaq:reasoncode"]?.trim()??"")&&!/test/i.test(`${e.title} ${e.fields["ndaq:issuename"]??""}`)&&!e.fields["ndaq:resumptiontradetime"]?.trim()).flatMap(e=>{
    const date=e.fields!["ndaq:haltdate"]?.match(/^(\d{2})\/(\d{2})\/(\d{4})$/),clock=e.fields!["ndaq:halttime"]?.match(/^(\d{2}):(\d{2})/);
    const at=date&&clock?sessionInstant(`${date[3]}-${date[1]}-${date[2]}`,Number(clock[1])*60+Number(clock[2])):Date.parse(e.time);
    return now-at>=0&&now-at<DAY?[{key:`nasdaq-halts:${e.fields!["ndaq:reasoncode"]}:${new Date(at).toISOString()}`,source:s.id,title:"Nasdaq market-wide circuit breaker",link:s.url!,time:new Date(at).toISOString(),detail:`Official halt reason ${e.fields!["ndaq:reasoncode"]}; tests and single-stock pauses excluded.`,services:["trading"],thresholds:[e.fields!["ndaq:reasoncode"]!]}]:[];
  });
}
export function cisaSignals(raw:string,s:Source,c:WatchConfig,now:number,history=false):Signal[]{
  return feedEntries(raw,s.url!).filter(e=>Date.parse(e.time)<=now&&(history||now-Date.parse(e.time)<=DAY)).flatMap(e=>{
    const text=`${e.title} ${e.summary}`, directive=/\bemergency directive\b/i.test(text),joint=contains(text,c.words.joint).length&&contains(text,c.words.exploitation).length&&contains(text,c.words.finance).length;
    return directive||joint?[{key:`cisa:${e.id}`,source:s.id,title:e.title,detail:e.summary.slice(0,2000),link:e.link,time:e.time,services:[],thresholds:[directive?"emergency-directive":"joint-active-exploitation"]}]:[];
  });
}
export type Observation={date:string;value:number};
export function stressSignals(data:Record<string,Observation[]>,c:WatchConfig,e:Exposure,now:number):Signal[]{
  const t=thresholds(c,e), out:Signal[]=[],day=new Date(now).toISOString().slice(0,10);
  const series=(id:string)=>(data[id]??[]).filter(o=>o.date<=day),v=series("VIXCLS").at(-1),term=series("VXVCLS").findLast(o=>o.date===v?.date),spread=series("BAMLH0A0HYM2"),last=spread.at(-1),base=spread.at(-21);
  const add=(key:string,title:string,detail:string,date:string,levels:string[])=>out.push({key:`fred:${key}`,source:"fred",title,detail,time:`${date}T23:59:59Z`,link:`https://fred.stlouisfed.org/series/${key==="spread"?"BAMLH0A0HYM2":"VIXCLS"}`,services:[],thresholds:levels});
  if(v){const levels=[...c.stressSteps.vix.filter(n=>v.value>n).map(n=>`VIX>${n}`),...(term&&v.value>term.value?["VIX>VIX3M"]:[])];if(v.value>t.vix||term&&v.value>term.value)add("vix","Volatility stress at the close",[v.value>t.vix?"VIX exceeded its warning threshold.":"",term&&v.value>term.value?"Spot volatility exceeded three-month volatility.":""].filter(Boolean).join(" "),v.date,levels);}
  if(last&&base&&last.value-base.value>=t.spreadRise)add("spread","Junk-bond spreads widened","The 20-session spread increase reached its warning threshold.",last.date,c.stressSteps.spread.filter(n=>last.value-base.value>=n).map(n=>`spread>=${n}`));
  return out;
}
export async function fetchFred(_source:Source,start:string,signal:AbortSignal){
  const entries = await Promise.all(["VIXCLS", "VXVCLS", "BAMLH0A0HYM2"].map(async id =>
    [id, await fredObservations(id, start, signal)] as const));
  return Object.fromEntries(entries);
}

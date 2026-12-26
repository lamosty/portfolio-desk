import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { config } from "../config";
import { lastAccountReading } from "../data/account-readings";
import { flexPositions } from "../data/flex";
import { putCollateral } from "../web/first-page";
import { levelSession } from "../level-watch";
import { parseNewsFeed } from "../data/news";
import { XFeedStore, XSnapshotBusyError, XSnapshotChangedError } from "../data/x-feed-store";
import { xPostsFromRecords, xTextPostsFromRecords } from "../data/x-feed";
import { account } from "../tools";
import { marketDataLevelPrices } from "../data/marketdata";
import type { WatchConfig, Source } from "./config";
import { cisaSignals, feedEntries, fetchFred, haltSignals, incidentState, publicText, statusSignals, stressSignals, withdrawalExclusions } from "./sources";
import { fetchFunding, fundingReading, fundingSignals } from "./funding";
import { pegQuotes, pegSignals } from "./stablecoins";
import { gdeltBranch, gdeltSignals, gdeltUrl } from "./gdelt";
import { DAY, HOUR, headline, thresholds, type Exposure, type Signal, type State } from "./model";

export async function exposure(now:number):Promise<Exposure>{
  try{
    const statement=flexPositions(), saved=lastAccountReading(statement?.account);
    if(saved&&now-Date.parse(saved.fetchedAt)>=0&&now-Date.parse(saved.fetchedAt)<2*HOUR){
      // Only the fields consumed by the shared collateral helper are material here.
      const a={asOf:saved.fetchedAt,baseCurrency:saved.baseCurrency,holdings:saved.positions.map(p=>({quantity:p.quantity,currency:p.currency,...(p.option?{option:p.option}:{})}))} as Parameters<typeof putCollateral>[0];
      const freePct=putCollateral(a,saved,statement).freePct;
      if(freePct!==null&&Number.isFinite(freePct))return {freePct,source:"saved",asOf:saved.fetchedAt,tight:false,funding:fundingReading(saved)};
    }
    const a=await account({absolute:true}), latest=lastAccountReading(statement?.account);
    if(now-Date.parse(a.asOf)<0||now-Date.parse(a.asOf)>=2*HOUR)throw new Error();
    const freePct=putCollateral(a,latest??null,statement).freePct;
    if(freePct!==null&&Number.isFinite(freePct))return {freePct,source:"account",asOf:a.asOf,tight:false,funding:fundingReading(latest)};
  }catch{ /* No broker values or raw errors leave this function. */ }
  return {freePct:null,tight:true,source:"unavailable",asOf:null,funding:fundingReading()};
}
export async function localX(dataDir:string,signal:AbortSignal,options:{full?:boolean;now?:number}={}){
  if(!existsSync(join(dataDir,"x-feed","records")))throw new Error("No local X archive");
  // The weekday ten-minute collector starts in the same minute as this watch and
  // holds its write lock for its whole bounded run (up to two minutes, X requests
  // paced 10 seconds apart). Read the writer's committed suffix without its lock,
  // never recovering or modifying the journal; retry only while a record is
  // mid-commit.
  // Two hours of overlap beyond the watch's 24-hour publication window. Replay
  // explicitly requests the full journal and its existing semantic fold.
  const cutoff=(options.now??Date.now())-26*HOUR,end=Date.now()+45000;
  while(true){
    const store=new XFeedStore(dataDir,true);
    try{
      const guard=()=>signal.throwIfAborted();
      const posts=options.full?xPostsFromRecords(store.readSnapshot(guard)).map(p=>p.post):xTextPostsFromRecords(store.readSnapshotSuffix(cutoff,guard));
      return posts.map(p=>({title:p.text,summary:"",time:p.created_at,link:`https://x.com/i/status/${p.id}`}));
    }catch(e){if(!(e instanceof XSnapshotBusyError||e instanceof XSnapshotChangedError))throw e;}
    finally{await store.close();}
    if(Date.now()>=end)throw new Error("X archive busy");
    await pause(1000,undefined,{signal});
  }
}
export function localNews(dataDir:string){
  const root=join(dataDir,"cache/news");if(!existsSync(root))throw new Error("No local news cache");
  const out:{title:string;summary:string;time:string;link:string}[]=[];let latest=0;
  for(const file of readdirSync(root).filter(f=>f.endsWith(".json"))){const c=JSON.parse(readFileSync(join(root,file),"utf8"));if(c.xml){latest=Math.max(latest,c.at??0);out.push(...parseNewsFeed(c.xml).entries.flatMap(e=>e.publishedAt?[{title:e.headline,summary:"",time:e.publishedAt,link:e.link}]:[]));}}
  if(!latest)throw new Error("No readable news cache");return {rows:out,latest};
}
/** Reuse the desk's existing collected feeds; no new paid calls, issuer lookups,
 * SEC requests or owner-specific request headers. Freshness stays explicit. The
 * cache is written only when a desk job reads the news, so evenings and weekends
 * leave it hours old by design: that is idle (no signals, and a story it observed
 * cannot count as quiet), not a fault. A whole day without any read means
 * collection broke, which stays unavailable so the health check reports it. */
export function deskNews(id:string,data:ReturnType<typeof localNews>,c:WatchConfig,now:number):SourceResult{
  const age=now-data.latest;
  if(age>DAY)throw new Error("Desk news cache stale");
  if(age>2*HOUR)return {signals:[],status:"idle",detail:`No desk job has read the news since ${new Date(data.latest).toISOString()}; stored headlines only.`};
  return {signals:data.rows.filter(r=>now-Date.parse(r.time)>=0&&now-Date.parse(r.time)<DAY).flatMap(r=>headline(id,r.title,r.summary,r.link,r.time,c)),status:"ok",detail:"Stored primary-source desk news; cache-only, no broad newswire coverage."};
}
export type SourceResult={signals:Signal[];status:string;detail?:string;clear?:string[];data?:unknown;fetchedAt?:number;observationAt?:number;suppressed?:{key:string;reason:string}[];observations?:import("./model").SourceState["observations"]};
export function fredUnknownDetail(diagnosis:string) {
  return `Unknown: FRED refresh failed (${diagnosis}). VIX, VIX3M and the junk-bond spread are unknown, not calm.`;
}
export async function collectSource(s:Source,c:WatchConfig,e:Exposure,state:State,now:number,signal:AbortSignal,deps:{fred?:typeof fetchFred;publicText?:typeof publicText;levelPrices?:typeof marketDataLevelPrices;clock?:()=>number}={}):Promise<SourceResult>{
  const prior=state.sources[s.id];
  if(!s.enabled)return {signals:[],status:"excluded",detail:s.reason};
  if(s.kind==="funding"){
    const today=new Date(now).toISOString().slice(0,10);
    const data=await fetchFunding(s,new Date(now-60*DAY).toISOString().slice(0,10),today,signal);
    return {...fundingSignals(data,c,now),status:"ok"};
  }
  if(s.kind==="stablecoins")return pegSignals(await pegQuotes(c,now,signal),c,prior,now);
  if(s.kind==="halts"){
    return {signals:haltSignals(await publicText(s.url!,signal),s,c,now),status:"ok"};
  }
  if(s.kind==="broad-news"||s.kind==="jpx"){
    if(s.id==="gdelt"){
      const {signals,articleCount}=gdeltSignals(await(deps.publicText??publicText)(gdeltUrl(s,c,now),signal),s,c,now);
      return {signals,status:"ok",detail:s.partial,data:{articleCount,branch:gdeltBranch(now)}};
    }
    const rows=feedEntries(await publicText(s.url!,signal),s.url!).filter(r=>now-Date.parse(r.time)>=0&&now-Date.parse(r.time)<DAY);
    return {signals:rows.flatMap(r=>headline(s.id,r.title,r.summary,r.link,r.time,c)),status:"ok",detail:s.partial};
  }
  if(["aws","google","statuspage","status-rss","cisa"].includes(s.kind)){
    const raw=await publicText(s.url!,signal);
    const clear=s.kind==="cisa"?[]:Object.entries(state.stories).filter(([key,m])=>{const keys=m.statusKeys?.filter(k=>k.source===s.id).map(k=>k.key)??(key.startsWith(`${s.id}:`)?[key]:[]);return keys.length>0&&keys.every(k=>incidentState(raw,s,k)==="restored");}).map(([key])=>key);
    return {signals:s.kind==="cisa"?cisaSignals(raw,s,c,now):statusSignals(raw,s,c,now),clear,status:"ok",suppressed:withdrawalExclusions(raw,s,c,now)};
  }
  if(s.kind==="fred"){
    type FredData=Awaited<ReturnType<typeof fetchFred>>;
    const validate=(data:unknown):FredData=>{
      for(const id of ["VIXCLS","VXVCLS","BAMLH0A0HYM2"]){
        const rows=(data as FredData|undefined)?.[id];
        if(!Array.isArray(rows)||!rows.length||rows.some((r,i)=>!r||!/^\d{4}-\d{2}-\d{2}$/.test(r.date)||!Number.isFinite(Date.parse(r.date))||new Date(r.date).toISOString().slice(0,10)!==r.date||!Number.isFinite(r.value)||i>0&&r.date<=rows[i-1]!.date))throw new Error("FRED invalid response");
        const age=now-Date.parse(rows.at(-1)!.date);
        if(age<0||age>7*DAY)throw new Error("FRED stale");
      }
      const valid=data as FredData;
      return {VIXCLS:valid.VIXCLS!,VXVCLS:valid.VXVCLS!,BAMLH0A0HYM2:valid.BAMLH0A0HYM2!};
    };
    const data=validate(await (deps.fred??fetchFred)(s,new Date(now-70*DAY).toISOString().slice(0,10),signal));
    try{
      const t=thresholds(c,e),v=data.VIXCLS!.at(-1)!,term=data.VXVCLS!.findLast(r=>r.date===v.date),spread=data.BAMLH0A0HYM2!,clear:string[]=[];
      if(v.value<t.vix-c.hysteresis.vix&&term&&v.value<term.value-c.hysteresis.term)clear.push("fred:vix");
      if(spread.length>=21&&spread.at(-1)!.value-spread.at(-21)!.value<t.spreadRise-c.hysteresis.spread)clear.push("fred:spread");
      return {signals:stressSignals(data,c,e,now),status:"ok",clear,fetchedAt:now,observationAt:Math.min(...Object.values(data).map(rows=>Date.parse(rows.at(-1)!.date))),detail:Object.entries(data).map(([id,rows])=>`${id} through ${rows.at(-1)!.date}`).join("; ")};
    }catch{throw new Error("FRED evaluation failed after fetch");}
  }
  if(s.kind==="qqq"){
    if(levelSession(now).phase!=="regular")return {signals:[],status:"outside-session"};
    // One SmartMid request/credit, through the same budget reservation as the
    // level watcher. The ordinary stock quote is fifteen minutes delayed.
    const q=(await(deps.levelPrices??marketDataLevelPrices)(["QQQ"],signal)).QQQ,at=q?.at??NaN;
    const observed=(deps.clock??Date.now)();
    if(!q||!Number.isFinite(q.price)||q.price<=0||!Number.isFinite(at)||at>observed)throw new Error("QQQ live quote missing or invalid");
    if(observed-at>5*60000)throw new Error("QQQ quote more than 5 min old");
    if(!(q.previous!>0)||!Number.isFinite(q.previous))throw new Error("QQQ previous close missing");
    const t=thresholds(c,e),drop=(1-q.price/q.previous!)*100;
    return {signals:drop>=t.qqqDrop?[{key:"qqq:stress",source:s.id,title:"Nasdaq 100 intraday stress",time:new Date(at).toISOString(),link:"https://www.invesco.com/qqq-etf/en/home.html",detail:`QQQ down ${drop.toFixed(2)}% from the previous close.`,services:[],thresholds:c.stressSteps.qqq.filter(n=>drop>=n).map(n=>`QQQ<=-${n}%`)}]:[],clear:drop<t.qqqDrop-c.hysteresis.qqq?["qqq:stress"]:[],status:"ok",observationAt:at,detail:"One budgeted live SmartMid price; QQQ is a Nasdaq 100 proxy."};
  }
  if(s.kind==="bitcoin"){
    const tick=JSON.parse(await publicText(`${s.url}/ticker`,signal)),at=Date.parse(tick.time),price=Number(tick.price);
    const observed=Date.now();
    if(!Number.isFinite(at)||at>observed||observed-at>10*60000||!(price>0))throw new Error("Bitcoin ticker stale");
    const target=at-DAY,minute=Math.floor(target/60000)*60000,start=new Date(minute-60000).toISOString(),end=new Date(minute+60000).toISOString();
    const candles=JSON.parse(await publicText(`${s.url}/candles?granularity=60&start=${start}&end=${end}`,signal));
    if(!Array.isArray(candles))throw new Error("Bitcoin baseline missing");
    const row=candles.find((r:any)=>Array.isArray(r)&&r[0]*1000+60000<=target&&target-(r[0]*1000+60000)<60000),base=Number(row?.[4]);if(!(base>0))throw new Error("Bitcoin 24-hour baseline missing");
    const drop=(1-price/base)*100;
    return {signals:drop>=c.thresholds.bitcoinDrop?[{key:"bitcoin:stress",source:s.id,title:"Bitcoin 24-hour stress",link:"https://exchange.coinbase.com/trade/BTC-USD",time:new Date(at).toISOString(),detail:`Bitcoin down ${drop.toFixed(2)}% over 24 hours; Coinbase spot against the completed minute immediately before the lookback.`,services:[],thresholds:c.stressSteps.bitcoin.filter(n=>drop>=n).map(n=>`BTC<=-${n}%`)}]:[],clear:drop<c.thresholds.bitcoinDrop-c.hysteresis.bitcoin?["bitcoin:stress"]:[],status:"ok"};
  }
  if(s.kind==="news")return deskNews(s.id,localNews(config().dataDir),c,now);
  const rows=await localX(config().dataDir,signal),recent=rows.filter(r=>now-Date.parse(r.time)>=0&&now-Date.parse(r.time)<DAY);
  if(!recent.length)return {signals:[],status:"no-recent-posts",detail:"Stored X posts only; no spending or collection."};
  return {signals:recent.flatMap(r=>headline(s.id,"",r.title,r.link,r.time,c).map(h=>({...h,title:h.detail.slice(0,180)}))),status:"ok",detail:"Stored X posts only; no spending or collection."};
}

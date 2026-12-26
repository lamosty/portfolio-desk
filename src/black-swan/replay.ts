import { episodeSignals } from "./aliases";
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { config } from "../config";
import { historyBars } from "../data/bars";
import { localClock } from "../level-watch";
import { sessionInstant } from "../price-watch-model";
import type { WatchConfig } from "./config";
import { localNews, localX } from "./collect";
import { DAY, HOUR, emptyState, headline, newStories, contains, type Exposure, type Signal } from "./model";
import { cisaSignals, feedEntries, fetchFred, publicText, stressSignals, type Observation } from "./sources";
import { fetchFunding, fundingSignals, type FundingData } from "./funding";

export function replayRates(episodes:number,wakes:number,days:number){
  return {duplicateEpisodeSteps:null,episodesPerWindowDay:episodes/days,wakesPerWindowDay:wakes/days};
}

const WINDOWS=[
  {name:"September 2019 repo",from:"2019-09-01",to:"2019-09-30"},
  {name:"March 2020 Treasury dysfunction",from:"2020-03-01",to:"2020-03-31"},
  {name:"March 2023 banks and USDC",from:"2023-03-06",to:"2023-03-24"},
  {name:"CrowdStrike outage",from:"2024-07-15",to:"2024-07-26"},
  {name:"August 2024 yen unwind",from:"2024-08-01",to:"2024-08-09"},
  {name:"Tariff week",from:"2025-03-31",to:"2025-04-11"},
  {name:"Quiet control February 2024",from:"2024-02-01",to:"2024-02-29"},
  {name:"Quiet control June 2024",from:"2024-06-01",to:"2024-06-30"},
  {name:"Quiet control June 2025",from:"2025-06-01",to:"2025-06-30"},
];
const escape=(s:unknown)=>String(s).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]!));
type Coverage={source:string;status:string;detail:string};
type Event={at:number;signals:Signal[];clear:string[];evidence:"publication-time"|"diagnostic proxy"};
type Row={window:string;severity:string;tight:boolean;at:string;source:string;title:string;detail:string;key:string;episode?:string;step?:number;worse:string[];link:string;evidence:string};
const pollAt=(at:number)=>Math.ceil(at/600000)*600000;
const date=(at:number)=>new Date(at).toISOString().slice(0,10);
const outputJson=(dir:string,name:string,data:unknown)=>writeFileSync(join(dir,name),JSON.stringify(data,null,2)+"\n",{mode:0o600});

export async function replay(_root:string,c:WatchConfig,signal:AbortSignal,output?:string){
  const dir=output??join(homedir(),".local/share/oml-desk-proof/2026-10-22-black-swan");mkdirSync(dir,{recursive:true,mode:0o700});
  const windows=[...WINDOWS],coverage:Coverage[]=[],raw=new Map<string,string>();let fred:Record<string,Observation[]>={};
  // Capture network evidence once. Never fetch a source for each simulated tick.
  await Promise.all(c.sources.filter(s=>s.enabled&&s.url).map(async s=>{
    try{
      if(s.id==="gdelt"){
        coverage.push({source:s.id,status:"missing historical evidence",detail:"The live 40-minute GDELT article list is not a historical incident archive; no replay request made."});return;
      }
      if(s.kind==="fred"){
        fred=await fetchFred(s,"2019-07-01",signal);
        coverage.push({source:s.id,status:"diagnostic history",detail:Object.entries(fred).map(([id,r])=>`${id}: ${r[0]?.date} through ${r.at(-1)?.date}`).join("; ")+". Original publication vintages are missing; revised closes are proxies only."});return;
      }
      if(!["aws","google","statuspage","status-rss","cisa","jpx","halts","broad-news"].includes(s.kind))return;
      const path=join(dir,`${s.id}-source.${["aws","google","statuspage"].includes(s.kind)?"json":"xml"}`);
      const text=existsSync(path)?readFileSync(path,"utf8"):await publicText(s.url!,signal);raw.set(s.id,text);writeFileSync(path,text,{mode:0o600});
      coverage.push({source:s.id,status:"bounded current archive",detail:"Only dated, unmodified historical update bodies may support a publication-time row. Final severity, affected services, resolved time and later incident reports are excluded. Current RSS snapshots are not a historical archive."});
    }catch{coverage.push({source:s.id,status:"missing evidence",detail:"Endpoint unavailable or invalid. Missing evidence is not a passed replay."});}
  }));
  if(raw.has("google")){
    const controls=JSON.parse(raw.get("google")!).filter((r:any)=>r.end&&Date.parse(r.end)-Date.parse(r.begin)<6*HOUR&&(r.previously_affected_locations??[]).length>0&&(r.previously_affected_locations??[]).length<=2).slice(0,2);
    for(const [i,r] of controls.entries())windows.push({name:`Regional outage control ${i+1}`,from:r.begin.slice(0,10),to:r.end.slice(0,10)});
  }
  const qqq=historyBars("QQQ"),funding=new Map<string,FundingData>();
  coverage.push({source:"QQQ",status:"daily proxy",detail:`Local bars ${qqq[0]?.date??"none"} through ${qqq.at(-1)?.date??"none"}. A daily low identifies a crossing day only; never an intraday detection timestamp. No paid history requests.`});
  // Calibration uses the primary-source files captured during the build, or
  // fetches them on a later independent replay. These are diagnostic vintages.
  const fundingSource=c.sources.find(s=>s.id==="nyfed"&&s.enabled);
  if(fundingSource){
    for(const [from,to,name] of [["2019-08-01","2020-04-10","calibration"],["2023-01-01","2026-12-31","recent"]]){
      try{const data=await fetchFunding(fundingSource,from!,date(Math.min(Date.parse(to!),Date.now())),signal);
        if(!Array.isArray(data.sofr)||!Array.isArray(data.admin)||!Array.isArray(data.repo))throw new Error("Incomplete funding archive");
        funding.set(name!,data);
        coverage.push({source:`nyfed/${name}`,status:"diagnostic history",detail:"SOFR/IOER or IORB, percentile dispersion and repo operations. Original SOFR publication vintages are missing. Historical repo operations are the precursor; the standing facility did not yet exist in 2019/2020. No verified latency or recall is inferred."});
      }catch{coverage.push({source:`nyfed/${name}`,status:"missing evidence",detail:"Historical diagnostic unavailable. Not counted as a pass."});}
    }
  }
  let news:{title:string;summary:string;time:string;link:string}[]=[],x:typeof news=[];
  try{news=localNews(config().dataDir).rows;}catch{}
  try{x=await localX(config().dataDir,signal,{full:true});}catch{}
  for(const [source,rows] of [["desk-news",news],["local-x",x]] as const){const dates=rows.map(r=>r.time).sort();coverage.push({source,status:"stored only",detail:`${dates[0]??"none"} through ${dates.at(-1)??"none"}; historical publication/retrieval snapshots may be missing. No new spending.`});}
  for(const s of c.sources.filter(s=>!s.enabled||s.partial))coverage.push({source:s.id,status:s.enabled?"partial":"excluded",detail:s.reason??s.partial!});
  coverage.push({source:"historical stablecoins",status:"missing evidence",detail:"No retained simultaneous Kraken/Bitstamp USDC/USD and Kraken/Coinbase USDT/USD books establishing 30-minute continuity. March 2023 depeg detection is unproved, not a pass."});
  coverage.push({source:"judge and delivery",status:"not run",detail:"No agents and no sends. Judgment quality, false action recommendations, actual duplicate messages and owner interruption cannot be measured by a source replay; targeted delivery tests are separate."});
  const timeline:Row[]=[],metrics:any[]=[];
  for(const w of windows){
    signal.throwIfAborted();
    const from=Date.parse(w.from),until=Date.parse(w.to)+DAY,btc:number[][]=[];
    const bitcoin=c.sources.find(s=>s.kind==="bitcoin"&&s.enabled);
    const bitcoinFile=join(dir,`bitcoin-${w.from}.json`);
    if(existsSync(bitcoinFile)){const saved=JSON.parse(readFileSync(bitcoinFile,"utf8"));if(Array.isArray(saved))btc.push(...saved);}
    if(bitcoin&&!btc.length){
      // Hourly candle proxies, bounded below Coinbase's 300-candle limit.
      for(let at=from-DAY;at<until;at+=240*HOUR){try{const rows=JSON.parse(await publicText(`${bitcoin.url}/candles?granularity=3600&start=${new Date(at).toISOString()}&end=${new Date(Math.min(until,at+240*HOUR)).toISOString()}`,signal));if(Array.isArray(rows))btc.push(...rows);}catch{}}
    }
    const candles=[...new Map(btc.map(r=>[r[0],r])).values()].sort((a,b)=>a[0]!-b[0]!);outputJson(dir,`bitcoin-${w.from}.json`,candles);
    coverage.push({source:`bitcoin/${w.name}`,status:candles.length?"hourly proxy":"missing evidence",detail:`${candles.length} completed hourly candles, not the live spot/minute baseline or a publication-time archive.`});
    for(const severity of ["strict","broad"] as const)for(const tight of [false,true]){
      const cfg={...c,severity},e:Exposure={freePct:null,tight,source:"unavailable",asOf:null},state=emptyState(),events:Event[]=[],t=tight?c.thresholds.tight:c.thresholds.normal;
      const emit=(at:number,signals:Signal[],clear:string[]=[],evidence:Event["evidence"]="diagnostic proxy")=>{if(at>=from&&at<until)events.push({at:pollAt(at),signals,clear,evidence});};
      // Date-only prices are admitted the following UTC day and explicitly
      // separated from publication-time evidence. No invented intraday latency.
      for(let at=from;at<until;at+=DAY){
        const through=date(at-DAY),data=Object.fromEntries(Object.entries(fred).map(([id,r])=>[id,r.filter(o=>o.date<=through&&o.date>=date(at-70*DAY))]));
        const signals=stressSignals(data,cfg,e,at),v=data.VIXCLS?.at(-1),term=data.VXVCLS?.findLast(o=>o.date===v?.date),sp=data.BAMLH0A0HYM2??[],clear:string[]=[];
        if(v&&term&&v.value<t.vix-c.hysteresis.vix&&v.value<term.value-c.hysteresis.term)clear.push("fred:vix");
        if(sp.length>=21&&sp.at(-1)!.value-sp.at(-21)!.value<t.spreadRise-c.hysteresis.spread)clear.push("fred:spread");
        const f=funding.get(w.from<"2021-01-01"?"calibration":"recent");if(f){try{const result=fundingSignals({...f,repo:f.repo.filter(r=>r.operationDate<=through)},cfg,at);signals.push(...result.signals);clear.push(...result.clear);}catch{}}
        emit(at,signals,clear);
      }
      for(const b of qqq.filter(b=>b.date>=w.from&&b.date<=w.to)){
        const prior=qqq.filter(p=>p.date<b.date).at(-1);if(!prior)continue;const drop=(1-(b.low??b.close)/prior.close)*100;
        const at=sessionInstant(b.date,976),levels=c.stressSteps.qqq.filter(n=>drop>=n).map(n=>`QQQ<=-${n}%`);
        emit(at,drop>=t.qqqDrop?[{key:"qqq:stress",source:"qqq-daily-proxy",title:"Nasdaq 100 daily crossing proxy",link:"https://www.invesco.com/qqq-etf/en/home.html",time:new Date(at).toISOString(),detail:`Daily low ${drop.toFixed(2)}% below previous close. Crossing time unknown; first evaluated after close.`,services:[],thresholds:levels}]:[],drop<t.qqqDrop-c.hysteresis.qqq?["qqq:stress"]:[]);
      }
      for(const r of candles){const at=r[0]!*1000+HOUR,base=candles.find(p=>p[0]===r[0]!-86400);if(!base||!(base[4]!>0))continue;const drop=(1-r[4]!/base[4]!)*100;
        emit(at,drop>=c.thresholds.bitcoinDrop?[{key:"bitcoin:stress",source:"bitcoin-hourly-proxy",title:"Bitcoin hourly 24-hour crossing proxy",time:new Date(at).toISOString(),link:"https://exchange.coinbase.com/trade/BTC-USD",detail:`Hourly closes 24 hours apart: ${drop.toFixed(2)}% decline. Not the live ten-minute spot test.`,services:[],thresholds:c.stressSteps.bitcoin.filter(n=>drop>=n).map(n=>`BTC<=-${n}%`)}]:[],drop<c.thresholds.bitcoinDrop-c.hysteresis.bitcoin?["bitcoin:stress"]:[]);
      }
      for(const s of c.sources){
        if(!raw.has(s.id))continue;
        if(s.kind==="cisa")for(const row of cisaSignals(raw.get(s.id)!,s,cfg,Date.now(),true))emit(Date.parse(row.time),[row],[],"diagnostic proxy");
        if(!["google","statuspage"].includes(s.kind))continue;
        const json=JSON.parse(raw.get(s.id)!),incidents=s.kind==="statuspage"?json.incidents:json;
        for(const incident of incidents??[]){
          const key=`${s.id}:${incident.id}`,updates=(incident.updates??incident.incident_updates??[]).filter((u:any)=>Date.parse(u.created??u.created_at)>=from-24*HOUR&&Date.parse(u.created??u.created_at)<until).sort((a:any,b:any)=>Date.parse(a.created??a.created_at)-Date.parse(b.created??b.created_at));
          const first=updates[0];if(!first)continue;const opened=Date.parse(first.created??first.created_at);
          for(let i=0;i<updates.length;i++){
            const u=updates[i],published=Date.parse(u.created??u.created_at),modified=Date.parse(u.modified??u.updated_at??u.created??u.created_at),text=u.text??u.body??"";
            // Later edits are unavailable at the original publication time. Do
            // not use their body, parent title, final impact or product list.
            if(modified>published+1000)continue;
            if(["resolved","AVAILABLE"].includes(u.status)){emit(published,[],[key],"publication-time");continue;}
            const core=contains(text,c.words.core),severe=contains(text,c.words.severe);
            if(!core.length||severity==="strict"&&!severe.length)continue;
            const end=updates[i+1]?Date.parse(updates[i+1].created??updates[i+1].created_at):until;
            for(const at of [Math.max(published,opened+c.outageHours*HOUR+600000),opened+6*HOUR,opened+24*HOUR])if(at>=published&&at<end)emit(at,[{key,source:s.id,title:text.slice(0,160),detail:`Unmodified published update only: ${text.slice(0,1500)}`,time:new Date(published).toISOString(),openedAt:new Date(opened).toISOString(),link:s.kind==="google"?`https://status.cloud.google.com/incidents/${incident.id}`:s.url!,services:core,thresholds:["publication-time-update"]}],[],"publication-time");
          }
        }
      }
      for(const [source,rows] of [["desk-news",news],["local-x",x]] as const)for(const r of rows)emit(Date.parse(r.time),headline(source,source==="local-x"?"":r.title,source==="local-x"?r.title:r.summary,r.link,r.time,cfg));
      events.sort((a,b)=>a.at-b.at);
      const seen=new Set<string>(),episodeIds=new Set<string>(),startsByDay:Record<string,number>={};let starts=0,pending=false,publishedRows=0;
      for(let i=0;i<events.length;){const at=events[i]!.at,group:Event[]=[];while(i<events.length&&events[i]!.at===at)group.push(events[i++]!);
        for(const key of group.flatMap(e=>e.clear))for(const [identity,m] of Object.entries(state.stories))if(identity===key||m.statusKeys?.some(s=>s.key===key))m.recovered=true;
        const fresh=newStories(episodeSignals(group.flatMap(e=>e.signals),state),state,at);if(fresh.length)pending=true;
        const day=localClock(at).day;if(pending&&(startsByDay[day]??0)<c.dailyStarts){starts++;startsByDay[day]=(startsByDay[day]??0)+1;pending=false;}
        for(const s of fresh){const identity=`${s.episode}:${s.step}`;if(seen.has(identity))continue;seen.add(identity);episodeIds.add(s.episode!);
          const evidence=group.some(e=>e.evidence==="publication-time"&&e.signals.some(v=>v.key===(s.nativeKey??s.key)))?"publication-time":"diagnostic proxy";if(evidence==="publication-time")publishedRows++;
          timeline.push({window:w.name,severity,tight,at:new Date(at).toISOString(),source:s.source,title:s.title,detail:s.detail,key:s.key,episode:s.episode,step:s.step,worse:s.worse??[],link:s.link,evidence});}
      }
      const rows=timeline.filter(r=>r.window===w.name&&r.severity===severity&&r.tight===tight),days=(until-from)/DAY;
      metrics.push({window:w.name,severity,tight,days,signalWakes:rows.length,episodes:episodeIds.size,publicationTimeWakes:publishedRows,simulatedJudgeStarts:starts,actualJudgeStarts:0,...replayRates(episodeIds.size,rows.length,days),duplicateMessages:null,detectionLatency:null,missedEpisodes:null,limitation:"Crisis/control-window rates only; no calendar-year estimate. Latency, recall, message duplication and recommendation quality are missing evidence, never a pass."});
    }
  }
  const differences=timeline.filter(r=>r.severity==="broad"&&!timeline.some(a=>a.window===r.window&&a.tight===r.tight&&a.severity==="strict"&&a.key===r.key&&a.at===r.at));
  outputJson(dir,"timeline.json",{generatedAt:new Date().toISOString(),dry:true,starts:0,sends:0,coverage,timeline,differences,metrics,fundingThresholds:c.funding});
  const tableRows=timeline.map(r=>`<tr><td>${escape(r.window)}</td><td>${escape(r.at)}</td><td>${r.severity}, ${r.tight?"tight":"normal"}</td><td>${escape(r.evidence)}</td><td><a href="${escape(r.link)}">${escape(r.title)}</a><p>${escape(r.detail)}</p>${escape(r.worse.join("; "))}</td></tr>`).join("");
  const html=`<!doctype html><meta charset="utf-8"><title>Black-swan replay</title><style>body{font:16px/1.55 system-ui;max-width:1400px;margin:40px auto;padding:0 24px;color:#172332}table{border-collapse:collapse;width:100%}td,th{text-align:left;vertical-align:top;border-bottom:1px solid #ccd4de;padding:10px}h1,h2{line-height:1.2}td p{margin:.3em 0}a{color:#1260a0}</style><h1>Black-swan replay</h1><p>${windows.length} windows cover the six requested shocks, three quiet controls and two regional outage controls when retained. Both severity settings and both exposure scenarios ran. ${timeline.length} signal wakes; ${differences.length} broad-only differences. No conversations started and no messages sent. Historical owner exposure is unknown.</p><p>Publication-time rows use unmodified incident updates only. Final severity and affected-product metadata never enter the replay. Price closes, hourly bitcoin, current CISA feed bodies and funding vintages are labeled diagnostic proxies. Missing old order books, status snapshots and source vintages mean this is not proof of recall or safe owner delivery. Control months are comparison periods, not a claim that nothing happened.</p><nav><a href="#funding">Funding calibration</a> · <a href="#coverage">Coverage</a> · <a href="#metrics">Metrics</a> · <a href="#difference">Severity differences</a> · <a href="#timeline">Timeline</a></nav><h2 id="funding">Funding calibration</h2><p>Provisional wake levels: SOFR more than ${c.funding.sofrAdminGap} percentage points above IOER/IORB; 99th minus 1st percentile greater than ${c.funding.dispersion} points; repo uptake above ${c.funding.repoUsdBillions} billion USD and ${c.funding.repoBaselineRatio} times its recent median for ${c.funding.repoConsecutiveDays} observations. September 2019 dispersion crosses on 16–18 September and the administered-rate gap on 17 September; March 2020 dispersion crosses on 16 March. The September 2019 and March 2020 quarter ends alone do not cross these calibrated levels. These are delayed diagnostic values, with publication-time recall unproved.</p><h2 id="coverage">Coverage and missing evidence</h2><table><tr><th>Source</th><th>Evidence</th><th>Limit</th></tr>${coverage.map(r=>`<tr><td>${escape(r.source)}</td><td>${escape(r.status)}</td><td>${escape(r.detail)}</td></tr>`).join("")}</table><h2 id="metrics">Metrics per window</h2><p>Starts are simulated with the daily cap; actual starts and sends are zero. Blank latency, misses and duplicate-message metrics mean missing evidence. Rates are measured only within each named crisis or control window, never per calendar year. Duplicate episode steps are unmeasured. Targeted tests, rather than historical source replay, verify recurrence, recovery, threshold chatter, overnight delivery, feed failure, reboot, uncertain sends and the fifth episode.</p><table><tr><th>Window / rule</th><th>Episodes / wakes</th><th>Starts (simulated)</th><th>Episodes / wakes per window day</th><th>Publication-time wakes</th><th>Latency / missed / duplicate messages</th></tr>${metrics.map(m=>`<tr><td>${escape(m.window)} / ${m.severity} / ${m.tight?"tight":"normal"}</td><td>${m.episodes} / ${m.signalWakes}</td><td>${m.simulatedJudgeStarts}</td><td>${m.episodesPerWindowDay.toFixed(2)} / ${m.wakesPerWindowDay.toFixed(2)}</td><td>${m.publicationTimeWakes}</td><td>Missing / missing / not sent</td></tr>`).join("")}</table><h2 id="difference">Severity differences</h2><p>${differences.length?differences.map(r=>`${escape(r.at)}: ${escape(r.source)} — ${escape(r.title)} (${r.tight?"tight":"normal"})`).join("<br>"):"No broad-only hits in retained publication-time evidence. Missing archives prevent treating equality as equivalent coverage."}</p><h2 id="timeline">Timeline</h2><table><tr><th>Window</th><th>Detection / proxy time (UTC)</th><th>Rule</th><th>Evidence</th><th>Signal and worsening</th></tr>${tableRows||"<tr><td colspan=5>No signals in available evidence.</td></tr>"}</table>`;
  writeFileSync(join(dir,"timeline.html"),html,{mode:0o600});
  return {path:dir,windows:windows.length,timeline:timeline.length,broadOnly:differences.length,starts:0,sends:0};
}

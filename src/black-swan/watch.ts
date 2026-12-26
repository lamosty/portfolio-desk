import { episodeSignals } from "./aliases";
import { observe } from "./observation";
import { existsSync, mkdirSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { saveLevelJson, localClock } from "../level-watch";
import { ownedText } from "../idea-journal";
import { conversationLink, createCoploraClient } from "../coplora-client";
import { levelProcess, notifyJobLead } from "../level-notify";
import { config, ROOT } from "../config";
import { readNotes } from "../store";
import { incidentState, publicText } from "./sources";
import type { WatchConfig } from "./config";
import { collectSource, exposure, fredUnknownDetail } from "./collect";
import { sourceFailureReason } from "./failure";
import { DAY, HOUR, emptyState, newStories, thresholds, type Dispatch, type Exposure, type Signal, type State } from "./model";

export type Hit = { version:1; id:string; at:string; signals:Signal[]; exposure:Exposure; funding?:Exposure["funding"]; thresholds:ReturnType<typeof thresholds>; severity:WatchConfig["severity"]; coverageGaps?:{source:string;reason:string;status?:string}[]; episodes?:string[]; mergedHitIds?:string[] };
function sourceCoverage(c:WatchConfig,state:State):NonNullable<Hit["coverageGaps"]>{
  return c.sources.flatMap(s=>{
    const current=state.sources[s.id];
    if(!s.enabled)return [{source:s.id,status:"excluded",reason:s.reason??"Excluded"}];
    if(current?.status==="partial"||current?.status==="unavailable")return [{source:s.id,status:current.status,reason:current.detail??"Unknown: source readings are unavailable, never calm."}];
    return s.partial?[{source:s.id,reason:s.partial}]:[];
  });
}
export type Verdict={verdict:"noise"|"unverified"|"unresolved"|"price shock"|"2022 switch"|"plumbing";phone:boolean;message:string;noteId:string|null;checkedAt:string;episodes:string[]};
// Health and delivery must agree on whether the judge actually finished this hit.
export function validateVerdict(id:string,h:Dispatch,hit:Hit,v:Verdict,now:number):"valid"|"invalid"|"waiting-judge"{
  if(!hit||typeof hit!=="object"||!v||typeof v!=="object")return "invalid";
  const at=typeof hit.at==="string"?Date.parse(hit.at):NaN;
  if(hit.id!==id||hit.version!==1||!Number.isFinite(at)||at!==h.at)return "invalid";
  if(!Array.isArray(hit.signals)||hit.signals.some(s=>!s||typeof s.key!=="string"||s.episode!==undefined&&typeof s.episode!=="string"))return "invalid";
  if(!["noise","unverified","unresolved","price shock","2022 switch","plumbing"].includes(v.verdict)||typeof v.phone!=="boolean"||typeof v.message!=="string"||v.message.length>3500||!(v.noteId===null||typeof v.noteId==="string")||typeof v.checkedAt!=="string"||!Number.isFinite(Date.parse(v.checkedAt))||Date.parse(v.checkedAt)<at||Date.parse(v.checkedAt)>now)return "invalid";
  if(h.verdictAfter!==undefined&&Date.parse(v.checkedAt)<h.verdictAfter)return "waiting-judge";
  const episodes=new Set(hit.signals.map(s=>s.episode??s.key));
  if(!Array.isArray(v.episodes)||(v.phone&&!v.episodes.length)||v.episodes.some(e=>typeof e!=="string"||!episodes.has(e)))return "invalid";
  if(v.phone&&!["noise","unverified"].includes(v.verdict)&&(!v.message.trim()||v.message.trim().split(/\s+/).length>120))return "invalid";
  return "valid";
}
export type IO = { start:(hit:Hit,path:string,signal:AbortSignal)=>Promise<string>; lead:(text:string,signal:AbortSignal)=>Promise<string>; deliver:(message:string,conversation:string,config:WatchConfig,signal:AbortSignal)=>Promise<string>; recheck?:(hit:Hit,c:WatchConfig,state:State,now:number,signal:AbortSignal)=>Promise<"active"|"restored"|"unknown">; mode?:(now:number)=>string; clock?:()=>number };
export function ownerMode(now:number){
  const note=readNotes().filter(n=>/^Owner mode: (quiet|normal|active) until \d{4}-\d{2}-\d{2}$/.test(n.title)).sort((a,b)=>a.createdAt.localeCompare(b.createdAt)||a.file.localeCompare(b.file)).at(-1);
  const m=note?.title.match(/^Owner mode: (quiet|normal|active) until (\d{4}-\d{2}-\d{2})$/);return m&&m[2]!>=localClock(now).day?m[1]!:"normal";
}
export function interruptAllowed(c:WatchConfig,now:number,mode:string,verdict:Verdict){const minute=localClock(now).minute;return minute>=c.interrupt.startMinute&&minute<=c.interrupt.endMinute&&(mode!=="quiet"||verdict.verdict==="plumbing");}
export function deliveryDeadline(c:WatchConfig,v:Verdict,hitAt:number){
  const checked=Date.parse(v.checkedAt),expiry=hitAt+DAY;
  let first=checked;
  while(first<expiry&&!interruptAllowed(c,first,"normal",v))first+=60000;
  let end=first;while(end<expiry&&interruptAllowed(c,end,"normal",v))end+=60000;
  return Math.min(expiry,end);
}
export async function recheck(hit:Hit,c:WatchConfig,state:State,now:number,signal:AbortSignal,read:typeof publicText=publicText,collect:typeof collectSource=collectSource):Promise<"active"|"restored"|"unknown">{
  const outcomes:("active"|"restored"|"unknown")[]=[];
  for(const episode of new Set(hit.signals.map(s=>s.episode??s.key))){
    const rows=hit.signals.filter(s=>(s.episode??s.key)===episode),official=rows.filter(s=>["aws","google","statuspage","status-rss"].includes(c.sources.find(p=>p.id===s.source)?.kind??""));
    const checks:("active"|"restored"|"unknown")[]=[];
    for(const s of official.length?official:rows){
      const source=c.sources.find(p=>p.id===s.source&&p.enabled);
      if(!source){checks.push("unknown");continue;}
      try{
        if(official.length)checks.push(incidentState(await read(source.url!,signal),source,s.nativeKey??s.key));
        else if(["news","x","broad-news","jpx","cisa"].includes(source.kind))checks.push("active");
        else {const r=await collect(source,c,hit.exposure,state,now,signal);checks.push(r.signals.some(v=>v.key===(s.nativeKey??s.key))?"active":r.clear?.includes(s.nativeKey??s.key)?"restored":"unknown");}
      }catch{checks.push("unknown");}
    }
    outcomes.push(checks.length&&checks.every(c=>c==="restored")?"restored":checks.includes("unknown")||!checks.length?"unknown":"active");
  }
  return outcomes.includes("restored")?"restored":outcomes.includes("unknown")||!outcomes.length?"unknown":"active";
}

export function transports(lead:string):IO{
  return {
    async start(hit,path,signal){return conversationLink(await createCoploraClient().start({engine:"claude",model:"opus",effort:"high",name:`Black swan check: ${hit.signals[0]?.title.slice(0,100)??"Market stress"}`,text:`Run the black-swan check: follow jobs/black-swan.md. Hit file: ${path}.`},signal));},
    async lead(text,signal){return notifyJobLead(lead,text,signal);},
    recheck,mode:ownerMode,clock:Date.now,
    async deliver(message,conversation,c,signal){
      if(c.deliverTo==="lead")return notifyJobLead(config().lead,message,signal);
      const r=await levelProcess([process.execPath,join(ROOT,"scripts/telegram-send.ts"),"--receipt-json","Open",conversation],message,signal);
      if(r.code!==0)return "uncertain";
      try{const receipt=JSON.parse(r.text);return receipt.status===200&&receipt.replyLink===true?"accepted":"uncertain";}catch{return "uncertain";}
    },
  };
}
export function prepare(root:string){
  for(const p of [root,join(root,"hits"),join(root,"verdicts")]){
    mkdirSync(p,{recursive:true,mode:0o700});const s=lstatSync(p);if(!s.isDirectory()||s.isSymbolicLink()||s.uid!==process.getuid?.()||(s.mode&0o077)!==0)throw new Error("Black-swan directory is not private");
  }
}
export function loadState(root:string):State{
  if(!existsSync(join(root,"state.json")))return emptyState();
  const s=JSON.parse(ownedText(join(root,"state.json"))) as State;
  if(s.version!==1||![s.stories,s.sources,s.hits,s.starts,s.capReports].every(o=>o&&typeof o==="object"&&!Array.isArray(o))
    ||Object.values(s.stories).some(m=>!Number.isFinite(m.firstAt)||!Number.isFinite(m.wakeAt)||!Number.isFinite(m.duration)||![m.services,m.sources,m.thresholds].every(a=>Array.isArray(a)&&a.every(v=>typeof v==="string")))
    ||Object.values(s.hits).some(h=>!Number.isFinite(h.at)||!["pending","starting","started","uncertain","capped","merged"].includes(h.status)||h.delivery!==undefined&&!["sending","sent","uncertain","rejected","restored"].includes(h.delivery))
    ||Object.values(s.starts).some(n=>!Number.isInteger(n)||n<0))throw new Error("Black-swan state invalid; retained unchanged");
  // Discard pre-upgrade payloads before any state save, including disabled watches.
  for(const id of ["fred","nyfed"]) {
    const source=s.sources[id];
    if(source?.data) s.sources[id]={checkedAt:source.checkedAt,status:"unavailable",failingSince:source.failingSince,detail:"Fresh data required."};
  }
  for(const h of Object.values(s.hits)){if(h.status==="starting")h.status="uncertain";if(h.delivery==="sending")h.delivery="uncertain";}
  return s;
}
const safeId=(id:string)=>/^\d{13}-[a-f0-9-]{36}$/.test(id);
export async function deliver(root:string,id:string,c:WatchConfig,state:State,io:IO,now:number,signal:AbortSignal,dry=false){
  const decision=await decideDelivery(root,id,c,state,io,now,signal,dry);
  observe(root,now,"delivery",{hit:id,decision,dry});
  if(state.hits[id]&&!dry){state.hits[id]!.lastDecision=decision;saveLevelJson(root,"state.json",state);}
  return decision;
}
async function refreshJudge(root:string,id:string,hit:Hit,c:WatchConfig,state:State,io:IO,now:number,signal:AbortSignal,dry:boolean){
  if(dry)return "would-refresh-judge";
  const h=state.hits[id]!,day=localClock(now).day;
  h.verdictAfter=now;delete h.delivery;delete h.deliveryDueAt;
  // Persist the reduced evidence before a capped refresh; a later queue drain must not resurrect it.
  hit.episodes=[...new Set(hit.signals.map(s=>s.episode??s.key))];hit.coverageGaps=sourceCoverage(c,state);saveLevelJson(join(root,"hits"),`${id}.json`,hit);
  if((state.starts[day]??0)>=c.dailyStarts){h.status="capped";saveLevelJson(root,"state.json",state);return "queued-refresh";}
  h.status="starting";h.startedAt=now;state.starts[day]=(state.starts[day]??0)+1;saveLevelJson(root,"state.json",state);
  observe(root,now,"judge-start",{hit:id,reason:"fresh verdict",status:"starting",episodes:hit.episodes});
  try{h.conversation=await io.start(hit,join(root,"hits",`${id}.json`),signal);h.status="started";}catch{h.status="uncertain";}
  saveLevelJson(root,"state.json",state);observe(root,io.clock?.()??now,"judge-start",{hit:id,status:h.status,episodes:hit.episodes});if(h.status==="started")observe(root,io.clock?.()??now,"wake",{hit:id,episodes:hit.episodes});return "refreshing-judge";
}
async function decideDelivery(root:string,id:string,c:WatchConfig,state:State,io:IO,now:number,signal:AbortSignal,dry=false){
  if(!safeId(id))return "rejected";
  const h=state.hits[id];if(!h||h.status!=="started"||!h.conversation)return "not-started";
  if(h.delivery)return h.delivery;
  const file=join(root,"hits",`${id}.json`),verdict=join(root,"verdicts",`${id}.json`);
  if(!existsSync(file)||!existsSync(verdict))return "pending";
  let hit:Hit,v:Verdict;
  try{hit=JSON.parse(ownedText(file));v=JSON.parse(ownedText(verdict));}catch{return "invalid";}
  const validation=validateVerdict(id,h,hit,v,now);
  if(validation!=="valid")return validation;
  // An old completed verdict stays completed for health, but cannot be sent.
  if(now-Date.parse(hit.at)>=DAY)return "expired";
  const recorded={verdict:v.verdict,phone:v.phone,message:v.message,episodes:v.episodes,noteId:v.noteId,checkedAt:v.checkedAt};
  const fingerprint=JSON.stringify(recorded);
  if(h.lastVerdict!==fingerprint&&!dry){observe(root,now,"verdict",{hit:id,...recorded});h.lastVerdict=fingerprint;saveLevelJson(root,"state.json",state);}
  const at=Date.parse(hit.at);
  const episodeIds=[...new Set(hit.signals.map(s=>s.episode??s.key))];
  if(!v.phone||v.verdict==="noise"||v.verdict==="unverified"){if(!dry){h.delivery="rejected";saveLevelJson(root,"state.json",state);}return "rejected";}
  if(!dry&&h.deliveryDueAt===undefined){h.deliveryDueAt=deliveryDeadline(c,v,at);saveLevelJson(root,"state.json",state);}
  if(!interruptAllowed(c,now,(io.mode??ownerMode)(now),v))return "waiting-window";
  const cited={...hit,signals:hit.signals.filter(s=>v.episodes.includes(s.episode??s.key))};
  const judgeChecked=cited.signals.some(s=>["news","x","broad-news","jpx","cisa"].includes(c.sources.find(p=>p.id===s.source)?.kind??""));
  const outcomes=await Promise.all(v.episodes.map(async episode=>({episode,result:await(io.recheck??recheck)({...cited,signals:cited.signals.filter(s=>(s.episode??s.key)===episode)},c,state,now,signal)})));
  if(outcomes.some(o=>o.result==="restored")){
    observe(root,now,"suppression",{hit:id,reason:"cited episode recovered",episodes:outcomes.filter(o=>o.result==="restored").map(o=>o.episode)});
    const remaining:Signal[]=[];
    for(const episode of episodeIds){
      const rows=hit.signals.filter(s=>(s.episode??s.key)===episode);
      const result=outcomes.find(o=>o.episode===episode)?.result??await(io.recheck??recheck)({...hit,signals:rows},c,state,now,signal);
      if(result!=="restored")remaining.push(...rows);
    }
    if(remaining.length)return refreshJudge(root,id,{...hit,signals:remaining},c,state,io,now,signal,dry);
    if(!dry){h.delivery="restored";saveLevelJson(root,"state.json",state);}return "restored";
  }
  if(outcomes.some(o=>o.result==="unknown"))return "waiting-verification";
  if(judgeChecked&&now-Date.parse(v.checkedAt)>=HOUR)return refreshJudge(root,id,hit,c,state,io,now,signal,dry);
  const sendAt=io.clock?.()??now;
  if(sendAt-at>=DAY)return "expired";
  if(!interruptAllowed(c,sendAt,(io.mode??ownerMode)(sendAt),v))return "waiting-window";
  if(judgeChecked&&sendAt-Date.parse(v.checkedAt)>=HOUR)return "waiting-fresh-check";
  if(dry){observe(root,now,"delivery",{hit:id,decision:"would-deliver",message:v.message,target:c.deliverTo,episodes:v.episodes});return "would-deliver";}
  // Persist before the external effect. An interrupted/uncertain send must never
  // duplicate a phone message. Pending verdicts are retried; uncertain sends aren't.
  observe(root,now,"delivery",{hit:id,decision:"send-intent",message:v.message,target:c.deliverTo,episodes:v.episodes});
  h.delivery="sending";saveLevelJson(root,"state.json",state);
  let result:string;try{result=await io.deliver(v.message,h.conversation,c,signal);}catch{result="uncertain";}
  h.delivery=result==="accepted"?"sent":result==="failed"?undefined:"uncertain";saveLevelJson(root,"state.json",state);return h.delivery??"pending";
}
export async function poll(root:string,c:WatchConfig,now:number,signal:AbortSignal,io:IO,options:{dry?:boolean;collect?:typeof collectSource;exposure?:typeof exposure;clock?:()=>number}={}){
  const clock=options.clock??(options.collect?()=>now:Date.now);
  prepare(root);observe(root,now,"poll-start",{dry:!!options.dry});const state=loadState(root),save=()=>saveLevelJson(root,"state.json",state);
  const e=await(options.exposure??exposure)(now);e.tight=e.freePct===null||e.freePct<c.thresholds.cashPct;
  const signals:Signal[]=[],errors:string[]=[];
  // A pending verdict may recheck QQQ in this same poll. Reuse even a failed
  // request so delivery cannot spend another credit or silently retry it.
  const qqq=new Map<string,ReturnType<typeof collectSource>>();
  const collect:typeof collectSource=(...args)=>{
    if(args[0].kind!=="qqq")return(options.collect??collectSource)(...args);
    let result=qqq.get(args[0].id);
    if(!result){result=(options.collect??collectSource)(...args);qqq.set(args[0].id,result);}
    return result;
  };
  const deliveryIO=io.recheck&&io.recheck!==recheck?io:{...io,recheck:(...args:Parameters<NonNullable<IO["recheck"]>>)=>recheck(...args,publicText,collect)};
  // Independent public feeds have bounded requests; one down feed cannot starve the rest.
  const results=await Promise.all(c.sources.map(async s=>{try{const r=await collect(s,c,e,state,now,signal);return {s,r,receivedAt:clock()};}catch(error){return {s,r:null,receivedAt:clock(),failure:sourceFailureReason(error,signal)};}}));
  for(const {s,r,failure} of results){
    // Never carry earlier FRED observations across polls, even on failure.
    const ephemeral = s.kind==="fred" || s.kind==="funding";
    const old=state.sources[s.id];
    if(r){state.sources[s.id]={checkedAt:now,okAt:now,status:r.status,detail:r.detail,...(r.status==="partial"?{failingSince:old?.failingSince??now}:{}),...(r.data&&!ephemeral?{data:r.data}:{}),...(r.fetchedAt!==undefined?{fetchedAt:r.fetchedAt}:old?.fetchedAt!==undefined?{fetchedAt:old.fetchedAt}:{}),...(r.observationAt!==undefined?{observationAt:r.observationAt}:{}),...(r.observations?{observations:r.observations}:{})};signals.push(...r.signals);for(const suppressed of r.suppressed??[])observe(root,now,"suppression",{source:s.id,...suppressed});for(const key of r.clear??[])if(state.stories[key]){state.stories[key]!.recovered=true;state.stories[key]!.recoveredAt=now;}
    }
    else{state.sources[s.id]={...(ephemeral?{}:old),checkedAt:now,status:"unavailable",failingSince:old?.failingSince??now,detail:s.kind==="fred"?fredUnknownDetail(failure!):failure};errors.push(s.id);}
  }
  const normalized=episodeSignals(signals,state).filter(s=>{
    const m=state.stories[s.key];
    if(s.key.startsWith("headline:")&&!s.nativeKey&&m?.recoveredAt!==undefined&&Date.parse(s.time)<=m.recoveredAt){observe(root,now,"suppression",{episode:s.key,reason:"headline predates confirmed restoration"});return false;}
    return true;
  });
  // Quiet means a continuous interval of successful, timely polls of every source
  // that observed this story. Failure, missing coverage or a schedule gap resets it.
  for(const [key,m] of Object.entries(state.stories))if(key.startsWith("headline:")&&!m.statusKeys?.length&&!normalized.some(s=>s.key===key)){
    const ids=m.observationSources??[];
    const success=ids.length>0&&ids.every(id=>results.some(({s,r})=>s.id===id&&s.enabled&&r?.status==="ok"));
    if(!success){delete m.quietSince;delete m.quietLastAt;continue;}
    if(m.quietLastAt===undefined||now-m.quietLastAt>15*60000)m.quietSince=now;
    m.quietLastAt=now;if(now-(m.quietSince??now)>=2*DAY)m.recovered=true;
  }
  const fresh=newStories(normalized,state,clock()),day=localClock(now).day;
  for(const s of normalized){const m=state.stories[s.key];if(m)observe(root,results.find(r=>r.s.id===s.source)?.receivedAt??clock(),"receipt",{episode:`${s.key}@${m.firstAt}`,source:s.source,publishedAt:s.time,ageMs:now-Date.parse(s.time)});}
  const episodes=[...new Set(fresh.map(s=>s.episode!))];
  if(episodes.length)observe(root,clock(),"qualified",{episodes});
  for(const episode of new Set(fresh.filter(s=>s.worse?.length).map(s=>s.episode)))observe(root,now,"repeat",{episode});
  for(const episode of new Set(normalized.filter(s=>!fresh.some(f=>f.key===s.key)).map(s=>s.key)))observe(root,now,"suppression",{episode,reason:"unchanged episode"});
  for(const episode of new Set(normalized.map(s=>s.key)))if(normalized.filter(s=>s.key===episode).length>1)observe(root,now,"merge",{episode,sources:normalized.filter(s=>s.key===episode).map(s=>s.source)});
  observe(root,now,"poll",{dry:!!options.dry,sources:Object.fromEntries(Object.entries(state.sources).map(([id,s])=>[id,{status:s.status,fetchAgeMs:s.fetchedAt===undefined?null:now-s.fetchedAt,lastSuccessAgeMs:s.okAt===undefined?null:now-s.okAt,observationAgeMs:s.observationAt===undefined?null:now-s.observationAt,publicationAgesMs:signals.filter(v=>v.source===id).map(v=>now-Date.parse(v.time))}]))});
  let hit:Hit|undefined;
  const coverageGaps=sourceCoverage(c,state);
  if(fresh.length){const id=`${now}-${crypto.randomUUID()}`;hit={version:1,id,at:new Date(now).toISOString(),signals:fresh,episodes,exposure:e,funding:e.funding,thresholds:thresholds(c,e),severity:c.severity,coverageGaps};
    saveLevelJson(join(root,"hits"),`${id}.json`,hit);state.hits[id]={at:now,status:"pending"};}
  if(options.dry){save();saveLevelJson(root,"dry-status.json",{at:new Date(now).toISOString(),exposure:e,thresholds:thresholds(c,e),sources:state.sources,signals,fresh,dry:true});return {hit,sources:state.sources,exposure:e,errors};}
  save();
  for(const [id,h] of Object.entries(state.hits)){
    if(signal.aborted)break;
    if(h.status!=="pending"&&h.status!=="capped")continue;
    if((state.starts[day]??0)>=c.dailyStarts){h.status="capped";save();continue;}
    const path=join(root,"hits",`${id}.json`);let value:Hit;
    value=JSON.parse(ownedText(path));if(value.id!==id||!Array.isArray(value.signals))throw new Error("Queued hit is unavailable or invalid");
    const queued=Object.entries(state.hits).filter(([other,q])=>other!==id&&(q.status==="pending"||q.status==="capped"));
    if(queued.length||now-h.at>=DAY){
      const all=[...value.signals];for(const [other] of queued){const q=JSON.parse(ownedText(join(root,"hits",`${other}.json`))) as Hit;if(q.id!==other||!Array.isArray(q.signals))throw new Error("Queued hit is unavailable or invalid");all.push(...q.signals);}
      value={...value,at:new Date(now).toISOString(),signals:[...new Map(all.map(s=>[`${s.episode??s.key}:${s.step??1}:${s.source}:${s.nativeKey??s.key}:${s.link}`,s])).values()],mergedHitIds:queued.map(([other])=>other),exposure:e,funding:e.funding,coverageGaps};
      value.episodes=[...new Set(value.signals.map(s=>s.episode??s.key))];observe(root,now,"merge",{hit:id,hits:queued.map(([other])=>other),episodes:value.episodes});
      h.at=now;saveLevelJson(join(root,"hits"),`${id}.json`,value);
      for(const [other,q] of queued){q.status="merged";q.mergedInto=id;}save();
    }
    // A queued hit may predate a source failure. Snapshot coverage before every
    // judge start; the prompt points at this file, not the later status.json write.
    value.coverageGaps=coverageGaps;saveLevelJson(join(root,"hits"),`${id}.json`,value);
    h.status="starting";h.startedAt=clock();if(h.verdictAfter!==undefined)h.verdictAfter=now;state.starts[day]=(state.starts[day]??0)+1;save();
    observe(root,clock(),"judge-start",{hit:id,status:"starting",episodes:value.episodes});
    try{h.conversation=await io.start(value,path,signal);h.status="started";}catch{h.status="uncertain";}save();observe(root,clock(),"judge-start",{hit:id,status:h.status,episodes:value.episodes});if(h.status==="started")observe(root,clock(),"wake",{hit:id,episodes:value.episodes});
  }
  const capped=Object.values(state.hits).filter(h=>h.status==="capped"&&localClock(h.at).day===day).length;
  if(capped&&!state.capReports[day]){state.capReports[day]="sending";save();try{state.capReports[day]=await io.lead(`Black-swan watch reached its ${c.dailyStarts}-start daily cap. Additional hits are retained in the private black-swan hits directory; review them on the board.`,signal);}catch{state.capReports[day]="uncertain";}save();}
  for(const file of readdirSync(join(root,"verdicts")))if(file.endsWith(".json"))await deliver(root,file.slice(0,-5),c,state,deliveryIO,now,signal);
  saveLevelJson(root,"status.json",{at:new Date(now).toISOString(),sources:state.sources,exposure:e,thresholds:thresholds(c,e),newStories:fresh.length,errors});
  return {hit,sources:state.sources,exposure:e,errors};
}

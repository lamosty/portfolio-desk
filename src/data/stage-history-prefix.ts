import { constants, openSync, fstatSync, closeSync, readSync, mkdirSync, realpathSync, writeSync, linkSync, unlinkSync } from "node:fs";
import { resolve, dirname, join, isAbsolute, sep } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { ContractDetails, Contract } from "@stoqey/ib";
import type { Bar } from "./bars";
import { openIbkrBars, type BoundedBarsOptions } from "./ibkr-bars";
import { isUSPrimaryListing } from "./account-readings";
import { sessionClock } from "./volume";
import { config } from "../config";

export const PREFIX_FROM="2021-07-20", PREFIX_THROUGH="2025-08-19", PREFIX_DEADLINE_MS=480_000;
const BASIS="split-adjusted price; dividends unadjusted", MAX_BYTES=8*1024*1024;
export type PrefixItem={symbol:"RSP"|"TLT";expectedFirstDate:string;retainedBytes:string;
  identity:{source:"ibkr_contract_details";observedAt:string;details:ContractDetails;
    adjustment:{basis:string;confirmed:true;source:string;checkedAt:string}}};
export type PrefixManifest={version:1;items:PrefixItem[];
  calendar:{source:"observed_spy_regular_sessions";symbol:"SPY";observedAt:string;sessions:string[]}};
type Adapter={daily:(symbol:string,from:string,to:string,contract?:Contract)=>Promise<Bar[]>;close:()=>void;readonly requests?:number};
type Dependencies={now?:()=>number;wallNow?:()=>number;startedAt?:number;open?:(options:BoundedBarsOptions)=>Promise<Adapter>};
type Window={symbol:string;from:string;to:string;ordinal:number};
const sha=(bytes:string)=>createHash("sha256").update(bytes).digest("hex");
const date=(s:unknown):s is string=>typeof s==="string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0,10)===s;
const add=(s:string,n:number)=>new Date(Date.parse(s)+n*864e5).toISOString().slice(0,10);
export function prefixWindows(symbol:string):Window[]{
  const windows:Window[]=[];
  for(let from=PREFIX_FROM;from<=PREFIX_THROUGH;){const to=[add(from,365),PREFIX_THROUGH].sort()[0]!;windows.push({symbol,from,to,ordinal:windows.length+1});from=add(to,1);}
  return windows;
}

/** Explicit local input only; FIFO/symlink/oversize inputs cannot block or expand acquisition. */
export function readPrefixInput(file:string,maxBytes=MAX_BYTES){
  const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const s=fstatSync(fd);if(!s.isFile() || s.nlink!==1 || s.size>maxBytes)throw new Error("Stage input unavailable.");
    const b=Buffer.alloc(s.size+1);let n=0,k=0;while(n<b.length && (k=readSync(fd,b,n,b.length-n,null))>0)n+=k;
    if(n>s.size)throw new Error("Stage input changed while reading.");return b.subarray(0,n).toString("utf8");
  }finally{closeSync(fd);}
}
function validBar(b:Bar){
  return date(b.date) && [b.open,b.high,b.low,b.close].every(x=>typeof x==="number" && Number.isFinite(x) && x>0)
    && b.high!>=Math.max(b.open!,b.close,b.low!) && b.low!<=Math.min(b.open!,b.close)
    && (b.volume===undefined || Number.isFinite(b.volume)&&b.volume>=0);
}
function identityReason(item:PrefixItem,wall:number){
  const e=item.identity,c=e?.details?.contract,a=e?.adjustment,t=Date.parse(e?.observedAt ?? ""),checked=Date.parse(a?.checkedAt ?? "");
  if(!c || e.source!=="ibkr_contract_details" || !Number.isFinite(t) || t>wall || c.symbol!==item.symbol || c.secType!=="STK" || c.currency!=="USD"
    || !Number.isSafeInteger(c.conId) || c.conId!<=0 || !isUSPrimaryListing(c.primaryExch) || e.details.stockType!=="ETF")return "verified_instrument_identity_unavailable";
  if(!a || a.basis!==BASIS || a.confirmed!==true || !a.source || !Number.isFinite(checked) || checked>wall)return "confirmed_split_only_basis_unavailable";
}
function completeSettled(b:Bar,wall:number){
  const fetched=Date.parse(b.provenance?.fetchedAt ?? "");
  if(b.complete!==true || (b as Bar & {partial?:boolean}).partial || b.volumeComplete===false&&b.volume!==undefined || !Number.isFinite(fetched) || fetched>wall)return false;
  const clock=sessionClock(new Date(fetched).toISOString());
  return b.date<clock.date || b.date===clock.date&&clock.minute>=17*60;
}
function retained(item:PrefixItem){
  if(typeof item.retainedBytes!=="string" || Buffer.byteLength(item.retainedBytes)>MAX_BYTES)throw new Error("Retained snapshot unavailable.");
  const raw=JSON.parse(item.retainedBytes),rows=raw?.series?.TRADES as Bar[];
  if(!Array.isArray(rows) || !rows.length || rows.length>10000 || !date(item.expectedFirstDate) || rows[0]?.date!==item.expectedFirstDate
    || rows.some((b,i)=>!validBar(b) || i>0&&b.date<=rows[i-1]!.date || b.provenance?.currency!=="USD" || b.provenance?.session!=="regular"
      || b.provenance?.adjustment!==BASIS || !b.provenance?.source || b.provenance.source==="unknown" || b.provenance.calendar==="venue_unverified")
    || item.expectedFirstDate<=PREFIX_FROM || item.expectedFirstDate>PREFIX_THROUGH)throw new Error("Retained snapshot identity or basis unavailable.");
  if((raw.symbol ?? raw.meta?.symbol)!==item.symbol || raw.meta?.currency!==undefined&&raw.meta.currency!=="USD")throw new Error("Retained snapshot scope unavailable.");
  if(raw.meta?.contract?.conId!==undefined && raw.meta.contract.conId!==item.identity.details.contract.conId)throw new Error("Retained contract identity conflicts.");
  return {raw,rows,hash:sha(item.retainedBytes)};
}

/** Stage-only broker path. Cancellation owns all continuations; never imports a fallback/collector. */
export async function stageHistoryPrefix(manifest:PrefixManifest,stageRoot:string,signal?:AbortSignal,deps:Dependencies={}){
  const now=deps.now ?? (()=>performance.now()),wallNow=deps.wallNow ?? (()=>Date.now());
  const entered=now(),started=deps.startedAt ?? entered,deadline=started+PREFIX_DEADLINE_MS,controller=new AbortController();
  if(!Number.isFinite(started) || !Number.isFinite(deadline) || started>entered)throw new Error("Stage clock unavailable.");
  let stopped=false,generation=0,terminal:string|undefined,adapter:Adapter|undefined,calls=0;
  let adapterClosed=false;
  const close=()=>{if(adapter && !adapterClosed){adapterClosed=true;adapter.close();}};
  const artifacts:string[]=[],results:{symbol:string;status:string;reason?:string;proposal?:string;overlapSessions?:number;missingSessions?:string[]}[]=[];
  const stop=(reason:string)=>{if(stopped)return;stopped=true;generation++;terminal=reason;controller.abort();close();};
  const abort=()=>stop("Stage workflow cancelled.");
  const timer=setTimeout(()=>stop("Stage workflow deadline reached."),Math.max(0,deadline-now()));
  signal?.addEventListener("abort",abort,{once:true});if(signal?.aborted)abort();
  const owned=generation;
  const guard=()=>{if(now()>=deadline)stop("Stage workflow deadline reached.");if(stopped || generation!==owned)throw new Error(terminal ?? "Stage workflow stopped.");};
  const destination=()=>{
    const parent=dirname(stageRoot);
    if(!isAbsolute(stageRoot) || realpathSync(parent)!==resolve(parent))throw new Error("Stage directory unavailable.");
    const cfg=config();
    for(const path of [join(cfg.dataDir,"market-history"),join(cfg.omlDir,"data","market-history")]){
      let canonical=resolve(path);try{canonical=realpathSync(path);}catch{}
      const target=resolve(stageRoot);if(target===canonical || target.startsWith(canonical+sep))throw new Error("Canonical history cannot be a stage destination.");
    }
  };
  const publish=(name:string,value:unknown)=>{
    guard();const bytes=JSON.stringify(value);if(Buffer.byteLength(bytes)>MAX_BYTES)throw new Error("Stage artifact exceeded its bound.");guard();
    destination();
    guard();try{mkdirSync(stageRoot,{mode:0o700});}catch(e){if((e as NodeJS.ErrnoException).code!=="EEXIST")throw e;}
    const dir=openSync(stageRoot,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
    // Linux directory-fd anchoring keeps writes/cleanup in the owned inode if its path moves.
    const anchor=`/proc/self/fd/${dir}`,temp=join(anchor,`.${name}.${randomUUID()}.tmp`),final=join(stageRoot,name);let fd:number|undefined;
    let created:{dev:bigint;ino:bigint}|undefined,published=false;
    const same=(path:string,links:bigint)=>{
      if(!created)return false;
      let current:number|undefined;
      try{
        current=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
        const s=fstatSync(current,{bigint:true});return s.isFile() && s.nlink===links && s.dev===created.dev && s.ino===created.ino;
      }catch{return false;}finally{if(current!==undefined)closeSync(current);}
    };
    const requireTemp=()=>{if(!same(temp,1n))throw new Error("Stage temporary ownership changed.");};
    try{
      const directory=fstatSync(dir);if((directory.mode&0o777)!==0o700)throw new Error("Stage directory must be private.");
      guard();fd=openSync(temp,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
      const s=fstatSync(fd,{bigint:true});if(!s.isFile() || s.nlink!==1n)throw new Error("Stage temporary ownership unavailable.");
      created={dev:s.dev,ino:s.ino};
      guard();const content=Buffer.from(bytes);let n=0;
      while(n<content.length){guard();requireTemp();n+=writeSync(fd,content,n,content.length-n);}
      guard();
      const current=openSync(stageRoot,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
      try{const s=fstatSync(current);if(s.dev!==directory.dev || s.ino!==directory.ino)throw new Error("Stage directory ownership changed.");}finally{closeSync(current);}
      guard();requireTemp();linkSync(temp,join(anchor,name));published=true;
      if(!same(temp,2n) || !same(join(anchor,name),2n))throw new Error("Stage publication ownership changed.");
      artifacts.push(final);
    }finally{
      try{
        // Two links are permitted only for our successful exclusive final publication.
        if(same(temp,1n) || published&&same(temp,2n)&&same(join(anchor,name),2n))unlinkSync(temp);
      }finally{try{if(fd!==undefined)closeSync(fd);}finally{closeSync(dir);}}
    }
    return final;
  };
  const allWindows=[...prefixWindows("RSP"),...prefixWindows("TLT")],completed=new Set<string>();
  try{
    guard();
    destination();guard();
    if(manifest?.version!==1 || !Array.isArray(manifest.items) || manifest.items.length!==2
      || [...manifest.items.map(x=>x.symbol)].sort().join(",")!=="RSP,TLT")throw new Error("Phase A requires exactly RSP and TLT.");
    const calendar=manifest.calendar,ct=Date.parse(calendar?.observedAt ?? "");
    if(calendar?.source!=="observed_spy_regular_sessions" || calendar.symbol!=="SPY" || !Number.isFinite(ct) || ct>wallNow() || !Array.isArray(calendar.sessions)
      || calendar.sessions.length>6000 || !calendar.sessions.includes(PREFIX_FROM) || !calendar.sessions.includes(PREFIX_THROUGH)
      || calendar.sessions.some((d,i)=>!date(d) || i>0&&d<=calendar.sessions[i-1]!))throw new Error("Observed benchmark calendar unavailable.");
    const expected=calendar.sessions.filter(d=>d>=PREFIX_FROM&&d<=PREFIX_THROUGH);
    const eligible:{item:PrefixItem;snapshot:ReturnType<typeof retained>}[]=[];
    for(const item of manifest.items){
      guard();const reason=identityReason(item,wallNow());
      if(reason){results.push({symbol:item.symbol,status:"quarantined",reason});continue;}
      try{eligible.push({item,snapshot:retained(item)});}catch{results.push({symbol:item.symbol,status:"quarantined",reason:"retained_snapshot_unavailable_or_conflicting"});}
    }
    if(eligible.length){guard();adapter=await (deps.open ?? openIbkrBars)({signal:controller.signal,deadline,now,timeoutCapMs:30_000,maxRequests:10});guard();}
    for(const {item,snapshot}of eligible){
      const received:Bar[]=[];
      for(const window of prefixWindows(item.symbol)){
        guard();if(calls>=10)throw new Error("Stage request cap reached.");calls++;
        const rows=await adapter!.daily(item.symbol,window.from,window.to,item.identity.details.contract);guard();
        if(!Array.isArray(rows) || rows.length>366 || rows.some(b=>!date(b.date) || b.date<window.from || b.date>window.to))throw new Error("Stage response exceeded its bounded window.");
        publish(`${item.symbol.toLowerCase()}-raw-${window.ordinal}.json`,{window,coverageFrom:PREFIX_FROM,source:"ibkr-tws-historical-bars",fetchedAt:new Date(wallNow()).toISOString(),identity:item.identity,rows});
        completed.add(`${window.symbol}:${window.ordinal}`);received.push(...rows);
      }
      guard();const unique=new Map<string,Bar>(),expectedSet=new Set(expected),first=item.expectedFirstDate;
      const invalid=received.some(b=>{
        if(!validBar(b) || b.complete===false || (b as Bar & {partial?:boolean}).partial===true || b.volumeComplete===false&&b.volume!==undefined || !expectedSet.has(b.date)
          || b.provenance?.currency!==undefined&&b.provenance.currency!=="USD" || b.provenance?.adjustment!==undefined&&b.provenance.adjustment!==BASIS
          || b.provenance?.session!==undefined&&b.provenance.session!=="regular")return true;
        const prior=unique.get(b.date);
        if(prior && (["open","high","low","close","volume","complete"] as const).some(k=>!Object.is(prior[k],b[k])))return true;
        unique.set(b.date,b);return false;
      });
      const dates=new Set(unique.keys()),accepted=[...unique.values()];
      const missing=expected.filter(d=>!dates.has(d));
      const old=new Map(snapshot.rows.map(b=>[b.date,b])),overlap=accepted.filter(b=>old.has(b.date));
      const completeOverlap=overlap.filter(b=>completeSettled(old.get(b.date)!,wallNow()));
      const agrees=(old:Bar,b:Bar)=>{
        const value=b.close*10000,low=old.close*9995,high=old.close*10005;
        return [value,low,high].every(Number.isFinite) && value>=low && value<=high;
      };
      const reason=invalid?"invalid_or_duplicate_response":missing.length?"missing_observed_sessions":completeOverlap.length<20 || !completeOverlap.some(b=>b.date===first)?"insufficient_complete_seam_overlap":
        overlap.some(b=>!agrees(old.get(b.date)!,b))?"overlap_close_conflict":undefined;
      if(reason){
        publish(`${item.symbol.toLowerCase()}-quarantine.json`,{symbol:item.symbol,reason,coverageFrom:PREFIX_FROM,retainedHash:snapshot.hash,missingSessions:missing,overlapSessions:completeOverlap.length});
        results.push({symbol:item.symbol,status:"quarantined",reason,missingSessions:missing});continue;
      }
      const fetchedAt=new Date(wallNow()).toISOString();
      const prefix=accepted.filter(b=>b.date<first).sort((a,b)=>a.date.localeCompare(b.date)).map(b=>({...b,complete:true,volumeComplete:b.volume!==undefined,
        provenance:{source:"ibkr-tws-historical-bars",fetchedAt,adjustment:BASIS,session:"regular",currency:"USD",volumeBasis:"IBKR filtered trades"}}));
      const proposed={...snapshot.raw,meta:{...snapshot.raw.meta,coverageFrom:PREFIX_FROM,stagePrefix:{retainedHash:snapshot.hash,identity:item.identity,calendar:manifest.calendar.source,overlapSessions:completeOverlap.length}},
        series:{...snapshot.raw.series,TRADES:[...prefix,...snapshot.rows]}};
      const proposal=publish(`${item.symbol.toLowerCase()}-proposal.json`,proposed);
      results.push({symbol:item.symbol,status:"staged",proposal,overlapSessions:completeOverlap.length});
    }
    guard();
  }catch{stop(terminal ?? "Stage workflow stopped; retained files unchanged.");}
  finally{clearTimeout(timer);signal?.removeEventListener("abort",abort);close();}
  return {status:stopped?"stopped":results.some(r=>r.status!=="staged")?"quarantined":"staged",reason:terminal ?? null,
    attemptedHistoricalRequests:adapter?.requests ?? calls,paidRequests:0,paidCredits:0,coverageFrom:PREFIX_FROM,through:PREFIX_THROUGH,
    elapsedMs:Math.max(0,now()-started),artifacts,results,pendingWindows:allWindows.filter(w=>!completed.has(`${w.symbol}:${w.ordinal}`)),
    deadlineBasis:"Owned monotonic request/workflow cancellation; blocking local I/O is not preemptible. No promotion."};
}

import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectSource } from "../src/black-swan/collect";
import { defaults } from "../src/black-swan/config";
import { sourceFailureReason } from "../src/black-swan/failure";
import { health } from "../src/black-swan/health";
import { DAY, HOUR, emptyState, type Exposure } from "../src/black-swan/model";
import { FredError } from "../src/data/fred";
import { loadState, poll, recheck, type Hit, type IO } from "../src/black-swan/watch";
import { saveLevelJson } from "../src/level-watch";

const now=Date.parse("2026-10-29T15:00:00Z"),c=()=>structuredClone(defaults);
const e:Exposure={freePct:12,tight:false,source:"saved",asOf:new Date(now).toISOString()};
const abort=()=>new AbortController().signal;
const data=(date="2026-10-27",vix=40)=>({VIXCLS:[{date,value:vix}],VXVCLS:[{date,value:25}],BAMLH0A0HYM2:Array.from({length:21},(_,i)=>({date:new Date(Date.parse(date)-(20-i)*DAY).toISOString().slice(0,10),value:3+i*0.1}))});
const calm=(date="2026-10-27")=>{const saved=data(date,20);saved.BAMLH0A0HYM2.forEach(r=>r.value=3);return saved;};
const unknown="Unknown: FRED refresh failed (FRED HTTP 503). VIX, VIX3M and the junk-bond spread are unknown, not calm.";
const noIO:IO={start:async()=>{throw Error("unexpected start");},lead:async()=>{throw Error("unexpected lead");},deliver:async()=>{throw Error("unexpected phone");}};

// Isolated provider processes use synthetic credentials and mock the keyed API and missing-key paths without touching the live cache, HTTP gate, or process-global fetch.
function provider(script:string,key="synthetic-test-key"){
  const dir=mkdtempSync(join(tmpdir(),"black-swan-fred-provider-"));
  try{
    const r=Bun.spawnSync({cmd:["bun","-e",`
      import {fredSeries} from './src/data/fred';
      import {fetchFred} from './src/black-swan/sources';
      import {defaults} from './src/black-swan/config';
      import {sourceFailureReason} from './src/black-swan/failure';
      import {mkdirSync,writeFileSync,readFileSync} from 'node:fs';
      import {join} from 'node:path';
      const dir=process.env.DESK_DATA_DIR;
      const source=defaults.sources.find(s=>s.id==='fred');
      const response=(u)=>new URL(u).pathname.endsWith('/observations')?{observations:[{date:'2026-10-27',value:'20'}]}:{seriess:[{title:'Synthetic'}]};
      const run=async(signal=new AbortController().signal)=>{try{await fetchFred(source,'2026-08-20',signal);return 'ok';}catch(error){return sourceFailureReason(error,signal);}};
      ${script}`],cwd:join(import.meta.dir,".."),env:{...process.env,DESK_DATA_DIR:dir,OML_DIR:join(dir,"absent"),DESK_ENV_FILE:join(dir,"absent.env"),DESK_HTTP_STATE_DIR:join(dir,"http"),DESK_HTTP_PACE_MS:"0",FRED_API_KEY:key}});
    expect(r.exitCode).toBe(0);
    return JSON.parse(r.stdout.toString().trim().split("\n").at(-1)!);
  }finally{rmSync(dir,{recursive:true,force:true});}
}

test("FRED API HTTP failures retain only the numeric status",()=>{
  expect(provider(`globalThis.fetch=async()=>new Response('private provider text',{status:503});console.log(JSON.stringify(await run()));`)).toBe("FRED HTTP 503");
});

test("FRED transport, invalid JSON and invalid observations have safe distinct diagnoses",()=>{
  expect(provider(`globalThis.fetch=async()=>{throw Error('https://private.example?api_key=0123456789abcdef0123456789abcdef');};console.log(JSON.stringify(await run()));`)).toBe("FRED request failed");
  expect(provider(`globalThis.fetch=async()=>new Response('private provider text');console.log(JSON.stringify(await run()));`)).toBe("FRED invalid response");
  for(const body of ["null","{}","{observations:[{date:'2026-10-27',value:'private provider text'}]}"]){
    expect(provider(`globalThis.fetch=async(u)=>Response.json(new URL(u).pathname.endsWith('/observations')?${body}:response(u));console.log(JSON.stringify(await run()));`)).toBe("FRED invalid response");
  }
  expect(provider(`globalThis.fetch=async()=>new Response('private provider text');console.log(JSON.stringify(await run()));`,"")).toBe("FRED API key missing");
});

test("watch deadline cancels FRED requests, including queued siblings",()=>{
  const result=provider(`let calls=0;globalThis.fetch=async(u,init)=>{calls++;return await new Promise((resolve,reject)=>{const stop=()=>reject(Error('private cancellation'));init.signal.addEventListener('abort',stop,{once:true});if(init.signal.aborted)stop();});};
    const signal=AbortSignal.timeout(30),t=Date.now();const reason=await run(signal);await Bun.sleep(40);console.log(JSON.stringify({reason,calls,bounded:Date.now()-t<1000}));`);
  expect(result).toEqual({reason:"FRED request timed out",calls:1,bounded:true});
});

test("old files stay untouched and unserved with and without a key, including funding",()=>{
  const script=`
    import {fetchFunding} from './src/black-swan/funding';
    const old=join(dir,'cache','fred');mkdirSync(old,{recursive:true});
    const file=join(old,'VIXCLS.json');writeFileSync(file,'untouched');
    let calls=0;globalThis.fetch=async u=>{calls++;const target=new URL(u);
      if(target.hostname!=='api.stlouisfed.org'||!target.searchParams.has('api_key'))throw Error('wrong route');
      return Response.json(response(u));};
    const result=await run();
    if(result!=='ok')try{await fetchFunding(defaults.sources.find(s=>s.id==='funding'),'2026-10-01','2026-10-29',new AbortController().signal);}catch(e){if(sourceFailureReason(e)!=='FRED API key missing')throw e;}
    console.log(JSON.stringify({result,calls,old:readFileSync(file,'utf8'),files:(await import('node:fs')).readdirSync(old)}));`;
  expect(provider(script)).toEqual({result:"ok",calls:3,old:"untouched",files:["VIXCLS.json"]});
  expect(provider(script,"")).toEqual({result:"FRED API key missing",calls:0,old:"untouched",files:["VIXCLS.json"]});
});

test("incomplete, stale, future and invalid fresh responses never fall back to the last poll",async()=>{
  const config=c(),source=config.sources.find(s=>s.id==="fred")!,state=emptyState();
  state.sources.fred={checkedAt:now-HOUR,fetchedAt:now-HOUR,status:"ok",data:data()};
  for(const rows of [{...data(),VIXCLS:[]},data("2026-10-19"),data("2026-11-02"),data("2026-10-27",NaN)]) {
    await expect(collectSource(source,config,e,state,now,abort(),{fred:async()=>rows})).rejects.toThrow(/FRED (invalid response|stale)/);
  }
  await expect(collectSource(source,config,e,state,now,abort(),{fred:async()=>{throw new FredError("HTTP",503);}})).rejects.toThrow("FRED HTTP 503");
  const fresh=await collectSource(source,config,e,state,now,abort(),{fred:async()=>calm()});
  expect(fresh.clear).toEqual(["fred:vix","fred:spread"]);expect(fresh.data).toBeUndefined();
  const stressed=await collectSource(source,config,e,state,now,abort(),{fred:async()=>data("2026-10-27",41.3925)});
  expect(stressed.signals.length).toBeGreaterThan(0);
  expect(JSON.stringify(stressed)).not.toContain("41.3925");
  config.stressSteps.vix=undefined as any;
  await expect(collectSource(source,config,e,state,now,abort(),{fred:async()=>data()})).rejects.toThrow("FRED evaluation failed after fetch");
});

test("unavailable FRED preserves blind time and open episodes and reports through health after one US hour",async()=>{
  const root=mkdtempSync(join(tmpdir(),"black-swan-fred-health-")),config=c();config.sources=config.sources.filter(s=>s.id==="fred");
  const state=emptyState(),since=now-600000;state.sources.fred={status:"unavailable",checkedAt:since,fetchedAt:now-HOUR,failingSince:since,data:calm()};
  for(const key of ["fred:vix","fred:spread"])state.stories[key]={firstAt:now-HOUR,wakeAt:now-HOUR,duration:0,sources:["fred"],services:[],thresholds:[]};
  saveLevelJson(root,"state.json",state);
  let reports=0;const io:IO={...noIO,lead:async text=>{reports++;expect(text).toContain("source fred: unavailable for more than one hour");return "accepted";}};
  try{
    for(const minutes of [0,10,20,30,40,49,50,60]){
      const at=now+minutes*60000;
      const r=await poll(root,config,at,abort(),io,{exposure:async()=>({...e}),collect:(s,c,e,state,at,signal)=>collectSource(s,c,e,state,at,signal,{fred:async()=>{throw new FredError("HTTP",503);}})});
      expect(r.sources.fred!.status).toBe("unavailable");expect(loadState(root).sources.fred!.data).toBeUndefined();expect(r.sources.fred!.failingSince).toBe(since);
      const saved=loadState(root);for(const key of ["fred:vix","fred:spread"])expect(saved.stories[key]!.recovered).not.toBe(true);
      const snapshot=JSON.parse(readFileSync(join(root,"status.json"),"utf8"));expect(snapshot.sources.fred.detail).toBe(unknown);
      const result=await health(root,at,io,abort());expect(result.problems).toHaveLength(minutes<50?0:1);expect(reports).toBe(minutes<50?0:1);
    }
  }finally{rmSync(root,{recursive:true,force:true});}
});

test.each(["recent","old"] as const)("judge reads the exact unknown FRED detail despite a %s file",async status=>{
  const root=mkdtempSync(join(tmpdir(),"black-swan-fred-judge-")),config=c();config.sources=config.sources.filter(s=>["fred","qqq"].includes(s.id));
  // Dynamic failure status must travel even without a configured static gap.
  delete config.sources.find(s=>s.id==="fred")!.partial;
  const state=emptyState();state.sources.fred={status:"ok",checkedAt:now-HOUR,fetchedAt:now-HOUR,data:calm(status==="recent"?"2026-10-27":"2026-10-19")};saveLevelJson(root,"state.json",state);
  let starts=0;let judgeHit:Hit|undefined;
  const io:IO={...noIO,start:async(hit,path)=>{starts++;judgeHit=JSON.parse(readFileSync(path,"utf8"));expect(judgeHit).toEqual(hit);return "https://board.example.test/check";}};
  try{
    const r=await poll(root,config,now,abort(),io,{exposure:async()=>({...e}),collect:(s,c,e,state,at,signal)=>s.kind==="fred"?collectSource(s,c,e,state,at,signal,{fred:async()=>{throw new FredError("HTTP",503);}}):Promise.resolve({status:"ok",signals:[{key:"qqq:stress",source:"qqq",title:"Nasdaq stress",detail:"Synthetic live stress",time:new Date(at).toISOString(),link:"https://example.test",services:[],thresholds:[]}]})});
    expect(starts).toBe(1);expect(r.sources.fred!.status).toBe("unavailable");expect(loadState(root).hits[r.hit!.id]!.status).toBe("started");expect(judgeHit).toEqual(r.hit);
    const gap=judgeHit!.coverageGaps!.find(g=>g.source==="fred")!;expect(gap.status).toBe("unavailable");expect(gap.reason).toBe(r.sources.fred!.detail!);
    expect(gap.reason).toContain("VIX, VIX3M and the junk-bond spread are unknown, not calm.");expect(gap.reason).not.toContain("Last good data:");
    expect(gap.reason).toBe(unknown);
    const snapshot=JSON.parse(readFileSync(join(root,"status.json"),"utf8"));expect(snapshot.sources.fred.detail).toBe(gap.reason);
    expect(readFileSync(join(import.meta.dir,"../jobs/black-swan.md"),"utf8")).toContain("A partial or unavailable source's readings are unknown, never calm");
  }finally{rmSync(root,{recursive:true,force:true});}
});

test("a queued hit snapshots current unknown coverage before the judge starts",async()=>{
  const root=mkdtempSync(join(tmpdir(),"black-swan-fred-queue-")),config=c();config.sources=config.sources.filter(s=>["fred","qqq"].includes(s.id));let starts=0;
  let input:Hit|undefined;
  const io:IO={...noIO,start:async(_hit,path)=>{starts++;input=JSON.parse(readFileSync(path,"utf8"));return "https://board.example.test/check";}};
  try{
    const first=await poll(root,config,now,abort(),noIO,{dry:true,exposure:async()=>({...e}),collect:(s,c,e,state,at,signal)=>s.kind==="fred"?collectSource(s,c,e,state,at,signal,{fred:async()=>calm()}):Promise.resolve({status:"ok",signals:[{key:"qqq:stress",source:"qqq",title:"Nasdaq stress",detail:"Synthetic live stress",time:new Date(at).toISOString(),link:"https://example.test",services:[],thresholds:[]}]})});
    expect(first.hit!.coverageGaps!.find(g=>g.source==="fred")!.reason).not.toContain("Unknown:");
    await poll(root,config,now+HOUR,abort(),io,{exposure:async()=>({...e}),collect:(s,c,e,state,at,signal)=>s.kind==="fred"?collectSource(s,c,e,state,at,signal,{fred:async()=>{throw new FredError("HTTP",503);}}):Promise.resolve({status:"ok",signals:[]})});
    expect(starts).toBe(1);expect(loadState(root).hits[first.hit!.id]!.status).toBe("started");
    expect(input!.coverageGaps!.find(g=>g.source==="fred")).toEqual({source:"fred",status:"unavailable",reason:unknown});
  }finally{rmSync(root,{recursive:true,force:true});}
});

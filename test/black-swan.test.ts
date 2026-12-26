import { setDefaultTimeout, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaults, readConfig, type WatchConfig } from "../src/black-swan/config";
import { DAY, HOUR, emptyState, headline, newStories, type Exposure, type Signal } from "../src/black-swan/model";
import { cisaSignals, feedEntries, haltSignals, statusSignals, stressSignals, withdrawalExclusions } from "../src/black-swan/sources";
import { deliver, loadState, poll, prepare, recheck, type Hit, type IO } from "../src/black-swan/watch";
import { saveLevelJson } from "../src/level-watch";
import { fundingReading, fundingSignals } from "../src/black-swan/funding";
import { pegSignals, type PegQuote } from "../src/black-swan/stablecoins";
import { collectSource } from "../src/black-swan/collect";
import { episodeSignals } from "../src/black-swan/aliases";
import { observationReport, observe } from "../src/black-swan/observation";
import { gdeltSignals, gdeltUrl, GDELT_ATTRIBUTION } from "../src/black-swan/gdelt";
import { publicText } from "../src/black-swan/sources";
import { withPoliteHttp } from "../src/data/polite-http";
import { replayRates } from "../src/black-swan/replay";
import { health } from "../src/black-swan/health";

// Disk, pacing and child-process fixtures need room under the low-priority runner.
setDefaultTimeout(60000);


const now=Date.parse("2026-10-22T12:00:00Z"), exposure:Exposure={freePct:12,tight:false,source:"saved",asOf:new Date(now).toISOString()};
const cfg=():WatchConfig=>structuredClone(defaults);
const signal=(patch:Partial<Signal>={}):Signal=>({key:"cloudflare:incident-1",source:"cloudflare",title:"Core outage",time:new Date(now-3*HOUR).toISOString(),link:"https://example.com/incident",detail:"DNS service outage",services:["DNS"],thresholds:["major"],openedAt:new Date(now-3*HOUR).toISOString(),...patch});
const rss=(title:string,description:string,date=new Date(now-HOUR).toUTCString())=>`<rss><channel><item><guid>id-1</guid><title>${title}</title><description><![CDATA[${description}]]></description><link>https://example.com/event</link><pubDate>${date}</pubDate></item></channel></rss>`;
const temp=()=>{const root=mkdtempSync(join(tmpdir(),"black-swan-"));prepare(root);return root;};
const statusBody=(restored:boolean)=>JSON.stringify({incidents:[{id:"incident-1",name:"DNS outage",status:restored?"resolved":"investigating",resolved_at:restored?new Date(now).toISOString():null}]});
const noIO:IO={start:async()=>{throw new Error("unexpected start");},lead:async()=>{throw new Error("unexpected send");},deliver:async()=>{throw new Error("unexpected deliver");},mode:()=>"normal",recheck:(...args)=>recheck(...args,async()=>statusBody(false))};

describe("black-swan signals",()=>{
  test("same-sentence rule, whole words, market-wide circuit breaker",()=>{
    expect(headline("x","","Bank earnings increased. A factory outage.","x",new Date(now).toISOString(),cfg())).toHaveLength(0);
    expect(headline("x","A payment exchange halted","","x",new Date(now).toISOString(),cfg()).length).toBeGreaterThan(0);
    expect(headline("x","Bankruptcy is a hackathon theme","","x",new Date(now).toISOString(),cfg())).toHaveLength(0);
    expect(headline("x","Market-wide circuit breaker activated","","x",new Date(now).toISOString(),cfg())[0]!.thresholds).toContain("market-wide-halt");
  });
  test("RSS CDATA, malformed and DTD refusal",()=>{
    expect(feedEntries(rss("Advisory","Joint active exploitation against banks"),"https://example.com")[0]!.summary).toContain("active exploitation");
    expect(()=>feedEntries("<html></html>","x")).toThrow();
    expect(()=>feedEntries('<!DOCTYPE rss SYSTEM "file:///etc/passwd"><rss/>',"x")).toThrow();
  });
  test("CISA directives and joint exploitation require matching scope",()=>{
    const s=cfg().sources.find(s=>s.id==="cisa-news")!;
    expect(cisaSignals(rss("New Emergency Directive",""),s,cfg(),now)).toHaveLength(1);
    expect(cisaSignals(rss("Joint advisory","Actively exploited vulnerabilities in cloud systems"),s,cfg(),now)).toHaveLength(1);
    expect(cisaSignals(rss("Advisory","Actively exploited vulnerability in a bank"),s,cfg(),now)).toHaveLength(0);
    expect(cisaSignals(rss("Joint advisory","Routine patch for cloud"),s,cfg(),now)).toHaveLength(0);
  });
  test("strict/broad severity, two-hour gate, resolved exclusion and immediate halt",()=>{
    const c=cfg(),s=c.sources.find(s=>s.id==="cloudflare")!,body=(impact:string,resolved_at:string|null=null)=>JSON.stringify({incidents:[{id:"one",name:"DNS outage",impact,created_at:new Date(now-3*HOUR).toISOString(),resolved_at,components:[{name:"DNS"}],incident_updates:[{created_at:new Date(now-3*HOUR).toISOString(),body:"Outage"}]}]});
    expect(statusSignals(body("major"),s,c,now)).toHaveLength(1);
    expect(statusSignals(body("minor"),s,c,now)).toHaveLength(0);
    c.severity="broad";expect(statusSignals(body("minor"),s,c,now)).toHaveLength(1);
    expect(statusSignals(body("major",new Date(now-HOUR).toISOString()),s,c,now)).toHaveLength(0);
    expect(statusSignals(body("major"),s,c,now-2*HOUR)).toHaveLength(0);
    const n=c.sources.find(s=>s.id==="nasdaq")!;
    expect(statusSignals(rss("Market-wide trading halt","All trading halted",new Date(now-60000).toUTCString()),n,c,now)).toHaveLength(1);
  });
  test("FRED matches same-date term structure and exactly 20 sessions",()=>{
    const c=cfg(),observations=Array.from({length:21},(_,i)=>({date:new Date(now-(21-i)*DAY).toISOString().slice(0,10),value:3+i*0.04}));
    const data={VIXCLS:[{date:"2026-10-21",value:27}],VXVCLS:[{date:"2026-10-20",value:26}],BAMLH0A0HYM2:observations};
    expect(stressSignals(data,c,exposure,now).map(s=>s.key)).toEqual(["fred:spread"]);
    expect(stressSignals(data,c,{...exposure,tight:true},now).map(s=>s.key)).toEqual(["fred:vix","fred:spread"]);
  });
  test("Google high maps to major; medium alone is insufficient",()=>{
    const c=cfg(),s=c.sources.find(s=>s.id==="google")!,body=(severity:string)=>JSON.stringify([{id:"google-1",begin:new Date(now-3*HOUR).toISOString(),created:new Date(now-3*HOUR).toISOString(),external_desc:"Compute outage",severity,affected_products:[{title:"Compute"}],updates:[{created:new Date(now-3*HOUR).toISOString(),text:"Compute unavailable"}]}]);
    expect(statusSignals(body("high"),s,c,now)).toHaveLength(1);expect(statusSignals(body("medium"),s,c,now)).toHaveLength(0);
  });
  test("Nasdaq halt codes exclude tests, resumed events and single stocks",()=>{
    const c=cfg(),s=c.sources.find(s=>s.kind==="halts")!,at=Date.parse("2026-10-22T14:00:00Z");
    const feed=(code:string,name="Index",resumed="")=>rss("QQQ","").replace("</item>",`<ndaq:ReasonCode>${code}</ndaq:ReasonCode><ndaq:IssueName>${name}</ndaq:IssueName><ndaq:HaltDate>10/22/2026</ndaq:HaltDate><ndaq:HaltTime>09:45:00</ndaq:HaltTime><ndaq:ResumptionTradeTime>${resumed}</ndaq:ResumptionTradeTime></item>`);
    expect(haltSignals(feed("MWC1"),s,c,at)).toHaveLength(1);expect(haltSignals(feed("LUDP"),s,c,at)).toHaveLength(0);expect(haltSignals(feed("MWC1","Test symbol"),s,c,at)).toHaveLength(0);expect(haltSignals(feed("MWC1","Index","09:55"),s,c,at)).toHaveLength(0);
  });
});
describe("black-swan story state",()=>{
  test("wakes once, then only for new source/service/threshold or six/24 hours",()=>{
    const state=emptyState();expect(newStories([signal()],state,now)).toHaveLength(1);
    expect(newStories([signal()],state,now+HOUR)).toHaveLength(0);
    expect(newStories([signal()],state,now+3*HOUR)[0]!.worse).toContain("Outage passed 6 hours");
    expect(newStories([signal()],state,now+21*HOUR)[0]!.worse).toContain("Outage passed 24 hours");
    expect(newStories([signal()],state,now+2*DAY)).toHaveLength(0);
    expect(newStories([signal({source:"news",services:["DNS","identity"],thresholds:["critical"]})],state,now+2*DAY)[0]!.worse).toEqual(["New source: news","New service: identity","New threshold: critical"]);
  });
  test("multiple corroborating sources produce one story wake",()=>{
    const state=emptyState();newStories([signal(),signal({source:"news"})],state,now);
    expect(newStories([signal(),signal({source:"news"})],state,now+600000)).toHaveLength(0);
  });
});
describe("trusted dispatch",()=>{
  test("dry poll has zero starts/sends in its isolated state tree",async()=>{
    const root=temp(),c=cfg();c.sources=c.sources.slice(0,1);
    try{const r=await poll(root,c,now,new AbortController().signal,noIO,{dry:true,exposure:async()=>({...exposure}),collect:async()=>({signals:[signal()],status:"ok"})});expect(r.hit?.signals.length).toBe(1);expect(Object.values(loadState(root).hits).every(h=>h.status==="pending")).toBe(true);}finally{rmSync(root,{recursive:true});}
  });
  test("four starts/day, fifth queues and merges tomorrow; health reports failures",async()=>{
    const root=temp(),c=cfg();c.sources=c.sources.slice(0,1);let starts=0,sends=0;
    const io={...noIO,start:async()=>{starts++;return "https://board.example.test/hosts/test/claude/12345678-1234-1234-1234-123456789012";},lead:async()=>{sends++;return "accepted";}};
    try{
      for(let n=0;n<6;n++)await poll(root,c,now+n*600000,new AbortController().signal,io,{exposure:async()=>({...exposure}),collect:async()=>({signals:[signal({key:`story-${n}`,source:"test-source"})],status:"ok"})});
      expect(starts).toBe(4);expect(sends).toBe(1);
      const fail={exposure:async()=>({...exposure}),collect:async()=>{throw new Error("secret raw provider failure");}};
      await poll(root,c,now+HOUR,new AbortController().signal,io,fail);expect(sends).toBe(1);
      await poll(root,c,now+7*HOUR,new AbortController().signal,io,fail);expect(sends).toBe(1);
      await health(root,now+7*HOUR,io,new AbortController().signal);expect(sends).toBe(2);
      await poll(root,c,now+8*HOUR,new AbortController().signal,io,fail);expect(sends).toBe(2);
      await health(root,now+8*HOUR,io,new AbortController().signal);expect(sends).toBe(2);
      expect(readFileSync(join(root,"state.json"),"utf8")).not.toContain("secret");
      await poll(root,c,now+DAY,new AbortController().signal,io,{exposure:async()=>({...exposure}),collect:async()=>({signals:[],status:"ok"})});
      expect(starts).toBe(5);const queued=loadState(root);expect(Object.values(queued.hits).filter(h=>h.status==="capped")).toHaveLength(0);expect(Object.values(queued.hits).filter(h=>h.status==="merged")).toHaveLength(1);
    }finally{rmSync(root,{recursive:true});}
  });
  test("delivery requires eligible verdict, fresh hit, agent route and one send",async()=>{
    const root=temp(),c=cfg(),state=emptyState(),id=`${now}-${crypto.randomUUID()}`;let sends=0;const io={...noIO,deliver:async()=>{sends++;return "accepted";}};
    try{
      const h:Hit={version:1,id,at:new Date(now).toISOString(),signals:[signal()],exposure,thresholds:{...c.thresholds.normal,bitcoinDrop:10},severity:"strict"};
      saveLevelJson(join(root,"hits"),`${id}.json`,h);state.hits[id]={at:now,status:"started",conversation:"https://board.example.test/hosts/test/claude/12345678-1234-1234-1234-123456789012"};
      saveLevelJson(join(root,"verdicts"),`${id}.json`,{verdict:"plumbing",phone:true,message:"Confirmed withdrawal interruption. Review the funding plan.",noteId:null,episodes:["cloudflare:incident-1"],checkedAt:new Date(now).toISOString()});
      expect(await deliver(root,id,c,state,io,now+DAY,new AbortController().signal)).toBe("expired");
      expect(await deliver(root,"../outside",c,state,io,now,new AbortController().signal)).toBe("rejected");
      expect(await deliver(root,id,c,state,io,now,new AbortController().signal,true)).toBe("would-deliver");expect(sends).toBe(0);
      expect(await deliver(root,id,c,state,io,now,new AbortController().signal)).toBe("sent");
      expect(await deliver(root,id,c,state,io,now,new AbortController().signal)).toBe("sent");expect(sends).toBe(1);
    }finally{rmSync(root,{recursive:true});}
  });
  test("quiet/overnight delivery waits; restored episode is suppressed",async()=>{
    const root=temp(),c=cfg(),state=emptyState(),id=`${now}-${crypto.randomUUID()}`;
    const h:Hit={version:1,id,at:new Date(now).toISOString(),signals:[signal()],exposure,thresholds:{...c.thresholds.normal,bitcoinDrop:10},severity:"strict"};
    try{saveLevelJson(join(root,"hits"),`${id}.json`,h);state.hits[id]={at:now,status:"started",conversation:"https://board.example.test/agent"};saveLevelJson(join(root,"verdicts"),`${id}.json`,{verdict:"price shock",phone:true,message:"A material change.",noteId:null,episodes:["cloudflare:incident-1"],checkedAt:new Date(now).toISOString()});
      expect(await deliver(root,id,c,state,{...noIO,mode:()=>"quiet"},now,new AbortController().signal)).toBe("waiting-window");
      expect(await deliver(root,id,c,state,noIO,Date.parse("2026-10-22T23:30:00Z"),new AbortController().signal)).toBe("waiting-window");
      expect(await deliver(root,id,c,state,{...noIO,clock:()=>Date.parse("2026-10-22T23:30:00Z")},now,new AbortController().signal)).toBe("waiting-window");
      expect(await deliver(root,id,c,state,{...noIO,recheck:async()=>"restored"},now,new AbortController().signal)).toBe("restored");
    }finally{rmSync(root,{recursive:true});}
  });
  test("news verdict older than an hour refreshes judge once and counts cap",async()=>{
    const root=temp(),c=cfg(),state=emptyState(),id=`${now}-${crypto.randomUUID()}`;let starts=0;
    c.sources.find(s=>s.id==="gdelt")!.enabled=true;
    const h:Hit={version:1,id,at:new Date(now).toISOString(),signals:[signal({source:"gdelt"})],exposure,thresholds:{...c.thresholds.normal,bitcoinDrop:10},severity:"strict"};
    try{saveLevelJson(join(root,"hits"),`${id}.json`,h);state.hits[id]={at:now,status:"started",conversation:"https://board.example.test/agent"};saveLevelJson(join(root,"verdicts"),`${id}.json`,{verdict:"plumbing",phone:true,message:"A material change.",noteId:null,episodes:["cloudflare:incident-1"],checkedAt:new Date(now).toISOString()});const io={...noIO,start:async()=>{starts++;return "https://board.example.test/fresh";}};
      expect(await deliver(root,id,c,state,io,now+2*HOUR,new AbortController().signal)).toBe("refreshing-judge");
      expect(await deliver(root,id,c,state,io,now+2*HOUR,new AbortController().signal)).toBe("waiting-judge");expect(starts).toBe(1);
    }finally{rmSync(root,{recursive:true});}
  });
  test("uncertain delivery never retries after reboot",async()=>{
    const root=temp(),c=cfg(),state=emptyState(),id=`${now}-${crypto.randomUUID()}`;let sends=0;
    try{saveLevelJson(join(root,"hits"),`${id}.json`,{version:1,id,at:new Date(now).toISOString(),signals:[signal()]});state.hits[id]={at:now,status:"started",conversation:"https://board.example.test/agent"};saveLevelJson(join(root,"verdicts"),`${id}.json`,{verdict:"plumbing",phone:true,message:"Material change.",noteId:null,episodes:["cloudflare:incident-1"],checkedAt:new Date(now).toISOString()});const io={...noIO,deliver:async()=>{sends++;return "uncertain";}};
      expect(await deliver(root,id,c,state,io,now,new AbortController().signal)).toBe("uncertain");expect(await deliver(root,id,c,loadState(root),io,now,new AbortController().signal)).toBe("uncertain");expect(sends).toBe(1);
    }finally{rmSync(root,{recursive:true});}
  });
  test("negative verdict, crash-left sends and corrupt state fail closed",async()=>{
    const root=temp(),state=emptyState(),id=`${now}-${crypto.randomUUID()}`;
    try{state.hits[id]={at:now,status:"starting",delivery:"sending"};saveLevelJson(root,"state.json",state);expect(loadState(root).hits[id]).toMatchObject({status:"uncertain",delivery:"uncertain"});saveLevelJson(root,"state.json",{version:1});expect(()=>loadState(root)).toThrow();}finally{rmSync(root,{recursive:true});}
  });
  test("private defaults are validated and lead is the default",()=>{
    const root=temp();try{expect(readConfig(root).deliverTo).toBe("lead");saveLevelJson(root,"config.json",{...cfg(),deliverTo:"public"});expect(()=>readConfig(root)).toThrow();}finally{rmSync(root,{recursive:true});}
  });
});
describe("funding and recovery",()=>{
  test("funding calibration excludes quarter-end-only dispersion",()=>{
    const c=cfg(),data=(day:string,rate:number,low:number,high:number,admin:number)=>({observedAt:new Date(now).toISOString(),sofr:[{effectiveDate:day,percentRate:rate,percentPercentile1:low,percentPercentile99:high}],admin:[{date:day,value:admin}],repo:[]});
    expect(fundingSignals(data("2019-09-30",2.35,1.8,3,1.8),c,Date.parse("2019-10-01T12:00:00Z")).signals).toHaveLength(0);
    expect(fundingSignals(data("2019-09-17",5.25,2.25,9,2.1),c,Date.parse("2019-09-18T12:00:00Z")).signals[0]!.thresholds).toEqual(["SOFR-admin-gap","SOFR-dispersion"]);
    expect(fundingSignals(data("2020-03-16",0.26,0.1,1.9,0.1),c,Date.parse("2020-03-17T12:00:00Z")).signals[0]!.thresholds).toEqual(["SOFR-dispersion"]);
  });
  test("old saved readings have unknown currency cash and margin headroom",()=>{
    const old={fetchedAt:new Date(now).toISOString(),netLiquidation:1000,baseCurrency:"USD",fx:{USD:1},positions:[]} as any;
    expect(fundingReading(old)).toMatchObject({usdCashPct:null,usdCoverageRatio:null,marginHeadroomRatio:null});
    expect(fundingReading({...old,cashByCurrency:{USD:200},excessLiquidity:400,positions:[{currency:"USD",quantity:-1,option:{right:"P",strike:2,multiplier:100}}]})).toMatchObject({usdCashPct:20,usdPutObligationPct:20,usdCoverageRatio:1,marginHeadroomRatio:0.4});
  });
  test("stablecoin requires two actual USD books for 30 minutes, gaps reset persistence",()=>{
    const c=cfg(),quotes:PegQuote[]=c.stablecoins.assets.flatMap(asset=>(asset==="USDC"?["kraken","bitstamp"]:["kraken","coinbase"]).map(venue=>({asset,venue,bid:0.97,ask:0.98,at:now})));let prior:any;
    for(let n=0;n<3;n++){const r=pegSignals(quotes,c,prior,now+n*600000);expect(r.signals).toHaveLength(0);prior={observations:r.observations};}
    expect(pegSignals(quotes,c,prior,now+30*60000).signals).toHaveLength(2);
    expect(pegSignals(quotes,c,prior,now+60*60000).signals).toHaveLength(0);
    expect(pegSignals(quotes.map(q=>({...q,bid:0.999,ask:1.001})),c,prior,now+30*60000).clear).toHaveLength(2);
  });
  test("recovery starts a new episode; publisher syndication is not worsening",()=>{
    const state=emptyState(),s=signal({key:"headline:coinbase:outage",source:"wire-a"});const first=newStories([s],state,now)[0]!;
    expect(newStories([{...s,source:"wire-b"}],state,now+600000)).toHaveLength(0);state.stories[s.key]!.recovered=true;
    expect(newStories([s],state,now+HOUR)[0]!.episode).not.toBe(first.episode);
  });
  test("threshold chatter does not rearm without explicit clear margin",async()=>{
    const root=temp(),c=cfg();c.sources=c.sources.slice(0,1);let starts=0;const io={...noIO,start:async()=>{starts++;return "https://board.example.test/agent";}};
    try{for(const [n,fire,clear] of [[0,true,false],[1,false,false],[2,true,false],[3,false,true],[4,true,false]] as const)await poll(root,c,now+n*600000,new AbortController().signal,io,{exposure:async()=>({...exposure}),collect:async()=>({status:"ok",signals:fire?[signal({key:"fred:vix",source:"fred"})]:[],clear:clear?["fred:vix"]:[]})});expect(starts).toBe(2);}finally{rmSync(root,{recursive:true});}
  });
});

describe("live-path regressions",()=>{
  test("collector refreshes FRED every poll without retaining readings",async()=>{
    const root=temp(),c=cfg();c.sources=c.sources.filter(s=>s.kind==="fred");let fetched=0,clock=now;
    const fred=async()=>{fetched++;const day=new Date(clock-DAY).toISOString().slice(0,10);return {VIXCLS:[{date:day,value:20}],VXVCLS:[{date:day,value:25}],BAMLH0A0HYM2:[{date:day,value:3}]};};
    try{
      for(let n=0;n<=3*24*6;n++){
        clock=now+n*600000;
        const r=await poll(root,c,clock,new AbortController().signal,noIO,{dry:true,exposure:async()=>({...exposure}),collect:(s,c,e,state,at,abort)=>collectSource(s,c,e,state,at,abort,{fred})});
        const saved=loadState(root).sources.fred!;
        expect(saved.fetchedAt).toBe(clock);expect(saved.okAt).toBe(clock);
        expect(fetched).toBe(n+1);
        expect(saved.data).toBeUndefined();
        expect(r.errors).toEqual([]);
      }
    }finally{rmSync(root,{recursive:true});}
  });
  test("real recheck suppresses resolved cited episode despite unrelated active news and rejudges within cap",async()=>{
    const root=temp(),c=cfg(),state=emptyState(),id=`${now}-${crypto.randomUUID()}`;let starts=0,sends=0;
    const outage=signal({episode:"outage"}),news=signal({key:"headline:bank:outage",source:"gdelt",episode:"bank",services:[]});
    const hit:Hit={version:1,id,at:new Date(now).toISOString(),signals:[outage,news],episodes:["outage","bank"],exposure,thresholds:{...c.thresholds.normal,bitcoinDrop:10},severity:"strict"};
    const io:IO={...noIO,recheck:(...args)=>recheck(...args,async()=>statusBody(true)),start:async h=>{starts++;expect(h.signals.map(s=>s.episode)).toEqual(["bank"]);return "https://board.example.test/fresh";},deliver:async()=>{sends++;return "accepted";}};
    try{
      saveLevelJson(join(root,"hits"),`${id}.json`,hit);state.hits[id]={at:now,status:"started",conversation:"https://board.example.test/agent"};
      saveLevelJson(join(root,"verdicts"),`${id}.json`,{verdict:"plumbing",phone:true,message:"The outage impairs access.",episodes:["outage"],noteId:null,checkedAt:new Date(now).toISOString()});
      expect(await recheck(hit,c,state,now,new AbortController().signal,async()=>statusBody(true))).toBe("restored");
      expect(await deliver(root,id,c,state,io,now+60000,new AbortController().signal)).toBe("refreshing-judge");expect(starts).toBe(1);expect(sends).toBe(0);expect(Object.values(state.starts)).toEqual([1]);
      expect(await deliver(root,id,c,state,io,now+60000,new AbortController().signal)).toBe("waiting-judge");
      expect(observationReport(root,new Date(now).toISOString()).suppressed).toHaveLength(1);
    }finally{rmSync(root,{recursive:true});}
  });
  test("real recheck rejects absent episodes and retains unknown work for rejudgment",async()=>{
    const root=temp(),c=cfg(),state=emptyState(),id=`${now}-${crypto.randomUUID()}`;
    try{
      const hit:Hit={version:1,id,at:new Date(now).toISOString(),signals:[signal({episode:"outage"}),signal({key:"other:missing",source:"missing",episode:"missing"})],exposure,thresholds:{...c.thresholds.normal,bitcoinDrop:10},severity:"strict"};
      saveLevelJson(join(root,"hits"),`${id}.json`,hit);state.hits[id]={at:now,status:"started",conversation:"https://board.example.test/agent"};
      const verdict={verdict:"plumbing",phone:true,message:"Access is impaired.",episodes:["not-in-hit"],noteId:null,checkedAt:new Date(now).toISOString()};
      saveLevelJson(join(root,"verdicts"),`${id}.json`,verdict);
      expect(await deliver(root,id,c,state,noIO,now,new AbortController().signal)).toBe("invalid");
      saveLevelJson(join(root,"verdicts"),`${id}.json`,{...verdict,episodes:["outage","missing"]});
      let starts=0;
      expect(await deliver(root,id,c,state,{...noIO,recheck:(...args)=>recheck(...args,async()=>statusBody(true)),start:async hit=>{starts++;expect(hit.signals.map(s=>s.episode)).toEqual(["missing"]);return "https://board.example.test/fresh";}},now,new AbortController().signal)).toBe("refreshing-judge");
      expect(starts).toBe(1);expect(state.hits[id]!.delivery).toBeUndefined();
    }finally{rmSync(root,{recursive:true});}
  });
  test("headline lastSeenAt updates without wakes; failed and missing polls cannot prove quiet",async()=>{
    const root=temp(),c=cfg();c.sources=c.sources.filter(s=>s.id==="gdelt");
    c.sources[0]!.enabled=true; // This fixture exercises an operating headline feed.
    const story=signal({key:"headline:unnamed:outage",source:"gdelt",openedAt:undefined,services:[]});
    let rows:Signal[]=[story],fail=false;
    const options={dry:true,exposure:async()=>({...exposure}),collect:async()=>{if(fail)throw new Error();return {signals:rows,status:"ok"};}};
    const run=(at:number)=>poll(root,c,at,new AbortController().signal,noIO,options);
    try{
      await run(now);await run(now+3*DAY);expect(loadState(root).stories[story.key]!.lastSeenAt).toBe(now+3*DAY);
      rows=[];fail=true;await run(now+3*DAY+600000);expect(loadState(root).stories[story.key]!.recovered).not.toBe(true);
      fail=false;await run(now+4*DAY);await run(now+6*DAY);expect(loadState(root).stories[story.key]!.recovered).not.toBe(true);
      // Only uninterrupted successful ten-minute polls establish a full two-day silence.
      for(let n=1;n<=2*24*6;n++)await run(now+6*DAY+n*600000);
      expect(loadState(root).stories[story.key]!.recovered).toBe(true);
      rows=[{...story,time:new Date(now+8*DAY).toISOString()}];const r=await run(now+8*DAY+600000);expect(r.hit?.signals[0]!.episode).not.toBe(`${story.key}@${now}`);
    }finally{rmSync(root,{recursive:true});}
  });
  test("stablecoin direction flips and alternating venues reset the thirty-minute timer",()=>{
    const c=cfg();c.stablecoins.assets=["USDT"];let previous:any;
    const books=(n:number,mixed=false):PegQuote[]=>["kraken","coinbase"].map((venue,i)=>({asset:"USDT",venue,bid:(n%2===0||mixed&&i===0)?0.97:1.02,ask:(n%2===0||mixed&&i===0)?0.98:1.03,at:now+n*600000}));
    for(let n=0;n<8;n++){const r=pegSignals(books(n),c,previous,now+n*600000);expect(r.signals).toHaveLength(0);expect(r.observations["stablecoin:USDT"]!.since).toBe(now+n*600000);previous={observations:r.observations};}
    expect(pegSignals(books(9,true),c,previous,now+9*600000).signals).toHaveLength(0);
    for(let n=8;n<=11;n++){const r=pegSignals(books(0),c,previous,now+n*600000);expect(r.signals.length).toBe(n===11?1:0);previous={observations:r.observations};}
  });
  test("withdrawal maintenance and one-network delays stay recorded; broad impairment wakes immediately",async()=>{
    const c=cfg(),source=c.sources.find(s=>s.id==="coinbase-status")!;
    const raw=(name:string)=>JSON.stringify({incidents:[{id:"withdrawals",name,impact:"minor",created_at:new Date(now-60000).toISOString(),components:[],incident_updates:[{created_at:new Date(now-60000).toISOString(),body:name}]}]});
    expect(statusSignals(raw("Scheduled maintenance: all withdrawals suspended"),source,c,now)).toHaveLength(0);
    expect(statusSignals(raw("TON network withdrawals delayed"),source,c,now)).toHaveLength(0);
    expect(withdrawalExclusions(raw("TON network withdrawals delayed"),source,c,now)).toEqual([{key:"coinbase-status:withdrawals",reason:"single asset, network or unconfirmed breadth"}]);
    expect(statusSignals(raw("Ethereum network withdrawals unavailable"),source,c,now)).toHaveLength(0);
    expect(statusSignals(raw("Polygon network withdrawals unavailable"),source,c,now)).toHaveLength(0);
    expect(statusSignals(raw("All withdrawals on the TON network suspended"),source,c,now)).toHaveLength(0);
    expect(statusSignals(raw("BTC and ETH withdrawals delayed"),source,c,now)).toHaveLength(1);
    expect(statusSignals(raw("All withdrawals suspended exchange-wide"),source,c,now)).toHaveLength(1);
  });
  test("headlines join native incidents only with a matching provider and affected service",()=>{
    const c=cfg(),titles=["AWS DNS outage stops payments","Amazon Web Services DNS outage stops payments","Microsoft Azure outage","Azure outage","GCP outage","Google Cloud outage"];
    const rows=titles.map(t=>headline("broad-news",t,"","https://example.test",new Date(now).toISOString(),c)[0]!);
    expect(rows.every(Boolean)).toBe(true);
    const normalized=episodeSignals(rows);expect(normalized[0]!.key).toBe(normalized[1]!.key);expect(normalized[2]!.key).toBe(normalized[3]!.key);expect(normalized[4]!.key).toBe(normalized[5]!.key);
    const state=emptyState(),first=newStories(episodeSignals([signal({key:"aws:native-1",source:"aws"}),rows[0]!,rows[1]!]),state,now);
    expect(new Set(first.map(s=>s.episode)).size).toBe(1);expect(first.find(s=>s.source==="aws")!.nativeKey).toBe("aws:native-1");
    expect(newStories(episodeSignals([rows[1]!],state),state,now+600000)).toHaveLength(0);
    expect(newStories(episodeSignals([{...rows[1]!,time:new Date(now+DAY).toISOString()}],state),state,now+DAY)).toHaveLength(0);
    const news=(title:string)=>headline("broad-news",title,"","x",new Date(now).toISOString(),c)[0]!;
    const official=signal({key:"aws:native-1",source:"aws"});
    for(const title of ["AWS outage", "AWS storage outage", "Azure DNS outage"])expect(episodeSignals([official,news(title)])[1]!.key).not.toBe(official.key);
    const ambiguous=episodeSignals([official,signal({key:"aws:native-2",source:"aws"}),rows[0]!]);
    expect(new Set(ambiguous.map(s=>s.key)).size).toBe(3);
    expect(headline("broad-news","J.P. Morgan outage stops payments","","x",new Date(now).toISOString(),c)[0]!.key).toBe(headline("broad-news","JPMorgan outage stops payments","","x",new Date(now).toISOString(),c)[0]!.key);
  });
  test("two same-day official incidents stay distinct and resolving A rejudges active B",async()=>{
    const root=temp(),c=cfg();c.sources=c.sources.filter(s=>s.id==="cloudflare");
    const source=c.sources[0]!,abort=new AbortController().signal;let restored=false,starts=0,sends=0;
    const body=()=>JSON.stringify({incidents:["A","B"].map(id=>({id,name:"DNS outage",impact:"major",status:id==="A"&&restored?"resolved":"investigating",resolved_at:id==="A"&&restored?new Date(now).toISOString():null,created_at:new Date(now-3*HOUR).toISOString(),components:[{name:"DNS"}],incident_updates:[{created_at:new Date(now-3*HOUR).toISOString(),body:"DNS service unavailable"}]}))});
    const io:IO={...noIO,start:async hit=>{starts++;if(starts===2)expect(hit.signals.map(s=>s.nativeKey)).toEqual(["cloudflare:B"]);return "https://board.example.test/judge";},deliver:async()=>{sends++;return "accepted";},recheck:(...args)=>recheck(...args,async()=>body())};
    const options={exposure:async()=>({...exposure}),collect:async()=>({status:"ok",signals:statusSignals(body(),source,c,now)})};
    try{
      const first=await poll(root,c,now,abort,io,options),hit=first.hit!;
      expect(hit.signals).toHaveLength(2);expect(hit.episodes).toHaveLength(2);expect(new Set(hit.signals.map(s=>s.nativeKey)).size).toBe(2);
      const a=hit.signals.find(s=>s.nativeKey==="cloudflare:A")!,b=hit.signals.find(s=>s.nativeKey==="cloudflare:B")!;
      saveLevelJson(join(root,"verdicts"),`${hit.id}.json`,{verdict:"plumbing",phone:true,message:"DNS access is impaired.",episodes:[a.episode],noteId:null,checkedAt:new Date(now).toISOString()});
      restored=true;
      expect(statusSignals(body(),source,c,now).map(s=>s.key)).toEqual(["cloudflare:B"]);
      // Old queued hits may still contain both native incidents in one episode.
      const legacy={...hit,signals:hit.signals.map(s=>({...s,episode:"legacy"}))};
      expect(await recheck(legacy,c,loadState(root),now,abort,async()=>body())).toBe("active");
      expect(await recheck(legacy,c,loadState(root),now,abort,async()=>JSON.stringify({incidents:JSON.parse(body()).incidents.filter((i:any)=>i.id==="A")}))).toBe("unknown");
      await poll(root,c,now+60000,abort,io,options);
      expect(starts).toBe(2);expect(sends).toBe(0);
      expect(loadState(root).hits[hit.id]!.delivery).toBeUndefined();
      const refreshed=JSON.parse(readFileSync(join(root,"hits",`${hit.id}.json`),"utf8")) as Hit;
      const bEpisode=b.episode;
      if(!bEpisode)throw new Error("Incident B is missing its episode identity");
      expect(refreshed.episodes).toEqual([bEpisode]);
    }finally{rmSync(root,{recursive:true});}
  });
  test("malformed board-only verdict remains unfinished and alerts health after the judge deadline",async()=>{
    const root=temp(),c=cfg(),state=emptyState(),id=`${now}-${crypto.randomUUID()}`,abort=new AbortController().signal;let reports=0;
    try{
      state.hits[id]={at:now,startedAt:now,status:"started",conversation:"https://board.example.test/judge"};
      saveLevelJson(root,"state.json",state);saveLevelJson(root,"config.json",c);
      const hit:Hit={version:1,id,at:new Date(now).toISOString(),signals:[signal({episode:"actual"})],exposure,thresholds:{...c.thresholds.normal,bitcoinDrop:10},severity:"strict"};
      const verdict={verdict:"noise",phone:false,message:"No owner action.",episodes:["absent"],noteId:null,checkedAt:new Date(now).toISOString()};
      saveLevelJson(join(root,"hits"),`${id}.json`,hit);saveLevelJson(join(root,"verdicts"),`${id}.json`,verdict);
      expect(await deliver(root,id,c,state,noIO,now,abort)).toBe("invalid");expect(state.hits[id]!.delivery).toBeUndefined();
      const io={lead:async(text:string)=>{reports++;expect(text).toContain(`judge ${id}`);return "accepted";}};
      saveLevelJson(root,"status.json",{at:new Date(now+44*60000).toISOString(),sources:{}});
      expect((await health(root,now+44*60000,io,abort)).problems).toEqual([]);expect(reports).toBe(0);
      expect((await health(root,now+46*60000,io,abort)).problems).toEqual([`judge ${id}: started more than 45 minutes ago without a verdict`]);expect(reports).toBe(1);
      await health(root,now+47*60000,io,abort);expect(reports).toBe(1);
      saveLevelJson(join(root,"verdicts"),`${id}.json`,{...verdict,episodes:["actual"]});
      expect((await health(root,now+48*60000,io,abort)).problems).toEqual([]);
      expect(await deliver(root,id,c,state,noIO,now+48*60000,abort)).toBe("rejected");
      saveLevelJson(root,"status.json",{at:new Date(now+2*DAY).toISOString(),sources:{}});
      expect((await health(root,now+2*DAY,io,abort)).problems).toEqual([]);
    }finally{rmSync(root,{recursive:true});}
  });
  test.each([
    ["verdict",{verdict:"made up"}], ["phone",{phone:"false"}], ["message",{message:123}],
    ["message length",{message:"a".repeat(3501)}], ["noteId",{noteId:undefined}],
    ["checkedAt",{checkedAt:"invalid"}], ["checkedAt type",{checkedAt:now}],
    ["checkedAt before hit",{checkedAt:new Date(now-HOUR-1).toISOString()}], ["checkedAt in future",{checkedAt:new Date(now+HOUR).toISOString()}],
    ["episodes",{episodes:"actual"}], ["episode type",{episodes:[123]}], ["episode membership",{episodes:["absent"]}],
    ["phone episode required",{phone:true,episodes:[]}], ["phone message required",{phone:true,verdict:"plumbing",message:" "}],
    ["phone word limit",{phone:true,verdict:"plumbing",message:"word ".repeat(121)}],
  ] satisfies [string,Record<string,unknown>][])("health and delivery reject invalid %s",async(_name,patch)=>{
    const root=temp(),c=cfg(),state=emptyState(),id=`${now}-${crypto.randomUUID()}`,at=now-HOUR,abort=new AbortController().signal;
    try{
      state.hits[id]={at,startedAt:at,status:"started",conversation:"https://board.example.test/judge"};
      saveLevelJson(root,"state.json",state);saveLevelJson(root,"config.json",c);saveLevelJson(root,"status.json",{at:new Date(now).toISOString(),sources:{}});
      saveLevelJson(join(root,"hits"),`${id}.json`,{version:1,id,at:new Date(at).toISOString(),signals:[signal({episode:"actual"})]});
      saveLevelJson(join(root,"verdicts"),`${id}.json`,{verdict:"noise",phone:false,message:"No action.",episodes:["actual"],noteId:null,checkedAt:new Date(at).toISOString(),...patch});
      expect(await deliver(root,id,c,state,noIO,now,abort)).toBe("invalid");
      expect((await health(root,now,noIO,abort,true)).problems).toEqual([`judge ${id}: started more than 45 minutes ago without a verdict`]);
    }finally{rmSync(root,{recursive:true});}
  });
  test.each(["id","version","at"])("health and delivery validate hit %s",async(field)=>{
    const root=temp(),c=cfg(),state=emptyState(),id=`${now}-${crypto.randomUUID()}`,at=now-HOUR,abort=new AbortController().signal;
    try{
      state.hits[id]={at,startedAt:at,status:"started",conversation:"https://board.example.test/judge"};
      saveLevelJson(root,"state.json",state);saveLevelJson(root,"config.json",c);saveLevelJson(root,"status.json",{at:new Date(now).toISOString(),sources:{}});
      saveLevelJson(join(root,"hits"),`${id}.json`,{version:1,id,at:new Date(at).toISOString(),signals:[signal({episode:"actual"})],[field]:"wrong"});
      saveLevelJson(join(root,"verdicts"),`${id}.json`,{verdict:"noise",phone:false,message:"No action.",episodes:["actual"],noteId:null,checkedAt:new Date(at).toISOString()});
      expect(await deliver(root,id,c,state,noIO,now,abort)).toBe("invalid");
      expect((await health(root,now,noIO,abort,true)).problems).toHaveLength(1);
    }finally{rmSync(root,{recursive:true});}
  });
  test("health reports aged judges, uncertain work and missed verdict windows once each",async()=>{
    const root=temp(),state=emptyState(),c=cfg();let reports=0;
    try{
      const ids=[0,1,2,3].map(()=>`${now}-${crypto.randomUUID()}`);
      state.hits[ids[0]!] = {at:now-HOUR,startedAt:now-HOUR,status:"started",conversation:"test"};
      state.hits[ids[1]!] = {at:now,status:"starting"};
      state.hits[ids[2]!] = {at:now,status:"started",delivery:"sending"};
      state.hits[ids[3]!] = {at:now-HOUR,status:"started",deliveryDueAt:now-1};
      saveLevelJson(root,"state.json",state);saveLevelJson(root,"config.json",c);saveLevelJson(root,"status.json",{at:new Date(now).toISOString(),sources:{}});
      saveLevelJson(join(root,"hits"),`${ids[3]}.json`,{version:1,id:ids[3],at:new Date(now-HOUR).toISOString(),signals:[signal({episode:"outage"})]});
      saveLevelJson(join(root,"verdicts"),`${ids[3]}.json`,{verdict:"plumbing",phone:true,message:"Review access.",episodes:["outage"],checkedAt:new Date(now-HOUR).toISOString(),noteId:null});
      const io={lead:async(text:string)=>{reports++;expect(text).toContain("uncertain send");return "accepted";}};
      expect((await health(root,now,io,new AbortController().signal)).problems).toHaveLength(4);
      await health(root,now,io,new AbortController().signal);expect(reports).toBe(1);
      expect(loadState(root).hits[ids[2]!]!.delivery).toBe("uncertain");
    }finally{rmSync(root,{recursive:true});}
  });
  test("private append-only report includes source ages, wakes, verdicts and proposed owner messages",async()=>{
    const root=temp(),c=cfg();c.sources=c.sources.filter(s=>s.id==="cloudflare");
    try{
      const result=await poll(root,c,now,new AbortController().signal,noIO,{dry:true,exposure:async()=>({...exposure}),collect:async()=>({status:"ok",signals:[signal()],fetchedAt:now-600000})});
      const state=loadState(root),hit=result.hit!,episode=hit.signals[0]!.episode!;
      state.hits[hit.id]={at:now,status:"started",conversation:"https://board.example.test/agent"};
      saveLevelJson(join(root,"verdicts"),`${hit.id}.json`,{verdict:"plumbing",phone:true,message:"Review impaired access.",episodes:[episode],noteId:null,checkedAt:new Date(now).toISOString()});
      const before=readFileSync(join(root,"observations.jsonl"),"utf8");
      expect(await deliver(root,hit.id,c,state,noIO,now,new AbortController().signal,true)).toBe("would-deliver");
      expect(readFileSync(join(root,"observations.jsonl"),"utf8").startsWith(before)).toBe(true);
      const report=observationReport(root,new Date(now).toISOString());expect(report.receiptToWake[0]!.milliseconds).toBeNull();expect(report.messages[0]!.message).toBe("Review impaired access.");expect((report.sourceAges[0]!.sources as any).cloudflare.fetchAgeMs).toBe(600000);
      expect(JSON.stringify(report)).not.toContain("freePct");
    }finally{rmSync(root,{recursive:true});}
  });
});


describe("observation queue proof",()=>{
  test("recovered-evidence refresh waits at cap and next-day judge sees only remaining episodes",async()=>{
    const root=temp(),c=cfg(),state=emptyState(),id=`${now}-${crypto.randomUUID()}`;let starts=0;
    c.sources=c.sources.filter(s=>s.id==="cloudflare"||s.id==="gdelt");
    try{
      state.starts["2026-10-22"]=4;state.hits[id]={at:now,status:"started",conversation:"https://board.example.test/agent"};
      const hit:Hit={version:1,id,at:new Date(now).toISOString(),signals:[signal({episode:"repaired"}),signal({key:"headline:bank:outage",source:"gdelt",episode:"remaining"})],episodes:["repaired","remaining"],exposure,thresholds:{...c.thresholds.normal,bitcoinDrop:10},severity:"strict"};
      saveLevelJson(join(root,"hits"),`${id}.json`,hit);
      saveLevelJson(join(root,"verdicts"),`${id}.json`,{verdict:"plumbing",phone:true,message:"Access is impaired.",episodes:["repaired"],noteId:null,checkedAt:new Date(now).toISOString()});
      const io:IO={...noIO,recheck:(...args)=>recheck(...args,async()=>statusBody(true)),start:async(h)=>{starts++;expect(h.signals.map(s=>s.episode)).toEqual(["remaining"]);return "https://board.example.test/fresh";}};
      expect(await deliver(root,id,c,state,io,now+60000,new AbortController().signal)).toBe("queued-refresh");expect(starts).toBe(0);expect(state.hits[id]!.status).toBe("capped");
      await poll(root,c,now+DAY,new AbortController().signal,io,{exposure:async()=>({...exposure}),collect:async()=>({signals:[],status:"ok"})});
      expect(starts).toBe(1);expect(loadState(root).starts["2026-10-23"]).toBe(1);
      expect(JSON.parse(readFileSync(join(root,"hits",`${id}.json`),"utf8")).episodes).toEqual(["remaining"]);
    }finally{rmSync(root,{recursive:true});}
  });
  test("queued merges retain native status evidence and receipt-to-wake waiting time",async()=>{
    const root=temp(),c=cfg();c.sources=c.sources.filter(s=>s.id==="cloudflare");
    let clock=now;const state=emptyState();state.starts["2026-10-22"]=4;saveLevelJson(root,"state.json",state);
    const rows=[signal(),...headline("broad-news","Cloudflare outage stops payments","","https://example.test",new Date(now).toISOString(),c)];
    const io:IO={...noIO,lead:async()=>"accepted",start:async h=>{expect(h.signals).toHaveLength(2);expect(h.signals.some(s=>s.nativeKey==="cloudflare:incident-1")).toBe(true);return "https://board.example.test/agent";}};
    try{
      const first=await poll(root,c,now,new AbortController().signal,io,{clock:()=>clock,exposure:async()=>({...exposure}),collect:async()=>({status:"ok",signals:rows})});
      clock=now+DAY;
      await poll(root,c,clock,new AbortController().signal,io,{clock:()=>clock,exposure:async()=>({...exposure}),collect:async()=>({status:"ok",signals:[]})});
      const hit=JSON.parse(readFileSync(join(root,"hits",`${first.hit!.id}.json`),"utf8")) as Hit;
      expect(await recheck(hit,c,loadState(root),clock,new AbortController().signal,async()=>statusBody(true))).toBe("restored");
      expect(observationReport(root,new Date(now).toISOString()).receiptToWake[0]!.milliseconds).toBe(DAY);
    }finally{rmSync(root,{recursive:true});}
  });
  test("crisis-window replay rates expose unmeasured duplicates without annual extrapolation",()=>{
    expect(replayRates(2,5,10)).toEqual({duplicateEpisodeSteps:null,episodesPerWindowDay:0.2,wakesPerWindowDay:0.5});
  });
});


describe("GDELT broad-news adapter",()=>{
  const source=()=>({...cfg().sources.find(s=>s.id==="gdelt")!,enabled:true});
  const article=(title:string,patch:Record<string,unknown>={})=>({title,url:"https://news.example.test/story",seendate:new Date(now-60000).toISOString().replace(/[-:]/g,"").replace(".000",""),...patch});
  test("a disabled private broad-news source with a URL still loads",()=>{
    const root=temp(),c=cfg();
    const privateFeed={id:"broad-news",kind:"broad-news" as const,url:"https://search.example/rss",enabled:false};
    c.sources.push(privateFeed);
    try{
      saveLevelJson(root,"config.json",c);
      expect(readConfig(root).sources).toContainEqual(privateFeed);
    }finally{rmSync(root,{recursive:true});}
  });
  test("query uses configured words in one bounded article-list JSON request",()=>{
    const c=cfg();c.words.institution=["bank","Example Exchange"];c.words.incident=["outage","hack"];
    const url=new URL(gdeltUrl(source(),c,now));
    expect(url.origin+url.pathname).toBe("https://api.gdeltproject.org/api/v2/doc/doc");
    expect(Object.fromEntries(url.searchParams)).toEqual({query:'("bank" OR "Example Exchange") ("outage" OR "hack")',mode:"artlist",format:"json",timespan:"40min",maxrecords:"250",sort:"datedesc"});
    expect(cfg().sources.some(s=>s.id==="broad-news")).toBe(false);
    expect(cfg().sources.find(s=>s.id==="gdelt")!.enabled).toBe(false);
  });
  test("headlines use the same matcher, first-seen time and attribution; malformed rows cannot trigger",()=>{
    const c=cfg(),raw=JSON.stringify({articles:[article("Cloudflare DNS outage"),article("Cloudflare DNS outage"),article("A bank reports earnings",{url:"https://news.example.test/earnings"}),article("Factory outage disrupts production",{url:"https://news.example.test/separate"}),article("Cloudflare outage",{url:"javascript:alert(1)"}),article("Cloudflare outage",{url:"https://news.example.test/future",seendate:new Date(now+HOUR).toISOString()}),article("Cloudflare outage",{url:"https://news.example.test/old",seendate:new Date(now-DAY).toISOString()}),article("Cloudflare outage",{url:"https://news.example.test/invalid",seendate:"bad"}),null]});
    const result=gdeltSignals(raw,source(),c,now);
    expect(result.articleCount).toBe(3);expect(result.signals).toHaveLength(1);
    expect(result.signals[0]!.source).toBe("gdelt");expect(result.signals[0]!.time).toBe(new Date(now-60000).toISOString());
    expect(result.signals[0]!.attribution).toBe(GDELT_ATTRIBUTION);expect(result.signals[0]!.detail).toContain("needs confirmation");
    expect(gdeltSignals('{"articles":[]}',source(),c,now).signals).toEqual([]);
    for(const raw of ["not JSON",'{}','{"articles":null}','{"error":"unavailable"}'])expect(()=>gdeltSignals(raw,source(),c,now)).toThrow();
  });
  test.each([
    [0,"bank outage"],
    [1,"Market-wide circuit breaker activated"],
    [2,"Hormuz shipping stopped"],
    [2,"Taiwan shipping suspended"],
    [2,"TSMC fab shut down"],
  ] satisfies [number,string][])("rotating query %i retrieves standalone %s",async(branch,title)=>{
    const c=cfg(),s=source(),at=now-now%(30*60000)+branch*10*60000;let requests=0;
    const read:typeof publicText=async input=>{
      requests++;const url=new URL(input),query=url.searchParams.get("query")!;
      // Independent retrieval fixture implements only DOC's documented exact
      // phrases, flat OR groups and implicit AND between groups, not our matcher.
      const groups=[...query.matchAll(/\([^()]+\)/g)].map(m=>m[0]);
      expect(groups.join(" ")).toBe(query);
      const matches=groups.every(group=>group.slice(1,-1).split(" OR ").some(term=>{
        expect(term).toMatch(/^"[^"()]+"$/);
        return title.toLowerCase().includes(term.slice(1,-1).toLowerCase());
      }));
      expect(matches).toBe(true);expect(url.searchParams.get("timespan")).toBe("40min");
      return JSON.stringify({articles:matches?[article(title,{seendate:new Date(at-60000).toISOString()})]:[]});
    };
    const result=await collectSource(s,c,exposure,emptyState(),at,new AbortController().signal,{publicText:read});
    expect(requests).toBe(1);expect(result.signals).toHaveLength(1);expect(result.signals[0]!.title).toBe(title);
    expect(new URL(gdeltUrl(s,c,at+30*60000)).search).toBe(new URL(gdeltUrl(s,c,at)).search);
  });
  test("collector uses the polite host gate, nine-minute cache, and no disabled-source request",async()=>{
    const root=temp(),c=cfg(),s=source(),state=emptyState(),abort=new AbortController().signal;let clock=Math.floor((Date.now()-HOUR)/(30*60000))*(30*60000)+1000;
    const starts:number[]=[],urls:string[]=[];
    const fetcher=(async(input:RequestInfo|URL)=>{starts.push(clock);urls.push(String(input));return new Response(JSON.stringify({articles:[article("Cloudflare DNS outage",{seendate:new Date(clock).toISOString()})]}),{headers:{"content-type":"application/json"}});}) as typeof fetch;
    const read:typeof publicText=(url,signal)=>publicText(url,signal,fetcher);
    const collect=(config=c,enabled=true)=>collectSource({...s,enabled},config,exposure,state,clock,abort,{publicText:read});
    try{await withPoliteHttp({stateDir:join(root,"http"),now:()=>clock,sleep:async ms=>{clock+=ms;}},async()=>{
      expect((await collect()).signals).toHaveLength(1);expect(starts).toHaveLength(1);
      await collect();expect(starts).toHaveLength(1);
      const other=cfg();other.words.institution=["bank"];await collect(other);
      expect(starts[1]!-starts[0]!).toBe(10000);
      clock=starts[0]!+9*60000-1;await collect();expect(starts).toHaveLength(2);
      clock++;await collect();expect(starts).toHaveLength(3);
      expect((await collect(c,false)).status).toBe("excluded");expect(starts).toHaveLength(3);
      expect(urls.every(url=>new URL(url).searchParams.get("mode")==="artlist")).toBe(true);
    });}finally{rmSync(root,{recursive:true});}
  });
  test("hit files retain attribution and GDELT phone verdicts still need a fresh judge",async()=>{
    const root=temp(),c=cfg(),s=source(),abort=new AbortController().signal;let starts=0,sends=0;c.sources=[s];
    const io:IO={...noIO,start:async()=>{starts++;return "https://board.example.test/gdelt-judge";},deliver:async()=>{sends++;return "accepted";}};
    try{
      const result=await poll(root,c,now,abort,io,{exposure:async()=>({...exposure}),collect:async()=>({...gdeltSignals(JSON.stringify({articles:[article("Cloudflare DNS outage")]}),s,c,now),status:"ok"})});
      const hit=JSON.parse(readFileSync(join(root,"hits",`${result.hit!.id}.json`),"utf8")) as Hit;
      expect(hit.signals[0]!.attribution).toBe(GDELT_ATTRIBUTION);
      saveLevelJson(join(root,"verdicts"),`${hit.id}.json`,{verdict:"plumbing",phone:true,message:"Access is impaired.",episodes:hit.episodes,noteId:null,checkedAt:new Date(now).toISOString()});
      expect(await deliver(root,hit.id,c,loadState(root),io,now+2*HOUR,abort)).toBe("refreshing-judge");
      expect(starts).toBe(2);expect(sends).toBe(0);
      expect(JSON.parse(readFileSync(join(root,"hits",`${hit.id}.json`),"utf8")).signals[0].attribution).toBe(GDELT_ATTRIBUTION);
    }finally{rmSync(root,{recursive:true});}
  });
  test("weekly observation report separates hits and wakes across GDELT enable time",()=>{
    const root=temp();try{
      observe(root,now,"qualified",{episodes:["before"]});observe(root,now,"wake",{episodes:["before"]});
      observe(root,now+60000,"source-enabled",{source:"gdelt"});
      observe(root,now+120000,"qualified",{episodes:["after"]});observe(root,now+120000,"wake",{episodes:["after"]});
      const report=observationReport(root,new Date(now).toISOString());
      expect(report.gdeltCoverage).toEqual({scope:"all watch hits and wakes around GDELT enable time",enabledAt:new Date(now+60000).toISOString(),before:{hits:1,wakes:1},after:{hits:1,wakes:1}});
      expect(report.sourceChanges).toHaveLength(1);
      expect(observationReport(root,new Date(now+120000).toISOString()).gdeltCoverage?.before).toEqual({hits:0,wakes:0});
    }finally{rmSync(root,{recursive:true});}
  });
});

test("report CLI reads isolated observation evidence without starting or sending",async()=>{
  const data=temp();
  try{
    const child=Bun.spawn([process.execPath,"scripts/black-swan-watch.ts","report","--since",new Date(now).toISOString()],{cwd:process.cwd(),env:{...process.env,DESK_DATA_DIR:data},stdout:"pipe",stderr:"pipe"});
    const [output,code]=await Promise.all([new Response(child.stdout).text(),child.exited]);
    expect(code).toBe(0);const report=JSON.parse(output);expect(report.since).toBe(new Date(now).toISOString());expect(report.receiptToWake).toEqual([]);expect(report.messages).toEqual([]);
  }finally{rmSync(data,{recursive:true});}
});

 test("private black-swan lead copies fail with the migration destination", () => {
  const root=temp();try{
    for(const key of ["ownerLead","healthLead"]){
      saveLevelJson(root,"config.json",{...cfg(),[key]:""});
      expect(()=>readConfig(root)).toThrow("leads now live in desk.config.json lead/buildLead");
    }
  }finally{rmSync(root,{recursive:true});}
 });

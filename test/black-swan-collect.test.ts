import { expect, test } from "bun:test";
import { linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectSource, deskNews, localX } from "../src/black-swan/collect";
import { defaults } from "../src/black-swan/config";
import { emptyState, type Exposure } from "../src/black-swan/model";
import { pegQuotes } from "../src/black-swan/stablecoins";
import { publicText } from "../src/black-swan/sources";
import { SourceHttpError, sourceFailureReason } from "../src/black-swan/failure";
import { poll, type IO } from "../src/black-swan/watch";
import { PoliteRefusal, withPoliteHttp } from "../src/data/polite-http";
import { XFeedStore } from "../src/data/x-feed-store";
import { saveLevelJson } from "../src/level-watch";

const now=Date.parse("2026-10-22T14:00:00Z"),c=()=>structuredClone(defaults);
const exposure:Exposure={freePct:12,tight:false,source:"saved",asOf:new Date(now).toISOString()};
const abort=()=>new AbortController().signal;
const temp=()=>mkdtempSync(join(tmpdir(),"black-swan-collect-"));

test("QQQ requests one live price in regular hours and uses its previous close",async()=>{
  const config=c(),source=config.sources.find(s=>s.id==="qqq")!;let calls=0;
  const levelPrices=async(symbols:string[])=>{calls++;expect(symbols).toEqual(["QQQ"]);return {QQQ:{price:94,previous:100,at:now-60000}};};
  const result=await collectSource(source,config,exposure,emptyState(),now,abort(),{levelPrices,clock:()=>now});
  expect(calls).toBe(1);expect(result.signals[0]?.detail).toContain("6.00%");expect(result.observationAt).toBe(now-60000);
  const closed=await collectSource(source,config,exposure,emptyState(),now-3*3600000,abort(),{levelPrices});
  expect(closed.status).toBe("outside-session");expect(calls).toBe(1);
});

test("QQQ refuses stale, future and missing-baseline live prices without retries",async()=>{
  const config=c(),source=config.sources.find(s=>s.id==="qqq")!;
  for(const [quote,reason] of [
    [{price:94,previous:100,at:now-300001},"QQQ quote more than 5 min old"],
    [{price:94,previous:100,at:now+1},"QQQ live quote missing or invalid"],
    [{price:94,at:now},"QQQ previous close missing"],
  ] as const){
    let calls=0;
    await expect(collectSource(source,config,exposure,emptyState(),now,abort(),{clock:()=>now,levelPrices:async()=>{calls++;return {QQQ:quote};}})).rejects.toThrow(reason);
    expect(calls).toBe(1);
  }
});

test("QQQ verdict recheck reuses the one collection in its poll",async()=>{
  const root=temp(),config=c();config.sources=config.sources.filter(s=>s.id==="qqq");let calls=0,deliveries=0;
  const io:IO={mode:()=>"normal",lead:async()=>"accepted",deliver:async()=>{deliveries++;return "accepted";},start:async hit=>{
    saveLevelJson(join(root,"verdicts"),`${hit.id}.json`,{verdict:"price shock",phone:true,message:"Nasdaq stress confirmed.",noteId:null,checkedAt:new Date(now).toISOString(),episodes:hit.episodes});
    return "https://board.example/hosts/example/claude/11111111-1111-1111-1111-111111111111";
  }};
  try{
    await poll(root,config,now,abort(),io,{exposure:async()=>({...exposure}),collect:async()=>{calls++;return {status:"ok",signals:[{key:"qqq:stress",source:"qqq",title:"Nasdaq stress",time:new Date(now).toISOString(),link:"https://www.invesco.com/qqq-etf/en/home.html",detail:"QQQ down 6%.",services:[],thresholds:["QQQ<=-5%"]}]};}});
    expect(deliveries).toBe(1);expect(calls).toBe(1);
  }finally{rmSync(root,{recursive:true,force:true});}
});

const books=(coinbaseAt:number,bitstampAt:number)=>async(url:string)=>{
  if(url.includes("Depth"))return JSON.stringify({result:{[url.includes("USDC")?"USDCUSD":"USDTZUSD"]:{bids:[["0.999","1"]],asks:[["1.001","1"]]}}});
  if(url.includes("coinbase"))return JSON.stringify({bids:[["0.999","1"]],asks:[["1.001","1"]],time:new Date(coinbaseAt).toISOString()});
  return JSON.stringify({bids:[["0.999","1"]],asks:[["1.001","1"]],timestamp:String(bitstampAt/1000)});
};

test("stablecoin native timestamps are checked at receipt after polite pacing",async()=>{
  const result=await pegQuotes(c(),now,abort(),{publicText:books(now+20000,now+10000),clock:()=>now+21000});
  expect(result).toHaveLength(4);
  await expect(pegQuotes(c(),now,abort(),{publicText:books(now+22001,now),clock:()=>now+21000})).rejects.toThrow("Stablecoin USD book stale or missing");
  await expect(pegQuotes(c(),now,abort(),{publicText:books(now-15*60000-1,now),clock:()=>now})).rejects.toThrow("Stablecoin USD book stale or missing");
});

test("local X reads while the collector holds its lock and never modifies the journal",async()=>{
  const root=temp(),writer=new XFeedStore(root);
  try{
    expect(await writer.lock(abort())).toBe(true);writer.load(()=>{});writer.append({type:"run",at:Date.now()},()=>{});
    const before=readdirSync(join(root,"x-feed/records"));
    expect(await localX(root,AbortSignal.timeout(5000))).toEqual([]);
    expect(readdirSync(join(root,"x-feed/records"))).toEqual(before);
  }finally{await writer.close();rmSync(root,{recursive:true,force:true});}
});

test("local X waits out a record mid-commit within the poll deadline",async()=>{
  const root=temp(),writer=new XFeedStore(root);
  try{
    expect(await writer.lock(abort())).toBe(true);writer.load(()=>{});writer.append({type:"run",at:Date.now()},()=>{});
    const dir=join(root,"x-feed/records"),pending=join(dir,".pending-0000000001-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");
    linkSync(join(dir,"0000000001.json"),pending);
    await expect(localX(root,AbortSignal.timeout(150))).rejects.toThrow();
    const read=localX(root,AbortSignal.timeout(5000));
    await Bun.sleep(150);unlinkSync(pending);
    expect(await read).toEqual([]);
  }finally{await writer.close();rmSync(root,{recursive:true,force:true});}
});

test("HTTP and cooldown diagnoses retain status only; unknown messages never escape",async()=>{
  expect(sourceFailureReason(new SourceHttpError(503))).toBe("HTTP 503");
  expect(sourceFailureReason(new PoliteRefusal("private.example",429,"secret response"))).toBe("HTTP 429; source cooldown");
  expect(sourceFailureReason(new SyntaxError("secret response"))).toBe("Invalid source JSON");
  expect(sourceFailureReason(new Error("https://private.example?key=secret response"))).toBe("Source failed; invalid or unavailable data");
  const root=temp();
  try{
    await withPoliteHttp({stateDir:root},async()=>{
      const fetcher:typeof fetch=Object.assign(async()=>new Response("secret response",{status:503}),{preconnect:()=>{}});
      await expect(publicText("https://status.example/feed",abort(),fetcher)).rejects.toBeInstanceOf(SourceHttpError);
    });
  }finally{rmSync(root,{recursive:true,force:true});}
});

test("status.json retains a sanitized per-source failure and last successful time",async()=>{
  const root=temp(),config=c();config.sources=config.sources.filter(s=>s.id==="qqq");
  const io:IO={start:async()=>{throw Error("unexpected start");},lead:async()=>"accepted",deliver:async()=>{throw Error("unexpected delivery");},mode:()=>"normal"};
  try{
    await poll(root,config,now,abort(),io,{exposure:async()=>({...exposure}),collect:async()=>({signals:[],status:"ok"})});
    await poll(root,config,now+600000,abort(),io,{exposure:async()=>({...exposure}),collect:async()=>{throw new Error("QQQ quote more than 5 min old");}});
    let status=JSON.parse(readFileSync(join(root,"status.json"),"utf8"));
    expect(status.sources.qqq.detail).toBe("QQQ quote more than 5 min old");expect(status.sources.qqq.okAt).toBe(now);
    await poll(root,config,now+1200000,abort(),io,{exposure:async()=>({...exposure}),collect:async()=>{throw new Error("https://private.example?key=secret response");}});
    const saved=readFileSync(join(root,"status.json"),"utf8");status=JSON.parse(saved);
    expect(saved).not.toContain("secret");expect(saved).not.toContain("private.example");
    expect(status.sources.qqq.detail).toBe("Source failed; invalid or unavailable data");expect(status.sources.qqq.okAt).toBe(now);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test("stored desk news is idle between desk reads and unavailable only after a day without one",()=>{
  const data=(hours:number)=>({rows:[{title:"Synthetic issuer files an 8-K",summary:"",time:new Date(now-hours*3600000).toISOString(),link:"https://example.test/8k"}],latest:now-hours*3600000});
  expect(deskNews("desk-news",data(1),c(),now).status).toBe("ok");
  const idle=deskNews("desk-news",data(7),c(),now);
  expect(idle).toMatchObject({signals:[],status:"idle"});expect(idle.detail).toContain(new Date(now-7*3600000).toISOString());
  expect(()=>deskNews("desk-news",data(25),c(),now)).toThrow("Desk news cache stale");
});

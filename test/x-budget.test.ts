import { useTimeZone } from "./fixtures/time-zone";
useTimeZone("Europe/Berlin");
import ts from "typescript";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guardXSpend, setXBudget, xBudgetCycle, type XBudgetConfig } from "../src/data/x-budget";
import { config } from "../src/config";
import { XFeedStore } from "../src/data/x-feed-store";
import { collectX } from "../src/data/x-feed";
import { countArchive } from "../scripts/archive-x-counts";
import { runXArchive } from "../scripts/backfill-x";
import { useFictionalCoplora } from "./fixtures/coplora-settings";

useFictionalCoplora();
const leadLink="https://board.example.org/hosts/example-host/claude/11111111-1111-1111-1111-111111111111";
let savedLead: string, savedXFeed: ReturnType<typeof config>["xFeed"];
// An invented billing cycle starting on the 25th, so the cycle tests cross a start day.
beforeEach(() => { savedLead = config().lead; config().lead = leadLink; savedXFeed = config().xFeed; config().xFeed = { enabled: false, billingCycleDay: 25 }; });
afterEach(() => { config().lead = savedLead; config().xFeed = savedXFeed; });

const now=Date.parse("2026-10-22T16:00:00Z"),asOf="2026-10-22T14:00:00Z",tariff={defaultCost:0,eventTypePricing:{Post:.005,User:.01, Media: .005, Poll: .005, Place: .005},requestTypePricing:{CountsAll:.01}};
const notify=async()=>"accepted";
async function fixture(extra:Partial<XBudgetConfig>={}){
 const root=mkdtempSync(join(tmpdir(),"desk-x-budget-"));
 writeFileSync(join(root,"desk.config.json"),JSON.stringify({timeZone:"Europe/Berlin",xFeed:{enabled:false,billingCycleDay:25}}));
 await setXBudget(root,{capUsd:70,consoleSpendUsd:60.01,prepaidBalanceUsd:4.99,autoRecharge:false,asOf,...extra});
 return {root,clean:()=>rmSync(root,{recursive:true,force:true})};
}
async function append(root:string,events:any[]){const store=new XFeedStore(root);try{await store.lock(new AbortController().signal);store.load(()=>{});for(const e of events)store.append(e,()=>{})}finally{await store.close()}}
async function cost(root:string,total:number,at:number,oneOff=false){
 let amount=Math.round(total*10000),i=0;
 while(amount){const u=Math.min(amount,2000),id=crypto.randomUUID(),maximum=u/50;expect(Number.isInteger(maximum)).toBe(true);await append(root,[{type:"reserve",reservation:{id,kind:"post",maximum,units:u,at,months:["2026-10"],...(oneOff?{archive:{id:"fixture-bulk",limitUnits:1000000}}:{})}},{type:"response",reservationId:id,settled:{units:u,expectedUnits:u,ids:Array.from({length:maximum},(_,n)=>String(1000+i++ + n)),at}}]);amount-=u}
}
async function history(root:string){for(let i=1;i<=7;i++)await cost(root,i*.05,Date.parse(`2026-10-${String(22-i).padStart(2,"0")}T12:00:00Z`))}
const check=(root:string,extra:any={})=>guardXSpend({dataDir:root,kind:"feed",now,notify,...extra});

test("room uses the smaller cap and prepaid balances, subtracting full ledger spend since the reading",async()=>{
 const f=await fixture();try{await cost(f.root,.25,now-1000);await cost(f.root,.10,Date.parse(asOf)-1000,true);
 expect((await check(f.root)).budget).toMatchObject({roomUsd:4.74,ledgerSinceReadingUsd:.25,oneOffSpendUsd:.1});
 await setXBudget(f.root,{capUsd:70,consoleSpendUsd:60.01,prepaidBalanceUsd:4.99,autoRecharge:true,asOf});
 expect((await check(f.root)).budget.roomUsd).toBe(9.74);
 }finally{f.clean()}
});
test("seven complete Berlin days use the median, a 20 percent buffer and cycle days remaining",async()=>{
 const f=await fixture();try{await history(f.root);await cost(f.root,1,now-1000);await cost(f.root,1,now-1000,true);
 expect((await check(f.root)).budget).toMatchObject({medianDailyFeedUsd:.2,protectedDailyFeedUsd:.24,feedReserveUsd:.72,cycleDaysLeft:3,cycleStart:"2026-09-25",cycleEnd:"2026-10-25"});
 const cycle=Bun.spawnSync([process.execPath,"-e",'import {xBudgetCycle} from "./src/data/x-budget";console.log(JSON.stringify(xBudgetCycle(Date.parse("2026-10-24T23:00:00Z"))));'],{cwd:join(import.meta.dir,".."),env:{ TMPDIR: process.env.TMPDIR!,PATH:process.env.PATH!,HOME:f.root,DESK_DATA_DIR:f.root}});
 expect(cycle.exitCode).toBe(0);expect(cycle.stderr.toString()).toBe("");
 expect(JSON.parse(cycle.stdout.toString())).toMatchObject({today:"2026-10-25",start:"2026-10-25",end:"2026-11-25"});
 }finally{f.clean()}
});
test("the billing cycle starts on the 1st unless the configured day says otherwise, and a bad day is refused",()=>{
 const at=Date.parse("2026-10-22T12:00:00Z");
 config().xFeed={enabled:false};expect(xBudgetCycle(at)).toMatchObject({start:"2026-10-01",end:"2026-11-01",daysLeft:10});
 config().xFeed=undefined;expect(xBudgetCycle(at)).toMatchObject({start:"2026-10-01"});
 config().xFeed={enabled:false,billingCycleDay:22};expect(xBudgetCycle(at)).toMatchObject({start:"2026-10-22",end:"2026-11-22"});
 for(const day of [0,29,1.5]){config().xFeed={enabled:false,billingCycleDay:day};expect(()=>xBudgetCycle(at)).toThrow("X spending budget")}
});
test("one-off maximum protects feed reserve and an allowance approval never overrides that reserve",async()=>{
 const f=await fixture({prepaidBalanceUsd:1});try{await history(f.root);
 expect(await check(f.root,{kind:"one-off",maximumSpendUsd:.3})).toMatchObject({allowed:false,reason:"feed_reserve"});
 expect(await check(f.root,{kind:"one-off",maximumSpendUsd:.3,approval:{by:"Fixture owner",at:new Date(now).toISOString()}})).toMatchObject({allowed:false,reason:"feed_reserve"});
 expect(await check(f.root,{reserveUsd:.1,requestId:crypto.randomUUID()})).toMatchObject({allowed:true});
 }finally{f.clean()}
});
test("cycle allowance requires explicit who and when, recorded in words",async()=>{
 const f=await fixture({capUsd:100,consoleSpendUsd:0,prepaidBalanceUsd:100});try{await cost(f.root,9.9,Date.parse(asOf)-1000,true);
 expect(await check(f.root,{kind:"one-off",maximumSpendUsd:.2})).toMatchObject({allowed:false,reason:"archive_allowance"});
 expect(await check(f.root,{kind:"one-off",maximumSpendUsd:.2,approval:{by:"Fixture owner",at:new Date(now).toISOString()}})).toMatchObject({allowed:true});
 const state=JSON.parse(readFileSync(join(f.root,"x-feed/private/budget-state.json"),"utf8"));expect(state.approvals[0].words).toBe("Fixture owner approved exceeding the cycle archive allowance at 2026-10-22T16:00:00.000Z.");
 }finally{f.clean()}
// The fixture writes 50 reservations, each with its own lock, append and close: 4 to 5 seconds on a busy disk.
},15000);
test("concurrent requests share durable pending holds and native settlements replace them without double-counting",async()=>{
 const f=await fixture({prepaidBalanceUsd:.3});try{
 const a=crypto.randomUUID(),b=crypto.randomUUID();const results=await Promise.all([check(f.root,{requestId:a,reserveUsd:.2}),check(f.root,{requestId:b,reserveUsd:.2})]);
 expect(results.filter(r=>r.allowed)).toHaveLength(1);expect((await check(f.root)).budget.roomUsd).toBe(.1);
 const id=results[0].allowed?a:b;await append(f.root,[{type:"reserve",reservation:{id,kind:"post",maximum:40,units:2000,at:now,months:["2026-10"]}},{type:"response",reservationId:id,settled:{units:50,expectedUnits:0,ids:["123"],at:now}}]);
 expect((await check(f.root)).budget.roomUsd).toBe(.295);
 }finally{f.clean()}
});
test("low room sends one lead-only message per cycle, recording the attempt before an uncertain transport",async()=>{
 const f=await fixture({prepaidBalanceUsd:.5});let sends=0;const leads:string[]=[];try{await history(f.root);
 const send=async(_text:string,_signal:AbortSignal,lead:string)=>{sends++;leads.push(lead);const state=JSON.parse(readFileSync(join(f.root,"x-feed/private/budget-state.json"),"utf8"));expect(Object.values(state.alerts).some((a:any)=>a.outcome==="attempted")).toBe(true);throw Error("fixture uncertain")};
 await check(f.root,{notify:send});await check(f.root,{notify:send});expect(sends).toBe(1);
 const state=JSON.parse(readFileSync(join(f.root,"x-feed/private/budget-state.json"),"utf8"));expect(state.alerts["2026-09-25"].outcome).toBe("uncertain");
 for(let day=22;day<=28;day++)await cost(f.root,.1,Date.parse(`2026-10-${day}T12:00:00Z`));
 await check(f.root,{now:Date.parse("2026-10-29T12:00:00Z"),notify:send});expect(sends).toBe(2);expect(leads).toEqual([leadLink,leadLink]);
 }finally{f.clean()}
});
test("stale private lead copies are rejected by both the guard and setter without rewriting them",async()=>{
 const f=await fixture();try{
  const file=join(f.root,"x-feed/private/budget.json"),values=JSON.parse(readFileSync(file,"utf8"));
  for(const link of [leadLink,"",null,42]){
   const stale=JSON.stringify({...values,leadLink:link});writeFileSync(file,stale);
   await expect(check(f.root)).rejects.toThrow("lead now lives in desk.config.json lead");
   await expect(setXBudget(f.root,values)).rejects.toThrow("lead now lives in desk.config.json lead");
   expect(readFileSync(file,"utf8")).toBe(stale);
  }
 }finally{f.clean()}
});
test("an unset desk lead preserves allowed and refused spending decisions without a send",async()=>{
 config().lead="";
 const f=await fixture({prepaidBalanceUsd:.5});let sends=0;
 try{
  await history(f.root);
  for(const balance of [.5,0]){
   await setXBudget(f.root,{capUsd:70,consoleSpendUsd:60.01,prepaidBalanceUsd:balance,autoRecharge:false,asOf});
   for(let i=0;i<2;i++)expect(await check(f.root,{notify:async()=>{sends++;return "accepted"}})).toMatchObject({allowed:balance>0,reason:balance>0?"allowed":"room_exhausted",budget:{configured:true,roomUsd:balance}});
  }
  expect(sends).toBe(0);
  const alert=JSON.parse(readFileSync(join(f.root,"x-feed/private/budget-state.json"),"utf8")).alerts["2026-09-25"];
  expect(alert).toMatchObject({outcome:"failed",reason:"X budget alert lead is not configured; set lead in desk.config.json to an HTTPS Coplora conversation or chat link."});
 }finally{f.clean()}
});
test("budget updates store no lead and alerts use the current desk lead",async()=>{
 const f=await fixture();try{
  const file=join(f.root,"x-feed/private/budget.json"),values={capUsd:70,consoleSpendUsd:60.01,prepaidBalanceUsd:4.99,autoRecharge:false,asOf};
  await setXBudget(f.root,values);
  expect(Object.hasOwn(JSON.parse(readFileSync(file,"utf8")),"leadLink")).toBe(false);
  const replacement=leadLink.replace("/claude/","/codex/");config().lead=replacement;
  await history(f.root);await setXBudget(f.root,{...values,prepaidBalanceUsd:.5});
  let sends=0;
  await check(f.root,{notify:async(_text:string,_signal:AbortSignal,lead:string)=>{sends++;expect(lead).toBe(replacement);return "accepted"}});
  expect(sends).toBe(1);
  expect(JSON.parse(readFileSync(join(f.root,"x-feed/private/budget-state.json"),"utf8")).alerts["2026-09-25"].outcome).toBe("accepted");
 }finally{f.clean()}
});
test("missing or exhausted budget stops the collector with a saved budget status and zero provider dispatch",async()=>{
 for(const missing of [true,false]){const root=mkdtempSync(join(tmpdir(),"desk-x-budget-missing-"));let requests=0;try{
 if(!missing)await setXBudget(root,{capUsd:70,consoleSpendUsd:60.01,prepaidBalanceUsd:0,autoRecharge:false,asOf});
 const result=await collectX({dataDir:root,settings:{enabled:true,handles:["fixture_a"],monthlyBudgetUsd:40,cadenceMinutes:8},wallNow:()=>now,getToken:()=>"synthetic-budget-credential",fetch:(async()=>{requests++;throw Error("Provider dispatch forbidden")}) as unknown as typeof fetch});
 expect(result).toMatchObject({status:"budget",requests:0,spendGuard:{reason:missing?"budget_unconfigured":"room_exhausted"}});expect(requests).toBe(0);
 if(missing)expect(result.spendGuard!.message).toContain("bun scripts/x-budget.ts set");
 expect(JSON.parse(readFileSync(join(root,"x-feed/private/budget-state.json"),"utf8")).lastStatus.reason).toBe(missing?"budget_unconfigured":"room_exhausted");
 }finally{rmSync(root,{recursive:true,force:true})}}
});
test("count and backfill paid paths cannot dispatch without the same configured guard",async()=>{
 const root=mkdtempSync(join(tmpdir(),"desk-x-budget-paths-"));let paid=0;try{
 const read={handle:"fixture_a",start:"2024-01-01T00:00:00Z",end:"2024-02-01T00:00:00Z",archiveId:"fixture-guard",maxSpendUsd:10,exportFile:join(root,"posts.jsonl")};
 const wire=(async(input:any)=>{if(new URL(input).hostname==="console.x.com")return Response.json(tariff);paid++;throw Error("No paid provider dispatch")}) as typeof fetch;
 expect(await countArchive(read,{dataDir:root,wallNow:()=>now,getToken:()=>"synthetic-budget-credential",fetch:wire})).toMatchObject({status:"budget",spendGuard:{reason:"budget_unconfigured"}});
 expect(await runXArchive({dataDir:root,wallNow:()=>now,backfill:{handles:["fixture_a"],startTime:read.start,archive:{id:read.archiveId,budgetUsd:10,endTime:read.end}},fetch:wire})).toMatchObject({status:"budget",spendGuard:{reason:"budget_unconfigured"}});expect(paid).toBe(0);
 }finally{rmSync(root,{recursive:true,force:true})}
});
test("host pacing happens before a paid hold and rechecks room before dispatch",async()=>{
 const f=await fixture({capUsd:100,consoleSpendUsd:0,prepaidBalanceUsd:100});let at=now,paid=0,waited=false;
 try{
  const result=await collectX({dataDir:f.root,settings:{enabled:true,handles:["fixture_a"],monthlyBudgetUsd:40,cadenceMinutes:8},wallNow:()=>now,getToken:()=>"synthetic-budget-credential",
   httpPolicy:{stateDir:join(f.root,"http"),now:()=>at,sleep:async(ms)=>{
    waited=true;const rows=readdirSync(join(f.root,"x-feed/records")).filter(n=>/^\d{10}\.json$/.test(n)).map(n=>JSON.parse(readFileSync(join(f.root,"x-feed/records",n),"utf8")));expect(rows.filter(r=>r.event.type==="reserve")).toHaveLength(1);
    await setXBudget(f.root,{capUsd:100,consoleSpendUsd:0,prepaidBalanceUsd:0,autoRecharge:false,asOf});at+=ms;
   }},
   fetch:(async()=>{paid++;return Response.json({data:{id:"123",username:"fixture_a"}})}) as unknown as typeof fetch});
  expect(waited).toBe(true);expect(paid).toBe(1);expect(result).toMatchObject({status:"budget",requests:1,spendGuard:{reason:"room_exhausted"}});
  expect(JSON.parse(readFileSync(join(f.root,"x-feed/private/budget-state.json"),"utf8")).pending).toEqual({});
 }finally{f.clean()}
});
test("ordinary historical backfill is bulk work and cannot consume the protected feed room",async()=>{
 const f=await fixture();let paid=0;
 try{
  const result=await collectX({dataDir:f.root,backfill:{handles:["fixture_a"],startTime:new Date(now-86400000).toISOString()},settings:{enabled:true,handles:["fixture_a"],monthlyBudgetUsd:40,cadenceMinutes:8},wallNow:()=>now,getToken:()=>"synthetic-budget-credential",fetch:(async()=>{paid++;throw Error("No dispatch")}) as unknown as typeof fetch});
  expect(result).toMatchObject({status:"budget",requests:0,spendGuard:{reason:"room_exhausted"}});expect(paid).toBe(0);
 }finally{f.clean()}
});
test("a detected provider block page stops the token cleanly without retrying another account",async()=>{
 const f=await fixture();let paid=0;
 try{
  const result=await collectX({dataDir:f.root,httpPolicy:{stateDir:join(f.root,"http")},settings:{enabled:true,handles:["fixture_a","fixture_b"],monthlyBudgetUsd:40,cadenceMinutes:8},wallNow:()=>now,getToken:()=>"synthetic-budget-credential",fetch:(async()=>{paid++;return new Response("<html><title>Access denied</title></html>",{headers:{"content-type":"text/html"}})}) as unknown as typeof fetch});
  expect(result).toMatchObject({status:"partial",stopReason:"provider_request_rejected",requests:1,uncertainUnits:100});expect(paid).toBe(1);
 }finally{f.clean()}
});
test("all repository X payment dispatches stay inside the two guarded choke points",()=>{
 const found=Bun.spawnSync(["rg","-l","api\\.(?:x|twitter)\\.com","src","scripts","-g","*.ts"]).stdout.toString().trim().split("\n").sort();
 expect(found).toEqual(["scripts/archive-x-counts.ts","src/data/x-feed.ts"]);
 for(const file of found){
  const ast=ts.createSourceFile(file,readFileSync(file,"utf8"),ts.ScriptTarget.Latest,true);let paid=0;
  const visit=(node:ts.Node)=>{
   if(ts.isCallExpression(node)&&/fetch/i.test(node.expression.getText(ast))&&/authorization\s*:/.test(node.arguments[1]?.getText(ast)??"")){
    paid++;expect(node.expression.getText(ast)).toBe("politeFetch");
    const policy=node.arguments[2];expect(policy&&ts.isObjectLiteralExpression(policy)).toBe(true);
    const hook=policy&&ts.isObjectLiteralExpression(policy)?policy.properties.find(p=>p.name?.getText(ast)==="beforeRequest"):undefined;
    expect(hook&&ts.isPropertyAssignment(hook)).toBe(true);
    const body=hook?.getText(ast)??"";expect(body).toContain("await guardXSpend(");expect(body).toContain("!spendGuard.allowed");
    expect(body.indexOf("await guardXSpend(")).toBeLessThan(body.indexOf('type:'));
   }
   ts.forEachChild(node,visit);
  };visit(ast);expect(paid).toBe(1);
 }
 for(const file of ["scripts/archive-x.ts","scripts/backfill-x.ts"]){expect(readFileSync(file,"utf8")).toContain("await guardXSpend(")}
});

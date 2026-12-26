import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const repo=resolve(import.meta.dir,"..");
test("same real stdio connector rereads cap increases/decreases, rejects invalid config and preserves usage without network",async()=>{
 const root=mkdtempSync(join(tmpdir(),"desk-live-budget-")),data=join(root,"desk"),file=join(data,"desk.config.json"),attempts=join(root,"network-attempts.txt"),identity=join(root,"connector.json");
 const client=new Client({name:"live-budget-proof",version:"1"});
 const records:unknown[]=[];
 mkdirSync(join(data,"logs"),{recursive:true});writeFileSync(attempts,"");
 const settings={dataDir:join(root,"ignored-private-redirect"),benchmark:"SPY",marketdata:{dailyBudget:8,reserveFloor:10,mode:"cached"},xFeed:{enabled:false}};
 const setCap=(cap:number)=>writeFileSync(file,JSON.stringify({...settings,marketdata:{...settings.marketdata,dailyBudget:cap}}));
 setCap(8);
 // A fixed depleted provider balance allows the daily-cap gate to be exercised
 // on both sides of used credits without ever reserving or requesting a credit.
 const usage=JSON.stringify({at:new Date().toISOString(),id:"synthetic-usage",path:"/v1/options/chain/AAA/",status:200,consumed:5,remaining:0,reset:new Date(Date.now()+3600000).toISOString()})+"\n";
 const ledger=join(data,"logs","marketdata.jsonl");writeFileSync(ledger,usage);
 const transport=new StdioClientTransport({command:process.execPath,args:["--preload","./test/fixtures/marketdata-live-budget-preload.ts","src/server.ts"],cwd:repo,
  env:{ TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!,PATH:process.env.PATH!,HOME:root,DESK_DATA_DIR:data,OML_DIR:join(root,"absent-legacy"),DESK_ENV_FILE:join(root,"absent.env"),LIVE_BUDGET_ATTEMPTS:attempts,LIVE_BUDGET_IDENTITY:identity},stderr:"pipe"});
 try {
  await client.connect(transport);const pid=transport.pid;expect(pid).toBeGreaterThan(0);
  const start=JSON.parse(readFileSync(identity,"utf8"));expect(start.pid).toBe(pid);expect(start.realCredentials).toBe(false);
  const args={symbol:"AAA",relativeValue:true};
  const call=async(phase:string,fetch=false)=>{
   expect(transport.pid).toBe(pid);
   const request={name:"option_chain",arguments:{...args,fetch}},result=await client.callTool(request);
   records.push({phase,at:new Date().toISOString(),pid:transport.pid,request,result});
   expect(readFileSync(ledger,"utf8")).toBe(usage);expect(readFileSync(attempts,"utf8")).toBe("");
   return result;
  };
  const parsed=(result:any)=>{expect(result.isError).toBeFalsy();return JSON.parse(result.content[0].text);};
  for(const [phase,cap] of [["initial",8],["increase",12],["decrease",4]] as const) {
   setCap(cap);
   const report=parsed(await call(phase));expect(report.budget).toMatchObject({budget:cap,usedLast24h:5,inFlight:0,reserveFloor:10,providerRemaining:0});
   const admission=parsed(await call(`${phase}-admission`,true));expect(admission.budget.budget).toBe(cap);
   expect(admission.rows[0].refreshUnavailable).toContain(cap<5?"budget used (5/4":"below the configured reserve");
  }
  // Other fields stay cached even while the cap changes at this same path.
  writeFileSync(file,JSON.stringify({...settings,marketdata:{dailyBudget:15,reserveFloor:0,mode:"live"}}));
  expect(parsed(await call("other-settings-stay-cached")).budget).toMatchObject({budget:15,reserveFloor:10});
  const defaults=JSON.parse(readFileSync(join(repo,"desk.config.json"),"utf8")).marketdata.dailyBudget;
  for(const [phase,value] of [["omitted-cap",{marketdata:{}}],["omitted-section",{}]] as const) {
   writeFileSync(file,JSON.stringify(value));expect(parsed(await call(phase)).budget.budget).toBe(defaults);
  }
  rmSync(file);expect(parsed(await call("missing-private-config")).budget.budget).toBe(defaults);
  const invalid=["{",'null','[]','{"marketdata":null}','{"marketdata":[]}','{"marketdata":{"dailyBudget":null}}','{"marketdata":{"dailyBudget":"12"}}','{"marketdata":{"dailyBudget":-1}}','{"marketdata":{"dailyBudget":1.5}}','{"marketdata":{"dailyBudget":1e400}}','{"marketdata":{"dailyBudget":9007199254740992}}'];
  for(const [i,value] of invalid.entries()) {
   writeFileSync(file,value);
   for(const fetch of [false,true]) {
    const result=await call(`invalid-${i}${fetch?"-admission":""}`,fetch);expect(result.isError).toBe(true);
    expect((result.content as any[])[0].text).toContain("MarketData daily cap unavailable");
   }
  }
  rmSync(file);mkdirSync(file);
  const unreadable=await call("unreadable-config-directory");expect(unreadable.isError).toBe(true);expect((unreadable.content as any[])[0].text).toContain("MarketData daily cap unavailable");
  rmSync(file,{recursive:true});setCap(20);
  expect(parsed(await call("recovered-config")).budget).toMatchObject({budget:20,usedLast24h:5,inFlight:0,reserveFloor:10});
  expect(readFileSync(ledger,"utf8")).toBe(usage);expect(readFileSync(attempts,"utf8")).toBe("");
  const proof=process.env.LIVE_BUDGET_PROOF_DIR;
  if(proof) {
   mkdirSync(proof,{recursive:true});
   writeFileSync(join(proof,"same-connector-evidence.json"),JSON.stringify({connector:start,records,usageBefore:usage,usageAfter:readFileSync(ledger,"utf8"),networkAttempts:[],providerCalls:0,reservationsBefore:0,reservationsAfter:0,temporaryConfigurationOnly:true},null,2));
  }
 } finally { await client.close();rmSync(root,{recursive:true,force:true}); }
},30000);

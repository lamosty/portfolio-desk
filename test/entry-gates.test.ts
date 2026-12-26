import { syntheticCheckPair, writeCheckPair } from "./fixtures/check-pair";
import { expect, test } from 'bun:test';
import { mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const root=join(import.meta.dir,'..');
const common={...syntheticCheckPair,symbol:'AAA',action:'buy',thesis:'Synthetic results-gated entry plan',model:'Synthetic test model',entryMin:95,entryMax:105,fillBy:'2026-09-25'};
function publish(dir:string,day:number){
 writeFileSync(join(dir,'control.json'),JSON.stringify({now:`2026-09-${day}T15:00:00Z`}));
 const rows=Array.from({length:day-20},(_,i)=>({date:`2026-09-${21+i}`,open:i===4?110:100,high:i===4?111:101,low:i===4?109:99,close:i===4?110:100,volume:100}));
 for(const s of ['aaa','spy'])writeFileSync(join(dir,'market-history',s+'.json'),JSON.stringify({series:{TRADES:s==='spy'?rows.map(r=>({...r,open:500,high:501,low:499,close:500})):rows}}));
}
async function fixture(run:(call:(name:string,args?:any)=>Promise<any>,dir:string,client:Client)=>Promise<void>){
 const dir=mkdtempSync(join(tmpdir(),'desk-entry-gates-'));mkdirSync(join(dir,'market-history'));mkdirSync(join(dir,'cache/bars'),{recursive:true});
 writeFileSync(join(dir,'desk.config.json'),JSON.stringify({benchmark:'SPY',marketdata:{dailyBudget:100,reserveFloor:0}}));publish(dir,21);writeCheckPair(dir,['AAA']);
 const c=new Client({name:'entry-gates',version:'1'});await c.connect(new StdioClientTransport({command:process.execPath,args:['test/fixtures/entry-gates-probe.ts',dir],cwd:root,env:{ TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!,PATH:process.env.PATH!,HOME:dir,DESK_IBKR_CLIENT_ID:'41'},stderr:'pipe'}));
 try{await run(async(name,args={})=>{const r=await c.callTool({name,arguments:args});expect(r.isError,JSON.stringify(r.content)).toBeFalsy();return JSON.parse((r.content as any)[0].text);},dir,c);}finally{await c.close();rmSync(dir,{recursive:true,force:true});}
}
const row=(score:any,id:string)=>score.recent.find((r:any)=>r.id===id);
test('public date gate retains early price observations, then enters at the first eligible touch',async()=>{
 await fixture(async(call,dir)=>{
 const {logged}=await call('log_idea',{...common,entryNotBefore:'2026-09-24'});publish(dir,22);
 let s=await call('scoreboard');expect(row(s,logged)).toMatchObject({fill:'pending',sessions:0,entryGate:{entryNotBefore:'2026-09-24',status:'waiting_for_date',priceObservations:[{date:'2026-09-22',close:100,beforeNotBefore:true}]}});expect(s.summary.all.now).toBeUndefined();
 const waiting=await call('whats_new',{detail:true,peek:true});expect(waiting.openIdeas.ideas[0].entry.gate.status).toBe('waiting_for_date');expect(waiting.ideasLogged[0].entryGate.status).toBe('waiting_for_date');
 publish(dir,25);s=await call('scoreboard');expect(row(s,logged)).toMatchObject({fill:'filled',fillDate:'2026-09-24',nowPct:10,sessions:1,entryGate:{status:'entered'}});expect(s.summary.all.now.avgPct).toBe(10);
 });
});
test('public non-price gate requires an amendment and starts from the confirmed entry, not the earlier touch',async()=>{
 await fixture(async(call,dir)=>{
 const {logged}=await call('log_idea',{...common,entryNotBefore:'2026-09-22',entryCondition:'Results: recurring growth at least 7%'});publish(dir,23);
 let s=await call('scoreboard');expect(row(s,logged)).toMatchObject({fill:'pending',entryGate:{status:'awaiting_confirmation',note:'Price reached, condition awaiting confirmation.'}});expect(row(s,logged).nowPct).toBeUndefined();
 const amendment=await call('log_idea',{symbol:'AAA',action:'buy',thesis:'Synthetic results condition checked',amends:logged,entryConditionConfirmed:true,model:'Synthetic test model'});
 publish(dir,25);s=await call('scoreboard');expect(row(s,logged)).toMatchObject({fillDate:'2026-09-24',nowPct:10,entryGate:{status:'entered',entryCondition:'Results: recurring growth at least 7%',confirmedAt:'2026-09-23T15:00:00.000Z'}});
 expect(row(s,amendment.logged).amends).toBe(logged);expect(s.summary.all.now).toMatchObject({n:1,avgPct:10});
 const w=await call('whats_new',{detail:true,peek:true});expect(w.openIdeas.ideas[0].entry.gate.status).toBe('entered');
 });
});
test('public gate amendment demotes an earlier hypothetical touch while preserving the append-only history',async()=>{
 await fixture(async(call,dir)=>{
 const {logged}=await call('log_idea',{...common,fillBy:'2026-09-22'});publish(dir,22);expect(row(await call('scoreboard'),logged).fillDate).toBe('2026-09-22');
 const original=readFileSync(join(dir,'ideas.jsonl'),'utf8');await call('log_idea',{symbol:'AAA',action:'buy',thesis:'Synthetic added results gate',amends:logged,entryNotBefore:'2026-09-24',fillBy:'2026-09-25'});
 const s=await call('scoreboard');expect(row(s,logged)).toMatchObject({fill:'pending',entryGate:{status:'waiting_for_date'}});expect(row(s,logged).fillDate).toBeUndefined();expect(s.summary.all.now).toBeUndefined();expect(readFileSync(join(dir,'ideas.jsonl'),'utf8').startsWith(original)).toBe(true);
 publish(dir,25);expect(row(await call('scoreboard'),logged)).toMatchObject({fillDate:'2026-09-24',nowPct:10,entryGate:{fillBy:'2026-09-25',status:'entered'}});
 });
});
test('public deadline cancels an unconfirmed gate and keeps actual owner execution evidence',async()=>{
 await fixture(async(call,dir)=>{
 const {logged}=await call('log_idea',{...common,origin:'owner',fillBy:'2026-09-23',entryCondition:'Issuer leverage review passed'});
 publish(dir,25);mkdirSync(join(dir,'flex'));writeFileSync(join(dir,'flex/trades-latest.xml'),'<FlexStatement accountId="SYNTHETIC" fromDate="20260921" toDate="20260925"><Trade symbol="AAA" assetCategory="STK" currency="USD" tradeDate="20260922" buySell="BUY" quantity="1" tradePrice="100" fifoPnlRealized="0" fxRateToBase="1"/></FlexStatement>');
 const s=await call('scoreboard',{period:'all'});expect(row(s,logged)).toMatchObject({fill:'not_filled',acted:'candidate_match',entryGate:{status:'expired'}});expect(s.ownerTrading.coverage.executions).toBe(1);expect(s.summary.all.now).toBeUndefined();
 });
});
test('public gated option keeps forLogIdea reference legs and a confirmed fresh amendment settles its expiry payoff',async()=>{
 await fixture(async(call,dir)=>{
 const calc=await call('options_calc',{symbol:'AAA',strategy:'long_call',strike:100,expiration:'2026-09-25'});
 expect(calc.forLogIdea.legs[0].price).toBe(1.95);
 const {logged}=await call('log_idea',{...common,...calc.forLogIdea,action:'long_call',entryNotBefore:'2026-09-24',entryCondition:'Issuer results review passed'});
 publish(dir,22);let s=await call('scoreboard');expect(row(s,logged)).toMatchObject({fill:'pending',entryGate:{status:'waiting_for_date'},pendingEntry:{expiry:'2026-09-25',referenceLegs:calc.forLogIdea.legs}});expect(s.summary.all.options).toBeUndefined();
 publish(dir,24);const fresh=await call('options_calc',{symbol:'AAA',strategy:'long_call',strike:100,expiration:'2026-09-25'});
 await call('log_idea',{symbol:'AAA',action:'long_call',thesis:'Synthetic condition checked with freshly quoted legs',amends:logged,entryConditionConfirmed:true,price:100,...fresh.forLogIdea});publish(dir,25);
 s=await call('scoreboard');expect(s.summary.all.options).toMatchObject({settled:1,avgReturnOnRiskPct:412.8});expect(row(s,logged).option).toBeUndefined();expect(row(s,logged).pendingEntry.pricedAmendment).toBeDefined();expect(row(s,logged).entryGate).toMatchObject({status:'entered',enteredOn:'2026-09-24'});
 const handoff=await call('whats_new',{detail:true,peek:true,since:'2026-09-20T00:00:00Z'});expect(handoff.ideasLogged.find((i:any)=>i.id===logged).entryGate.status).toBe('entered');
});
});

test('public gated option refuses activation without an explicit current underlying price, never using a pre-gate close',async()=>{
 await fixture(async(call,dir,client)=>{
  const calc=await call('options_calc',{symbol:'AAA',strategy:'long_call',strike:100,expiration:'2026-09-25'});
  const {logged}=await call('log_idea',{...common,...calc.forLogIdea,action:'long_call',entryNotBefore:'2026-09-24',entryCondition:'Issuer review passed'});
  publish(dir,23);
  writeFileSync(join(dir,'control.json'),JSON.stringify({now:'2026-09-24T15:00:00Z',underlying:120}));
  const fresh=await call('options_calc',{symbol:'AAA',strategy:'long_call',strike:100,expiration:'2026-09-25'});
  expect(fresh.underlying).toBe(120);expect(fresh.forLogIdea.legs[0].price).toBe(21);
  const amendment={symbol:'AAA',action:'long_call',thesis:'Synthetic condition confirmation',amends:logged,entryConditionConfirmed:true,...fresh.forLogIdea};
  const missing=await client.callTool({name:'log_idea',arguments:amendment});
  expect(missing.isError).toBe(true);
  expect(JSON.stringify(missing.content)).toContain('explicit current underlying price in price');
  const outside=await client.callTool({name:'log_idea',arguments:{...amendment,price:120}});
  expect(outside.isError).toBe(true);
  expect(JSON.stringify(outside.content)).toContain('within the entry band');
  const stored=readFileSync(join(dir,'ideas.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line));
  expect(stored).toHaveLength(1);expect(stored[0]).toMatchObject({entryMin:95,entryMax:105,pendingEntry:true,legs:calc.forLogIdea.legs});
  const stock=JSON.parse(readFileSync(join(dir,'market-history/aaa.json'),'utf8'));
  stock.series.TRADES.push(...['2026-09-24','2026-09-25'].map(date=>({date,open:110,high:111,low:109,close:110,volume:100})));
  writeFileSync(join(dir,'market-history/aaa.json'),JSON.stringify(stock));
  writeFileSync(join(dir,'control.json'),JSON.stringify({now:'2026-09-25T23:00:00Z'}));
  const s=await call('scoreboard');expect(row(s,logged).option).toBeUndefined();expect(s.summary.all.options).toBeUndefined();
 });
});


test('public ungated plans retain the original prospective band grading',async()=>{
 await fixture(async(call,dir)=>{
  const {logged}=await call('log_idea',common);publish(dir,25);
  const s=await call('scoreboard');expect(row(s,logged)).toMatchObject({fill:'filled',fillDate:'2026-09-22',entryPrice:100,sessions:3,nowPct:10,nowVsBenchPct:10});
  expect(row(s,logged).entryGate).toBeUndefined();expect(s.summary.all.now).toMatchObject({n:1,avgPct:10});
 });
});
test('public confirmation rejects a new-plan assertion, a future gate and a cancelled deadline',async()=>{
 await fixture(async(call,dir,client)=>{
  expect((await client.callTool({name:'log_idea',arguments:{...common,entryCondition:'Results checked',entryConditionConfirmed:true}})).isError).toBe(true);
  const {logged}=await call('log_idea',{...common,entryNotBefore:'2026-09-24',entryCondition:'Results checked'});
  publish(dir,22);
  expect((await client.callTool({name:'log_idea',arguments:{symbol:'AAA',action:'buy',thesis:'Synthetic premature confirmation',amends:logged,entryConditionConfirmed:true}})).isError).toBe(true);
  publish(dir,25);
  const cancelled=await call('log_idea',{...common,entryCondition:'Results checked',fillBy:'2026-09-25'});
  writeFileSync(join(dir,'control.json'),JSON.stringify({now:'2026-09-28T15:00:00Z'}));
  expect((await client.callTool({name:'log_idea',arguments:{symbol:'AAA',action:'buy',thesis:'Synthetic late confirmation',amends:cancelled.logged,entryConditionConfirmed:true}})).isError).toBe(true);
 });
});


test('public fresh quotes respect results gates and remain price observations until eligible',async()=>{
 await fixture(async(call,dir)=>{
  const future=await call('log_idea',{...common,entryNotBefore:'2026-09-24'});
  const condition=await call('log_idea',{...common,entryNotBefore:'2026-09-22',entryCondition:'Issuer review passed'});
  const dateOnly=await call('log_idea',{...common,entryNotBefore:'2026-09-22'});
  writeFileSync(join(dir,'control.json'),JSON.stringify({now:'2026-09-22T15:00:00Z',quote:true}));
  const w=await call('whats_new',{detail:true,peek:true}), get=(id:string)=>w.openIdeas.ideas.find((i:any)=>i.id===id);
  expect(get(future.logged).entry).toMatchObject({status:'pending',gate:{status:'waiting_for_date'},priceObservation:{price:100,beforeNotBefore:true}});
  expect(get(condition.logged).entry).toMatchObject({status:'pending',gate:{status:'awaiting_confirmation',note:'Price reached, condition awaiting confirmation.'}});
  expect(get(dateOnly.logged).entry).toMatchObject({status:'traded',gate:{status:'entered'}});
  const s=await call('scoreboard');expect(row(s,dateOnly.logged).nowPct).toBeUndefined();expect(s.summary.all.now).toBeUndefined();
 });
});

test('an explicit event-only share amendment clears inherited bands and waits for confirmation', async () => {
 await fixture(async(call,dir)=>{
  const {logged}=await call('log_idea',{...common,entryCondition:'Synthetic washout and business check'});
  const changed=await call('log_idea',{symbol:'AAA',action:'buy',thesis:'Synthetic event replaces the former entry band',amends:logged,clearEntryBounds:true});
  const saved=readFileSync(join(dir,'ideas.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line));
  expect(saved.at(-1).entryMin).toBeUndefined();expect(saved.at(-1).entryMax).toBeUndefined();
  expect(saved[0]).toMatchObject({entryMin:95,entryMax:105});
  publish(dir,23);expect(row(await call('scoreboard'),changed.logged)).toMatchObject({fill:'pending',entryGate:{status:'awaiting_confirmation'}});
  await call('log_idea',{symbol:'AAA',action:'buy',thesis:'Synthetic event is now checked',amends:changed.logged,entryConditionConfirmed:true});
  publish(dir,25);
  const stock=JSON.parse(readFileSync(join(dir,'market-history/aaa.json'),'utf8'));
  Object.assign(stock.series.TRADES.find((b:any)=>b.date==='2026-09-24'),{open:110,high:111,low:109,close:110});
  writeFileSync(join(dir,'market-history/aaa.json'),JSON.stringify(stock));
  expect(row(await call('scoreboard'),logged)).toMatchObject({observationDate:'2026-09-24',entryPrice:110,nowPct:0,entryGate:{status:'entered'}});
 });
});

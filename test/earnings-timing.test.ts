import { expect,test } from 'bun:test';
import { mkdtempSync,readFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const input={symbol:'AAA',fiscal:'2026Q3',reportDate:'2026-10-08',sourceUrl:'https://issuer.example/calendar'};
async function connect(dir:string){const c=new Client({name:'earnings-timing',version:'1'});await c.connect(new StdioClientTransport({command:process.execPath,args:['test/fixtures/earnings-facts-probe.ts',dir],cwd:join(import.meta.dir,'..'),env:{ TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!,PATH:process.env.PATH!,HOME:dir,DESK_IBKR_CLIENT_ID:'41'},stderr:'pipe'}));return c;}
async function call(c:Client,name:string,args:any){const r=await c.callTool({name,arguments:args});expect(r.isError,JSON.stringify(r.content)).toBeFalsy();return JSON.parse((r.content as any)[0].text);}
const unknown={status:'unknown',note:'Date confirmed, time not stated.'};
test('public issuer date without a stated release time persists as unknown across earnings and expiry views',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'desk-earnings-timing-'));let c=await connect(dir);
 try{
  expect(await call(c,'confirm_earnings',input)).toMatchObject({reportTime:'unknown',dateStatus:'confirmed',issuerTiming:unknown});
  expect(JSON.parse(readFileSync(join(dir,'desk/earnings-confirmations/AAA-2026Q3.json'),'utf8')).reportTime).toBe('unknown');
  await c.close();c=await connect(dir);
  const e=await call(c,'earnings',{symbol:'AAA'});expect(e.upcoming[0]).toMatchObject({reportTime:'unknown',reportDate:'2026-10-08',dateStatus:'confirmed',issuerTiming:unknown,providerDate:{reportDate:'2026-10-19',reportTime:'during market hours',dateStatus:'estimated'}});
  const expected={time:'unknown',date:'2026-10-08',dateStatus:'confirmed',issuerTiming:unknown};
  expect((await call(c,'symbol',{symbol:'AAA',withOptions:true})).options.nextEarnings).toMatchObject(expected);
  expect((await call(c,'option_chain',{symbol:'AAA',expiration:'2026-10-16',side:'call'})).earningsBeforeExpiry[0]).toMatchObject(expected);
  expect((await call(c,'options_calc',{symbol:'AAA',strategy:'long_call',strike:100,expiration:'2026-10-16'})).earningsBeforeExpiry[0]).toMatchObject(expected);
  expect((await call(c,'whats_new',{peek:true,detail:true})).holdingEarningsNext10d[0]).toMatchObject(expected);
  expect((await call(c,'whats_new',{peek:true})).holdingEarningsNext10d[0]).toMatchObject({symbol:'AAA',date:'2026-10-08',dateStatus:'confirmed',time:'unknown'});
  const income=await call(c,'option_chain',{symbols:['AAA'],income:'short_put',expiryFrom:'2026-10-15',expiryTo:'2026-10-30',fetch:true});expect(income.rows[0].contracts[0].earningsBeforeExpiry[0]).toMatchObject(expected);
 }finally{await c.close();rmSync(dir,{recursive:true,force:true});}
});
test('public issuer CET clock during daylight saving retains the printed label and both possible local times',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'desk-earnings-zone-'));let c=await connect(dir);
 try{
  const args={...input,reportDate:'2026-10-14',reportTime:'unknown',issuerTime:'07:00',issuerTimeZone:'CET'};
  const confirmation=await call(c,'confirm_earnings',args);
  expect(confirmation.issuerTiming).toMatchObject({status:'ambiguous',printedTime:'07:00',printedZone:'CET',localTimeZone:'Europe/Berlin',possibleLocalTimes:[
   {utc:'2026-10-14T06:00:00.000Z',localTime:'2026-10-14T08:00:00+02:00'},
   {utc:'2026-10-14T05:00:00.000Z',localTime:'2026-10-14T07:00:00+02:00'}]});
  const stored=JSON.parse(readFileSync(join(dir,'desk/earnings-confirmations/AAA-2026Q3.json'),'utf8'));expect(stored).toMatchObject(args);
  await c.close();c=await connect(dir);
  const e=await call(c,'earnings',{symbol:'AAA'});expect(e.upcoming[0]).toMatchObject({reportDate:'2026-10-14',reportTime:'unknown',dateStatus:'confirmed'});expect(e.upcoming[0].issuerTiming).toEqual(confirmation.issuerTiming);
  expect((await call(c,'option_chain',{symbol:'AAA',expiration:'2026-10-16',side:'call'})).earningsBeforeExpiry[0].issuerTiming).toEqual(confirmation.issuerTiming);
 }finally{await c.close();rmSync(dir,{recursive:true,force:true});}
});
test('an ambiguous issuer clock keeps a confirmed after-close session and flags only the clock',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'desk-earnings-zone-session-')),c=await connect(dir);
 try{
  await call(c,'confirm_earnings',{...input,reportDate:'2026-10-14',reportTime:'after market close',issuerTime:'07:00',issuerTimeZone:'CET'});
  const row=(await call(c,'earnings',{symbol:'AAA'})).upcoming[0];
  expect(row).toMatchObject({reportDate:'2026-10-14',reportTime:'after market close',issuerClock:'unresolved',issuerTiming:{status:'ambiguous',printedTime:'07:00',printedZone:'CET'}});
  await call(c,'confirm_earnings',{...input,reportDate:'2026-10-14',reportTime:'unknown',issuerTime:'07:00',issuerTimeZone:'CET'});
  expect((await call(c,'earnings',{symbol:'AAA'})).upcoming[0]).toMatchObject({reportTime:'unknown',issuerClock:'unresolved'});
 }finally{await c.close();rmSync(dir,{recursive:true,force:true});}
});
test('public standard-time CET date has one interpretation and a printed unresolvable zone remains labelled',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'desk-earnings-zone-control-')),c=await connect(dir);
 try{
  const standard=await call(c,'confirm_earnings',{...input,reportDate:'2026-11-06',reportTime:'unknown',issuerTime:'07:00',issuerTimeZone:'CET'});
  expect(standard.issuerTiming).toMatchObject({status:'stated',possibleLocalTimes:[{utc:'2026-11-06T06:00:00.000Z',localTime:'2026-11-06T07:00:00+01:00'}]});expect(standard.issuerTiming.possibleLocalTimes).toHaveLength(1);
  const zoneOnly=await call(c,'confirm_earnings',{...input,reportTime:'unknown',issuerTimeZone:'CET'});expect(zoneOnly.issuerTiming).toMatchObject({status:'unknown',note:'Date confirmed, time not stated.',printedZone:'CET'});
  const unresolved=await call(c,'confirm_earnings',{...input,reportTime:'unknown',issuerTime:'07:00',issuerTimeZone:'Issuer local zone'});
  expect(unresolved.issuerTiming).toMatchObject({status:'unresolved',printedTime:'07:00',printedZone:'Issuer local zone'});expect(unresolved.issuerTiming.possibleLocalTimes).toBeUndefined();
 }finally{await c.close();rmSync(dir,{recursive:true,force:true});}
});

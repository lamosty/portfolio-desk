import {mock} from "bun:test";
import {mkdirSync,writeFileSync,readFileSync,readdirSync,existsSync,renameSync,symlinkSync,unlinkSync} from "node:fs";
import {join} from "node:path";
import {createHash} from "node:crypto";
import * as crypto from "node:crypto";
import type {Bar} from "../../src/data/bars";
const root=process.argv[2]!,mode=process.argv[3]!,stage=mode==='canonical-root'?join(root,'copy','market-history'):join(root,'stage');
if(mode.startsWith('temp-'))mock.module('node:crypto',()=>({...crypto,randomUUID:()=>"fixed-test-nonce"}));
process.env.DESK_DATA_DIR=join(root,'copy');process.env.OML_DIR=join(root,'absent');
mkdirSync(join(root,'copy','market-history'),{recursive:true,mode:0o700});mkdirSync(join(root,'copy','cache','bars'),{recursive:true});
const forbidden:string[]=[];const deny=(name:string)=>()=>{forbidden.push(name);throw Error('Forbidden acquisition');};
mock.module('../../src/data/collect-bars',()=>({collectBars:deny('collector')}));
mock.module('../../src/data/marketdata',()=>({dailyOHLCV:deny('paid'),budgetStatus:deny('budget')}));
mock.module('../../src/data/ibkr',()=>({liveSnapshot:deny('account')}));
globalThis.fetch=(async()=>{forbidden.push('fetch');throw Error('Forbidden provider');}) as unknown as typeof fetch;
const BASIS='split-adjusted price; dividends unadjusted';
const calendar:string[]=[];for(let d=Date.parse('2021-07-20');d<=Date.parse('2027-09-01');d+=864e5)if(![0,6].includes(new Date(d).getUTCDay()))calendar.push(new Date(d).toISOString().slice(0,10));
const row=(date:string,symbol:string):Bar=>{const close=symbol==='RSP'?100:200;return {date,open:close,high:close+1,low:close-1,close,volume:1,complete:true,volumeComplete:true,
 provenance:{source:'synthetic-retained',currency:'USD',session:'regular',adjustment:BASIS,fetchedAt:'2030-06-01T22:00:00Z'}};};
const items=['RSP','TLT'].map((symbol,i)=>{
 const first=mode==='short-overlap'&&i===0?'2025-08-01':mode==='exact20'&&i===0?'2025-07-23':mode==='short19'&&i===0?'2025-07-24':'2025-06-20';
 const bars=calendar.filter(d=>d>=first).map(d=>row(d,symbol));
 const raw={symbol,meta:{schemaVersion:2,coverageFrom:first,sources:['synthetic-retained'],adjustment:BASIS,session:'regular'},series:{TRADES:bars}};
 const retainedBytes=JSON.stringify(raw);writeFileSync(join(root,'copy','market-history',symbol.toLowerCase()+'.json'),retainedBytes);
 return {symbol:symbol as 'RSP'|'TLT',expectedFirstDate:first,retainedBytes,identity:{source:'ibkr_contract_details' as const,observedAt:'2030-06-01T15:00:00Z',
 details:{contract:{symbol,secType:'STK' as any,currency:'USD',primaryExch:'ARCA',conId:i+100},stockType:'ETF'},
 adjustment:{basis:BASIS,confirmed:true as const,source:'synthetic-verified-split-only',checkedAt:'2030-06-01T15:00:00Z'}}};
});
if(mode==='identity')items[0]!.identity.details.contract.conId=0;
if(mode==='currency')items[0]!.identity.details.contract.currency='EUR';
if(mode==='future-identity')items[0]!.identity.observedAt='2031-01-01T00:00:00Z';
if(mode==='basis')items[0]!.identity.adjustment.basis='unknown';
if(mode==='retained-basis'){const r=JSON.parse(items[0]!.retainedBytes);r.series.TRADES[0].provenance.adjustment='unknown';items[0]!.retainedBytes=JSON.stringify(r);}
if(mode==='first-date')items[0]!.expectedFirstDate='2025-06-23';
if(mode==='premature-overlap'){const r=JSON.parse(items[0]!.retainedBytes);for(const b of r.series.TRADES)b.provenance.fetchedAt=b.date+'T14:00:00Z';items[0]!.retainedBytes=JSON.stringify(r);}
if(mode.startsWith('retained-incomplete-')){const r=JSON.parse(items[0]!.retainedBytes);r.series.TRADES.find((b:Bar)=>b.date==='2025-07-01').complete=false;items[0]!.retainedBytes=JSON.stringify(r);writeFileSync(join(root,'copy','market-history','rsp.json'),items[0]!.retainedBytes);}
const {stageHistoryPrefix,prefixWindows}=await import('../../src/data/stage-history-prefix');
const {historyBars,bars,historyCoverageFrom}=await import('../../src/data/bars');const {snapshot}=await import('../../src/calc/indicators');
const before=historyBars('RSP'),before400=bars('RSP'),beforeTechnical=snapshot(before400),originalBytes=items[0]!.retainedBytes;
let clock=0,requests=0,opens=0,closes=0,closed=false,swapped=false;let options:any;
const collision=join(stage,'.rsp-raw-1.json.fixed-test-nonce.tmp');let replaced=false;
if(mode==='temp-collision'){mkdirSync(stage,{mode:0o700});writeFileSync(collision,'foreign-original',{mode:0o600});}
const controller=new AbortController();if(mode==='abort-before')controller.abort();
const manifest={version:1 as const,items,calendar:{source:'observed_spy_regular_sessions' as const,symbol:'SPY' as const,observedAt:'2030-06-01T15:00:00Z',sessions:calendar}};
const deps={wallNow:()=>Date.parse('2030-06-01T22:00:00Z'),now:()=>{
 if(['temp-replacement','temp-replacement-live'].includes(mode)&&!replaced&&existsSync(collision)){replaced=true;unlinkSync(collision);writeFileSync(collision,'foreign-replacement',{mode:0o600});if(mode==='temp-replacement')clock=480000;}
 if(mode==='write-expiry'&&existsSync(stage)&&readdirSync(stage).some(x=>x.endsWith('.tmp')))clock=480000;
 if(mode==='root-swap'&&!swapped&&existsSync(stage)&&readdirSync(stage).some(x=>x.endsWith('.tmp'))){swapped=true;renameSync(stage,join(root,'original-stage'));symlinkSync(join(root,'copy','market-history'),stage);}
 return clock;
},open:async(o:any)=>{opens++;options=o;return {get requests(){return requests;},close(){if(!closed){closed=true;closes++;}},daily:async(symbol:string,from:string,to:string)=>{
 requests++;clock+=1000;
 if(mode==='failure')throw Error('synthetic fatal response');
 let rows=calendar.filter(d=>d>=from&&d<=to).map(d=>{const {provenance,complete,volumeComplete,...raw}=row(d,symbol);return raw;});
 if(symbol==='RSP'){
  if(mode==='raw-partial')rows=rows.map(b=>b.date==='2022-01-03'?{...b,partial:true}:b);
  if(mode==='raw-incomplete')rows=rows.map(b=>b.date==='2022-01-03'?{...b,complete:false}:b);
  if(mode==='raw-volume-incomplete')rows=rows.map(b=>b.date==='2022-01-03'?{...b,volumeComplete:false}:b);
  if(mode==='duplicate-partial'&&requests===1)rows.push({...rows[0]!,partial:true} as any);
  if(mode==='retained-incomplete-conflict')rows=rows.map(b=>b.date==='2025-07-01'?{...b,open:100,high:111,low:99,close:110}:b);
  if(mode==='clipped'&&requests===1)rows=rows.slice(1);
  if(mode==='gap')rows=rows.filter(x=>x.date!=='2023-01-03');
  if(mode==='duplicate'&&requests===1)rows.push({...rows[0]!,close:99});
  if(mode==='duplicate-same'&&requests===1)rows.push({...rows[0]!});
  if(mode==='raw-basis')rows=rows.map(b=>({...b,provenance:{source:'synthetic-contradiction',currency:'EUR'}}));
  if(mode==='conflict'||mode==='boundary-plus'||mode==='boundary-minus'||mode==='outside-boundary')rows=rows.map(b=>b.date>=items[0]!.expectedFirstDate?{...b,open:100,low:99,high:mode==='conflict'?111:101,close:mode==='conflict'?110:mode==='boundary-minus'?99.95:mode==='outside-boundary'?100.050001:100.05}:b);
 }
 if(mode==='cancel-late'&&requests===2){controller.abort();await Promise.resolve();}
 if(mode==='wall-late'&&requests===2)clock=480000;
 return rows;
}};}};
const result=await stageHistoryPrefix(manifest,stage,controller.signal,deps);
const files=existsSync(stage)?readdirSync(stage).sort():[];
const rspProposal=join(stage,'rsp-proposal.json');let comparison:any;
if(existsSync(rspProposal)){
 const proposed=JSON.parse(readFileSync(rspProposal,'utf8'));
 const tail=proposed.series.TRADES.filter((b:Bar)=>b.date>=items[0]!.expectedFirstDate);
 writeFileSync(join(root,'copy','market-history','rsp.json'),readFileSync(rspProposal));
 const after=historyBars('RSP'),after400=bars('RSP');
 comparison={exactRawTail:JSON.stringify(tail)===JSON.stringify(JSON.parse(originalBytes).series.TRADES),normalizedTail:JSON.stringify(after.filter(b=>b.date>=items[0]!.expectedFirstDate))===JSON.stringify(before),latest400:JSON.stringify(after400)===JSON.stringify(before400),technical:JSON.stringify(snapshot(after400))===JSON.stringify(beforeTechnical),before:before.length,after:after.length,coverageFrom:historyCoverageFrom('RSP')};
}
console.log(JSON.stringify({mode,result,opens,closes,requests,files,comparison,forbidden,options:options?{deadline:options.deadline,cap:options.timeoutCapMs,max:options.maxRequests,aborted:options.signal.aborted}:null,
 collisionContent:existsSync(collision)?readFileSync(collision,'utf8'):null,
 rspSourceHash:createHash('sha256').update(originalBytes).digest('hex'),retainedSourceUnchanged:mode==='canonical-root'||mode==='root-swap'?readFileSync(join(root,'copy','market-history','rsp.json'),'utf8')===originalBytes:undefined,
 abandonedStageFiles:existsSync(join(root,'original-stage'))?readdirSync(join(root,'original-stage')):undefined,windows:prefixWindows('RSP')}));

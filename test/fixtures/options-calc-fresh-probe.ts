import {seedContractEvidence,contractEvidence,indexContractEvidence} from "./option-contract-evidence";
import { mock } from "bun:test";
import { mkdirSync, writeFileSync, readFileSync, symlinkSync, linkSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { EventName as E } from "@stoqey/ib";
const root=process.argv[2]!,mode=process.argv[3]!;
const detailsOnly = mode === "details-only" || mode === "details-step";
let disconnected = false, qualificationRequests = 0;
process.env.DESK_DATA_DIR=join(root,'desk');process.env.OML_DIR=join(root,'absent');process.env.MARKETDATA_API_TOKEN='synthetic-only';
mkdirSync(join(root,'desk'),{recursive:true});
writeFileSync(join(root,'desk','desk.config.json'),JSON.stringify({benchmark:'SPY',riskFreeRate:.04,ibkr:{timeoutMs:20},marketdata:{mode:mode==='delayed'?'delayed':'cached',dailyBudget:mode==='budget'||mode==='timeout'?2:50,reserveFloor:0}}));
let now=Date.parse(['expiry','session'].includes(mode)?'2026-09-30T19:59:59Z':mode==='last-close'?'2026-10-02T19:58:00Z':'2026-09-30T15:00:00Z');const NativeDate=Date;
globalThis.Date=new Proxy(NativeDate,{construct:(t,args)=>Reflect.construct(t,args.length?args:[now]),get:(t,key)=>key==='now'?()=>now:Reflect.get(t,key)});
const history=join(root,'desk','market-history');mkdirSync(history,{recursive:true});for(const sym of ['aaa','spy'])writeFileSync(join(history,`${sym}.json`),JSON.stringify({series:{TRADES:[{date:'2026-09-29',close:80}]}}));
const expiration=mode==='expiry'?'2026-09-30':'2026-10-30',symbols=[100,110].map(k=>`AAA${expiration.slice(2).replaceAll('-','')}C${String(k*1000).padStart(8,'0')}`);
const admissionFile=mode!=='missing-admission'&&!mode.startsWith('resolution-')&&!detailsOnly?seedContractEvidence(process.env.DESK_DATA_DIR!,symbols,mode==='etf'?'ETF':'COMMON'):undefined;
if(mode==='cross-leg-identity'&&admissionFile){
 const record=JSON.parse(readFileSync(admissionFile,'utf8')),e=record.value[1].resolution;
 e.underlyings[0].contract.conId=777;e.option.underConId=777;e.optionAlternatives[0].underConId=777;e.definitions[0].underConId=777;
 writeFileSync(admissionFile,JSON.stringify(record));
}
if(mode.startsWith('cache-special-')&&admissionFile){
 const special=join(root,'desk','cache','ibkr-market','option-resolution',createHash('sha1').update(symbols[1]!).digest('hex'),createHash('sha1').update('synthetic-special-entry').digest('hex')+'.json');
 if(mode==='cache-special-fifo'){const p=Bun.spawnSync(['mkfifo',special]);if(p.exitCode!==0)throw Error('Synthetic FIFO creation failed');}
 if(mode==='cache-special-symlink')symlinkSync(admissionFile,special);
 if(mode==='cache-special-directory')mkdirSync(special);
 if(mode==='cache-special-hardlink')linkSync(admissionFile,special);
}
if(admissionFile&&['ambiguous-admission','wrong-scope-admission','conflicting-cache','oversized-admission'].includes(mode)){
 const record=JSON.parse(readFileSync(admissionFile,'utf8'));
 for(const row of record.value){const e=row.resolution;if(mode==='ambiguous-admission')e.underlyings.push({...e.underlyings[0],contract:{...e.underlyings[0].contract,conId:999}});if(mode==='wrong-scope-admission')e.underlyings[0].contract.symbol='BBB';if(mode==='conflicting-cache'){e.underlyings[0].contract.conId=777;e.option.underConId=777;e.optionAlternatives[0].underConId=777;e.definitions[0].underConId=777;}}
 if(mode==='conflicting-cache'){
  const conflicting=join(root,'desk','cache','ibkr-market',createHash('sha1').update('conflicting-owned-chain').digest('hex')+'.json');
  writeFileSync(conflicting,JSON.stringify(record));indexContractEvidence(process.env.DESK_DATA_DIR!,symbols,conflicting);
 }
 else writeFileSync(admissionFile,mode==='oversized-admission'?Buffer.alloc(2*1024*1024+1,32):JSON.stringify(record));
}
let brokerAttempts=0;const paths:string[]=[];
let active=0,cancelled=0;
class FakeMarket extends EventEmitter {
 reqMarketDataType(){}
 reqMktData(id:number,c:any){brokerAttempts++;active++;queueMicrotask(()=>{this.emit(E.marketDataType,id,1);if(c.secType==='OPT'&&(mode==='resolution-permission-failure'||detailsOnly)){this.emit(E.error,new Error('Synthetic missing option permission'),354,id);return;}this.emit(E.tickPrice,id,1,c.secType==='STK'?104:2);this.emit(E.tickPrice,id,2,c.secType==='STK'?106:4);if(c.secType==='STK')this.emit(E.tickPrice,id,4,105);else this.emit(E.tickOptionComputation,id,13,0,.3,.5,3,0,.1,.1,-1,105);});}
 cancelMktData(){active--;cancelled++;}
 reqContractDetails(id:number,c:any){queueMicrotask(()=>{if(c.secType==='STK')this.emit(E.contractDetails,id,contractEvidence(symbols[0]!).underlyings[0]);else for(const symbol of symbols)this.emit(E.contractDetails,id,contractEvidence(symbol).option);this.emit(E.contractDetailsEnd,id);});}
 reqSecDefOptParams(id:number){qualificationRequests++;queueMicrotask(()=>{if(mode==='details-step'){this.emit(E.error,new Error('Synthetic security-definition error'),200,id);return;}this.emit(E.securityDefinitionOptionParameter,id,'SMART',101,'AAA','100',[expiration.replaceAll('-','')],[100,110]);this.emit(E.securityDefinitionOptionParameterEnd,id);});}
}
const market=new FakeMarket();
mock.module('../../src/data/ibkr',()=>({liveSnapshot:async()=>{
 if(mode==='enrichment')now+=300001;
 return {fetchedAt:new Date(now).toISOString(),accounts:1,baseCurrency:mode==='fx-overflow'?'EUR':'USD',netLiquidation:mode==='tiny-nav'?1e-308:10000,totalCash:10000,fx:{USD:mode==='fx-overflow'?1e308:1},positions:[],fills:[]};
},...(mode==='adapter'||mode.startsWith('resolution-')||detailsOnly?{withIBKRClient:async(run:(ib:FakeMarket)=>Promise<unknown>)=>{if(disconnected)throw Error('IBKR connection unavailable');const v=await run(market);if(mode==='resolution-late-failure')throw Error('IBKR connection refused after synthetic lost ownership');return v;}}:{})}));
const actualMarket={...await import('../../src/data/ibkr-market')};
if(mode!=='adapter'&&!mode.startsWith('resolution-')&&!detailsOnly)mock.module('../../src/data/ibkr-market',()=>({...actualMarket,ibkrOptionChain:async()=>({unavailable:'synthetic broker discovery unavailable'}),ibkrOptionQuote:async(optionSymbol:string)=>{
 brokerAttempts++;if(!['broker','broker-delayed','mixed-stale'].includes(mode))return {unavailable:'synthetic broker unavailable'};
 const at=new Date(now).toISOString();return {value:{optionSymbol,source:'ibkr',marketDataType:mode==='broker-delayed'?3:1,bid:3,ask:5,iv:.3,underlyingPrice:105,updated:at,
 fieldSources:{bid:'ibkr',ask:'ibkr',iv:'ibkr_model',underlyingPrice:'ibkr_model'},fieldTimes:{bid:at,ask:at,iv:at,underlyingPrice:mode==='mixed-stale'?new Date(now-900000).toISOString():at}}};
},ibkrQuote:async()=>{throw Error('hidden stock request')},cachedIBKRQuote:()=>undefined,ibkrBars:async()=>{throw Error('hidden bars request')}}));
globalThis.fetch=(async(input:RequestInfo|URL)=>{
 const u=new URL(String(input));paths.push(u.pathname+'?'+u.searchParams);
 if(u.pathname.includes('/chain/'))return Response.json({s:'ok',optionSymbol:symbols,expiration:[Date.parse(expiration)/1000,Date.parse(expiration)/1000],side:['call','call'],strike:[100,110],dte:[999,999],underlyingPrice:[80,80],iv:[4,4],delta:[.5,.1],updated:[(now-1200000)/1000,(now-1200000)/1000]});
 if(u.pathname.includes('/earnings/')){if(mode==='last-close')now=Date.parse('2026-10-03T15:00:00Z');return Response.json({s:'no_data'});}
 if(!u.pathname.includes('/options/quotes/'))throw Error('hidden request');
 if(u.searchParams.get('mode')!=='live')throw Error('selected must use live');
 if(mode==='timeout')throw Error('synthetic timeout');
 const optionSymbol=decodeURIComponent(u.pathname.split('/').filter(Boolean).at(-1)!),i=symbols.indexOf(optionSymbol);
 if(i===1&&mode==='advance')now+=300001;if(i===1&&mode==='session')now+=2000;if(i===1&&mode==='expiry')now+=1000;
 const stale=mode==='stale'||mode==='broker-delayed'||mode==='mixed-stale'||mode==='stale-leg'&&i===1;
 const S=mode==='leg-rounding-overflow'?1e307:mode==='totals-overflow'?1e303:mode==='infer'?100:mode==='spread-newest'||mode==='equal-conflict'?105+i:105;
 const bid=i===0?6:2,ask=i===0?8:4;
 return Response.json({s:'ok',optionSymbol:[mode==='wrong-contract'?'BBB261030C00100000':optionSymbol],bid:[mode==='leg-rounding-overflow'?1e307:mode==='totals-overflow'?1e303:mode==='impossible-call'?149:mode==='overflow-mid'?1e308:mode==='crossed'?9:bid],ask:[mode==='leg-rounding-overflow'?1e307:mode==='totals-overflow'?1e303:mode==='impossible-call'?151:mode==='overflow-mid'?1e308:ask],mid:[777],underlyingPrice:[mode==='missing-spot'||mode==='missing-one'&&i===1?null:S],iv:[mode==='infer'?null:mode==='invalid-iv'?1e308:.3],updated:[(now-(stale?900000:mode==='spread-newest'&&i===0?1000:0))/1000]},{headers:{'x-api-ratelimit-consumed':'1'}});
}) as typeof fetch;
if(mode==='stale-cache'){
 const p=join(root,'desk','cache','md');mkdirSync(p,{recursive:true});const url=`https://api.marketdata.app/v1/options/quotes/${symbols[1]}/?mode=live`;
 writeFileSync(join(p,createHash('sha1').update(url).digest('hex')+'.json'),JSON.stringify({at:now,body:{s:'ok',optionSymbol:[symbols[1]],bid:[2],ask:[4],iv:[.3],underlyingPrice:[999],updated:[(now-900000)/1000]}}));
}
if(mode.startsWith('resolution-')){
 const {ibkrOptionChain,cachedOptionResolution}=await import('../../src/data/ibkr-market');
 if(mode==='resolution-producer'||mode==='resolution-exact'){
  const cache=join(root,'desk','cache','ibkr-market');mkdirSync(cache,{recursive:true});
  for(let i=0;i<700;i++)writeFileSync(join(cache,createHash('sha1').update(`unrelated:${i}`).digest('hex')+'.json'),JSON.stringify({value:{last:42}}));
 }
 const result=await ibkrOptionChain('AAA',{expiration,side:'call',strikeRange:mode==='resolution-exact'?[110,110]:[100,110]});
 const row={optionSymbol:symbols[1]!,expiration,strike:110,side:'call' as const,dte:999,underlyingPrice:80,multiplier:100,multiplierSource:'standard_contract_filter' as const};
 const retained=cachedOptionResolution(row,'AAA');
 const index=join(root,'desk','cache','ibkr-market','option-resolution');
 const references=existsSync(index)?readdirSync(index).flatMap(name=>readdirSync(join(index,name))):[];
 console.log(JSON.stringify({result,retained,references,active,cancelled,brokerAttempts,listeners:market.eventNames().reduce((n,e)=>n+market.listenerCount(e),0),paths}));
}else if(mode==='adapter'){
 const {selectedOptionQuote}=await import('../../src/data/marketdata');
 const row={optionSymbol:symbols[1]!,expiration,strike:110,side:'call' as const,dte:999,underlyingPrice:80,multiplier:100,multiplierSource:'standard_contract_filter' as const};
 const dir=join(root,'desk','cache','ibkr-market');mkdirSync(dir,{recursive:true});const file=join(dir,createHash('sha1').update(`option:${row.optionSymbol}`).digest('hex')+'.json');
 writeFileSync(file,JSON.stringify({at:now,value:{optionSymbol:row.optionSymbol,source:'ibkr',marketDataType:1,bid:2,ask:4,iv:.3,underlyingPrice:999,updated:new Date(now-900000).toISOString(),fieldSources:{bid:'ibkr',ask:'ibkr',iv:'ibkr_model',underlyingPrice:'ibkr_model'},fieldTimes:Object.fromEntries(['bid','ask','iv','underlyingPrice'].map(k=>[k,new Date(now-900000).toISOString()]))}}));
 const first=await selectedOptionQuote(row,'AAA'), second=await selectedOptionQuote(row,'AAA');
 const {withCachedData}=await import('../../src/data/access');const cachedOnly=await withCachedData(()=>selectedOptionQuote(row,'AAA'));
 const requestsAfterReuse=brokerAttempts;
 const stored=JSON.parse(readFileSync(file,'utf8'));stored.value.fieldTimes.underlyingPrice=new Date(now-900000).toISOString();writeFileSync(file,JSON.stringify(stored));
 const staleCachedOnly=await withCachedData(()=>selectedOptionQuote(row,'AAA'));const requestsAfterCachedOnly=brokerAttempts;
 const third=await selectedOptionQuote(row,'AAA');
 console.log(JSON.stringify({first,second,third,cachedOnly,staleCachedOnly,requestsAfterReuse,requestsAfterCachedOnly,brokerAttempts,active,cancelled,listeners:market.eventNames().reduce((n,e)=>n+market.listenerCount(e),0),paths}));
 process.exitCode=0;
}else{
const {optionsCalc}=await import('../../src/tools');const {withCachedData}=await import('../../src/data/access');
const spread=['cross-leg-identity','spread-newest','equal-conflict','missing-one','advance','stale-leg','budget','expiry','session','leg-rounding-overflow'].includes(mode);
const args={symbol:'AAA',strategy:mode==='leg-rounding-overflow'?'call_credit_spread' as const:spread?'call_debit_spread' as const:['impossible-call','totals-overflow'].includes(mode)?'long_call' as const:'covered_call' as const,strike:spread?100:110,...(spread?{secondStrike:110}:{}),...(mode.startsWith('count-')?{contracts:({'count-0':0,'count-101':101,'count-fraction':1.5,'count-string':'1','count-infinite':Infinity,'count-null':null,'count-1':1,'count-100':100} as any)[mode]}:['totals-overflow','fx-overflow'].includes(mode)?{contracts:100}:{})};
let result:unknown;
if (mode === "details-only") {
 result = await optionsCalc(args);
 const initialRequests = qualificationRequests;
 disconnected = true;
 now += 25 * 3600_000;
 const held = actualMarket.cachedOptionResolution({ optionSymbol: symbols[1]!, expiration, strike: 110, side: "call", dte: 30, underlyingPrice: 0, multiplier: 100, multiplierSource: "ibkr_contract" }, "AAA");
 const second = await optionsCalc(args);
 console.log(JSON.stringify({ result, second, held, initialRequests, qualificationRequests, paths }));
}else if(mode==='cached-only'){
 result=await optionsCalc(args);const before=paths.length,attempts=brokerAttempts;const cached=await withCachedData(()=>optionsCalc(args));
 console.log(JSON.stringify({result:cached,paidDelta:paths.length-before,brokerAcquisitionDelta:brokerAttempts-attempts,paths,now}));
}else{
 try{result=await optionsCalc(args);}catch(e){console.log(JSON.stringify({error:(e as Error).message,paths,brokerAttempts}));process.exit(0);}const second=mode==='cache'?await optionsCalc(args):undefined;
 const ledger=readFileSync(join(root,'desk','logs','marketdata.jsonl'),'utf8').trim().split('\n').filter(Boolean).map(x=>JSON.parse(x));
 console.log(JSON.stringify({result,second,paths,brokerAttempts,now,ledger}));
}
}

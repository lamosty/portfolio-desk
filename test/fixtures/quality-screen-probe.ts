import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';import { join } from 'node:path';import { createHash } from 'node:crypto';
import { accounting, primary } from './quality-screen-data';
const now=Date.parse('2026-10-14T06:00:00Z'), RealDate=Date;
globalThis.Date=new Proxy(RealDate,{construct:(target,args)=>Reflect.construct(target,args.length?args:[now]),get:(target,key)=>key==='now'?()=>now:Reflect.get(target,key)});
const root=mkdtempSync(join(tmpdir(),'quality-screen-'));process.env.DESK_DATA_DIR=root;process.env.OML_DIR=join(root,'absent');process.env.HOME=join(root,'home');
mkdirSync(process.env.HOME,{recursive:true});
const {US_SESSION_HOLIDAYS}=await import('../../src/data/volume');
const sessions:string[]=[];for(let d=Date.parse('2025-01-01');d<=Date.parse('2026-10-13');d+=864e5){const dt=new Date(d),str=dt.toISOString().slice(0,10);if(![0,6].includes(dt.getUTCDay())&&!US_SESSION_HOLIDAYS.has(str))sessions.push(str);}
const files:string[]=[];const save=(path:string,value:unknown)=>{mkdirSync(join(root,path.split('/').slice(0,-1).join('/')),{recursive:true});const f=join(root,path);writeFileSync(f,JSON.stringify(value));files.push(f);};
save('desk.config.json',{benchmark:'SPY'});
for(const symbol of ['SPY','SYNTH','TIE'])save(`market-history/${symbol.toLowerCase()}.json`,{series:{TRADES:sessions.map((date,i)=>({date,close:i===sessions.length-1?70:100,high:10000,complete:true,volume:10,volumeComplete:true,provenance:{source:'synthetic',session:'regular',currency:'USD',adjustment:'splits',fetchedAt:'2026-10-13T22:00:00Z'}}))}});
for(const symbol of ['SYNTH','TIE']){const e=primary();e.symbol=symbol;const t=e.document.facts.find(f=>f.concept==='dei:TradingSymbol')!;t.value=symbol;e.companyfacts=accounting();if(symbol==='SYNTH')e.companyfacts.facts['us-gaap']!.Revenues!.units.USD!.slice(-4).forEach(f=>f.val*=1.2);else e.companyfacts.facts['us-gaap']!.Revenues!.units.USD!.shift();e.factsFetchedAt='2026-10-13T22:00:00Z';save(`cache/quality-evidence/${symbol}.json`,e);}
save('sources/issuer-universes.json',{universes:{synthetic:['SYNTH','TIE','MISSING'],inverse:['EXCLUDED']},builtAt:'2026-10-13T22:00:00Z'});
save('cache/earnings/SYNTH.json',{fetched:'2026-10-13T22:00:00Z',rows:[{reportDate:'2026-11-01',fiscal:'2026Q3',dateStatus:'estimated'}]});
let calls=0;globalThis.fetch=(async()=>{calls++;throw new Error('NO PROVIDER CALL ALLOWED');}) as unknown as typeof fetch;
const digest=()=>Object.fromEntries(files.map(f=>[f,createHash('sha256').update(readFileSync(f)).digest('hex')]));const before=digest();
const mode=process.argv[2];
if(mode==='mcp'){await import('../../src/server');process.on('exit',()=>rmSync(root,{recursive:true,force:true}));}
else{
 try{
  const {qualityScreen}=await import('../../src/data/quality-screen');
  const {readWashoutSnapshot}=await import('../../src/data/quality-screen');
  const first=await qualityScreen({detail:true,limit:1});const washout=readWashoutSnapshot();const next=await qualityScreen({offset:1,limit:1});const nextWashout=readWashoutSnapshot();
  let rejected=false;try{await qualityScreen({symbols:['SYNTH'],universe:'themes'});}catch{rejected=true;}
  let historical=false;try{await qualityScreen({expectedCloseDate:'2025-01-01'});}catch{historical=true;}
  console.log(JSON.stringify({first,next,washout,nextWashout,calls,unchanged:JSON.stringify(before)===JSON.stringify(digest()),rejected,historical}));
 }finally{rmSync(root,{recursive:true,force:true});}
}

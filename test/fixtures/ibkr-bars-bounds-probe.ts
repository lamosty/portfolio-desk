import {mock} from "bun:test";
import {EventEmitter} from "node:events";
import {mkdirSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import * as sdk from "@stoqey/ib";
const root=process.argv[2]!,mode=process.argv[3]!;
process.env.DESK_DATA_DIR=root;process.env.OML_DIR=join(root,'absent');
mkdirSync(root,{recursive:true});writeFileSync(join(root,'desk.config.json'),JSON.stringify({ibkr:{timeoutMs:mode.includes('configured')?5000:60000}}));
let clock=0,next=1,constructed=0,disconnects=0,cancels:number[]=[],starts:number[]=[],requests=0;
const tasks=new Map<number,{at:number;fn:()=>void}>();
globalThis.setTimeout=((fn:()=>void,ms=0)=>{const id=next++;tasks.set(id,{at:clock+Number(ms),fn});return id;}) as any;
globalThis.clearTimeout=((id:number)=>tasks.delete(id)) as any;
async function flush(){for(let i=0;i<12;i++)await Promise.resolve();}
async function tick(ms:number){const end=clock+ms;for(;;){const entry=[...tasks].filter(([,t])=>t.at<=end).sort((a,b)=>a[1].at-b[1].at)[0];if(!entry)break;clock=entry[1].at;tasks.delete(entry[0]);entry[1].fn();await flush();}clock=end;await flush();}
let ib:FakeIB|undefined;
class FakeIB extends EventEmitter{
 constructor(){super();constructed++;ib=this;}
 connect(){if(!mode.startsWith('connect'))queueMicrotask(()=>this.emit(sdk.EventName.connected));return this;}
 disconnect(){disconnects++;this.emit(sdk.EventName.disconnected);return this;}
 on(event:string|symbol,listener:(...args:any[])=>void){if(mode==='response-edge'&&event===sdk.EventName.historicalData)clock=480000;return super.on(event,listener);}
 cancelHistoricalData(id:number){cancels.push(id);return this;}
 reqHistoricalData(id:number){requests++;starts.push(clock);if(!mode.startsWith('response'))queueMicrotask(()=>{this.emit(sdk.EventName.historicalData,id,'20250102',1,2,1,2,3);this.emit(sdk.EventName.historicalData,id,'finished');});return this;}
}
mock.module('@stoqey/ib',()=>({...sdk,IBApi:FakeIB}));
mock.module('../../src/data/broker-endpoint',()=>({requireBrokerOn:()=>{},brokerEndpoint:()=>({host:'synthetic.invalid',port:1})}));
globalThis.fetch=(async()=>{throw Error('Paid/provider path forbidden');}) as unknown as typeof fetch;
const {openIbkrBars}=await import('../../src/data/ibkr-bars');
const controller=new AbortController();let outcome='';let beforeDeadline:unknown;let concurrent='';
const opts={signal:controller.signal,deadline:mode.includes('wall')?900:480000,now:()=>{if(mode==='pace-expiry'&&clock===1000&&requests===1)clock=480000;return clock;}};
if(mode==='abort-before')controller.abort();
if(mode==='invalid')opts.deadline=480001;
if(mode.startsWith('connect') || ['abort-before','invalid'].includes(mode)){
 const pending=openIbkrBars(opts).then(()=>{outcome='unexpected success';},()=>{outcome='rejected';});await flush();
 if(mode==='connect-abort')controller.abort();else if(mode.startsWith('connect')){const bound=mode==='connect-wall'?900:mode==='connect-configured'?5000:30000;await tick(bound-1);beforeDeadline=outcome;await tick(1);}
  await pending;ib?.emit(sdk.EventName.connected);try{ib?.emit(sdk.EventName.error,new Error('late'),502,-1);}catch{/* EventEmitter itself throws without an error listener; no owned callback remains. */}await flush();
}else{
 const adapter=await openIbkrBars(mode==='legacy'?undefined:opts);
 if(mode==='legacy'){await adapter.daily('RSP','2025-01-02','2025-01-02');adapter.close();outcome='success';}
 else if(mode.startsWith('response') || mode==='configured' || mode==='wall'){
  if(!mode.startsWith('response'))ib!.reqHistoricalData=(()=>{requests++;starts.push(clock);return ib;}) as any;
  const p=adapter.daily('RSP','2025-01-02','2025-01-02').then(()=>{outcome='unexpected success';},()=>{outcome='rejected';});await flush();
  if(mode==='response-abort')controller.abort();else if(mode==='response-close')adapter.close();else if(mode==='response-farm')ib!.emit(sdk.EventName.info,'synthetic disconnected',2105);
  else if(mode==='response-disconnect')ib!.emit(sdk.EventName.disconnected);else{const bound=mode==='configured'?5000:mode==='wall'?900:30000;await tick(bound-1);beforeDeadline=outcome;await tick(1);}
  await p;controller.abort();adapter.close();ib!.emit(sdk.EventName.historicalData,19300,'20250102',1,2,1,2,3);ib!.emit(sdk.EventName.historicalData,19300,'finished');await tick(2000);
 }else if(mode.startsWith('pace')){
  await adapter.daily('RSP','2025-01-02','2025-01-02');
  const p=adapter.daily('TLT','2025-01-02','2025-01-02').then(()=>{outcome='unexpected success';},()=>{outcome='rejected';});await flush();
  try{await adapter.daily('RSP','2025-01-02','2025-01-02');}catch{concurrent='rejected';}
  if(mode==='pace-expiry')await tick(1000);else{await tick(500);mode==='pace-close'?adapter.close():controller.abort();}await p;await tick(2000);adapter.close();
 }else if(mode==='cap'){
  for(let i=0;i<10;i++){const p=adapter.daily('RSP','2025-01-02','2025-01-02');if(i)await tick(1000);await p;}
  const p=adapter.daily('TLT','2025-01-02','2025-01-02').catch(()=>{outcome='rejected';});await tick(1000);await p;adapter.close();
 }else if(mode==='pacing-budget'){
  await adapter.daily('RSP','2025-01-02','2025-01-02');clock=479500;
  // A new successful start leaves less than a second in the same wall budget.
  await adapter.daily('RSP','2025-01-02','2025-01-02');
  await adapter.daily('TLT','2025-01-02','2025-01-02').catch(()=>{outcome='rejected';});adapter.close();
 }
}
console.log(JSON.stringify({mode,outcome,beforeDeadline,concurrent,constructed,requests,starts,disconnects,cancels,listeners:ib?ib.eventNames().reduce((n,e)=>n+ib!.listenerCount(e),0):0,timers:tasks.size,clock}));

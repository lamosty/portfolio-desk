// Synthetic preload only: actual refresh CLI, no broker/provider connections.
import {readFileSync,writeFileSync,readdirSync} from "node:fs";
import {join} from "node:path";
const root=process.env.DESK_DATA_DIR!, mode=process.argv[3]??"positive",NativeDate=Date,time=NativeDate.parse(mode==="close-early"?"2027-02-10T21:01:00Z":mode==="close-provider"?"2027-02-10T21:16:00Z":"2027-02-10T15:35:00Z");
globalThis.Date=new Proxy(NativeDate,{construct:(t,args)=>Reflect.construct(t,args.length?args:[time]),get:(t,k)=>k==="now"?()=>time:Reflect.get(t,k)});
process.env.DESK_DEMO="1";process.env.MARKETDATA_API_TOKEN="synthetic-alarm-provider-token";
const calls:string[]=[];let perfOffset=0;const originalPerformanceNow=performance.now.bind(performance);Object.defineProperty(performance,"now",{value:()=> (mode.startsWith("ibkr-") ? Math.floor(originalPerformanceNow()) : originalPerformanceNow())+perfOffset});
globalThis.fetch=(async(input:any,init:any)=>{
 const url=new URL(input);calls.push(url.pathname+"?"+url.searchParams.toString());
 if(url.hostname!=="api.marketdata.app")throw Error("Synthetic fixture forbids other network");
 writeFileSync(join(root,"synthetic-entered"),"entered");
 if(mode!=="legacy"&&init.redirect!=="manual")throw Error("Owned manual redirect handling missing");
 const headers={"x-api-ratelimit-consumed":"1","x-api-ratelimit-remaining":"10000","x-api-ratelimit-reset":String(Math.floor((time+86400000)/1000))};
 if(mode==="held"){await new Promise<void>(()=>{});}
 if(mode==="body-held")return new Response(new ReadableStream({start(){}}),{headers});
 if(mode==="body-deadline"){perfOffset=15001;return Response.json({s:"ok",symbol:["SYN"],mid:[93],updated:[time/1000]},{headers});}
 if(mode==="body-large")return new Response("x".repeat(1048577),{headers});
 if(url.pathname.includes("/stocks/prices/")){
   if(url.searchParams.get("mode")!=="live")throw Error("Explicit live cache bypass missing");
   const updated=(time-(mode==="stale"?20*60000:60000))/1000;
   return Response.json({s:"ok",symbol:[mode==="wrong"?"OTHER":"SYN"],mid:[93],updated:[updated]}, {headers});
 }
 if(url.pathname.includes("/stocks/candles/D/"))return Response.json({s:"ok",t:[NativeDate.parse("2027-02-10T05:00:00Z")/1000],c:[93]},{headers});
 if(url.pathname.includes("/stocks/candles/1/")){
  return Response.json({s:"ok",t:[(time-20*60000)/1000],o:[92],h:[94],l:[91],c:[93]}, {headers});
 }
 return Response.json({s:"ok",symbol:["SYN"],last:[93],updated:[time/1000]},{headers});
}) as typeof fetch;
process.on("exit",()=>writeFileSync(join(root,"synthetic-calls.json"),JSON.stringify(calls)));

if(mode.startsWith("ibkr-")){
 process.env.DESK_DEMO="0";
 const {mock}=await import("bun:test"),{EventEmitter}=await import("node:events"),{EventName}=await import("@stoqey/ib"),{createHash}=await import("node:crypto"),{mkdirSync,existsSync}=await import("node:fs"),{spawnSync}=await import("node:child_process");
 let requests=0,history=0,cancelled=0,disconnected=0;
 const fake=new EventEmitter() as any;
 fake.disconnect=()=>{disconnected++;};fake.reqMarketDataType=()=>{};fake.cancelMktData=()=>{};
 fake.reqMktData=(id:number)=>{requests++;queueMicrotask(()=>{fake.emit(EventName.marketDataType,id,1);fake.emit(EventName.tickPrice,id,4,93);fake.emit(EventName.tickString,id,45,String(time/1000));});};
 fake.cancelHistoricalData=()=>{cancelled++;};fake.reqHistoricalData=(id:number)=>{history++;if(mode!=="ibkr-history-abort")queueMicrotask(()=>{fake.emit(EventName.historicalData,id,String((time-60000)/1000),92,94,91,93,10);fake.emit(EventName.historicalData,id,"finished");});};
 mock.module("../../src/data/ibkr",()=>({withIBKRClient:async(run:any)=>{if(mode==="ibkr-late"||mode==="ibkr-abort"||mode==="ibkr-fifo"||mode==="ibkr-symlink")await new Promise(r=>setTimeout(r,60));try{return await run(fake);}finally{fake.disconnect();}}}));
 const cache=join(root,"cache/ibkr-market");mkdirSync(cache,{recursive:true});
 const name=createHash("sha1").update("bars:SYN:2027-02-10:2027-02-10:true").digest("hex")+".json",path=join(cache,name);
 if(mode==="ibkr-fifo"){if(spawnSync("mkfifo",[path]).status!==0)throw Error("Synthetic FIFO creation failed");}
 if(mode==="ibkr-symlink"){const {symlinkSync}=await import("node:fs");writeFileSync(join(root,"foreign.json"),"foreign");symlinkSync(join(root,"foreign.json"),path);}
 const {ibkrBars}=await import("../../src/data/ibkr-market"),stop=new AbortController(),start=performance.now();
 if(mode==="ibkr-abort")setTimeout(()=>stop.abort(),10);if(mode==="ibkr-history-abort")setTimeout(()=>stop.abort(),2150);
 const value=await ibkrBars("SYN","2027-02-10","2027-02-10",true,{signal:stop.signal,deadline:start+(mode==="ibkr-positive"||mode==="ibkr-history-abort"?4000:15)});
 const elapsed=performance.now()-start;await new Promise(r=>setTimeout(r,100));
 console.log(JSON.stringify({value,elapsed,requests,history,cancelled,disconnected,files:readdirSync(cache),foreign:existsSync(join(root,"foreign.json"))?readFileSync(join(root,"foreign.json"),"utf8"):undefined,calls}));
}

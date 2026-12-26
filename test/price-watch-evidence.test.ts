import { useTelegramOwner } from "./fixtures/telegram-owner";
import {expect,test} from "bun:test";
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,readdirSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {minuteCoverage,indicativeEvidence,type AlarmInterval} from "../src/calc/price-watch-evidence";
import {normalizeDecision,digest,tradePacket,indicativePacket,intervalPacket,closePackets,type Decision} from "../src/price-watch-model";
import {pollOccurrence,pollPriceWatch,enqueueAfterPublication,claimPricePreparation,deliverPriceBatch} from "../src/price-watch-runner";
import {appendJournalRows,readJournal,receipt,withJournalLock} from "../src/idea-journal";
import type {DeskConfig} from "../src/config";
const now=Date.parse("2027-02-10T15:04:00Z"),before="2027-02-10T15:00:00Z";
const seed:Decision={id:"synthetic-base",symbol:"SYN",action:"buy",direction:"long",source:"interactive",createdAt:before,horizonDays:30,thesis:"Synthetic plan.",entryMin:90,entryMax:95,sizePctNav:1};
const approved=(base:Decision=seed)=>{const b=normalizeDecision(base,undefined),words="I agree to these synthetic terms.";return normalizeDecision({...b,id:"synthetic-agreed",createdAt:"2027-02-10T15:02:00Z",amends:b.id,ownerAgreement:{words,agreedAt:"2027-02-10T15:01:00Z",evidence:{kind:"telegram",reference:"2027-02-10T15:01:00Z",digest:digest(words)}}},b);};
const point={symbol:"SYN",source:"marketdata" as const,indicativeMid:93,indicativeAt:"2027-02-10T15:03:00Z",priceEvidenceBasis:"provider_smartmid_indicative" as const,fieldSources:{indicativeMid:"marketdata_smartmid"}};
const bar=(time="2027-02-10T15:02:00Z",low=92,high=94)=>({time,open:93,close:93,low,high,source:"ibkr" as const,marketDataType:1,fieldSources:{open:"ibkr_trades",high:"ibkr_trades",low:"ibkr_trades",close:"ibkr_trades"}});
const interval=(rows=[bar(),bar("2027-02-10T15:03:00Z")]):AlarmInterval=>({symbol:"SYN",from:"2027-02-10T15:02:00Z",to:"2027-02-10T15:04:00Z",observedAt:"2027-02-10T15:04:00Z",source:"ibkr",currency:"USD",adjustment:"splits",rows});
const cfg={priceWatch:{enabled:true,cadence:{timeZone:"America/New_York",weekdays:[1,2,3,4,5],start:"09:30",end:"16:00",everyMinutes:60,verifiedAt:"2027-01-01T00:00:00Z",closeOffsetsMinutes:[-1,1,16]}},marketdata:{maxQuoteSymbols:10}} as DeskConfig;
test("SmartMid is explicit indicative price only; clocks/identity/basis/opposite conditions fail closed",()=>{
 const p=indicativePacket(approved(),point,now,"p","c")!;expect(p.kind).toBe("indicative");expect(p.evidenceBasis).toBe("provider_smartmid_indicative");
 expect(tradePacket(approved(),point,now,"p","c")).toBeUndefined();expect(point).not.toHaveProperty("lastTradeAt");
 for(const q of [{...point,source:"ibkr" as const},{...point,indicativeAt:before},{...point,indicativeAt:"2027-02-10T15:05:00Z"},{...point,indicativeMid:NaN},{...point,fieldSources:{}},{...point,symbol:"OTHER"},{...point,indicativeMid:100}])expect(indicativePacket(approved(),q,now,"p","c")).toBeUndefined();
 expect(indicativeEvidence({...point,indicativeAt:"2027-02-10T14:40:00Z"},now)).toBeUndefined();
});
test("settled observed OHLC touch survives retreat; range between extremes alone never asserts a traded price",()=>{
 expect(minuteCoverage(interval(),now)?.gaps).toEqual([]);expect(intervalPacket(approved(),interval(),now,"p","c")?.price).toBe(93);
 const jump=interval([{...bar(),open:100,close:80,high:100,low:80}]);expect(intervalPacket(approved(),jump,now,"p","c")).toBeUndefined();
 const outside=interval([{...bar(),open:100,close:101,low:100,high:102}]);expect(intervalPacket(approved(),outside,now,"p","c")).toBeUndefined();
 for(const bad of [{...interval(),rows:[bar(),bar()]},{...interval(),currency:"EUR"},{...interval(),rows:[{...bar(),low:96}]},{...interval(),rows:[{...bar(),marketDataType:3}]},{...interval(),observedAt:"2027-02-10T15:05:00Z"},{...interval(),symbol:"OTHER"}])expect(intervalPacket(approved(),bad as AlarmInterval,now,"p","c")).toBeUndefined();
});
test("minute gaps and delayed right tail remain explicit; pre-consent minutes cannot touch",()=>{
 const e=interval([bar()]),c=minuteCoverage(e,now)!;expect(c.coveredThrough).toBe("2027-02-10T15:03:00.000Z");expect(c.gaps).toEqual([{from:"2027-02-10T15:03:00.000Z",to:"2027-02-10T15:04:00.000Z"}]);
 const delayed={...interval(),source:"marketdata" as const,rows:interval().rows.map(b=>({...b,source:"marketdata" as const,fieldSources:{open:"marketdata",high:"marketdata",low:"marketdata",close:"marketdata"}}))};
 expect(minuteCoverage(delayed,now)).toBeUndefined();
 const at=now+20*60000,d={...delayed,observedAt:new Date(at).toISOString()};expect(minuteCoverage(d,at)?.delayed).toBe(true);
 expect(intervalPacket(approved(),interval([{...bar("2027-02-10T15:01:00Z")}]),now,"p","c")).toBeUndefined();
 const option=approved({...seed,action:"buy_call",legs:[{action:"buy",right:"call",strike:100,price:2}],expiry:"2027-03-19",contracts:1});expect(intervalPacket(option,interval(),now,"p","c")?.evidenceBasis).toBe("settled_trade_minute"); // UNDERLYING only
});
test("unconfirmed conditions permit only the alarm path; default execution/page gates remain strict",()=>{
 const i=approved({...seed,entryCondition:"Synthetic issuer event"});
 const q={symbol:"SYN",source:"ibkr" as const,marketDataType:1,last:93,lastTradeAt:"2027-02-10T15:03:00Z",fieldSources:{last:"ibkr"},fieldTimes:{last:"2027-02-10T15:03:00Z"}};
 expect(tradePacket(i,q,now,"p","c")).toBeUndefined();expect(tradePacket(i,q,now,"p","c","normal",true)?.conditionUnconfirmed).toBe(true);
 expect(indicativePacket(i,point,now,"p","c")?.conditionUnconfirmed).toBe(true);expect(intervalPacket(i,interval(),now,"p","c")?.conditionUnconfirmed).toBe(true);
 expect(indicativePacket(i,point,now,"p","c","quiet")).toBeUndefined();
});
test("only within explicit unchanged order limit can quote-reference repricing retain genuine consent",()=>{
 const b=approved({...seed,action:"buy_call",structure:"single long call",bucket:"options",contracts:1,expiry:"2027-03-19",orderIntent:{kind:"limit",side:"buy",price:3,currency:"USD",unit:"option_premium_unit",validUntil:"2027-02-20",state:"open"},legs:[{action:"buy",right:"call",strike:100,price:2,priceSource:"quote",dataSource:"ibkr",quotedAt:before,priceBasis:"ask",priceQuality:"executable"}]});
 const next={...b,id:"repriced",createdAt:"2027-02-10T15:04:00Z",ownerAgreement:undefined,amends:b.id,legs:[{...b.legs![0]!,price:2.5,quotedAt:"2027-02-10T15:03:00Z"}]};
 const r=normalizeDecision(next,b);expect(r.watchIdentity).toEqual(b.watchIdentity);
 const metadata=normalizeDecision({...r,id:"metadata",createdAt:"2027-02-11T15:04:00Z",thesis:"Synthetic metadata only."},r);expect(metadata.watchIdentity).toEqual(b.watchIdentity);
 for(const delta of [{legs:[{...next.legs[0]!,price:3.01}]},{contracts:2},{sizePctNav:2},{expiry:"2027-04-16"},{structure:"changed"},{entryMax:94},{legs:[{...next.legs[0]!,strike:110}]},{legs:[{...next.legs[0]!,priceSource:"model" as const}]},{legs:[{...next.legs[0]!,quotedAt:before}]},{legs:[{...next.legs[0]!,priceQuality:"stale" as const}]}])expect(normalizeDecision({...next,...delta},b).watchIdentity?.agreement).toBeUndefined();
 const missing=approved({...seed,legs:b.legs,expiry:b.expiry,contracts:1});expect(normalizeDecision({...next,orderIntent:undefined},missing).watchIdentity?.agreement).toBeUndefined();
});
test("verified close offsets are actual full/half-day calendar arithmetic; absent preserves hourly and wrong slots are rejected cheaply",()=>{
 for(const at of ["2027-02-10T20:59:00Z","2027-02-10T21:01:00Z","2027-02-10T21:16:00Z","2027-11-26T17:59:00Z","2027-11-26T18:01:00Z","2027-11-26T18:16:00Z"])expect(pollOccurrence(cfg,at)?.phase).toBe("close");
 for(const at of ["2027-02-10T21:10:00Z","2027-11-26T21:01:00Z","2027-02-15T21:01:00Z","2027-02-10T21:23:00Z"])expect(pollOccurrence(cfg,at)).toBeUndefined();
 expect(pollOccurrence(cfg,"2027-02-10T20:59:00Z")?.occurrenceAt).toBe("2027-02-10T20:59:00.000Z");expect(pollOccurrence(cfg,"2027-02-10T21:01:00Z")?.occurrenceAt).toBe("2027-02-10T21:01:00.000Z");
 const legacy={...cfg,priceWatch:{...cfg.priceWatch,cadence:{...cfg.priceWatch!.cadence!,closeOffsetsMinutes:undefined}}};expect(pollOccurrence(legacy,"2027-02-10T21:01:00Z")).toBeUndefined();
 const w=approved({...seed,action:"market_watch",entryMin:undefined,entryMax:undefined,marketWatch:{kind:"close_below",levels:[100],eventUntil:"2027-02-10",deliveryPolicy:"next_regular_close",currency:"USD",adjustment:"splits"}});
 const close={date:"2027-02-10",close:93,complete:true,provenance:{source:"ibkr",fetchedAt:"2027-02-10T21:01:00Z",session:"regular",currency:"USD",adjustment:"splits"}};
 expect(closePackets(w,[close],Date.parse("2027-02-10T21:01:00Z"),"p","c")).toHaveLength(1);
 expect(closePackets(w,[{...close,complete:false}],Date.parse("2027-02-10T21:01:00Z"),"p","c")).toHaveLength(0);
});
test("actual isolated refresh CLI uses synthetic paid reservation and native field clocks without provider calls",async()=>{
 for(const mode of ["positive","stale","wrong","body-large","body-deadline"]){
  const root=mkdtempSync(join(tmpdir(),"desk-alarm-refresh-"));try{
   writeFileSync(join(root,"desk.config.json"),JSON.stringify({marketdata:{dailyBudget:10,maxQuoteSymbols:1,mode:"cached"}}));
   const child=Bun.spawn([process.execPath,"--preload","./test/fixtures/price-watch-refresh.ts","scripts/price-watch.ts","refresh",mode],{cwd:resolve(import.meta.dir,".."),env:{ TMPDIR: process.env.TMPDIR!, DESK_TELEGRAM_CHAT_ID:"7", DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!,PATH:process.env.PATH!,HOME:root,DESK_DATA_DIR:root,OML_DIR:join(root,"source"),DESK_DEMO:"1"},stdin:"pipe",stdout:"pipe",stderr:"pipe"});
   child.stdin.write(JSON.stringify({symbols:["SYN"],at:"2027-02-10T15:35:00Z",windows:{},closeSymbols:[]}));child.stdin.end();
   const [out,err,code]=await Promise.all([new Response(child.stdout as ReadableStream).text(),new Response(child.stderr as ReadableStream).text(),child.exited]);expect(code).toBe(0);expect(err).toBe("");
   const rows=JSON.parse(out).quotes;if(mode==="positive")expect(indicativeEvidence(rows[0],Date.parse("2027-02-10T15:35:00Z"))?.price).toBe(93);else expect(indicativeEvidence(rows[0],Date.parse("2027-02-10T15:35:00Z"))).toBeUndefined();
   expect(JSON.parse(readFileSync(join(root,"synthetic-calls.json"),"utf8"))).toEqual(["/v1/stocks/prices/SYN/?mode=live&extended=false"]);
   const logs=readdirSync(join(root,"logs")).filter(f=>f.endsWith(".jsonl")).map(f=>readFileSync(join(root,"logs",f),"utf8")).join("");expect(logs).not.toContain("synthetic-alarm-provider-token");expect(logs).toContain('"reserved":1');
  }finally{rmSync(root,{recursive:true,force:true});}
 }
},15000);

test("actual owned refresh abort reaps only its own fake child, keeps debit, and writes no late quote cache",async()=>{
 for(const mode of ["held","body-held"]){
  const root=mkdtempSync(join(tmpdir(),"desk-alarm-abort-"));let child:ReturnType<typeof Bun.spawn>|undefined;
  try{
   writeFileSync(join(root,"desk.config.json"),JSON.stringify({marketdata:{dailyBudget:10,maxQuoteSymbols:1}}));
   child=Bun.spawn([process.execPath,"--preload","./test/fixtures/price-watch-refresh.ts","scripts/price-watch.ts","refresh",mode],{cwd:resolve(import.meta.dir,".."),env:{ TMPDIR: process.env.TMPDIR!, DESK_TELEGRAM_CHAT_ID:"7", DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!,PATH:process.env.PATH!,HOME:root,DESK_DATA_DIR:root,OML_DIR:join(root,"source"),DESK_DEMO:"1"},stdin:"pipe",stdout:"pipe",stderr:"pipe"});
   if(typeof child.stdin==="number")throw Error("Fake stdin unavailable");child.stdin!.write(JSON.stringify({symbols:["SYN"],at:"2027-02-10T15:35:00Z",windows:{},closeSymbols:[]}));child.stdin!.end();
   const {existsSync}=await import("node:fs");for(let n=0;n<200&&!existsSync(join(root,"synthetic-entered"));n++)await new Promise(r=>setTimeout(r,5));expect(existsSync(join(root,"synthetic-entered"))).toBe(true);
   child.kill("SIGTERM");const [out,err,code]=await Promise.all([new Response(child.stdout as ReadableStream).text(),new Response(child.stderr as ReadableStream).text(),child.exited]);
   expect(code).toBe(1);expect(out).toBe("");expect(err).toContain("Price watch operation failed; no automatic retry.");expect(readdirSync(join(root,"cache/md"))).toEqual([]);
   const logs=readdirSync(join(root,"logs")).filter(f=>f.endsWith(".jsonl")).map(f=>readFileSync(join(root,"logs",f),"utf8")).join("");expect(logs).toContain('"reserved":1');expect(logs).not.toContain("synthetic-alarm-provider-token");
  }finally{if(child&&child.exitCode===null){child.kill("SIGTERM");await child.exited;}rmSync(root,{recursive:true,force:true});}
 }
},10000);
test("legacy refresh keeps its old quote route; exhausted synthetic budget makes no provider request",async()=>{
 for(const mode of ["legacy","budget"]){
  const root=mkdtempSync(join(tmpdir(),"desk-alarm-default-"));try{
   writeFileSync(join(root,"desk.config.json"),JSON.stringify({marketdata:{dailyBudget:mode==="budget"?0:10,maxQuoteSymbols:1,mode:"cached"}}));
   const child=Bun.spawn([process.execPath,"--preload","./test/fixtures/price-watch-refresh.ts","scripts/price-watch.ts","refresh",mode],{cwd:resolve(import.meta.dir,".."),env:{ TMPDIR: process.env.TMPDIR!, DESK_TELEGRAM_CHAT_ID:"7", DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!,PATH:process.env.PATH!,HOME:root,DESK_DATA_DIR:root,OML_DIR:join(root,"source"),DESK_DEMO:"1"},stdin:"pipe",stdout:"pipe",stderr:"pipe"});
   child.stdin.write(JSON.stringify(mode==="legacy"?["SYN"]:{symbols:["SYN"],at:"2027-02-10T15:35:00Z",windows:{},closeSymbols:[]}));child.stdin.end();
   const [out,err,code]=await Promise.all([new Response(child.stdout as ReadableStream).text(),new Response(child.stderr as ReadableStream).text(),child.exited]);expect(code).toBe(0);expect(err).toBe("");
   const calls=JSON.parse(readFileSync(join(root,"synthetic-calls.json"),"utf8"));
   if(mode==="legacy"){expect(calls).toEqual(["/v1/stocks/quotes/SYN/?mode=cached"]);expect(JSON.parse(out)[0].last).toBe(93);}else{expect(calls).toEqual([]);expect(JSON.parse(out).quotes).toEqual([]);}
  }finally{rmSync(root,{recursive:true,force:true});}
 }
});

test("runner-owned interval and indicative receipts require genuine publication and deliver one truthful alarm despite retreat",async()=>{
 const {validateIdeaDelta}=await import("../src/idea-journal"),{publishJob}=await import("../src/job-publication");
 for(const kind of ["interval","indicative"] as const){
  const root=mkdtempSync(join(tmpdir(),"desk-alarm-packet-"));try{
   mkdirSync(join(root,"notes"));mkdirSync(join(root,"telegram"));
   const a=approved(),word=a.ownerAgreement!.words;writeFileSync(join(root,"telegram/thread.jsonl"),JSON.stringify({direction:"in",time:a.ownerAgreement!.agreedAt,text:word})+"\n",{mode:0o600});
   withJournalLock(root,()=>{const base=validateIdeaDelta(root,[],[seed]);appendJournalRows(root,[...base,...validateIdeaDelta(root,base,[{...a,watchIdentity:undefined}])]);});
   const time=Date.parse("2027-02-10T15:30:30Z"),outside={symbol:"SYN",source:"ibkr" as const,marketDataType:1,last:100,lastTradeAt:"2027-02-10T15:30:00Z",fieldSources:{last:"ibkr"},fieldTimes:{last:"2027-02-10T15:30:00Z"}};
   const refresh=async(_symbols:string[],_signal:AbortSignal,request:any)=>({outcome:"observed",quotes:kind==="indicative"?[{...point,indicativeAt:"2027-02-10T15:30:00Z"}]:[outside],intervals:kind==="interval"?[{...interval([bar()]),...request.windows.SYN,observedAt:new Date(time).toISOString()}]:[]});
   expect((await pollPriceWatch(root,"synthetic-owned","2027-02-10T15:30:00Z",new AbortController().signal,refresh,cfg,true,()=>time)).outcome).toBe("observed");
   expect(enqueueAfterPublication(root,"synthetic-owned",time,()=>[],"normal")).toEqual([]);
   const draft=join(root,"draft");mkdirSync(draft);mkdirSync(join(draft,"notes"));writeFileSync(join(draft,"baseline.json"),JSON.stringify({runId:"synthetic-publication",invocationId:"synthetic-owned",liveDataDir:root,ideas:readFileSync(join(root,"ideas.jsonl"),"utf8"),notes:{}}),{mode:0o600});writeFileSync(join(draft,"ideas.jsonl"),readFileSync(join(root,"ideas.jsonl"),"utf8"));writeFileSync(join(draft,"notes","synthetic.md"),"---\ntitle: Synthetic watch\nsource: background\njob: research\n---\nSynthetic unchanged watch.\n");
   await publishJob(draft,root,new AbortController().signal);const packets=enqueueAfterPublication(root,"synthetic-owned",time,()=>[],"normal");expect(packets).toHaveLength(1);expect(packets[0]!.kind).toBe(kind);
   const state={now:time,ownerPending:()=>false,getQuote:()=>outside},batch=claimPricePreparation(root,state)!;expect(batch.packets).toHaveLength(1);let sent=0;
   expect(await deliverPriceBatch(root,batch,"Synthetic dated source alarm; not a fill.",state,async()=>{sent++;return{ok:true,status:200,result:{message_id:1}};},"7",new AbortController().signal)).toBe(true);
   expect(sent).toBe(1);expect(enqueueAfterPublication(root,"synthetic-owned",time,()=>[],"normal")).toEqual([]);
  }finally{rmSync(root,{recursive:true,force:true});}
 }
});
test("failed publication retains minute window; delayed genuine publication can still report its dated touch",async()=>{
 const root=mkdtempSync(join(tmpdir(),"desk-alarm-window-"));try{
  mkdirSync(join(root,"notes"));const a=approved();withJournalLock(root,()=>appendJournalRows(root,[normalizeDecision(seed,undefined),a]));
  let clock=Date.parse("2027-02-10T15:30:30Z"),window:any;
  const refresh=async(_s:string[],_signal:AbortSignal,request:any)=>{window=request.windows.SYN;return{outcome:"observed",quotes:[],intervals:[{...interval([bar()]),...window,observedAt:new Date(clock).toISOString()}]};};
  expect((await pollPriceWatch(root,"unpublished","2027-02-10T15:30:00Z",new AbortController().signal,refresh,cfg,true,()=>clock)).outcome).toBe("observed");const first=window.from;
  clock=Date.parse("2027-02-10T16:30:30Z");await pollPriceWatch(root,"published","2027-02-10T16:30:00Z",new AbortController().signal,refresh,cfg,true,()=>clock);expect(window.from).toBe(first);
  withJournalLock(root,()=>appendJournalRows(root,[receipt("publication_commit",{id:"synthetic-success",invocationId:"published",count:0,hash:digest("")},clock)]));
  clock+=10*60000;const packets=enqueueAfterPublication(root,"published",clock,()=>[],"normal");expect(packets).toHaveLength(1);expect(packets[0]!.observedAt).toBe("2027-02-10T15:02:00Z");expect(packets[0]!.expiresAt).toBe(new Date(clock+300000).toISOString());
 }finally{rmSync(root,{recursive:true,force:true});}
});
test("actual refresh queries the bounded minute interval and never treats an early delayed close as complete",async()=>{
 for(const mode of ["history","close-early","close-provider"]){
  const root=mkdtempSync(join(tmpdir(),"desk-alarm-history-"));try{
   writeFileSync(join(root,"desk.config.json"),JSON.stringify({marketdata:{dailyBudget:10,maxQuoteSymbols:1}}));
   const child=Bun.spawn([process.execPath,"--preload","./test/fixtures/price-watch-refresh.ts","scripts/price-watch.ts","refresh",mode],{cwd:resolve(import.meta.dir,".."),env:{ TMPDIR: process.env.TMPDIR!, DESK_TELEGRAM_CHAT_ID:"7", DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!,PATH:process.env.PATH!,HOME:root,DESK_DATA_DIR:root,OML_DIR:join(root,"source"),DESK_DEMO:"1"},stdin:"pipe",stdout:"pipe",stderr:"pipe"});
   const at=mode==="history"?"2027-02-10T15:35:00Z":mode==="close-early"?"2027-02-10T21:01:00Z":"2027-02-10T21:16:00Z";
   child.stdin.write(JSON.stringify({symbols:["SYN"],at,windows:mode==="history"?{SYN:{from:"2027-02-10T15:10:00Z",to:at}}:{},closeSymbols:mode==="history"?[]:["SYN"]}));child.stdin.end();
   const [out,err,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);expect(code).toBe(0);expect(err).toBe("");const result=JSON.parse(out),calls=JSON.parse(readFileSync(join(root,"synthetic-calls.json"),"utf8"));
   if(mode==="history"){
    expect(calls).toHaveLength(2);const query=new URL("https://api.marketdata.app"+calls[1]);expect(query.searchParams.get("from")).toBe("2027-02-10T15:10:00Z");expect(query.searchParams.get("to")).toBe(at);expect(query.searchParams.get("adjustsplits")).toBe("true");expect(query.searchParams.get("adjustdividends")).toBe("false");
    const c=minuteCoverage(result.intervals[0],Date.parse(at))!;expect(c.delayed).toBe(true);expect(c.bars).toHaveLength(1);expect(c.gaps.at(-1)).toEqual({from:"2027-02-10T15:16:00.000Z",to:new Date(at).toISOString()});expect(c.coveredThrough).toBe("2027-02-10T15:10:00.000Z");
   }else if(mode==="close-early"){expect(calls).toHaveLength(0);expect(result.closes[0].bars).toEqual([]);}
   else {expect(calls).toHaveLength(1);expect(result.closes[0].bars[0]).toMatchObject({date:"2027-02-10",close:93,complete:true,provenance:{source:"marketdata",fetchedAt:new Date(at).toISOString(),currency:"USD",adjustment:"splits"}});}
  }finally{rmSync(root,{recursive:true,force:true});}
 }
});

test("opt-in broker deadline/abort owns late starts, history cancellation and nonblocking cache refusal; normal owned history publishes",async()=>{
 for(const mode of ["ibkr-late","ibkr-abort","ibkr-fifo","ibkr-symlink","ibkr-history-abort","ibkr-positive"]){
  const root=mkdtempSync(join(tmpdir(),"desk-alarm-broker-"));try{
   writeFileSync(join(root,"desk.config.json"),JSON.stringify({marketdata:{dailyBudget:0}}));
   const child=Bun.spawn([process.execPath,"test/fixtures/price-watch-refresh.ts","fixture",mode],{cwd:resolve(import.meta.dir,".."),env:{ TMPDIR: process.env.TMPDIR!, DESK_TELEGRAM_CHAT_ID:"7", DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!,PATH:process.env.PATH!,HOME:root,DESK_DATA_DIR:root,OML_DIR:join(root,"source")},stdout:"pipe",stderr:"pipe"});
   const [out,err,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);expect(code).toBe(0);expect(err).toBe("");const result=JSON.parse(out);expect(result.calls).toEqual([]);expect(result.files).not.toContain("market.lock");
   if(mode==="ibkr-positive"){expect(result.value.value).toHaveLength(1);expect(result.history).toBe(1);expect(result.files.filter((f:string)=>f.endsWith(".json")&&f!=="historical.json")).toHaveLength(1);}
   else{expect(result.value.value).toBeUndefined();expect(result.value.unavailable).toBeDefined();if(mode==="ibkr-history-abort"){expect(result.history).toBe(1);expect(result.cancelled).toBeGreaterThan(0);expect(result.elapsed).toBeLessThan(2800);}else{expect(result.requests).toBe(0);expect(result.elapsed).toBeLessThan(500);}expect(result.files.filter((f:string)=>f.endsWith(".json")&&f!=="historical.json")).toHaveLength(mode==="ibkr-fifo"||mode==="ibkr-symlink"?1:0);}
   if(mode==="ibkr-symlink")expect(result.foreign).toBe("foreign");
  }finally{rmSync(root,{recursive:true,force:true});}
 }
},15000);

useTelegramOwner();

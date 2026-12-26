import {mkdirSync,readFileSync,writeFileSync,readdirSync} from "node:fs";
import {join} from "node:path";
import {mock} from "bun:test";
const dir=process.env.DESK_DATA_DIR!, mode=process.argv[2]!;
mkdirSync(join(dir,"notes"),{recursive:true});mkdirSync(join(dir,"logs"),{recursive:true});
writeFileSync(join(dir,"desk.config.json"),JSON.stringify({timeZone:"Europe/Berlin",benchmark:"BENCH",universesFile:"themes.json",ibkr:{timeoutMs:5},marketdata:{dailyBudget:10,reserveFloor:0},
 resultsIr:{"0000.T":{url:"https://ir.example/news/rss.xml",format:"rss",releasePath:"/"}}}));
writeFileSync(join(dir,"themes.json"),'{"universes":{}}');
process.env.SEC_USER_AGENT="synthetic-test contact@example.test";
const NativeDate=Date;
const startedAt=NativeDate.now();
let offset=NativeDate.parse(mode==="cached-cutoff" ? "2026-11-16T15:29:00Z" : mode.startsWith("pause-") ? "2026-11-01T23:21:00Z" : "2026-10-02T16:00:00Z")-startedAt;
const clock=()=> (mode.startsWith("pause-") || mode==="cached-cutoff" ? startedAt : NativeDate.now())+offset;
globalThis.Date=class extends NativeDate { constructor(value?:string|number){super(value??clock());}static now(){return clock();} } as unknown as DateConstructor;
// Exercise the shared gate with synthetic responses and the test wrapper's zero spacing.
const atom=readFileSync(join(import.meta.dir,"news/current.atom"),"utf8"), rss=readFileSync(join(import.meta.dir,"news/releases.rss"),"utf8"), purchase=readFileSync(join(import.meta.dir,"news/purchase.xml"),"utf8");
let calls=0, ua=true; const paths:string[]=[];
globalThis.fetch=(async(input:URL|RequestInfo, init?:RequestInit)=>{
 const u=new URL(String(input));calls++;paths.push(u.href);
 if(u.hostname.endsWith("sec.gov"))ua &&= new Headers(init?.headers).get("User-Agent")==="synthetic-test contact@example.test";
 if(mode==="cached-cutoff" && u.pathname==="/cgi-bin/browse-edgar")return new Response("<feed></feed>");
 if(mode==="cached-cutoff" && u.hostname==="www.globenewswire.com")return new Response(Date.now()<Date.parse("2026-11-16T15:29:30Z") ? "<rss></rss>" : '<rss><channel xmlns:dc="synthetic"><item><title>Synthetic Alpha release</title><link>https://issuer.example/cached-release</link><pubDate>Mon, 16 Nov 2026 15:29:30 GMT</pubDate><dc:contributor>Synthetic Alpha Corp</dc:contributor></item></channel></rss>');
 if(u.pathname.endsWith("company_tickers.json") && mode==="lookup-outage")return new Response("unavailable",{status:503});
 if(u.pathname.endsWith("company_tickers.json"))return Response.json({0:{ticker:"SYNTHAA",cik_str:900000001,title:"Synthetic Alpha Corp"},1:{ticker:"ALIAS",cik_str:900000001,title:"Synthetic Alpha Corp"},2:{ticker:"SYNTHBB",cik_str:900000002,title:"Synthetic Beta Inc"}});
 if(u.hostname==="www.sec.gov" && u.pathname==="/cgi-bin/browse-edgar"){
  if(mode==="feed-outage")return new Response("unavailable",{status:503});
  if(mode==="missing-feed" && u.searchParams.get("CIK")==="0900000001")return new Response("missing",{status:404});
  const filing=(form:string,n:number,title:string,time:string)=>`<entry><filing-type>${form}</filing-type><accession-number>0900000002-26-00000${n}</accession-number><link href="https://www.sec.gov/Archives/synthetic-${n}.htm"/><title>${form} - ${title}</title><updated>${time}</updated></entry>`;
  if(mode==="late-filing" && u.searchParams.get("CIK")==="0900000002")return new Response(`<feed>${filing("NT 10-K",2,"Notification of inability to timely file","2026-10-01T10:03:00-04:00")}${filing("10-Q",3,"Quarterly report","2026-10-01T10:04:00-04:00")}${filing("6-K",1,"Foreign issuer report","2026-10-01T10:02:00-04:00")}</feed>`);
  if(u.searchParams.get("CIK")==="0900000002")return mode==="failure"?new Response("unavailable",{status:503}):new Response('<feed><entry><filing-type>6-K</filing-type><accession-number>0900000002-26-000001</accession-number><link href="https://www.sec.gov/Archives/synthetic-6k.htm"/><title>6-K - Foreign issuer report</title><updated>2026-10-01T10:02:00-04:00</updated></entry></feed>');
  return new Response(atom);
 }
 if(u.pathname.endsWith(".txt") && mode==="purchase-outage")return new Response("unavailable",{status:503});
 if(u.pathname.endsWith('.txt'))return new Response(u.pathname.includes('000003.txt')?purchase.replace('<transactionCode>P</transactionCode>','<transactionCode>S</transactionCode>'):purchase);
 if(u.hostname==="www.globenewswire.com"){
  ua &&= new Headers(init?.headers).get("User-Agent")==="oml-desk/1.0 (private market research; low volume)" && new Headers(init?.headers).get("Accept")==="application/rss+xml, application/atom+xml, application/xml, text/xml";
  if(mode==="feed-outage")throw new DOMException("Synthetic timeout","TimeoutError");
  if(mode==="missing-feed" && decodeURIComponent(u.pathname).includes("synthetic alpha"))return new Response("missing",{status:404});
  if(mode==="failure")return new Response("denied",{status:403});
  if(mode==="pause-block")return new Response("<html><title>Access denied</title></html>",{headers:{"content-type":"text/html"}});
  if(mode==="pause-403")return new Response("denied",{status:403});
  if(mode==="pause-429" && paths.filter(p=>p.includes("globenewswire.com")).length===1)return new Response("slow down",{status:429});
  if(decodeURIComponent(u.pathname).includes('synthetic beta'))return new Response('<rss><channel xmlns:dc="synthetic"><item><title>Synthetic Beta expands capacity</title><link>https://beta.example/expansion</link><pubDate>Thu, 01 Oct 2026 14:05:00 GMT</pubDate><dc:contributor>Synthetic Beta Inc.</dc:contributor></item></channel></rss>');
  return new Response(rss);
 }
 if(u.hostname==="ir.example")return new Response('<rdf:RDF xmlns:rdf="synthetic" xmlns:dc="synthetic"><item><title>IR &#38; results</title><link>https://issuer.example/ir.pdf</link><dc:date>2026-10-01T20:00:00+09:00</dc:date></item></rdf:RDF>');
 throw Error('Unexpected synthetic URL');
}) as typeof fetch;
mock.module("../../src/data/ibkr",()=>({liveSnapshot:async()=>{throw Error("Synthetic offline");}, requireSession:async()=>{throw Error("Synthetic offline");}}));
const {news}=await import("../../src/tools"), {withCachedData}=await import("../../src/data/access");
const args={symbols:[" synthaa ","ALIAS","SYNTHBB","SYNTHAA"],since:"2026-10-01T13:45:00Z",limit:20};
if(mode==="cached-cutoff"){
 const {newsFeed}=await import("../../src/data/news");
 const {evaluateGate,advanceGate,gateSince}=await import("../../scripts/newswatch-gate");
 const symbols=["SYNTHAA"],since="2026-11-16T14:30:00Z";
 await newsFeed(symbols,since);
 offset+=60_000;
 const check=async(from:string)=>evaluateGate({now:Date.now(),since:from,sinceBasis:"gate_state",
   reading:{fetchedAt:new Date().toISOString(),netLiquidation:1000,baseCurrency:"USD",fx:{},positions:[{symbol:"SYNTHAA",secType:"STK",currency:"USD",marketPrice:100,marketValue:100}]},
   closes:()=>[{date:"2026-11-13",close:100}],news:(s,from)=>newsFeed(s,from),alarms:()=>[]});
 const first=await check(since);
 advanceGate(dir,first.newsThrough,"skip",Date.now(),first.steps,first.uncoveredNews);
 const cutoff=gateSince(dir).since;
 offset+=60*60_000;
 const later=await check(cutoff);
 console.log(JSON.stringify({first:first.decision,cutoff,later:later.decision,headlines:later.news.map(i=>i.headline)}));process.exit();
}
if(mode==="lifetimes"){
 const input={...args,symbols:[...args.symbols,"0000.T"]};
 const counts=()=>({sec:paths.filter(p=>p.includes("browse-edgar")).length,wire:paths.filter(p=>p.includes("globenewswire.com")).length,ir:paths.filter(p=>p.includes("://ir.example/")).length});
 await news(input);const cold=counts();
 offset+=6*60_000;const afterSix=await news(input),six=counts();
 offset+=55*60_000;const afterHour=await news(input),hour=counts();
 console.log(JSON.stringify({cold,six,hour,sixCached:afterSix.coverage.filter(c=>c.url).map(c=>c.cached),hourCached:afterHour.coverage.filter(c=>c.url).map(c=>c.cached),sourcePauses:afterHour.sourcePauses}));process.exit();
}
if(mode.startsWith("pause-")){
 const {resetPoliteHttpForTests}=await import("../../src/data/polite-http");
 const refusedAt=Date.parse("2026-11-01T23:21:00Z"),retryAt=refusedAt+24*3600_000;
 if(mode==="pause-persisted" || mode==="pause-unknown"){
  mkdirSync(process.env.DESK_HTTP_STATE_DIR!,{recursive:true});
  writeFileSync(join(process.env.DESK_HTTP_STATE_DIR!,"www.globenewswire.com.json"),JSON.stringify({next:0,until:retryAt,status:200,reason:"block page",...(mode==="pause-persisted"?{refusedAt,retryAt}:{})}));
 }
 const first=await news(args),coldCalls=calls;
 const cacheRows=()=>readdirSync(join(dir,"cache/news")).map(f=>JSON.parse(readFileSync(join(dir,"cache/news",f),"utf8"))).filter(c=>c.pause);
 const saved=cacheRows();
 const warm=await news(args),warmCalls=calls-coldCalls;
 offset+=6*60_000;const six=await news(args);
 // Simulate the next process after the one-hour feed lifetime, retaining disk gate state.
 offset+=(mode==="pause-429"?10:55)*60_000;
 resetPoliteHttpForTests();
 const later=await news(args);
 console.log(JSON.stringify({first,warm,six,later,saved,warmCalls,wireCalls:paths.filter(p=>p.includes("globenewswire.com")).length}));process.exit();
}
if(mode==="defaults" || mode==="quiet" || mode==="fallback" || mode==="during-run"){
 const base={source:"background",action:"buy",direction:"long",horizonDays:30,thesis:"Synthetic",createdAt:"2026-10-01T12:00:00Z"};
 writeFileSync(join(dir,"ideas.jsonl"),[{...base,id:"a",symbol:"SYNTHAA"},{...base,id:"b",amends:"a",symbol:"SYNTHBB"},{...base,id:"intent",symbol:"ALIAS",origin:"owner",action:"hold"},{...base,id:"old",symbol:"ALIAS",horizonDays:1,createdAt:"2026-09-01T12:00:00Z"}].map(i=>JSON.stringify(i)).join('\n'));
 mkdirSync(join(dir,"market-history"));writeFileSync(join(dir,"market-history","bench.json"),JSON.stringify({symbol:"BENCH",series:{TRADES:[{date:"2026-10-01",close:100}]}}));
 // Private-style Flex evidence is entirely synthetic; no broker connection is made.
 mkdirSync(join(process.env.OML_DIR!,"data"),{recursive:true});writeFileSync(join(process.env.OML_DIR!,"data/latest.xml"),'<FlexStatement toDate="20261001" currency="USD"><OpenPosition symbol="SYNTHAA" assetCategory="STK" currency="USD" fxRateToBase="1" position="4" positionValue="200" markPrice="50"/><CashReportCurrency currency="BASE_SUMMARY" endingCash="800"/></FlexStatement>');
 if(mode!=="fallback")writeFileSync(join(dir,"notes","watch.md"),'---\ntitle: "Newswatch synthetic"\ncreatedAt: 2026-10-01T13:45:00Z\n---\nSynthetic baseline.');
 if(mode==="quiet")writeFileSync(join(dir,"logs","runs.jsonl"),JSON.stringify({job:"newswatch",startedAt:"2026-10-01T13:55:00Z",endedAt:"2026-10-01T14:04:00Z",exitCode:0})+'\n'+JSON.stringify({job:"newswatch",startedAt:"2026-10-02T13:00:00Z",endedAt:"2026-10-02T14:00:00Z",exitCode:1})+'\n');
 if(mode==="during-run"){
  writeFileSync(join(dir,"notes","watch.md"),'---\ntitle: "Newswatch synthetic"\ncreatedAt: 2026-10-01T14:08:00Z\n---\nSynthetic baseline.');
  writeFileSync(join(dir,"logs","runs.jsonl"),JSON.stringify({job:"newswatch",startedAt:"2026-10-01T13:45:00Z",endedAt:"2026-10-01T14:10:00Z",exitCode:3})+'\n');
 }
 const r=await news({limit:20});console.log(JSON.stringify({symbols:r.symbols,since:r.since,sinceBasis:r.sinceBasis,headlines:r.items.map(i=>i.headline),credits:r.creditsUsed}));process.exit();
}
if(mode==="ir"){
 const r=await news({symbols:["0000.T"],since:"2026-10-01T00:00:00Z"});console.log(JSON.stringify({items:r.items,coverage:r.coverage.map(c=>({source:c.source,status:c.status})),credits:r.creditsUsed}));process.exit();
}
if(["lookup-outage","feed-outage","missing-feed","purchase-outage"].includes(mode)){
 const symbols=mode==="lookup-outage"?Array.from({length:48},(_,i)=>`SYN${i}`):args.symbols;
 const r=await news({...args,symbols:[...symbols,"0000.T"],since:"2026-10-01T00:00:00Z"});
 console.log(JSON.stringify({lookupCalls:paths.filter(p=>p.endsWith("company_tickers.json")).length,secFeedCalls:paths.filter(p=>p.includes("browse-edgar")).length,wireCalls:paths.filter(p=>p.includes("globenewswire.com")).length,purchaseCalls:paths.filter(p=>p.endsWith(".txt")).length,irCalls:paths.filter(p=>p.includes("://ir.example/")).length,items:r.totalItems,errors:r.coverage.filter(c=>c.status==="error").length}));process.exit();
}
const first=await news(args), cold=calls;
if(mode==="expired" || mode==="cached-only")for(const f of readdirSync(join(dir,"cache/news"))){const p=join(dir,"cache/news",f),r=JSON.parse(readFileSync(p,"utf8"));writeFileSync(p,JSON.stringify({...r,at:0}));}
const second=mode==="cached-only"?await withCachedData(()=>news(args)):await news(args);
console.log(JSON.stringify({items:first.items,duplicates:first.duplicatesRemoved,coverage:first.coverage.map(c=>({source:c.source,symbols:c.symbols,status:c.status,...(c.entries!==undefined?{entries:c.entries,undated:c.undated}: {})})),credits:first.creditsUsed,coldCalls:cold,warmCalls:calls-cold,cached:second.coverage.filter(c=>c.status==='ok'||c.url).map(c=>c.cached),ua,total:first.totalItems,limited:(await news({...args,limit:2})).items.map(i=>i.headline)}));

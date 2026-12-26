import { resetHttpFixture } from "./fixtures/http-state";
import {expect,test} from "bun:test";
import {mkdtempSync,readFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import type {NewsItem} from "../src/data/news";
const api=()=>import("../src/data/news");
const fixture=(name:string)=>readFileSync(join(import.meta.dir,"fixtures/news",name),"utf8");
async function probe(mode:string){
  resetHttpFixture();
 const dir=mkdtempSync(join(tmpdir(),"desk-news-"));
 try{
  const p=Bun.spawn([process.execPath,"test/fixtures/news-probe.ts",mode],{cwd:join(import.meta.dir,".."),env:{...process.env,DESK_DATA_DIR:join(dir,"desk"),OML_DIR:join(dir,"legacy"),TMPDIR:join(dir,"tmp")},stdout:"pipe",stderr:"pipe"});
  const [out,err]=await Promise.all([new Response(p.stdout).text(),new Response(p.stderr).text()]);expect(await p.exited).toBe(0);expect(err).toBe("");return JSON.parse(out);
 }finally{rmSync(dir,{recursive:true,force:true});}
}
test("SEC Atom retains literal acceptance time, items and accession",async()=>{
 const {parseNewsFeed}=await api();
 const p=parseNewsFeed(fixture('current.atom'));expect(p.undated).toBe(0);
 expect(p.entries[0]).toEqual({headline:"8-K - Current report",link:"https://www.sec.gov/Archives/synthetic-8k.htm",publishedAt:"2026-10-01T13:50:00.000Z",issuer:"",tickers:[],form:"8-K",accession:"0900000001-26-000001",items:["2.02","9.01"]});
});
test("RSS CDATA, entities and stock metadata are decoded; timezone-free date stays absent",async()=>{
 const {parseNewsFeed}=await api();
 const r=parseNewsFeed(fixture('releases.rss'));expect(r.undated).toBe(1);
 expect(r.entries[0]).toEqual({headline:"Synthetic Alpha opens R&D centre",link:"https://issuer.example/releases/centre?utm_source=wire",publishedAt:"2026-10-01T14:06:00.000Z",issuer:"Synthetic Alpha Corporation",tickers:["SYNTHAA"],items:[]});expect(r.entries[3]?.publishedAt).toBe(null);
});
test("Atom alternate links and dates beat self links and updated time",async()=>{
 const {parseNewsFeed}=await api();
 expect(parseNewsFeed('<feed><entry><title>Explicit &#x26; original</title><link rel="self" href="https://issuer.example/feed"/><link href="https://issuer.example/release" rel="alternate"/><published>2026-10-01T15:00:00+02:00</published><updated>2026-10-02T15:00:00+02:00</updated></entry></feed>').entries[0]).toEqual({headline:"Explicit & original",link:"https://issuer.example/release",publishedAt:"2026-10-01T13:00:00.000Z",issuer:"",tickers:[],items:[]});
});
test("New York time handles daylight and standard time including repeated session-hour clocks",async()=>{
 const {newsEastern}=await api();
 expect(newsEastern('2026-07-01T13:30:00Z')).toBe('2026-07-01 09:30:00 EDT');expect(newsEastern('2026-01-02T14:30:00Z')).toBe('2026-01-02 09:30:00 EST');
 expect(newsEastern('2026-11-01T05:30:00Z')).toBe('2026-11-01 01:30:00 EDT');expect(newsEastern('2026-11-01T06:30:00Z')).toBe('2026-11-01 01:30:00 EST');
});
test("deduplication keeps links/times across sources and ticker aliases, preserving later releases",async()=>{
 const {deduplicateNews}=await api();
 const base:NewsItem={headline:"Synthetic release",source:"Issuer",publishedAt:"2026-10-01T14:00:00Z",publishedET:"2026-10-01 10:00:00 EDT",link:"https://issuer.example/release",symbols:["SYNTHAA"],symbolMatch:"issuer",items:[]};
 const r=deduplicateNews([base,{...base,source:"Wire",link:"https://wire.example/release",symbols:["SYNTHAA","ALIAS"],publishedAt:"2026-10-01T14:01:00Z"},{...base,publishedAt:"2026-10-02T14:00:00Z",link:"https://issuer.example/next"},{...base,headline:"Different filing",source:"SEC",link:"https://sec.example/other"}]);
 expect(r.length).toBe(3);expect(r[0]?.link).toBe("https://issuer.example/next");expect(r[1]?.publishedAt).toBe("2026-10-01T14:01:00Z");expect(r[1]?.symbols).toEqual(["ALIAS","SYNTHAA"]);expect(r[1]?.alsoSeenAt).toEqual([{source:"Issuer",link:"https://issuer.example/release",publishedAt:"2026-10-01T14:00:00Z"}]);
});
test("raw aggregation filters third-party hits and sales, newest first, with a warm zero-request cache",async()=>{
 const r=await probe('aggregate');expect(r.items.map((i:any)=>[i.headline,i.publishedAt,i.symbols])).toEqual([
  ["Synthetic Alpha opens R&D centre","2026-10-01T14:06:00.000Z",["ALIAS","SYNTHAA"]],
  ["Synthetic Beta expands capacity","2026-10-01T14:05:00.000Z",["SYNTHBB"]],
  ["6-K - Foreign issuer report","2026-10-01T14:02:00.000Z",["SYNTHBB"]],
  ["4 - Ownership statement","2026-10-01T14:00:00.000Z",["SYNTHAA","ALIAS"]],
  ["8-K - Current report","2026-10-01T13:50:00.000Z",["SYNTHAA","ALIAS"]],
 ]);expect(r.items[3].purchases).toEqual({owners:[{cik:"900000003",name:"Synthetic Director",role:"Director"}],planned10b5_1:false,transactions:[{date:"2026-09-30",code:"P",shares:40,price:25,acquired:true,security:"Common stock"}]});
 expect(r.duplicates).toBe(1);expect(r.total).toBe(5);expect(r.coldCalls).toBe(7);expect(r.warmCalls).toBe(0);expect(r.cached).toEqual([true,true,true,true]);expect(r.credits).toBe(0);expect(r.ua).toBe(true);expect(r.limited).toEqual(["Synthetic Alpha opens R&D centre","Synthetic Beta expands capacity"]);
},15000);
test("a late-filing notice passes the SEC filter in plain words, while a quarterly report is still dropped",async()=>{
 const r=await probe('late-filing'),beta=r.items.filter((i:any)=>i.symbols.includes("SYNTHBB")&&i.form);
 expect(beta.map((i:any)=>i.form)).toEqual(["NT 10-K","6-K"]);
 expect(beta[0]).toMatchObject({headline:"NT 10-K - Notification of inability to timely file",items:[],accession:"0900000002-26-000002",
  description:"Notification of late filing: the company says its annual report (10-K) will be late."});
 expect(beta[1]).not.toHaveProperty("description");
},15000);
test("provider failures name affected symbols and stay cached instead of looking like no news",async()=>{
 const r=await probe('failure');expect(r.items.map((i:any)=>i.form)).toEqual(["4","8-K"]);expect(r.coverage.filter((c:any)=>c.status==='error')).toEqual([{source:"GlobeNewswire",symbols:["SYNTHAA","ALIAS"],status:"error"},{source:"SEC EDGAR",symbols:["SYNTHBB"],status:"error"},{source:"GlobeNewswire",symbols:["SYNTHBB"],status:"error"}]);expect(r.warmCalls).toBe(0);expect(r.cached).toEqual([true,true,true,false]);
},15000);
test("expired cache refreshes feeds but not immutable purchase submissions",async()=>{
 const r=await probe('expired');expect(r.coldCalls).toBe(7);expect(r.warmCalls).toBe(4);expect(r.cached).toEqual([false,false,false,false]);
},15000);
test("read-only cached scope never refreshes expired free feeds",async()=>{
 const r=await probe('cached-only');expect(r.warmCalls).toBe(0);expect(r.cached).toEqual([true,true,true,true]);expect(r.total).toBe(5);
},15000);
test("default scope is holdings plus latest open amendments; a saved note alone cannot advance since",async()=>{
 const r=await probe('defaults');expect(r.symbols).toEqual(["SYNTHAA","SYNTHBB"]);expect(r.sinceBasis).toBe("last_24h");expect(r.since.slice(0,16)).toBe("2026-10-01T16:00");expect(r.headlines).toEqual([]);expect(r.credits).toBe(0);
},15000);
test("quiet watch receipts advance baseline, failed runs do not",async()=>{
 expect(await probe('quiet')).toEqual({symbols:["SYNTHAA","SYNTHBB"],since:"2026-10-01T13:55:00.000Z",sinceBasis:"last_newswatch",headlines:["Synthetic Alpha opens R&D centre","Synthetic Beta expands capacity","6-K - Foreign issuer report","4 - Ownership statement"],credits:0});
},15000);
test("without a watch baseline use 24h, while retaining explicit coverage",async()=>{
 const r=await probe('fallback');expect(r.sinceBasis).toBe("last_24h");expect(r.since.slice(0,16)).toBe("2026-10-01T16:00");expect(r.symbols).toEqual(["SYNTHAA","SYNTHBB"]);expect(r.headlines).toEqual([]);
},15000);
test("published issuer RSS works for non-SEC names, including RDF and non-US session time",async()=>{
 const r=await probe('ir');expect(r.items).toEqual([{headline:"IR & results",source:"0000.T issuer RSS",publishedAt:"2026-10-01T11:00:00.000Z",publishedET:"2026-10-01 07:00:00 EDT",link:"https://issuer.example/ir.pdf",symbols:["0000.T"],symbolMatch:"issuer",items:[]}]);expect(r.coverage).toEqual([{source:"SEC EDGAR",status:"not_registered"},{source:"0000.T issuer RSS",status:"ok"}]);expect(r.credits).toBe(0);
},15000);

test("distinct SEC accessions cannot collapse through an identical wire headline",async()=>{
 const {deduplicateNews}=await api();
 const base:NewsItem={headline:"8-K - Current report",source:"SEC EDGAR",publishedAt:"2026-10-01T14:00:00Z",publishedET:"2026-10-01 10:00:00 EDT",link:"https://sec.example/first",symbols:["SYNTHAA"],symbolMatch:"SEC CIK",form:"8-K",accession:"0900000001-26-000001",items:["2.02"]};
 const r=deduplicateNews([base,{...base,link:"https://sec.example/second",accession:"0900000001-26-000002",items:["5.02"]},{...base,source:"Wire",form:undefined,accession:undefined,publishedAt:"2026-10-01T14:01:00Z",link:"https://wire.example/release",symbolMatch:"issuer"}]);
 expect(r.length).toBe(3);expect(r.filter(i=>i.accession).map(i=>i.accession).sort()).toEqual(["0900000001-26-000001","0900000001-26-000002"]);
 expect(deduplicateNews([base,{...base,accession:"0900000001-26-000002"}]).length).toBe(2);
});
test("report save time cannot skip a release published during the previous job",async()=>{
 const r=await probe('during-run');expect(r.since).toBe("2026-10-01T13:45:00.000Z");expect(r.headlines).toContain("Synthetic Beta expands capacity");
},15000);
test("a 15:30 gate using a 15:29 empty cache still sees the 15:29:30 release after the 16:30 refresh",async()=>{
 const r=await probe('cached-cutoff');
 expect(r).toEqual({first:"skip",cutoff:"2026-11-16T15:29:00.000Z",later:"run",headlines:["Synthetic Alpha release"]});
},15000);
test("issuer-directory outage is attempted once and leaves independent IR coverage working",async()=>{
 const r=await probe('lookup-outage');expect(r.lookupCalls).toBe(1);expect(r.irCalls).toBe(1);expect(r.items).toBe(1);expect(r.errors).toBe(49);
},20000);
test("host outages do not repeat timeouts for every issuer; other sources still work",async()=>{
 const r=await probe('feed-outage');expect(r.secFeedCalls).toBe(1);expect(r.wireCalls).toBe(1);expect(r.irCalls).toBe(1);expect(r.items).toBe(1);expect(r.errors).toBe(4);
},15000);
test("one missing issuer feed does not suppress another issuer on the same host",async()=>{
 const r=await probe('missing-feed');expect(r.secFeedCalls).toBe(2);expect(r.wireCalls).toBe(2);expect(r.items).toBe(3);expect(r.errors).toBe(2);
},15000);
test("Form 4 archive outage is not retried for each purchase candidate",async()=>{
 const r=await probe('purchase-outage');expect(r.purchaseCalls).toBe(1);expect(r.irCalls).toBe(1);expect(r.errors).toBeGreaterThan(0);
},15000);

test("GlobeNewswire feeds last an hour while SEC and issuer IR feeds keep five minutes",async()=>{
 const r=await probe('lifetimes');
 expect(r.cold).toEqual({sec:2,wire:2,ir:1});expect(r.six).toEqual({sec:4,wire:2,ir:2});expect(r.hour).toEqual({sec:6,wire:4,ir:3});
 expect(r.sixCached).toEqual([false,true,false,true,false]);expect(r.hourCached).toEqual([false,false,false,false,false]);expect(r.sourcePauses).toEqual([]);
},15000);

for(const mode of ['pause-block','pause-403','pause-persisted','pause-unknown'])test(`${mode}: refusal details survive cache and same-call skips, independently of SEC`,async()=>{
 const r=await probe(mode),unknown=mode==='pause-unknown';
 expect(r.warmCalls).toBe(0);expect(r.wireCalls).toBe(mode==='pause-block'||mode==='pause-403'?1:0);
 for(const result of [r.first,r.warm,r.six,r.later]){
  expect(result.sourcePauses).toHaveLength(1);
  const pause=result.sourcePauses[0];expect(pause.source).toBe('GlobeNewswire');expect(pause.until).toBe(unknown?null:'2026-11-02T23:21:00.000Z');
  expect(pause.note).toContain(mode==='pause-403'?'GlobeNewswire refused the request (HTTP 403)':'GlobeNewswire blocked the desk with an access-check page');
  expect(pause.note).toContain('SEC filings are unaffected by this pause.');
  if(unknown){expect(pause.note).toContain('waiting for the source cooldown');expect(pause.note).not.toContain('at 00:21');}
  else {expect(pause.note).toContain('at 00:21 on 2 Nov 2026 Berlin time');expect(pause.note).toContain('retries after 00:21 on 3 Nov 2026 Berlin time');}
  const wire=result.coverage.filter((c:any)=>c.source==='GlobeNewswire');expect(wire).toHaveLength(2);expect(wire.map((c:any)=>c.error)).toEqual([pause.note,pause.note]);
  expect(result.coverage.filter((c:any)=>c.source==='SEC EDGAR').map((c:any)=>c.status)).toEqual(['ok','ok']);expect(result.items.some((i:any)=>i.source==='SEC EDGAR')).toBe(true);
 }
 expect(r.saved).toHaveLength(1);expect(r.saved[0].pause.note).toBe(r.first.sourcePauses[0].note);expect(r.saved[0].hostUnavailable).toBe(true);
 if(!unknown){expect(r.saved[0].pause.refusedAt).toBeGreaterThanOrEqual(Date.parse('2026-11-01T23:21:00Z'));expect(r.saved[0].pause.retryAt).toBeGreaterThanOrEqual(Date.parse('2026-11-02T23:21:00Z'));}
 expect(r.warm.coverage.filter((c:any)=>c.source==='GlobeNewswire').map((c:any)=>c.cached)).toEqual([true,false]);
 expect(r.six.coverage.filter((c:any)=>c.source==='GlobeNewswire').map((c:any)=>c.cached)).toEqual([true,false]);
 expect(r.later.coverage.filter((c:any)=>c.source==='GlobeNewswire').map((c:any)=>c.cached)).toEqual([false,false]);
},15000);

test("a shorter rate-limit cooldown is not extended by the one-hour feed cache",async()=>{
 const r=await probe('pause-429');
 expect(r.first.sourcePauses).toHaveLength(1);expect(r.first.sourcePauses[0].note).toContain('HTTP 429');expect(r.first.sourcePauses[0].note).toContain('retries after 00:36 on 2 Nov 2026 Berlin time');
 expect(r.warmCalls).toBe(0);expect(r.later.sourcePauses).toEqual([]);expect(r.later.coverage.filter((c:any)=>c.source==='GlobeNewswire').map((c:any)=>c.status)).toEqual(['ok','ok']);expect(r.wireCalls).toBe(3);
},15000);

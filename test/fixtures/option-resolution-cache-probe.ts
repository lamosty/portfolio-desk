import { mock } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync, readFileSync, readdirSync, lstatSync, rmSync, symlinkSync, linkSync, renameSync } from "node:fs";
import { join } from "node:path";
import { indexContractEvidence, seedContractEvidence } from "./option-contract-evidence";

const root=process.argv[2]!,mode=process.argv[3]!,data=join(root,"desk");
process.env.DESK_DATA_DIR=data;process.env.OML_DIR=join(root,"absent");
mkdirSync(data,{recursive:true});
writeFileSync(join(data,"desk.config.json"),JSON.stringify({marketdata:{mode:"cached",dailyBudget:10,reserveFloor:2}}));
const now=Date.parse("2026-09-30T15:00:00Z"),NativeDate=Date;
globalThis.Date=new Proxy(NativeDate,{construct:(t,args)=>Reflect.construct(t,args.length?args:[now]),get:(t,k)=>k==="now"?()=>now:Reflect.get(t,k)});
const symbol="AAA261030C00110000",cache=join(data,"cache","ibkr-market");
const legacy=mode.startsWith("legacy-") || mode==="large-unindexed";
const secondSymbol = "AAA261030C00120000";
const secondRow = { optionSymbol: secondSymbol, strike: 120 };
const batched = mode === "legacy-details-batch";
const source=seedContractEvidence(data,batched ? [symbol, secondSymbol] : [symbol],"COMMON",!legacy);
const target=join(cache,"option-resolution",createHash("sha1").update(symbol).digest("hex"));
const name=(s:string)=>createHash("sha1").update(s).digest("hex")+".json";
const reference=join(target,source.split("/").at(-1)!);
const row={optionSymbol:symbol,expiration:"2026-10-30",side:"call" as const,strike:110,dte:30,underlyingPrice:80,multiplier:100,multiplierSource:"standard_contract_filter" as const};
let fetches=0,connections=0;
mock.module("../../src/data/ibkr",()=>({withIBKRClient:async()=>{connections++;throw Error("Unexpected broker acquisition");}}));
globalThis.fetch=(async(_input:RequestInfo|URL):Promise<Response>=>{fetches++;throw Error("Unexpected paid acquisition");}) as typeof fetch;
const record=JSON.parse(readFileSync(source,"utf8")),e=record.value[0].resolution;
if(mode==="wrong-option")e.option.contract.localSymbol="AAA261030C00100000";
if(mode==="invalid-multiplier")e.option.contract.multiplier=10;
if(mode==="invalid-security")e.option.contract.secType="FOP";
if(mode==="unsupported-underlying")e.underlyings[0].contract.secType="IND";
if(mode==="wrong-underlying")e.underlyings[0].contract.symbol="BBB";
if(mode==="future")e.observedAt=new Date(now+1).toISOString();
if(mode==="ambiguous")e.underlyings.push({...e.underlyings[0],contract:{...e.underlyings[0].contract,conId:999}});
if(mode==="stale-reference")record.value[0].optionSymbol="BBB261030C00110000";
writeFileSync(source,JSON.stringify(record));
if(["conflict","newest"].includes(mode)) {
 const other=JSON.parse(JSON.stringify(record)),r=other.value[0].resolution;
 if(mode==="conflict") { r.underlyings[0].contract.conId=777;r.option.underConId=777;r.optionAlternatives[0].underConId=777;r.definitions[0].underConId=777; }
 else r.observedAt=new Date(now-1000).toISOString();
 const file=join(cache,name("second-chain"));writeFileSync(file,JSON.stringify(other));indexContractEvidence(data,[symbol],file);
}
const detailsName = name("bet-card-contracts:AAA:2026-10-30:call");
if (["details-conflict", "legacy-details-conflict", "legacy-details-batch", "legacy-details-overflow", "details-expiry-format", "details-expiry-format-conflict"].includes(mode)) {
 const { option, optionAlternatives: _, ...details } = JSON.parse(JSON.stringify(e));
 if (mode.endsWith("conflict")) option.contract.conId = 456789;
 // The broker's details call can spell the same expiry with its closing time and zone.
 if (mode.startsWith("details-expiry-format")) option.contract.lastTradeDateOrContractMonth = "20261030 16:15:00 US/Eastern";
 const second = batched ? { ...record.value[1].resolution.option } : undefined;
 if (second) second.contract = { ...second.contract, conId: 456789 };
 writeFileSync(join(cache, name("bet-card-contracts:AAA:2026-10-30:call")),
   JSON.stringify({ at: now, value: { ...details, optionDetails: second ? [option, second] : [option] } }));
}
if(mode==="large-absent") { rmSync(target,{recursive:true});record.value[0].optionSymbol="BBB261030C00110000";writeFileSync(source,JSON.stringify(record)); }
if(mode.startsWith("large-") || mode==="stale-price") {
 for(let i=0;i<700;i++)writeFileSync(join(cache,name(`unrelated:${i}`)),JSON.stringify({value:{last:42}}));
 // An unrelated hazardous record cannot poison a targeted indexed read.
 symlinkSync(source,join(cache,name("unrelated-symlink")));
}
if(mode==="legacy-boundary" || mode==="legacy-overflow" || mode==="legacy-details-overflow") {
 for(let i=1;i<(mode==="legacy-boundary"?256:257);i++)writeFileSync(join(cache,name(`unrelated:${i}`)),JSON.stringify({value:{last:42}}));
}
const hazard=mode.match(/^(legacy|ref|source)-(fifo|symlink|directory|hardlink|oversized|malformed)$/);
if(hazard) {
 const [,where,kind]=hazard;
 const file=where==="ref"?reference:where==="legacy"?join(cache,name("hazard")):source;
 rmSync(file,{force:true});
 if(kind==="fifo") { if(Bun.spawnSync(["mkfifo",file]).exitCode!==0)throw Error("Synthetic FIFO creation failed"); }
 if(kind==="symlink")symlinkSync(join(data,"desk.config.json"),file);
 if(kind==="directory")mkdirSync(file);
 if(kind==="hardlink")linkSync(join(data,"desk.config.json"),file);
 if(kind==="oversized")writeFileSync(file,Buffer.alloc(where==="ref"?1:2*1024*1024+1,32));
 if(kind==="malformed")writeFileSync(file,"{");
}
if(mode==="dangling-reference")rmSync(source);
if(mode==="index-symlink" || mode==="target-symlink" || mode==="cache-symlink") {
 const file=mode==="cache-symlink"?cache:mode==="index-symlink"?join(cache,"option-resolution"):target;
 renameSync(file,file+"-real");symlinkSync(file+"-real",file);
}
if(mode==="reference-bound")for(let i=0;i<257;i++)writeFileSync(join(target,name(`reference:${i}`)),"");
if(mode==="byte-bound") {
 for(let i=0;i<9;i++) {
  const file=join(cache,name(`large-chain:${i}`)),value=JSON.parse(JSON.stringify(record));value.padding=" ".repeat(1900000);
  writeFileSync(file,JSON.stringify(value));indexContractEvidence(data,[symbol],file);
 }
}
// A retained qualification never supplies prices. Only this independently dated
// provider fixture can satisfy selectedOptionQuote's unchanged freshness checks.
const md=join(data,"cache","md");mkdirSync(md,{recursive:true});
const url=`https://api.marketdata.app/v1/options/quotes/${symbol}/?mode=live`;
writeFileSync(join(md,name(url)),JSON.stringify({at:now,body:{s:"ok",optionSymbol:[symbol],bid:[2],ask:[4],iv:[.3],underlyingPrice:[105],updated:[(now-(mode==="stale-price"?900000:0))/1000]}}));
function snapshot(path:string):unknown {
 const s=lstatSync(path);
 return [path,s.mode,s.size,s.mtimeMs,s.isDirectory()?readdirSync(path).sort().map(n=>snapshot(join(path,n))):undefined];
}
// Configuration initializes the desk's standard directories independently of
// cache reads. Establish that normal setup before measuring read-only behavior.
const {config}=await import("../../src/config");config();
const before=JSON.stringify(snapshot(data));
let detailsOpens = 0, chainOpens = 0, legacyScans = 0;
if (batched) {
 const fs = await import("node:fs");
 const open = fs.openSync, opendir = fs.opendirSync;
 mock.module("node:fs", () => ({ ...fs,
  openSync: (...args: Parameters<typeof open>) => {
   if (String(args[0]).endsWith("/" + detailsName)) detailsOpens++;
   if (String(args[0]).endsWith("/" + source.split("/").at(-1))) chainOpens++;
   return open(...args);
  },
  opendirSync: (...args: Parameters<typeof opendir>) => {
   if (fs.readlinkSync(String(args[0])) === cache) legacyScans++;
   return opendir(...args);
  },
 }));
}
const {cachedOptionResolution}=await import("../../src/data/ibkr-market");
const {selectedOptionQuote}=await import("../../src/data/marketdata");
const {withCachedData}=await import("../../src/data/access");
const {usableSelectedQuote}=await import("../../src/calc/option-inputs");
if (batched) {
 const other = { ...row, ...secondRow };
 const results = withCachedData(() => cachedOptionResolution([row, other], "AAA", { diagnostics: true }));
 console.log(JSON.stringify({ found: !!results?.get(row)?.value, conflict: results?.get(other)?.unavailable,
  detailsOpens, chainOpens, legacyScans, fetches, connections, unchanged: before === JSON.stringify(snapshot(data)) }));
} else {
 const resolution=withCachedData(()=>cachedOptionResolution(row,"AAA"));
 const selected={...row},quote=await withCachedData(()=>selectedOptionQuote(selected,"AAA"));
 console.log(JSON.stringify({found:!!resolution,observedAt:resolution?.observedAt,usable:usableSelectedQuote(selected,quote,"AAA",now),quote,fetches,connections,unchanged:before===JSON.stringify(snapshot(data))}));
}

import { BarSizeSetting, EventName, SecType, OptionType, WhatToShow, type Contract, type ContractDetails, type IBApi } from "@stoqey/ib";
import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, opendirSync, readdirSync, readFileSync, readSync, rmSync, writeFileSync, lstatSync,unlinkSync,rmdirSync,renameSync,fsyncSync,constants,ftruncateSync,writeSync, type Stats } from "node:fs";
import { join } from "node:path";
import * as broker from "./ibkr";
import { config } from "../config";
import { sessionClock } from "./volume";
import { isUSPrimaryListing } from "./account-readings";
import { cachedDataOnly, requireProviderAccess } from "./access";
import { brokerContractDate } from "./ibkr-contract-date";
import type { OptionQuote, OptionRow, Quote } from "./marketdata";
import { resolutionFromDetails, selectedContractIdentity, type OptionQualification, type ResolutionEvidence } from "../calc/option-inputs";

export { equityQuoteSession } from "./marketdata";

export type DataSource = "ibkr" | "marketdata";
export type Provenance = { source?: DataSource; fieldSources?: Record<string, string>; marketDataType?: number; receivedAt?: string; lastTradeAt?: string; volumeUnit?: "tws_native" | "shares" | "contracts"; fieldTimes?: Record<string, string>; fallbackReason?: string };
export type MarketBar = { date: string; time?: string; open?: number; high?: number; low?: number; close: number; volume?: number } & Provenance;
export type IBKRResult<T> = { value?: T; unavailable?: string };
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The research collector yields only to a live, unexpired owner-tool waiter. */
export function ibkrMarketWanted(dataDir = config().dataDir, now = Date.now()): boolean {
  try {
    const want = JSON.parse(readFileSync(join(dataDir, "cache", "ibkr-market", "market.want"), "utf8"));
    if (!Number.isInteger(want.pid) || want.pid <= 0 || typeof want.nonce !== "string" || !want.nonce
      || !Number.isFinite(want.expiresAt) || want.expiresAt <= now) return false;
    try { process.kill(want.pid, 0); } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
    return true;
  } catch { return false; }
}

/** Opt-in wait for owner-facing tools only. Never changes the market lease itself. */
export async function waitForIBKRMarket<T>(run: () => Promise<IBKRResult<T>>, deadline: number): Promise<IBKRResult<T>> {
  let marker: string | undefined;
  const nonce = crypto.randomUUID();
  try {
    for (;;) {
      const result = await run();
      if (result.unavailable !== "IBKR market reader busy") return result;
      const remaining = deadline - performance.now();
      if (remaining <= 0) return result;
      marker ??= join(dir(), "market.want");
      // Atomic replacement lets the collector see a complete marker during refreshes.
      // Concurrent waiters may replace it; cleanup must leave their marker alone.
      const temp = `${marker}.${nonce}.tmp`;
      try {
        writeFileSync(temp, JSON.stringify({ pid: process.pid, nonce, expiresAt: Date.now() + 90_000 }), { mode: 0o600 });
        renameSync(temp, marker);
      } finally { rmSync(temp, { force: true }); }
      await sleep(Math.min(250, remaining));
    }
  } finally {
    if (marker) {
      try {
        const want = JSON.parse(readFileSync(marker, "utf8"));
        if (want.pid === process.pid && want.nonce === nonce) unlinkSync(marker);
      } catch { /* Already removed or replaced; never remove another waiter's marker. */ }
    }
  }
}

const dir = () => { const p = join(config().dataDir, "cache", "ibkr-market"); if (!cachedDataOnly() && process.env.DESK_DEMO !== "1") mkdirSync(p, { recursive: true }); return p; };
const file = (key: string) => join(dir(), createHash("sha1").update(key).digest("hex") + ".json");
const read = <T>(key: string, ttl: number): T | undefined => {
  try { const c = JSON.parse(readFileSync(file(key), "utf8")); const age = Date.now() - c.at; return age >= 0 && age < ttl ? c.value : undefined; } catch { return undefined; }
};
const save = (key: string, value: unknown) => {
  const path = file(key);
  writeFileSync(path, JSON.stringify({ at: Date.now(), value }));
  if (key.startsWith("chain:") && Array.isArray(value)) indexOptionResolution(key, value);
};
export const cachedIBKRQuote = (symbol: string, dataDir = config().dataDir) => {
  // Looking up a missing stored quote must not create a cache directory.
  const path = join(dataDir, "cache", "ibkr-market", createHash("sha1").update(`quote:${symbol.toUpperCase()}`).digest("hex") + ".json");
  try { const c = JSON.parse(readFileSync(path, "utf8")); return Date.now() >= c.at ? c.value as Quote : undefined; } catch { return undefined; }
};
let requestId = 20000;
let connectionBackoff = 0;
let backoffReason = "IBKR disconnected";
const CONNECT_TIMEOUT = "IBKR connection timeout"; // Thrown by broker.withIBKRClient before its read starts.

function readOwnedCache<T>(key:string,ttl:number,work:OwnedMarketWork):T|undefined {
 let f:number|undefined;
 try{marketOwnedCheck(work);f=openSync(file(key),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);const s=fstatSync(f);if(!s.isFile()||s.nlink!==1||s.uid!==process.getuid?.()||s.size>1048576)return;const b=Buffer.alloc(s.size+1),n=readSync(f,b,0,b.length,0);if(n!==s.size)return;marketOwnedCheck(work);const c=JSON.parse(b.subarray(0,n).toString());marketOwnedCheck(work);if(!Number.isFinite(c.at)||c.at>Date.now()||Date.now()-c.at>=ttl||c.value===undefined)return;return c.value;}catch{return;}finally{if(f!==undefined)closeSync(f);}
}
function saveOwnedCache(key:string,value:unknown,work:OwnedMarketWork,leaseCheck:()=>void){
 marketOwnedCheck(work);leaseCheck();const directory=dir(),d=openSync(directory,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW),name=createHash("sha1").update(key).digest("hex")+".json",temp=".owned-"+crypto.randomUUID();
 let f:number|undefined,identity:{dev:number;ino:number}|undefined;
 const match=(a:{dev:number;ino:number},b:{dev:number;ino:number})=>a.dev===b.dev&&a.ino===b.ino;
 try{
  const existing=()=>{try{const s=lstatSync(`/proc/self/fd/${d}/${name}`);if(!s.isFile()||s.nlink!==1||s.uid!==process.getuid?.())throw Error("IBKR owned cache refused");return s;}catch(e){if((e as NodeJS.ErrnoException).code==="ENOENT")return;throw e;}};
  const prior=existing(),bytes=Buffer.from(JSON.stringify({at:Date.now(),value}));if(bytes.length>1048576)throw Error("IBKR owned cache bounded");
  f=openSync(`/proc/self/fd/${d}/${temp}`,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);identity=fstatSync(f);writeFileSync(f,bytes);fsyncSync(f);
  marketOwnedCheck(work);leaseCheck();const current=existing();if(!!prior!==!!current||prior&&current&&!match(prior,current)||!match(identity,lstatSync(`/proc/self/fd/${d}/${temp}`))||!match(fstatSync(d),lstatSync(directory)))throw Error("IBKR owned cache changed");
  renameSync(`/proc/self/fd/${d}/${temp}`,`/proc/self/fd/${d}/${name}`);fsyncSync(d);
 }finally{if(identity){try{const s=lstatSync(`/proc/self/fd/${d}/${temp}`);if(s.isFile()&&s.nlink===1&&match(identity,s))unlinkSync(`/proc/self/fd/${d}/${temp}`);}catch{}}if(f!==undefined)closeSync(f);closeSync(d);}
}
export type OwnedMarketWork={signal:AbortSignal;deadline:number};
function marketOwnedCheck(work?:OwnedMarketWork){if(work&&(work.signal.aborted||!Number.isFinite(work.deadline)||performance.now()>=work.deadline))throw new Error("IBKR owned observation expired");}
function ownMarketPromise<T>(pending:Promise<T>,work:OwnedMarketWork,stopClient:()=>void):Promise<T>{
 return new Promise((resolve,reject)=>{const clean=()=>{clearTimeout(timer);work.signal.removeEventListener("abort",stop);};const stop=()=>{clean();try{stopClient();}catch{}reject(new Error("IBKR owned observation expired"));};const timer=setTimeout(stop,Math.max(0,work.deadline-performance.now()));work.signal.addEventListener("abort",stop,{once:true});pending.then(v=>{clean();try{marketOwnedCheck(work);resolve(v);}catch{reject(new Error("IBKR owned observation expired"));}},()=>stop());if(work.signal.aborted)stop();});
}
// Across desk processes, only one market batch runs at once (four streaming lines maximum).
// Readers fail over when busy unless they opt into an owner-tool wait. A dead process releases its
// lease on the next read. Historical reservations survive reconnects and process restarts.
async function attempt<T>(key: string, ttl: number, run: (ib: IBApi) => Promise<T>, accept?: (value:T)=>boolean, owned?:OwnedMarketWork, readCache?: (ttl: number) => T | undefined): Promise<IBKRResult<T>> {
  try{marketOwnedCheck(owned);}catch{return {unavailable:"IBKR owned observation expired"};}
  if (process.env.DESK_DEMO === "1") return { unavailable: "IBKR disabled in synthetic demo" };
  // A live outage outranks cached ticks. Contract qualification has no quote freshness
  // claim: its existing 24-hour cache may still establish identity during backoff.
  if (!cachedDataOnly() && connectionBackoff > Date.now() && !key.startsWith("bet-card-contracts:")) return { unavailable: backoffReason };
  const maxAge = cachedDataOnly() ? Infinity : ttl;
  const cached = owned ? readOwnedCache<T>(key, maxAge, owned) : readCache ? readCache(maxAge) : read<T>(key, maxAge);
  if (cached !== undefined && (!accept || accept(cached))) return { value: cached };
  if (!cachedDataOnly() && connectionBackoff > Date.now()) return { unavailable: backoffReason };
  if (cachedDataOnly()) return { unavailable: "IBKR no stored coverage" };
  try { requireProviderAccess("IBKR"); } catch { return { unavailable: "IBKR web view uses stored coverage only" }; }
  const denied = owned?readOwnedCache<string>(`unavailable:${key}`,60000,owned):read<string>(`unavailable:${key}`, 60_000);
  if (denied) return { unavailable: denied };
  if (typeof broker.withIBKRClient !== "function") return { unavailable: "IBKR disconnected" };
  const lock = join(dir(), "market.lock"),nonce=owned?crypto.randomUUID():undefined;
  let pending:Promise<T>|undefined,client:IBApi|undefined,lease:{dev:number;ino:number}|undefined,ownerFile:{dev:number;ino:number}|undefined;
  const leaseCheck=()=>{if(!owned)return;const d=openSync(lock,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);try{const st=fstatSync(d);if(!lease||st.dev!==lease.dev||st.ino!==lease.ino||st.uid!==process.getuid?.())throw Error("IBKR owned lease changed");const f=openSync(`/proc/self/fd/${d}/owner.json`,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);try{const o=fstatSync(f);if(!ownerFile||!o.isFile()||o.nlink!==1||o.dev!==ownerFile.dev||o.ino!==ownerFile.ino||o.uid!==process.getuid?.()||o.size>512)throw Error("IBKR owned lease changed");const b=Buffer.alloc(513),n=readSync(f,b,0,b.length,0);if(n>512)throw Error("IBKR owned lease changed");const v=JSON.parse(b.subarray(0,n).toString());if(v.pid!==process.pid||v.nonce!==nonce)throw Error("IBKR owned lease changed");}finally{closeSync(f);}}finally{closeSync(d);}};
  const cleanup=()=>{if(!owned){rmSync(lock,{recursive:true,force:true});return;}try{leaseCheck();const d=openSync(lock,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);try{const names=readdirSync(`/proc/self/fd/${d}`);if(names.length!==1||names[0]!=="owner.json")return;const current=lstatSync(lock);if(current.dev!==lease!.dev||current.ino!==lease!.ino)return;unlinkSync(`/proc/self/fd/${d}/owner.json`);const again=lstatSync(lock);if(again.dev===lease!.dev&&again.ino===lease!.ino)rmdirSync(lock);}finally{closeSync(d);}}catch{/* Refuse foreign/replaced resources; no mode repair. */}};
  try { mkdirSync(lock);if(owned){const d=openSync(lock,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);try{lease=fstatSync(d);const f=openSync(`/proc/self/fd/${d}/owner.json`,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);try{ownerFile=fstatSync(f);writeFileSync(f,JSON.stringify({pid:process.pid,nonce}));}finally{closeSync(f);}}finally{closeSync(d);}}else writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: process.pid })); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    if(owned)return {unavailable:"IBKR market reader busy"}; // Never reclaim an unowned lease in the opt-in path.
    try {
      const { pid } = JSON.parse(readFileSync(join(lock, "owner.json"), "utf8"));
      try { process.kill(pid, 0); } catch (err) { if ((err as NodeJS.ErrnoException).code === "ESRCH") rmSync(lock, { recursive: true, force: true }); }
    } catch { /* Another process may still be writing its lease. */ }
    return { unavailable: "IBKR market reader busy" };
  }
  try {
    marketOwnedCheck(owned);
    pending=broker.withIBKRClient(async ib=>{marketOwnedCheck(owned);client=ib;return run(ib);});
    let value:T;
    if(owned)value=await ownMarketPromise(pending,owned,()=>client?.disconnect());
    else try{value=await pending;}catch(e){
      // A live gateway sometimes leaves one connect unanswered for a few seconds, around a
      // short drop of its broker link. The read never started (the timeout fires before run),
      // so one retry is safe; without it a single stall put every later symbol on delayed data.
      if((e as Error).message!==CONNECT_TIMEOUT)throw e;
      await sleep(1000);
      pending=broker.withIBKRClient(async ib=>{client=ib;return run(ib);});
      value=await pending;
    }
    marketOwnedCheck(owned);leaseCheck();if(owned)saveOwnedCache(key,value,owned,leaseCheck);else save(key,value); return { value };
  } catch (e) {
    try{marketOwnedCheck(owned);leaseCheck();}catch{return {unavailable:"IBKR owned observation expired or lost"};}
    // No raw broker messages: they can contain account/connection details.
    const message = (e as Error).message;
    const reason = /^IBKR (?:market data type|request error|historical pacing|no |unsupported|connection)/.test(message) ? message : "IBKR market data unavailable";
    // A stalled connect (twice, after the retry above) holds back this process for 15 s, not the
    // 60 s of a known outage, and leaves no per-symbol refusal for other processes to reuse.
    const stalled = reason === CONNECT_TIMEOUT;
    if (reason.startsWith("IBKR connection") || /(?:^|\()IBKR request error (100|101|420)(?:$|\))/.test(reason)) { connectionBackoff = Date.now() + (stalled ? 15_000 : 60_000); backoffReason = reason; }
    if (stalled) return { unavailable: reason };
    if(owned){try{saveOwnedCache(`unavailable:${key}`,reason,owned,leaseCheck);}catch{return {unavailable:"IBKR owned cache unavailable"};}}else save(`unavailable:${key}`, reason);
    return { unavailable: reason };
  } finally { if(owned&&pending)void pending.then(cleanup,cleanup);else cleanup(); }
}

const stock = (symbol: string): Contract => ({ symbol: symbol.toUpperCase(), secType: SecType.STK, exchange: "SMART", currency: "USD" });
const finite = (n: number | undefined) => n !== undefined && Number.isFinite(n) && Math.abs(n) < 1e100;
const price = (n: number | undefined) => finite(n) && n! >= 0;
const size = (n: number | undefined) => finite(n) && n! >= 0;

/** Live ticks only; delayed ticks and missing values never become observed zeroes. */
async function ticks(ib: IBApi, contract: Contract, allowEmpty = false,owned?:OwnedMarketWork): Promise<Quote & OptionQuote & { gamma?: number; vega?: number; theta?: number; openInterest?: number }> {
  marketOwnedCheck(owned);
  const id = ++requestId;
  const out: Quote & OptionQuote & { gamma?: number; vega?: number; theta?: number; openInterest?: number } = { symbol: String(contract.symbol), optionSymbol: String(contract.localSymbol ?? "").replaceAll(" ", ""), source: "ibkr", fieldSources: {}, fieldTimes: {} };
  return new Promise((resolve, reject) => {
    let type: number | undefined;
    let ended = false;
    let extended = false;
    const sideSizes: Record<string, number> = {};
    let previousClose: number | undefined;
    const stamp = (field: string, source = "ibkr") => { out.fieldSources![field] = source; out.receivedAt = new Date().toISOString(); out.fieldTimes![field] = out.receivedAt; };
    const finish = (err?: Error) => {
      if (ended) return;
      if (!err && !extended && contract.secType === SecType.OPT && (out.bid === undefined || out.ask === undefined)) { extended = true; timer = setTimeout(() => finish(), 4000); return; }
      ended = true; clearTimeout(timer);owned?.signal.removeEventListener("abort",abort);
      for (const [event, listener] of listeners) ib.off(event, listener);
      ib.cancelMktData(id);
      if (!err && type !== 1) err = new Error(`IBKR market data type ${type ?? "unknown"}`);
      for (const side of ["bid", "ask"] as const) if (out[side] === 0 && !(sideSizes[side]! > 0)) { delete out[side]; delete out.fieldSources![side]; delete out.fieldTimes![side]; }
      if (!err && !allowEmpty && out.last === undefined && out.bid === undefined && out.ask === undefined) err = new Error("IBKR no usable quote");
      // 'updated' is the oldest receipt of the two execution sides, never the last trade's time.
      out.updated = contract.secType === SecType.STK && out.lastTradeAt ? out.lastTradeAt : sideTimes.length ? sideTimes.sort()[0] : out.receivedAt;
      out.marketDataType = type;
      if (out.bid !== undefined && out.ask !== undefined && out.bid <= out.ask) { out.mid = (out.bid + out.ask) / 2; stamp("mid", "ibkr_bid_ask_mid"); }
      if (contract.secType === SecType.STK && out.last !== undefined && previousClose! > 0) { out.changePct = Math.round((out.last / previousClose! - 1) * 10000) / 100; stamp("changePct", "ibkr_last_vs_close"); }
      err ? reject(err) : resolve(out);
    };
    const sideTimes: string[] = [];
    const listeners: [EventName, (...args: any[]) => void][] = [
      [EventName.marketDataType, (req: number, value: number) => { if (req !== id) return; type = value; if (value !== 1) finish(new Error(`IBKR market data type ${value}`)); }],
      [EventName.tickPrice, (req: number, field: number, value: number) => {
        if (req !== id) return;
        if (field === 9 && value > 0) previousClose = value;
        const key = ({ 1: "bid", 2: "ask", 4: "last" } as Record<number, "bid" | "ask" | "last">)[field];
        if (!key) return;
        if (!price(value) || key === "last" && value <= 0) {
          delete out[key]; delete out.fieldSources![key]; delete out.fieldTimes![key];
          return;
        }
        out[key] = value; stamp(key); if (key !== "last") sideTimes.push(out.receivedAt!);
      }],
      [EventName.tickSize, (req: number, field: number, value: number) => {
        if (req !== id || !size(value)) return;
        if (field === 0 || field === 3) sideSizes[field === 0 ? "bid" : "ask"] = value;
        if (field === 8 || field === 29 || field === 30) { out.volume = value; out.volumeUnit = contract.secType === SecType.OPT ? "contracts" : "tws_native"; stamp("volume"); }
        if ((contract.right === "C" && field === 27) || (contract.right === "P" && field === 28)) { out.openInterest = value; stamp("openInterest"); }
      }],
      [EventName.tickString, (req: number, field: number, value: string) => {
        if (req === id && field === 45 && Number(value) > 0) { out.lastTradeAt = new Date(Number(value) * 1000).toISOString(); out.fieldTimes!.last = out.lastTradeAt; }
      }],
      [EventName.tickOptionComputation, (req: number, field: number, _attrib: number, iv: number, delta: number, _opt: number, _pv: number, gamma: number, vega: number, theta: number, underlyingPrice: number) => {
        if (req !== id || field !== 13) return; // Model greeks, explicitly distinct from executable bid/ask.
        for (const [key, value] of Object.entries({ iv: iv > 0 ? iv : undefined, delta: Math.abs(delta) <= 1 ? delta : undefined, gamma: gamma >= 0 ? gamma : undefined, vega: vega >= 0 ? vega : undefined, theta: theta !== -2 ? theta : undefined, underlyingPrice: underlyingPrice > 0 ? underlyingPrice : undefined })) {
          if (finite(value)) { (out as unknown as Record<string, unknown>)[key] = value; stamp(key, "ibkr_model"); }
        }
      }],
      [EventName.error, (_e: Error, code: number, req: number) => { if (req === id) finish(new Error(`IBKR request error ${code}`)); }],
    ];
    const abort=()=>finish(new Error("IBKR owned observation expired"));
    let timer = setTimeout(() => finish(), owned?Math.max(0,Math.min(2000,owned.deadline-performance.now())):2000);
    owned?.signal.addEventListener("abort",abort,{once:true});
    for (const [event, listener] of listeners) (ib.on as (event: EventName, listener: (...args: any[]) => void) => IBApi)(event, listener);
    if(owned&&(owned.signal.aborted||performance.now()>=owned.deadline)){abort();return;}
    ib.reqMarketDataType(3); // Live permission automatically upgrades this to type 1.
    ib.reqMktData(id, contract, contract.secType === SecType.OPT ? "100,101" : "", false, false);
  });
}

export async function ibkrQuote(symbol: string,owned?:OwnedMarketWork): Promise<IBKRResult<Quote>> {
  if (!/^[A-Z][A-Z0-9.-]*$/i.test(symbol)) return { unavailable: "IBKR unsupported symbol" };
  return attempt(`quote:${symbol.toUpperCase()}`, 5000, async (ib) => { const { optionSymbol: _option, ...q } = await ticks(ib, stock(symbol),false,owned); return q; },undefined,owned);
}

/** Euro in dollars on IDEALPRO, IBKR's spot currency venue. A currency pair has bid and ask but no last trade;
 * the stock route can't ask for it, since it builds a US share contract. */
export async function ibkrEuroQuote(owned?: OwnedMarketWork): Promise<IBKRResult<Quote>> {
  return attempt("quote:EUR.USD", 5000, async (ib) => { const { optionSymbol: _option, ...q } = await ticks(ib,
    { symbol: "EUR", secType: SecType.CASH, exchange: "IDEALPRO", currency: "USD" }, false, owned); return { ...q, symbol: "EUR.USD" }; }, undefined, owned);
}

async function details(ib: IBApi, contract: Contract): Promise<ContractDetails[]> {
  await sleep(110); // Keep even contract discovery below the TWS message rate.
  const id = ++requestId;
  return new Promise((resolve, reject) => {
    const rows: ContractDetails[] = [];
    const received = (req: number, d: ContractDetails) => { if (req === id) rows.push(d); };
    const end = (req: number) => { if (req === id) finish(); };
    const error = (_e: Error, code: number, req: number) => { if (req === id) finish(new Error(`IBKR request error ${code}`)); };
    const finish = (err?: Error) => { clearTimeout(timer); ib.off(EventName.contractDetails, received); ib.off(EventName.contractDetailsEnd, end); ib.off(EventName.error, error); err ? reject(err) : resolve(rows); };
    const timer = setTimeout(() => finish(new Error("IBKR no contract details")), config().ibkr.timeoutMs);
    ib.on(EventName.contractDetails, received); ib.on(EventName.contractDetailsEnd, end); ib.on(EventName.error, error); ib.reqContractDetails(id, contract);
  });
}

async function expirations(ib: IBApi, symbol: string, conId: number) {
  const id = ++requestId;
  return new Promise<{dates:string[];definitions:ResolutionEvidence["definitions"]}>((resolve, reject) => {
    const dates = new Set<string>();
    const definitions:ResolutionEvidence["definitions"]=[];
    const row = (req: number, exchange: string, underConId: number, tradingClass: string, multiplier: string, expiries: string[]) => { if (req === id && exchange === "SMART" && Number(multiplier) === 100) {definitions.push({underConId,tradingClass,multiplier,expirations:expiries});for (const date of expiries) dates.add(date);} };
    const end = (req: number) => { if (req === id) finish(); };
    const error = (_e: Error, code: number, req: number) => { if (req === id) finish(new Error(`IBKR request error ${code}`)); };
    const finish = (err?: Error) => { clearTimeout(timer); ib.off(EventName.securityDefinitionOptionParameter, row); ib.off(EventName.securityDefinitionOptionParameterEnd, end); ib.off(EventName.error, error); err ? reject(err) : resolve({dates:[...dates].sort(),definitions}); };
    const timer = setTimeout(() => finish(new Error("IBKR no option expirations")), config().ibkr.timeoutMs);
    ib.on(EventName.securityDefinitionOptionParameter, row); ib.on(EventName.securityDefinitionOptionParameterEnd, end); ib.on(EventName.error, error);
    ib.reqSecDefOptParams(id, symbol, "", "STK", conId);
  });
}

/** Expiry inventory only: no option subscriptions, using the existing guarded cache/request path. */
export async function ibkrOptionExpirations(symbol: string): Promise<IBKRResult<string[]>> {
  const sym = symbol.toUpperCase();
  return attempt(`option-expirations:${sym}`, 300_000, async ib => {
    const underlyings = await details(ib, stock(sym));
    const c = underlyings[0]?.contract;
    if (underlyings.length !== 1 || !c?.conId || c.secType !== "STK" || c.currency !== "USD" || !isUSPrimaryListing(c.primaryExch)
      || underlyings[0]!.stockType && !["COMMON", "ETF", "ADR"].includes(underlyings[0]!.stockType!)) throw new Error("Only US common stocks, ADRs and ETFs are supported");
    return (await expirations(ib, sym, c.conId)).dates.map(isoDay);
  });
}

export async function ibkrOptionChain(symbol: string, opts: { dte?: number; expiration?: string; side: "call" | "put"; strikeRange: [number, number] }): Promise<IBKRResult<OptionRow[]>> {
  return readIBKROptionChain(symbol, opts);
}

/** A card only needs ATM and the nearest listed strikes to its payoff levels. */
export async function ibkrBetCardChain(symbol: string, opts: { expiration: string; side: "call" | "put"; strikeRange: [number, number] }, levels: number[]) {
  return readIBKROptionChain(symbol, opts, levels);
}

/** Qualification is independent of quote permission and session hours. Keep the original
 * broker responses together; selectedContract still checks every stock/option identity. */
const optionDetailsKey = (symbol: string, expiration: string, side: "call" | "put") => `bet-card-contracts:${symbol}:${expiration}:${side}`;
const optionDetailsTTL = 86_400_000;

async function qualificationStep<T>(request: Promise<T>, step: string): Promise<T> {
  try { return await request; }
  catch (error) {
    const reason = (error as Error).message;
    const detail = /^IBKR (?:request error \d+|no contract details|no option expirations)$/.test(reason) ? ` (${reason})` : "";
    throw new Error(`IBKR no ${step}${detail}`);
  }
}

export async function ibkrBetCardContractDetails(symbol: string, opts: { expiration: string; side: "call" | "put" }): Promise<IBKRResult<OptionQualification>> {
  const sym = symbol.toUpperCase();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(opts.expiration)) return { unavailable: "IBKR unsupported option expiry" };
  const key = optionDetailsKey(sym, opts.expiration, opts.side);
  return attempt<OptionQualification>(key, optionDetailsTTL, async ib => {
    const underlyings = await qualificationStep(details(ib, stock(sym)), "underlying contract details");
    const conId = underlyings[0]?.contract.conId;
    if (!conId) throw new Error("IBKR no underlying contract ID");
    const { definitions } = await qualificationStep(expirations(ib, sym, conId), "security-definition response");
    const optionDetails = await qualificationStep(details(ib, { ...stock(sym), secType: SecType.OPT,
      lastTradeDateOrContractMonth: opts.expiration.replaceAll("-", ""),
      right: opts.side === "call" ? OptionType.Call : OptionType.Put, multiplier: 100 }), "option contract details");
    const at = Date.now();
    const value: OptionQualification = { source: "ibkr_contract_details", observedAt: new Date(at).toISOString(), underlyings, definitions, optionDetails };
    if (Buffer.byteLength(JSON.stringify({ at, value })) > optionCacheRecordLimit) throw new Error("IBKR unsupported option details size");
    return value;
  }, undefined, undefined, ttl => {
    let cache: number | undefined;
    try {
      cache = openSync(dir(), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      const { at, value } = readOptionCacheRecord(cache, cacheName(key), { bytes: 0 });
      const age = typeof at === "number" ? Date.now() - at : NaN;
      if (age >= 0 && age < ttl && isOptionQualification(value)) return value;
    } catch { /* A missing or unreadable record does not supply broker details. */ }
    finally { if (cache !== undefined) closeSync(cache); }
  });
}

async function readIBKROptionChain(symbol: string, opts: { dte?: number; expiration?: string; side: "call" | "put"; strikeRange: [number, number] }, levels?: number[]): Promise<IBKRResult<OptionRow[]>> {
  const sym = symbol.toUpperCase();
  const cacheOptions = levels ? { ...opts, betCardStrikes: levels } : opts;
  return attempt(`chain:${sym}:${JSON.stringify(cacheOptions)}`, 60_000, async (ib) => {
    const underlying = await ticks(ib, stock(sym));
    const today = sessionClock(new Date().toISOString()).date;
    const underlyingPrice = underlying.last ?? underlying.mid;
    if (!(underlyingPrice! > 0)) throw new Error("IBKR no underlying price");
    const underlyings = await details(ib, stock(sym));
    const underlyingContract = underlyings[0]?.contract;
    if (!underlyingContract?.conId) throw new Error("IBKR no underlying contract");
    const {dates,definitions} = await expirations(ib, sym, underlyingContract.conId);
    const target = Date.parse(today) + (opts.dte ?? 30) * 864e5;
    const expiry = opts.expiration?.replaceAll("-", "") ?? dates.filter((d) => d >= today.replaceAll("-", "")).sort((a, b) => Math.abs(Date.parse(isoDay(a)) - target) - Math.abs(Date.parse(isoDay(b)) - target))[0];
    if (!expiry) throw new Error("IBKR no option expiry");
    // Actual contracts, not the Cartesian product of sec-def strikes and expirations.
    const optionDetails = await details(ib, { ...stock(sym), secType: SecType.OPT, lastTradeDateOrContractMonth: expiry, right: opts.side === "call" ? OptionType.Call : OptionType.Put, multiplier: 100 });
    const resolutionAt=new Date().toISOString();
    const contracts = optionDetails.map(d=>d.contract)
      .filter((c) => Number(c.multiplier) === 100 && String(c.localSymbol ?? "").replaceAll(" ", "").match(/^([A-Z0-9.]+)\d{6}[CP]\d{8}$/)?.[1] === sym && c.strike! >= opts.strikeRange[0] && c.strike! <= opts.strikeRange[1]);
    const listed = [...new Map(contracts.map((c) => [c.conId, c])).values()].sort((a, b) => a.strike! - b.strike!);
    const selected = levels && listed.length ? [underlyingPrice!, ...levels].map(level => listed.reduce((best, c) =>
      Math.abs(c.strike! - level) < Math.abs(best.strike! - level) ? c : best)) : listed;
    const unique = [...new Map(selected.map(c => [c.conId, c])).values()];
    if (!unique.length) throw new Error("IBKR no contracts in strike window");
    if (unique.length > 60) throw new Error("IBKR unsupported chain size (over 60 contracts)");
    const rows: OptionRow[] = [];
    // First contract checks OPRA permission before reserving the rest of the batch.
    const add = async (c: Contract) => {
      const q = await ticks(ib, { ...c, exchange: "SMART" }, true);
      const optionSymbol = String(c.localSymbol).replaceAll(" ", "");
      const resolved = optionDetails.find(d=>d.contract===c)!;
      rows.push({ ...q, optionSymbol, expiration: isoDay(expiry), dte: Math.round((Date.parse(isoDay(expiry)) - Date.parse(today)) / 864e5), side: opts.side, strike: c.strike!, underlyingPrice: q.underlyingPrice ?? underlyingPrice!, multiplier: Number(c.multiplier), multiplierSource: "ibkr_contract",
        resolution:{source:"ibkr_contract_details",observedAt:resolutionAt,underlyings,option:resolved,optionAlternatives:optionDetails.filter(d=>d.contract.conId===c.conId || String(d.contract.localSymbol??"").replaceAll(" ","")===optionSymbol),definitions},
        fieldTimes: { ...q.fieldTimes, ...(q.underlyingPrice === undefined ? { underlyingPrice: underlying.last !== undefined ? underlying.lastTradeAt ?? underlying.fieldTimes?.last ?? underlying.updated! : underlying.fieldTimes?.mid ?? underlying.updated! } : {}) },
        fieldSources: { ...q.fieldSources, strike: "ibkr_contract", multiplier: "ibkr_contract", ...(q.underlyingPrice === undefined ? { underlyingPrice: underlying.last !== undefined ? "ibkr_last" : "ibkr_bid_ask_mid" } : {}) } });
      // Publish only the whole chain through attempt after the guarded batch succeeds.
      // A refused or restarted run can still finish callbacks; they must not save leg quotes.
      return q;
    };
    unique.sort((a, b) => Math.abs(a.strike! - underlyingPrice!) - Math.abs(b.strike! - underlyingPrice!));
    const firstQuote = await add(unique[0]!);
    if (firstQuote.bid === undefined && firstQuote.ask === undefined) throw new Error("IBKR no option execution sides (live permission)");
    for (let i = 1; i < unique.length; i += 4) {
      // Drain subscriptions even when a sibling fails; never disconnect with pending listeners.
      const results = await Promise.allSettled(unique.slice(i, i + 4).map(add));
      const failed = results.find((r) => r.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    }
    return rows.sort((a, b) => a.strike - b.strike);
  });
}
const isoDay = (day: string) => `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}`;

const cacheName = (key:string) => createHash("sha1").update(key).digest("hex") + ".json";
const resolutionName = (optionSymbol:string) => createHash("sha1").update(optionSymbol).digest("hex");
const regularCacheFile = (s:Stats, max:number) => s.isFile() && s.nlink===1 && s.uid===process.getuid?.() && s.size<=max;

// Index only references to original whole-chain responses, after guarded success.
// Keeping all source references preserves contradictory evidence across different
// strike windows. The selected reader never expands the original legacy scan.
function indexOptionResolution(key:string, rows:OptionRow[]) {
  const root=dir();
  let cache:number|undefined,index:number|undefined;
  try {
    cache=openSync(root,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
    const anchored=`/proc/self/fd/${cache}/option-resolution`;
    try { mkdirSync(anchored,{mode:0o700}); } catch(e) { if((e as NodeJS.ErrnoException).code!=="EEXIST")throw e; }
    index=openSync(anchored,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
    for(const row of rows) {
      if(!row?.resolution || typeof row.optionSymbol!=="string")continue;
      const target=`/proc/self/fd/${index}/${resolutionName(row.optionSymbol)}`;
      try { mkdirSync(target,{mode:0o700}); } catch(e) { if((e as NodeJS.ErrnoException).code!=="EEXIST")throw e; }
      const d=openSync(target,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
      try {
        const ref=`/proc/self/fd/${d}/${cacheName(key)}`;
        let fd:number;
        try { fd=openSync(ref,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600); }
        catch(e) {
          if((e as NodeJS.ErrnoException).code!=="EEXIST")throw e;
          fd=openSync(ref,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
          try { if(!regularCacheFile(fstatSync(fd),0))throw Error("IBKR unsupported option resolution reference"); } finally { closeSync(fd); }
          continue;
        }
        closeSync(fd); // The bounded, empty reference names its original chain file.
      } finally { closeSync(d); }
    }
  } finally { if(index!==undefined)closeSync(index);if(cache!==undefined)closeSync(cache); }
}

type CachedOptionResolution = IBKRResult<ResolutionEvidence> & { lookupRequired?: boolean };
type OptionCacheRecord = { at?: number; value?: unknown };
const optionCacheRecordLimit = 2 * 1024 * 1024;
const optionCacheFileFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function isOptionQualification(value: unknown): value is OptionQualification {
  const details = (value as OptionQualification | null | undefined)?.optionDetails;
  return Array.isArray(details) && details.every(d => d?.contract);
}

function readOptionCacheRecord(directory: number, name: string, budget: { bytes: number }): OptionCacheRecord {
  const fd = openSync(`/proc/self/fd/${directory}/${name}`, optionCacheFileFlags);
  try {
    const stat = fstatSync(fd);
    if (!regularCacheFile(stat, optionCacheRecordLimit) || budget.bytes + stat.size > 16 * 1024 * 1024)
      throw new Error("Invalid option cache record or read bound exceeded");
    const buffer = Buffer.alloc(stat.size + 1);
    let n = 0, count = 0;
    while (n < buffer.length && (count = readSync(fd, buffer, n, buffer.length - n, null)) > 0) n += count;
    budget.bytes += n;
    if (n !== stat.size) throw new Error("Option cache record changed size");
    const parsed: unknown = JSON.parse(buffer.subarray(0, n).toString("utf8"));
    if (parsed === null || typeof parsed !== "object") throw new Error("Invalid option cache record");
    return parsed;
  } finally { closeSync(fd); }
}

/** Read saved details and chain records within one bounded lookup for the selected rows. */
function readCachedOptionResolutions(rows: readonly OptionRow[], symbol: string) {
  const path = join(config().dataDir, "cache", "ibkr-market");
  const now = Date.now();
  const unavailable = (row: OptionRow, step: string) => ({
    unavailable: `Contract qualification for ${symbol} ${row.optionSymbol}: ${step}.`,
  });
  const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
  const records = new Map<string, OptionCacheRecord | "missing" | "unreadable">();
  const budget = { bytes: 0 };
  let legacy: Map<string, ResolutionEvidence[]> | string | undefined;
  let cache: number | undefined, index: number | undefined;

  const readRecord = (directory: number, name: string) => {
    const saved = records.get(name);
    if (saved !== undefined) return saved;
    let record: OptionCacheRecord | "missing" | "unreadable";
    try {
      record = readOptionCacheRecord(directory, name, budget);
    } catch (error) {
      record = missing(error) ? "missing" : "unreadable";
    }
    records.set(name, record);
    return record;
  };

  const listRecords = (directory: number, indexed: boolean) => {
    const refs = opendirSync(`/proc/self/fd/${directory}`);
    const files: string[] = [];
    try {
      let entry;
      while ((entry = refs.readSync())) {
        if (!/^[a-f0-9]{40}\.json$/.test(entry.name)) {
          if (indexed) return "saved contract index has an invalid reference";
          continue;
        }
        if (files.length >= 256) return "saved contract evidence exceeds the lookup bound";
        files.push(entry.name);
      }
      return files;
    } finally { refs.closeSync(); }
  };

  const readLegacy = (directory: number) => {
    const files = listRecords(directory, false);
    if (typeof files === "string") return files;
    const bySymbol = new Map<string, ResolutionEvidence[]>();
    const requested = new Set(rows.map(row => row.optionSymbol));
    for (const name of files) {
      const record = readRecord(directory, name);
      if (typeof record === "string") return "saved broker chain could not be read within its safety bounds";
      if (!Array.isArray(record.value) || record.value.length > 60) continue;
      for (const stored of record.value) {
        if (!requested.has(stored?.optionSymbol) || !stored.resolution) continue;
        const existing = bySymbol.get(stored.optionSymbol);
        if (existing) existing.push(stored.resolution);
        else bySymbol.set(stored.optionSymbol, [stored.resolution]);
      }
    }
    return bySymbol;
  };

  const readRow = (row: OptionRow, directory: number): CachedOptionResolution => {
    let target: number | undefined;
    let found: ResolutionEvidence | undefined, identity: string | undefined;
    const accumulate = (e: ResolutionEvidence) => {
      const check = selectedContractIdentity({ ...row, resolution: e }, symbol, now);
      if (check.unavailable) return { unavailable: check.unavailable };
      // IBKR returns the expiry as "YYYYMMDD" on some calls and as "YYYYMMDD HH:MM:SS zone"
      // on others for the same listed contract, so saved chain and details evidence can differ
      // only in that text. Compare the expiry day, as selectedContractIdentity does; conId,
      // strike, right, multiplier and every other contract field still must match exactly.
      const option = { ...e.option.contract, lastTradeDateOrContractMonth: brokerContractDate(e.option.contract.lastTradeDateOrContractMonth) };
      const key = JSON.stringify([e.underlyings.map(d => [d.contract.conId, d.contract.symbol, d.contract.secType, d.contract.currency, d.contract.primaryExch, d.stockType]),
        option, e.option.underConId, e.option.underSecType, e.option.underSymbol]);
      if (identity !== undefined && key !== identity) return unavailable(row, "saved contract identities conflict");
      identity = key;
      if (!found || Date.parse(e.observedAt) > Date.parse(found.observedAt)) found = e;
    };

    try {
      if (index !== undefined) {
        try {
          target = openSync(`/proc/self/fd/${index}/${resolutionName(row.optionSymbol)}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        } catch (error) {
          if (!missing(error)) return unavailable(row, "saved contract index could not be read safely");
        }
      }

      const details = readRecord(directory, cacheName(optionDetailsKey(symbol, row.expiration, row.side)));
      if (details === "unreadable") return unavailable(row, "saved details lookup could not be read safely");
      let detailsAge: number | undefined;
      if (details !== "missing") {
        if (typeof details.at !== "number" || !Number.isFinite(details.at) || details.at > now)
          return unavailable(row, "saved details lookup has an invalid observation date");
        if (!isOptionQualification(details.value))
          return unavailable(row, "saved broker option details are invalid");
        detailsAge = now - details.at;
        const evidence = resolutionFromDetails(details.value, row.optionSymbol);
        if (evidence) {
          const failure = accumulate(evidence);
          if (failure) return failure;
        }
      }

      // Once the contract index exists, every guarded chain write since then is indexed,
      // so a contract without an entry has no saved chain evidence. Scanning the whole
      // cache instead can hit the 256-file bound for a new contract once the cache
      // outgrows it, incorrectly blocking the live lookup.
      if (target === undefined && index !== undefined) {
        // No saved chain for this contract: saved details alone, or a live lookup.
      } else if (target === undefined) {
        legacy ??= readLegacy(directory);
        if (typeof legacy === "string") return unavailable(row, legacy);
        for (const evidence of legacy.get(row.optionSymbol) ?? []) {
          const failure = accumulate(evidence);
          if (failure) return failure;
        }
      } else {
        const files = listRecords(target, true);
        if (typeof files === "string") return unavailable(row, files);
        for (const name of files) {
          const ref = openSync(`/proc/self/fd/${target}/${name}`, optionCacheFileFlags);
          try {
            if (!regularCacheFile(fstatSync(ref), 0)) return unavailable(row, "saved contract index has an invalid reference");
          } finally { closeSync(ref); }
          const record = readRecord(directory, name);
          if (typeof record === "string") return unavailable(row, "saved broker chain could not be read within its safety bounds");
          if (!Array.isArray(record.value) || record.value.length > 60) return unavailable(row, "indexed broker chain record is invalid");
          let matched = false;
          for (const stored of record.value) {
            if (stored?.optionSymbol !== row.optionSymbol || !stored.resolution) continue;
            matched = true;
            const failure = accumulate(stored.resolution);
            if (failure) return failure;
          }
          if (!matched) return unavailable(row, "indexed broker chain no longer contains the contract");
        }
      }
      if (!found && detailsAge !== undefined)
        return { ...unavailable(row, "saved broker option details have no matching listed contract"), lookupRequired: detailsAge >= optionDetailsTTL };
      return { value: found };
    } catch {
      return unavailable(row, "saved contract evidence could not be read safely");
    } finally {
      if (target !== undefined) closeSync(target);
    }
  };

  const result = new Map<OptionRow, CachedOptionResolution>();
  try {
    cache = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      index = openSync(`/proc/self/fd/${cache}/option-resolution`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    } catch (error) {
      if (!missing(error)) {
        for (const row of rows) result.set(row, unavailable(row, "saved contract index could not be read safely"));
        return result;
      }
    }
    for (const row of rows) result.set(row, readRow(row, cache));
  } catch (error) {
    if (!missing(error)) for (const row of rows) result.set(row, unavailable(row, "saved contract evidence could not be read safely"));
  } finally {
    if (index !== undefined) closeSync(index);
    if (cache !== undefined) closeSync(cache);
  }
  return result;
}

export function cachedOptionResolution(rows: readonly OptionRow[], symbol: string, options: { diagnostics: true }): Map<OptionRow, CachedOptionResolution> | undefined;
export function cachedOptionResolution(row: OptionRow, symbol: string): ResolutionEvidence | undefined;
export function cachedOptionResolution(row: OptionRow, symbol: string, options: { diagnostics: true }): CachedOptionResolution | undefined;
export function cachedOptionResolution(row: OptionRow | readonly OptionRow[], symbol: string, options?: { diagnostics: true }) {
  if (!("optionSymbol" in row)) return readCachedOptionResolutions(row, symbol);
  const result = readCachedOptionResolutions([row], symbol).get(row);
  return options?.diagnostics ? result : result?.value;
}

/** The broker knows US options by the exchange's 21-character symbol, root padded to six
 * characters with spaces ("QQQ   270115P00640000"); the compact form gets error 200. ticks()
 * strips the spaces again, so quotes and cache keys keep the compact symbol. */
function brokerOptionLocalSymbol(root: string, optionSymbol: string): string {
  return root.padEnd(6) + optionSymbol.slice(root.length);
}
export async function ibkrOptionQuote(optionSymbol: string, options?: {selected:true;accept:(quote:OptionQuote)=>boolean}): Promise<IBKRResult<OptionQuote>> {
  const match = optionSymbol.match(/^([A-Z0-9.]+)(\d{6})([CP])(\d{8})$/);
  if (!match) return { unavailable: "IBKR unsupported option symbol" };
  const result = await attempt(`option:${optionSymbol}`, options ? 300_001 : 5000, (ib) => ticks(ib, { ...stock(match[1]!), secType: SecType.OPT, lastTradeDateOrContractMonth: `20${match[2]}`, right: match[3] === "C" ? OptionType.Call : OptionType.Put, strike: Number(match[4]) / 1000, multiplier: 100, localSymbol: brokerOptionLocalSymbol(match[1]!, optionSymbol) }), options?.accept);
  return result.value && (result.value.bid === undefined || result.value.ask === undefined)
    ? { unavailable: "IBKR no option execution sides (live permission)" } : result;
}

/** Conservative historical budget, shared across processes, even for >=1-minute bars. */
export function reserveHistorical(key: string, now = Date.now(),owned?:OwnedMarketWork): void {
  if(owned){marketOwnedCheck(owned);const path=join(dir(),"historical.json");let f:number;try{f=openSync(path,constants.O_RDWR|constants.O_NOFOLLOW|constants.O_NONBLOCK);}catch(e){if((e as NodeJS.ErrnoException).code!=="ENOENT")throw e;f=openSync(path,constants.O_RDWR|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);}
   try{const s=fstatSync(f);if(!s.isFile()||s.nlink!==1||s.uid!==process.getuid?.()||s.size>100000)throw Error("IBKR historical pacing unavailable");const rows:{key:string;at:number}[]=s.size?JSON.parse(readFileSync(f,"utf8")):[];if(!Array.isArray(rows)||rows.some(r=>typeof r.key!=="string"||!Number.isFinite(r.at)||r.at>now))throw Error("IBKR historical pacing unavailable");const recent=rows.filter(r=>now-r.at<600000);if(recent.length>=55||recent.some(r=>r.key===key&&now-r.at<15000))throw Error("IBKR historical pacing limit");marketOwnedCheck(owned);recent.push({key,at:now});const bytes=Buffer.from(JSON.stringify(recent));if(bytes.length>100000)throw Error("IBKR historical pacing unavailable");ftruncateSync(f,0);writeSync(f,bytes,0,bytes.length,0);fsyncSync(f);}finally{closeSync(f);}return;
  }
  const path = join(dir(), "historical.json");
  const rows: { key: string; at: number }[] = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : [];
  const recent = rows.filter((r) => now - r.at < 600_000);
  if (recent.length >= 55 || recent.some((r) => r.key === key && now - r.at < 15_000)) throw new Error("IBKR historical pacing limit");
  recent.push({ key, at: now }); writeFileSync(path, JSON.stringify(recent));
}

export async function ibkrBars(symbol: string, from: string, to: string, intraday = false, owned?:OwnedMarketWork): Promise<IBKRResult<MarketBar[]>> {
  const key = `bars:${symbol.toUpperCase()}:${from}:${to}:${intraday}`;
  return attempt(key, to >= sessionClock(new Date().toISOString()).date ? 60_000 : 3600_000, async (ib) => {
    marketOwnedCheck(owned);await ticks(ib, stock(symbol),false,owned);marketOwnedCheck(owned); // Historical data alone does not establish live permission.
    if (typeof broker.ibkrUSHistoryAvailable === "function" && !broker.ibkrUSHistoryAvailable(ib)) throw new Error("IBKR no US historical farm connection");
    const days = Math.ceil((Date.parse(to) - Date.parse(from)) / 864e5) + 1;
    if (!(days > 0) || (intraday && days > 1)) throw new Error("IBKR unsupported historical range");
    marketOwnedCheck(owned);reserveHistorical(key,Date.now(),owned);
    const id = ++requestId;
    const nextDay = new Date(Date.parse(to) + 864e5).toISOString().slice(0, 10).replaceAll("-", "");
    const duration = intraday ? "1 D" : days <= 365 ? `${days} D` : `${Math.ceil(days / 365)} Y`;
    return new Promise<MarketBar[]>((resolve, reject) => {
      const rows: MarketBar[] = [];
      const received = (req: number, time: string, open: number, high: number, low: number, close: number, volume: number) => {
        if (req !== id) return;
        if (time.startsWith("finished")) { finish(); return; }
        if (!price(close) || close <= 0) return;
        const stamp = intraday ? new Date(Number(time) * 1000).toISOString() : undefined;
        const date = stamp ? sessionClock(stamp).date : isoDay(time);
        if (date < from || date > to || (stamp && Date.parse(stamp) + 60_000 > Date.now())) return;
        rows.push({ date, ...(stamp ? { time: stamp } : {}), close, ...(price(open) ? { open } : {}), ...(price(high) ? { high } : {}), ...(price(low) ? { low } : {}), ...(size(volume) ? { volume, volumeUnit: "tws_native" as const } : {}), source: "ibkr", marketDataType: 1, receivedAt: new Date().toISOString(), fieldSources: Object.fromEntries(Object.entries({ close, open: price(open) ? open : undefined, high: price(high) ? high : undefined, low: price(low) ? low : undefined, volume: size(volume) ? volume : undefined }).filter(([, v]) => v !== undefined).map(([k]) => [k, "ibkr_trades"])) });
      };
      const error = (_e: Error, code: number, req: number) => { if (req === id) finish(new Error(`IBKR request error ${code}`)); };
      const finish = (err?: Error) => { clearTimeout(timer);owned?.signal.removeEventListener("abort",abort); ib.off(EventName.historicalData, received); ib.off(EventName.error, error); ib.cancelHistoricalData(id); err ? reject(err) : rows.length ? resolve(rows.sort((a, b) => (a.time ?? a.date).localeCompare(b.time ?? b.date))) : reject(new Error("IBKR no historical bars")); };
      const abort=()=>finish(new Error("IBKR owned observation expired"));
      const timer = setTimeout(() => finish(new Error("IBKR no historical completion")), owned?Math.max(0,Math.min(45000,owned.deadline-performance.now())):45000);
      owned?.signal.addEventListener("abort",abort,{once:true});
      ib.on(EventName.historicalData, received); ib.on(EventName.error, error);
      // Use an explicit exchange-local end, covering US extended hours. TRADES adjusts splits,
      // not dividends, matching MarketData's candle basis; no synthetic OHLC or volume.
      if(owned&&(owned.signal.aborted||performance.now()>=owned.deadline)){abort();return;}
      ib.reqHistoricalData(id, stock(symbol), `${nextDay} 00:00:00 US/Eastern`, duration, intraday ? BarSizeSetting.MINUTES_ONE : BarSizeSetting.DAYS_ONE, WhatToShow.TRADES, intraday ? 0 : 1, intraday ? 2 : 1, false);
    });
  },undefined,owned);
}

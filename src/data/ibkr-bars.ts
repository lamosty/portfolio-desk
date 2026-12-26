import { BarSizeSetting, EventName, IBApi, SecType, WhatToShow, type Contract, type ErrorCode } from "@stoqey/ib";
import { config } from "../config";
import { requireProviderAccess } from "./access";
import type { Bar } from "./bars";
import { brokerEndpoint, requireBrokerOn } from "./broker-endpoint";

// Serial daily requests, never orders. Small-bar hard limits do not apply to daily bars,
// but a conservative one-second start spacing and bounded waits avoid bursts/hung jobs.
export const IBKR_BAR_SPACING_MS = 1000;
export type BoundedBarsOptions = { signal: AbortSignal; deadline: number; now?: () => number; timeoutCapMs?: number; maxRequests?: number };
export async function openIbkrBars(options?: BoundedBarsOptions) {
  return options ? openBoundedIbkrBars(options) : openUnboundedIbkrBars();
}
async function openUnboundedIbkrBars() {
  requireProviderAccess("IBKR");
  requireBrokerOn();
  const cfg = config(), ib = new IBApi(brokerEndpoint());
  const codes: number[] = [];
  let unavailable: string | undefined, unavailableCode: number | undefined, rejectPending: ((e: Error) => void) | undefined, nextId = 9300, lastStart = 0, activeId: number | undefined, completedId: number | undefined, closing = false;
  const failure = (message: string, code?: number) => Object.assign(new Error(message), code === undefined ? {} : { code });
  const fail = (message: string, code?: number) => { unavailable = message; unavailableCode = code; rejectPending?.(failure(message, code)); };
  const onError = (message: string, code: ErrorCode, reqId: number) => {
    if (closing) return;
    const n = Number(code);
    if (n === 366 && (reqId !== activeId || reqId === completedId)) return; // Cancellation of a finished request is noise.
    codes.push(n); if (codes.length > 20) codes.shift();
    if ([2105, 1100, 1101, 1300, 2110, 502, 504, 507].includes(n)) { fail(`IBKR historical service unavailable (${n}).`, n); return; }
    if (n === 162 && /pacing/i.test(message)) { fail("IBKR historical pacing (162); remaining symbols use fallback.", n); return; }
    if (reqId === activeId || (reqId === -1 && n < 2000)) rejectPending?.(failure(`IBKR historical request failed (${n}).`, n));
  };
  ib.on(EventName.error, (err: Error, code: ErrorCode, reqId: number) => onError(err.message, code, reqId));
  // @stoqey/ib routes broker messages with reqId=-1 (including farm 2105) to info.
  ib.on(EventName.info, (message: string, code: ErrorCode) => onError(message, code, -1));
  ib.on(EventName.disconnected, () => { if (!closing) fail("IBKR historical connection disconnected."); });
  const timed = <T>(start: (resolve: (value: T) => void, reject: (e: Error) => void) => void) => new Promise<T>((resolve, reject) => {
    const finish = (fn: () => void) => { clearTimeout(timer); rejectPending = undefined; fn(); };
    const timer = setTimeout(() => { unavailable = "IBKR historical request timed out; remaining symbols use fallback."; finish(() => reject(new Error(unavailable))); }, cfg.ibkr.timeoutMs);
    rejectPending = (e) => finish(() => reject(e));
    try { start((v) => finish(() => resolve(v)), (e) => finish(() => reject(e))); } catch (e) { finish(() => reject(e)); }
  });
  try {
    await timed<void>((resolve) => { ib.once(EventName.connected, () => resolve()); ib.connect(cfg.ibkr.clientId); });
  } catch (e) { ib.disconnect(); throw e; }
  return {
    async daily(symbol: string, from: string, to: string, contract?: Contract): Promise<Bar[]> {
      if (unavailable) throw failure(unavailable, unavailableCode);
      const wait = IBKR_BAR_SPACING_MS - (Date.now() - lastStart);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      if (unavailable) throw failure(unavailable, unavailableCode);
      lastStart = Date.now(); const id = nextId++, rows: Bar[] = []; activeId = id;
      const listener = (reqId: number, time: string, open: number, high: number, low: number, close: number, volume: number) => {
        if (reqId !== id) return;
        if (time.startsWith("finished")) { completedId = id; finish?.(); return; }
        const date = time.length === 8 ? `${time.slice(0, 4)}-${time.slice(4, 6)}-${time.slice(6, 8)}` : time.slice(0, 10);
        if (date >= from && date <= to) rows.push({ date, open, high, low, close, ...(Number.isFinite(volume) && volume >= 0 ? { volume } : {}) });
      };
      let finish: (() => void) | undefined;
      ib.on(EventName.historicalData, listener);
      try {
        return await timed<Bar[]>((resolve) => {
          finish = () => resolve(rows);
          const days = Math.ceil((Date.parse(to) - Date.parse(from)) / 864e5) + 1;
          // A one-year request is shorter than a 366-day inclusive/leap-year window.
          // Over-request whole years, then filter exact dates, rather than lose boundary sessions.
          const duration = days >= 365 ? `${Math.ceil(days / 365)} Y` : `${days} D`;
          // UTC is accepted across contract venues. Exact date filtering and the collector
          // settlement boundary exclude later/current unfinished sessions.
          const end = `${to.replaceAll("-", "")}-23:59:59`;
          // Local filenames and US feeds use a hyphen for class A/B; IBKR uses a space.
          ib.reqHistoricalData(id, contract ?? { symbol: symbol.replace(/\./g, " ").replace(/-([AB])$/, " $1"), secType: SecType.STK, exchange: "SMART", currency: "USD" }, end, duration, BarSizeSetting.DAYS_ONE,
            contract?.secType === SecType.CASH ? WhatToShow.MIDPOINT : WhatToShow.TRADES, true, 1, false);
        });
      } finally { activeId = undefined; ib.off(EventName.historicalData, listener); try { ib.cancelHistoricalData(id); } catch {} }
    },
    get unavailable() { return unavailable; },
    get codes() { return [...codes]; },
    close() { closing = true; ib.disconnect(); },
  };
}

/** Opt-in stage ownership; the normal collector above retains its existing behavior. */
async function openBoundedIbkrBars(options: BoundedBarsOptions) {
  const now=options.now ?? (()=>performance.now()), cap=options.timeoutCapMs ?? 30_000, max=options.maxRequests ?? 10;
  const remaining=options.deadline-now();
  if (!Number.isFinite(remaining) || remaining<=0 || remaining>480_000 || !Number.isInteger(cap) || cap<=0 || cap>30_000
    || !Number.isInteger(max) || max<1 || max>10 || !options.signal || options.signal.aborted) throw new Error("Bounded historical workflow unavailable.");
  requireProviderAccess("IBKR");
  const cfg=config();
  if(!Number.isFinite(cfg.ibkr.timeoutMs) || cfg.ibkr.timeoutMs<=0)throw new Error("Bounded historical timeout unavailable.");
  requireBrokerOn();
  const ib=new IBApi(brokerEndpoint()), codes:number[]=[];
  let stopped=false, terminal="", disconnected=false, pending:((e:Error)=>void)|undefined, activeId:number|undefined;
  let requests=0, nextId=19300, lastStart=-Infinity, busy=false;
  let deadlineTimer:ReturnType<typeof setTimeout>|undefined;
  const cancel=()=>{const id=activeId;activeId=undefined;if(id!==undefined)try{ib.cancelHistoricalData(id);}catch{}};
  const stop=(reason:string)=>{
    if(stopped)return;
    stopped=true;terminal=reason;
    if(deadlineTimer!==undefined)clearTimeout(deadlineTimer);
    options.signal.removeEventListener("abort",onAbort);
    ib.off(EventName.error,onError);ib.off(EventName.info,onInfo);ib.off(EventName.disconnected,onDisconnected);
    cancel();pending?.(new Error(terminal));
    if(!disconnected){disconnected=true;try{ib.disconnect();}catch{}}
  };
  const check=()=>{
    if(options.signal.aborted)stop("Historical workflow cancelled.");
    if(!stopped && now()>=options.deadline)stop("Historical workflow deadline reached.");
    if(stopped)throw new Error(terminal);
  };
  const budget=()=>{check();return Math.min(cfg.ibkr.timeoutMs,cap,options.deadline-now());};
  const onAbort=()=>stop("Historical workflow cancelled.");
  const error=(message:string,n:number,id:number)=>{
    if(stopped)return;
    if(n===366 && id!==activeId)return;
    codes.push(n);if(codes.length>20)codes.shift();
    if([2105,1100,1101,1300,2110,502,504,507].includes(n) || n===162&&/pacing/i.test(message) || id===activeId || id===-1&&n<2000)
      stop(`Historical broker failure (${n}).`);
  };
  const onError=(e:Error,code:ErrorCode,id:number)=>error(e.message,Number(code),id);
  const onInfo=(message:string,code:ErrorCode)=>error(message,Number(code),-1);
  const onDisconnected=()=>stop("Historical connection disconnected.");
  const operation=<T>(start:(resolve:(value:T)=>void)=>void,cleanup:()=>void)=>new Promise<T>((resolve,reject)=>{
    let settled=false, timer:ReturnType<typeof setTimeout>|undefined;
    const finish=(value?:T,e?:Error)=>{
      if(settled)return;settled=true;
      if(timer!==undefined)clearTimeout(timer);
      cleanup();pending=undefined;e?reject(e):resolve(value as T);
    };
    try{
      const ms=budget();if(ms<=0){stop("Historical workflow deadline reached.");throw new Error(terminal);}
      pending=e=>finish(undefined,e);
      timer=setTimeout(()=>stop("Historical step timed out."),ms);
      start(value=>{try{check();finish(value);}catch(e){finish(undefined,e as Error);}});
    }catch(e){stop("Historical workflow stopped.");finish(undefined,e as Error);}
  });
  ib.on(EventName.error,onError);ib.on(EventName.info,onInfo);ib.on(EventName.disconnected,onDisconnected);
  options.signal.addEventListener("abort",onAbort,{once:true});
  deadlineTimer=setTimeout(()=>stop("Historical workflow deadline reached."),Math.max(0,options.deadline-now()));
  let connected:(()=>void)|undefined;
  try{
    await operation<void>(resolve=>{connected=()=>resolve();ib.on(EventName.connected,connected);check();ib.connect(cfg.ibkr.clientId);},()=>{if(connected)ib.off(EventName.connected,connected);});
    check();
  }catch(e){stop("Historical connection failed.");throw e;}
  return {
    async daily(symbol:string,from:string,to:string,contract?:Contract):Promise<Bar[]> {
      check();if(busy)throw new Error("Concurrent bounded historical request refused.");busy=true;
      try{
        const days=Math.ceil((Date.parse(to)-Date.parse(from))/864e5)+1;
        if(!Number.isInteger(days) || days<1 || days>366)throw new Error("Bounded historical window refused.");
        const wait=IBKR_BAR_SPACING_MS-(now()-lastStart);
        if(wait>0){
          if(wait>=budget()){stop("Historical pacing exceeds remaining step budget.");check();}
          let pace:ReturnType<typeof setTimeout>|undefined;
          await operation<void>(resolve=>{pace=setTimeout(()=>resolve(),wait);},()=>{if(pace!==undefined)clearTimeout(pace);});
        }
        check();if(requests>=max){stop("Historical request cap reached.");check();}
        const id=nextId++,rows:Bar[]=[];let seen=0;
        const listener=(req:number,time:string,open:number,high:number,low:number,close:number,volume:number)=>{
          if(stopped || req!==id)return;
          if(time.startsWith("finished")){resolveRows?.();return;}
          if(++seen>800){stop("Historical response exceeded its bounded window.");return;}
          const date=time.length===8?`${time.slice(0,4)}-${time.slice(4,6)}-${time.slice(6,8)}`:time.slice(0,10);
          if(date>=from && date<=to)rows.push({date,open,high,low,close,...(Number.isFinite(volume)&&volume>=0?{volume}:{})});
        };
        let resolveRows:(()=>void)|undefined;
        return await operation<Bar[]>(resolve=>{
          resolveRows=()=>resolve(rows);ib.on(EventName.historicalData,listener);
          lastStart=now();check();requests++;activeId=id;
          const duration=days>=365?`${Math.ceil(days/365)} Y`:`${days} D`;
          ib.reqHistoricalData(id,contract ?? {symbol,secType:SecType.STK,exchange:"SMART",currency:"USD"},`${to.replaceAll("-","")}-23:59:59`,duration,BarSizeSetting.DAYS_ONE,WhatToShow.TRADES,true,1,false);
        },()=>{ib.off(EventName.historicalData,listener);cancel();});
      }catch(e){stop("Historical workflow stopped.");throw e;}finally{busy=false;}
    },
    get requests(){return requests;},
    get unavailable(){return stopped?terminal:undefined;},
    get codes(){return [...codes];},
    close(){stop("Historical workflow closed.");},
  };
}

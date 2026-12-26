#!/usr/bin/env bun
import { config } from "../src/config";
import { alertBrief, pollPriceWatch, enqueueAfterPublicationAsync } from "../src/price-watch-runner";
import { quote,alarmIndicativePrice,alarmMinuteBars,alarmDailyClose,type Quote,type IntradayCandle } from "../src/data/marketdata";
import { ibkrQuote,ibkrBars } from "../src/data/ibkr-market";
import { tradeEvidence,sessionInstant } from "../src/price-watch-model";
import { quoteSession,sessionClock,usRegularCloseMinute } from "../src/data/volume";
import type { AlarmInterval } from "../src/calc/price-watch-evidence";
import type { Bar } from "../src/data/bars";
import { readFileSync } from "node:fs";
import { ROOT } from "../src/config";
import { join } from "node:path";
if (import.meta.main) {
  const controller = new AbortController();
  process.on("SIGTERM", () => controller.abort()); process.on("SIGINT", () => controller.abort());
  try {
    const [command, invocation, started, origin] = process.argv.slice(2);
    if (command === "refresh") {
      const input = JSON.parse(await Bun.stdin.text()), symbols=Array.isArray(input)?input:input.symbols;
      if (!Array.isArray(symbols) || symbols.length > 50 || symbols.some(s => typeof s !== "string" || !(Array.isArray(input)?/^[A-Z0-9.^-]{1,12}$/:/^[A-Z][A-Z0-9.]{0,11}$/).test(s))) throw new Error();
      const rows:Quote[]=[],intervals:AlarmInterval[]=[],closes:{symbol:string;bars:Bar[]}[]=[];
      const end=performance.now()+28000,check=()=>{controller.signal.throwIfAborted();if(performance.now()>=end)throw new Error();};
      let partial=false;try {
      for(const symbol of symbols.slice(0,config().marketdata.maxQuoteSymbols)){
        check();
        if(Array.isArray(input)){try{rows.push(await quote(symbol));}catch{check();}continue;}
        if(quoteSession(new Date().toISOString())==="regular"){
        const ib=await ibkrQuote(symbol,{signal:controller.signal,deadline:Math.min(end,performance.now()+8000)});check();
        if(ib.value&&!('reason' in tradeEvidence(ib.value,Date.now())))rows.push(ib.value);
        else {try{rows.push(await alarmIndicativePrice(symbol,controller.signal,end));}catch{check();}}
        }
        const window=input.windows?.[symbol];
        if(window){
          const from=Date.parse(window.from),to=Date.parse(window.to);
          if(!Number.isFinite(from)||!Number.isFinite(to)||from>=to||to>Date.parse(input.at)||to-from>390*60000)throw new Error();
          check();const day=sessionClock(window.from).date;
          const history=await ibkrBars(symbol,day,day,true,{signal:controller.signal,deadline:Math.min(end,performance.now()+8000)});check();
          const source=history.value?"ibkr" as const:"marketdata" as const;
          let native:IntradayCandle[]=[];
          if(history.value)native=history.value.filter(b=>b.time!==undefined).map(b=>({...b,time:b.time!}));
          else {try{native=await alarmMinuteBars(symbol,window.from,window.to,controller.signal,end);}catch{check();}}
          const observedAt=new Date().toISOString(),safeEnd=Date.parse(observedAt)-(source==="marketdata"?15*60000:0);
          native=native.filter(b=>Date.parse(b.time)>=Math.ceil(from/60000)*60000&&Date.parse(b.time)+60000<=Math.floor(to/60000)*60000&&Date.parse(b.time)+60000<=safeEnd);
          intervals.push({symbol,from:window.from,to:window.to,observedAt,source,currency:"USD",adjustment:"splits",rows:native});
        }
        if(input.closeSymbols?.includes(symbol)){
          const day=sessionClock(input.at).date,minute=usRegularCloseMinute(day),at=minute===undefined?NaN:sessionInstant(day,minute);
          if(Number.isFinite(at)&&Date.now()>=at+60000){
            check();const daily=await ibkrBars(symbol,day,day,false,{signal:controller.signal,deadline:Math.min(end,performance.now()+8000)});check();
            const settled=daily.value?.filter(b=>b.date===day&&b.source==="ibkr"&&b.marketDataType===1&&Date.parse(b.receivedAt??"")>=at+60000&&Date.parse(b.receivedAt??"")<=Date.now()).map(b=>({date:b.date,close:b.close,complete:true,provenance:{source:"ibkr",fetchedAt:b.receivedAt,currency:"USD",adjustment:"splits",session:"regular"}}))??[];
            closes.push({symbol,bars:settled.length?settled:await alarmDailyClose(symbol,day,controller.signal,end)});check();
          }
        }
      }
      }catch(e){if(controller.signal.aborted||performance.now()<end)throw e;partial=true;}
      controller.signal.throwIfAborted();process.stdout.write(JSON.stringify(Array.isArray(input)?rows:{quotes:rows,intervals,closes,outcome:partial?"partial_refresh":"observed"}));
    } else if (command === "poll" && invocation && started) process.stdout.write(JSON.stringify(await pollPriceWatch(config().dataDir, invocation, started, controller.signal, undefined, config(), origin === "scheduled")));
    else if (command === "complete" && invocation) process.stdout.write(JSON.stringify(await enqueueAfterPublicationAsync(config().dataDir, invocation, controller.signal)));
    else if (command === "brief") {
      const body = alertBrief(config()); if (!body) throw new Error();
      const reply = readFileSync(join(ROOT, "jobs/reply.md"), "utf8"), at = reply.indexOf("A forwarded post (marked"); if (at < 0) throw new Error();
      process.stdout.write(body + "\n\n" + reply.slice(at));
    } else throw new Error();
  } catch { console.error("Price watch operation failed; no automatic retry."); process.exitCode = 1; }
}

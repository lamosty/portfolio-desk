import type { WatchConfig } from "./config";
import { publicText } from "./sources";
import { type Signal, type SourceState } from "./model";

export type PegQuote={asset:string;venue:string;bid:number;ask:number;at:number};
export async function pegQuotes(c:WatchConfig,now:number,signal:AbortSignal,deps:{publicText?:typeof publicText;clock?:()=>number}={}):Promise<PegQuote[]>{
  const read=deps.publicText??publicText;
  const [krakenC,krakenT,coinbase,bitstamp]=await Promise.all([
    read(`${c.stablecoins.kraken}/Depth?pair=USDCUSD&count=1`,signal).then(JSON.parse),
    read(`${c.stablecoins.kraken}/Depth?pair=USDTUSD&count=1`,signal).then(JSON.parse),
    read(`${c.stablecoins.coinbase}/USDT-USD/book?level=1`,signal).then(JSON.parse),
    read(c.stablecoins.bitstamp,signal).then(JSON.parse)]);
  if(krakenC.error?.length||krakenT.error?.length||!krakenC.result||!krakenT.result)throw new Error("Kraken order book unavailable");
  const result:PegQuote[]=[];
  for(const [pair,r] of Object.entries({...krakenC.result,...krakenT.result}) as [string,any][]){const asset=pair.startsWith("USDC")?"USDC":"USDT",at=now;result.push({asset,venue:"kraken",bid:Number(r.bids?.[0]?.[0]),ask:Number(r.asks?.[0]?.[0]),at});}
  result.push({asset:"USDT",venue:"coinbase",bid:Number(coinbase.bids?.[0]?.[0]),ask:Number(coinbase.asks?.[0]?.[0]),at:Date.parse(coinbase.time??new Date(now).toISOString())});
  result.push({asset:"USDC",venue:"bitstamp",bid:Number(bitstamp.bids?.[0]?.[0]),ask:Number(bitstamp.asks?.[0]?.[0]),at:Number(bitstamp.timestamp)*1000});
  // Polite host pacing can take tens of seconds. A book stamped after poll
  // start is valid; compare native clocks with receipt, retaining the age gate.
  const observed=(deps.clock??Date.now)();
  if(result.length!==4||result.some(q=>!(q.bid>0)||!(q.ask>=q.bid)||!Number.isFinite(q.at)||observed-q.at< -1000||observed-q.at>15*60000))throw new Error("Stablecoin USD book stale or missing");
  return result;
}
export function pegSignals(quotes:PegQuote[],c:WatchConfig,previous:SourceState|undefined,now:number){
  const observations:NonNullable<SourceState["observations"]>={},signals:Signal[]=[],clear:string[]=[];
  for(const asset of c.stablecoins.assets){
    const rows=quotes.filter(q=>q.asset===asset),required=asset==="USDC"?["kraken","bitstamp"]:["kraken","coinbase"];
    if(required.some(v=>!rows.some(q=>q.venue===v)))throw new Error("Two-venue coverage incomplete");
    const sameSide=rows.every(q=>q.ask<1-c.stablecoins.deviation)?"discount":rows.every(q=>q.bid>1+c.stablecoins.deviation)?"premium":null;
    const key=`stablecoin:${asset}`,prior=previous?.observations?.[key];
    if(sameSide){
      const since=prior&&prior.direction===sameSide&&now>=prior.last&&now-prior.last<=c.stablecoins.maxObservationGapMinutes*60000?prior.since:now;observations[key]={since,last:now,direction:sameSide};
      if(now-since>=c.stablecoins.durationMinutes*60000)signals.push({key,source:"stablecoins",title:`${asset} two-venue dollar depeg`,link:asset==="USDC"?"https://www.bitstamp.net/markets/usdc/usd/":"https://exchange.coinbase.com/trade/USDT-USD",time:new Date(now).toISOString(),detail:`${asset} ${sameSide} beyond ${(c.stablecoins.deviation*100).toFixed(1)}% on ${required.join(" and ")} for at least ${c.stablecoins.durationMinutes} minutes at ten-minute samples. Actual USD bid/ask books; not stablecoin cross-rates.`,services:["stablecoin-dollar-conversion"],providers:required,institutions:[asset],thresholds:["two-venue-30-minute-depeg"],openedAt:new Date(since).toISOString()});
    }else if(rows.every(q=>q.bid>=1-c.hysteresis.depeg&&q.ask<=1+c.hysteresis.depeg))clear.push(key);
  }
  return {signals,clear,observations,status:"ok",detail:"USDT: Coinbase/Kraken USD books. USDC: Bitstamp/Kraken USD books. Samples are not continuous tick evidence."};
}

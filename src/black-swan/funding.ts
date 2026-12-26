import type { LiveSnapshot } from "../data/ibkr";
import type { Funding, Signal } from "./model";
import type { WatchConfig, Source } from "./config";
import { DAY } from "./model";
import { publicText, type Observation } from "./sources";
import { secret } from "../config";
import { FredError, fredObservations } from "../data/fred";

export function fundingReading(s?:LiveSnapshot):Funding{
  const unknown:Funding={usdCashPct:null,usdPutObligationPct:null,usdCoverageRatio:null,marginHeadroomRatio:null,asOf:s?.fetchedAt??null};
  if(!s||s.netLiquidationAvailable===false||!(s.netLiquidation>0))return unknown;
  const usdFx=s.baseCurrency==="USD"?1:s.fx.USD??NaN;
  const obligation=s.positions.filter(p=>p.quantity<0&&p.option?.right.toUpperCase().startsWith("P")&&p.currency==="USD").reduce((sum,p)=>sum+Math.abs(p.quantity)*p.option!.strike*p.option!.multiplier,0);
  const cash=s.cashByCurrency?.USD;
  return {asOf:s.fetchedAt,usdCashPct:cash!==undefined&&usdFx>0?cash*usdFx/s.netLiquidation*100:null,
    usdPutObligationPct:usdFx>0?obligation*usdFx/s.netLiquidation*100:null,
    usdCoverageRatio:cash!==undefined&&obligation>0?cash/obligation:null,
    marginHeadroomRatio:s.excessLiquidity!==undefined?s.excessLiquidity/s.netLiquidation:null};
}
export type FundingData={sofr:any[];admin:Observation[];repo:any[];srf?:any[];observedAt:string};
export async function fetchFunding(s:Source,from:string,to:string,signal:AbortSignal):Promise<FundingData>{
  if (!secret("FRED_API_KEY")) throw new FredError("API key missing");
  const readAdmin = async (id:string) => (await fredObservations(id,from,signal)).filter(o => o.date <= to);
  const [rates,repo,iorb,ioer,srf]=await Promise.all([
    publicText(`${s.url}/rates/secured/sofr/search.json?startDate=${from}&endDate=${to}`,signal),
    publicText(`${s.url}/rp/results/search.json?startDate=${from}&endDate=${to}&operationTypes=Repo`,signal),
    to>="2021-07-29"?readAdmin("IORB"):Promise.resolve([]),
    from<"2021-07-29"?readAdmin("IOER"):Promise.resolve([]),
    to>="2021-07-29"?publicText(`${s.url}/rp/results/search.json?startDate=${from}&endDate=${to}&operationTypes=Repo&securityType=srf`,signal).then(t=>JSON.parse(t).repo?.operations).catch(()=>undefined):Promise.resolve(undefined)]);
  const sofr=JSON.parse(rates).refRates,operations=JSON.parse(repo).repo?.operations;
  if(!Array.isArray(sofr)||!Array.isArray(operations))throw new Error("Funding data invalid");
  const admin=[...ioer,...iorb].sort((a,b)=>a.date.localeCompare(b.date));
  return {sofr:sofr.sort((a,b)=>a.effectiveDate.localeCompare(b.effectiveDate)),admin,repo:operations.filter(o=>o.operationType==="Repo"),...(Array.isArray(srf)?{srf}:{}),observedAt:new Date().toISOString()};
}
export function fundingSignals(data:FundingData,c:WatchConfig,now:number):{signals:Signal[];clear:string[];detail:string}{
  const day=new Date(now).toISOString().slice(0,10),row=data.sofr.filter(r=>r.effectiveDate<day).at(-1),admin=data.admin.filter(r=>r.date<=(row?.effectiveDate??"")).at(-1);
  if(!row||!admin||now-Date.parse(row.effectiveDate)>7*DAY)throw new Error("Funding observations stale");
  const gap=Number(row.percentRate)-admin.value,dispersion=Number(row.percentPercentile99)-Number(row.percentPercentile1);
  if(!Number.isFinite(gap)||!Number.isFinite(dispersion))throw new Error("Funding rates missing");
  const daily=new Map<string,number>();
  // Since July 2021 the daily Repo operations are the standing facility. The
  // documented srf security filter currently returns empty; it is a cross-check,
  // not a reason to discard the accepted amounts in the actual Repo results.
  const repoKnown=!!data.repo.length,operations=data.repo;
  for(const r of operations)if(r.operationDate<day)daily.set(r.operationDate,(daily.get(r.operationDate)??0)+Number(r.totalAmtAccepted)/1e9);
  const repo=[...daily].sort((a,b)=>a[0].localeCompare(b[0])),latest=repo.at(-1),base=repo.slice(-22,-2).map(r=>r[1]).sort((a,b)=>a-b),median=base.length?base[Math.floor(base.length/2)]!:0;
  const recent=repo.slice(-c.funding.repoConsecutiveDays),sessions=data.sofr.filter(r=>r.effectiveDate<day).slice(-c.funding.repoConsecutiveDays).map(r=>r.effectiveDate);
  const freshRepo=repoKnown&&!!latest&&now-Date.parse(latest[0])<7*DAY;
  const persistent=freshRepo&&recent.length===c.funding.repoConsecutiveDays&&recent.every((r,i)=>r[0]===sessions[i]&&r[1]>c.funding.repoUsdBillions&&r[1]>Math.max(1,median)*c.funding.repoBaselineRatio);
  const levels=[...(gap>c.funding.sofrAdminGap?["SOFR-admin-gap"]:[]),...(dispersion>c.funding.dispersion?["SOFR-dispersion"]:[]),...(persistent?["persistent-repo-usage"]:[])];
  const detail=`Daily diagnostic through ${row.effectiveDate}: SOFR minus administered rate ${gap.toFixed(2)} points; 99th–1st percentile ${dispersion.toFixed(2)} points; ${day<"2021-07-29"?"historical repo precursor":"standing repo facility (all daily Repo results)"} usage ${freshRepo&&median>0&&latest?(latest[1]/median).toFixed(1):"unknown"} times its recent median. The srf security-type cross-check ${data.srf?.length?"has observations":"is empty or unavailable"}.`;
  const time=`${row.effectiveDate}T23:59:59Z`;
  return {signals:levels.length?[{key:"nyfed:funding",source:"nyfed",title:"US dollar funding diagnostic",link:"https://markets.newyorkfed.org/static/docs/markets-api.html",time,detail,services:["funding"],thresholds:levels}]:[],clear:freshRepo&&gap<c.funding.sofrAdminGap-0.1&&dispersion<c.funding.dispersion-0.2&&!persistent?["nyfed:funding"]:[],detail};
}

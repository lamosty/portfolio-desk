import { PoliteRefusal } from "../data/polite-http";
import { FredError } from "../data/fred";

export class SourceHttpError extends Error {
  constructor(readonly status:number){super("Public source HTTP failure");}
}

// Never persist provider messages, URLs, bodies or arbitrary error properties.
// Only numeric HTTP status and these repository-owned diagnoses may leave catch.
const diagnoses=new Set([
  "No local X archive", "X archive busy", "X feed private storage is unavailable.",
  "No local news cache", "No readable news cache", "Desk news cache stale",
  "QQQ live quote missing or invalid", "QQQ quote more than 5 min old", "QQQ previous close missing",
  "Kraken order book unavailable", "Stablecoin USD book stale or missing", "Two-venue coverage incomplete",
  "FRED stale", "Empty FRED observations", "Funding data invalid", "Funding observations stale", "Funding rates missing",
  "FRED invalid response", "FRED evaluation failed after fetch",
  "FRED request failed", "FRED request timed out", "FRED API key missing",
  "Bitcoin ticker stale", "Bitcoin baseline missing", "Bitcoin 24-hour baseline missing",
  "DOCTYPE excluded", "Not RSS/Atom", "Source too large", "Public source unavailable",
  "Invalid status data", "Invalid incident snapshot", "Invalid GDELT article list", "GDELT query words are missing",
  "Outside-source pacing exceeds request deadline.", "Outside-source pacing busy.", "Outside-source pacing unavailable.",
  "Outside-source request cancelled or expired.", "Owned market observation expired.",
]);
export function sourceFailureReason(error:unknown,signal?:AbortSignal):string{
  if(error instanceof FredError){
    if(error.diagnosis==="HTTP")return Number.isInteger(error.status)&&error.status!>=100&&error.status!<=599?`FRED HTTP ${error.status}`:"FRED HTTP failure";
    const reason=`FRED ${error.diagnosis}`;
    return diagnoses.has(reason)?reason:"FRED request failed";
  }
  if(error instanceof SourceHttpError||error instanceof PoliteRefusal){
    const status=error.status;
    return Number.isInteger(status)&&status>=100&&status<=599?`HTTP ${status}${error instanceof PoliteRefusal?"; source cooldown":""}`:"Source cooldown";
  }
  if(signal?.aborted)return "Source deadline exceeded";
  if(error instanceof SyntaxError)return "Invalid source JSON";
  if(error instanceof Error){
    if(diagnoses.has(error.message))return error.message;
    if(error.message.startsWith("Desk MarketData.app budget used ("))return "Desk market-data budget exhausted";
    if(error.message.startsWith("MarketData.app has "))return "Market-data provider reserve protected";
    if(error.name==="AbortError"||error.name==="TimeoutError")return "Source deadline exceeded";
  }
  return "Source failed; invalid or unavailable data";
}

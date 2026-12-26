import type { LiveSnapshot } from "./data/ibkr";
import type { flexPositions } from "./data/flex";

type CollateralAccount = { asOf: string; baseCurrency: string; navBase?: number; cashPct?: number; investedPct?: number | null; source?: string;
  holdings: { currency: string; quantity: number; option?: { right: string; strike: number; multiplier: number } }[] };
const positive = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;
const isoDay = (s: string) => s.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3").slice(0, 10);

/** Gross contractual put obligation; a long put is not automatically cash collateral. */
export const FX_READING_MAX_MS=15*60_000;
export function putCollateral(account:CollateralAccount|null,snapshot:LiveSnapshot|null,statement?:ReturnType<typeof flexPositions>) {
  const sameReading=!!snapshot&&snapshot.fetchedAt===account?.asOf, nav=sameReading&&snapshot.netLiquidationAvailable!==false?snapshot.netLiquidation:account?.navBase;
  // A statement without a cash figure carries NaN cash: not known, never a percentage.
  const cashPct=sameReading&&positive(nav)&&Number.isFinite(snapshot.totalCash)?snapshot.totalCash/nav*100:account?.cashPct??null;
  // The saved reading lands seconds after the account it belongs to. Until then the one before it,
  // at most 15 minutes older, still gives the exchange rate for put collateral.
  const fxReading=!!snapshot&&!!account&&snapshot.baseCurrency===account.baseCurrency&&Date.parse(snapshot.fetchedAt)<=Date.parse(account.asOf)&&Date.parse(account.asOf)-Date.parse(snapshot.fetchedAt)<=FX_READING_MAX_MS;
  let value=0; let available=!!account;
  for(const h of account?.holdings??[]) if(h.option&&h.option.right.toUpperCase().startsWith("P")&&h.quantity<0) {
    const fx=h.currency===account!.baseCurrency?1:fxReading?snapshot!.fx[h.currency]:account?.source==="flex_eod"&&statement&&isoDay(statement.asOf)===isoDay(account.asOf)&&statement.baseCurrency===account.baseCurrency?statement.positions.findLast(p=>p.currency===h.currency)?.fxRateToBase:undefined;
    if(!positive(nav)||!positive(fx)||!positive(h.option.multiplier))available=false;
    else value+=Math.abs(h.quantity)*h.option.strike*h.option.multiplier*fx;
  }
  const behindPutsPct=available&&positive(nav)?value/nav*100:available&&value===0?0:null;
  return {cashPct,behindPutsPct,freePct:cashPct!==null&&behindPutsPct!==null?cashPct-behindPutsPct:null,investedPct:account?.investedPct??null};
}

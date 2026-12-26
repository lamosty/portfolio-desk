import { failureText, readSeries, type FetchOptions } from "./btc-series";
import { collectPremium, premiumLine, PREMIUM_SPEC } from "./btc-premium";
import { cmeLine, collectLeverage, perpetualLine } from "./btc-leverage";
import { btcFundFilingLine, collectBtcFundFilings } from "./btc-fund-filings";
import { fundFlowLine } from "./btc-fund-flows";

/** The market tool's bitcoin flow lines: Coinbase premium, perpetual funding and open interest, CME weekly, SEC quarterly,
 *  and, when stored, daily share-count estimates from a user-supplied issuer file (or attributed historical posts).
 *  Reads stored series only, so the market tool never waits on an exchange. */
export function btcFlowLines(root: string, now: number): string[] {
  const closeOn = (date: string) => {
    try {
      const value = readSeries(root, PREMIUM_SPEC.key)?.rows.find(r => r.date === date)?.coinbaseCloseUsd;
      return typeof value === "number" ? value : undefined;
    } catch { return undefined; }
  };
  const dailyFunds = fundFlowLine(root, now);
  return [premiumLine(root, now), perpetualLine(root, now), cmeLine(root, now, closeOn), btcFundFilingLine(root), ...(dailyFunds ? [dailyFunds] : [])];
}

/** One collection run, each source reporting its own outcome. The premium and the leverage series run one after
 *  the other: both read OKX, and a request's 30-second timeout also counts its wait in the host's pacing queue,
 *  so overlapping candle reads can exhaust the deadline while waiting for their turn. */
export async function collectBtcFlows(o: { root: string; now: number; from?: string } & FetchOptions) {
  const settle = <T,>(p: Promise<T>): Promise<PromiseSettledResult<T>> => p.then(value => ({ status: "fulfilled", value }) as const, reason => ({ status: "rejected", reason }) as const);
  const premium = await settle(collectPremium(o)), leverage = await settle(collectLeverage(o));
  const fundFilings = await settle(collectBtcFundFilings(o));
  const failed = (reason: unknown) => ({ error: failureText(reason) });
  return {
    premium: premium.status === "fulfilled" ? premium.value : failed(premium.reason),
    ...(leverage.status === "fulfilled" ? leverage.value
      : { okx: failed(leverage.reason), deribit: failed(leverage.reason), cme: failed(leverage.reason) }),
    fundFilings: fundFilings.status === "fulfilled" ? fundFilings.value : failed(fundFilings.reason),
  };
}

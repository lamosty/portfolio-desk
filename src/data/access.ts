import { AsyncLocalStorage } from "node:async_hooks";

// HTTP page reads must never turn an expired cache into a provider request. Scope this
// to the request: the MCP server keeps its normal refresh behaviour, even concurrently.
const access = new AsyncLocalStorage<{ cachedOnly: boolean; readOnly?: boolean; livePrices?: boolean; sessionClose?: boolean; paidSymbol?: string; supportingSymbol?: string }>();
export function cachedDataOnly() { return access.getStore()?.cachedOnly === true; }
export function readOnlyData() { return access.getStore()?.readOnly === true; }
export function withCachedData<T>(fn: () => T, opts?: { readOnly?: boolean }): T {
  return access.run({ cachedOnly: true, ...(opts?.readOnly ? { readOnly: true } : {}) }, fn);
}
/** The shared site stream can read free prices only; never a paid quote fallback. */
export function withLivePrices<T>(fn: () => T): T { return access.run({ cachedOnly: false, livePrices: true }, fn); }
/** The once-per-session tape collector may read only MarketData's regular-hours prices. */
export function withSessionClosePrices<T>(fn: () => T): T { return access.run({ cachedOnly: false, sessionClose: true }, fn); }
export function withSymbolRefresh<T>(symbol: string, fn: () => T, supportingSymbol?: string): T {
  return access.run({ cachedOnly: false, paidSymbol: symbol.toUpperCase(), supportingSymbol: supportingSymbol?.toUpperCase() }, fn);
}
export function requireProviderAccess(provider: string, symbol?: string) {
  const scope = access.getStore();
  if (scope?.sessionClose) {
    if (provider !== "MarketData" || symbol !== "prices") throw new Error("Session close collection allows regular-hours prices only.");
    return;
  }
  if (scope?.livePrices) {
    if (!["IBKR", "Yahoo", "Coinbase"].includes(provider)) throw new Error("Live site prices allow free price sources only.");
    return;
  }
  if (scope && provider === "IBKR") throw new Error("Web view uses stored EOD account statements; broker refresh belongs to the agents.");
  if (scope?.cachedOnly) throw new Error(`${provider}: no cached coverage; page reads do not refresh providers.`);
  if (provider === "MarketData" && scope?.paidSymbol && symbol?.toUpperCase() !== scope.paidSymbol && (!scope.supportingSymbol || symbol?.toUpperCase() !== scope.supportingSymbol))
    throw new Error("MarketData refresh is restricted to the requested symbol.");
}

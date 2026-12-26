import { cachedDataOnly, requireProviderAccess } from "./access";
import { yahooChart } from "./yahoo-chart";

// The VIX family are Cboe indexes. The quote route builds US share contracts, so the broker answers "no security
// definition" for VIX and MarketData's stock quotes carry no index levels. Yahoo's chart answer holds the index
// level with its own time in its header, which is what a quote needs; its daily bars can stay empty for the latest
// session, so they are not used here. A broker index contract (Cboe) can replace this once it can be tested live.
export const VIX_INDEX = /^\^?(VIX|VIX9D|VIX3M)$/i;

/** Queueing on the shared Yahoo gate counts toward this; the chart reader's own limit starts at dispatch. */
const TOTAL_MS = 60_000, CACHE_MS = 60_000;
type ChartRead = (symbol: string, query: string, cacheMs: number, signal: AbortSignal) => Promise<unknown>;

export type VixIndexRow = { symbol: string; last: number; changePct?: number; updated: string; source: string; timeBasis: string }
  | { symbol: string; error: string };

/** One quote row for VIX, VIX9D or VIX3M: Yahoo's index level, its day change and its time. */
export async function vixIndexQuote(symbol: string, read: ChartRead = (s, q, c, signal) => yahooChart(s, q, c, signal, {})): Promise<VixIndexRow> {
  const core = VIX_INDEX.exec(symbol.trim())?.[1]?.toUpperCase();
  if (!core) return { symbol, error: "Not a VIX index symbol." };
  if (cachedDataOnly()) return { symbol, error: "Stored-only read: no live Yahoo request is made." };
  try {
    requireProviderAccess("Yahoo");
    const yahoo = `^${core}`, payload = await read(yahoo, "range=1d&interval=1d", CACHE_MS, AbortSignal.timeout(TOTAL_MS));
    const meta = (payload as any)?.chart?.result?.[0]?.meta;
    const last = meta?.regularMarketPrice, at = meta?.regularMarketTime, change = meta?.regularMarketChangePercent;
    if (meta?.symbol !== yahoo || typeof last !== "number" || !Number.isFinite(last) || last <= 0 || typeof at !== "number" || !Number.isFinite(at) || at <= 0)
      return { symbol, error: `Yahoo gave no ${yahoo} index level.` };
    return { symbol, last, ...(typeof change === "number" && Number.isFinite(change) ? { changePct: Math.round(change * 100) / 100 } : {}),
      updated: new Date(at * 1000).toISOString(), source: `Yahoo chart, Cboe index ${yahoo}`,
      timeBasis: "Yahoo's time of the index level; the change is Yahoo's own against the previous close." };
  } catch (e) {
    return { symbol, error: `Yahoo: ${e instanceof Error ? e.message.replace(/\.$/, "") : "request failed"}.` };
  }
}

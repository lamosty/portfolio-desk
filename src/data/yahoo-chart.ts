import { politeFetch, type PolitePolicy } from "./polite-http";

// The Yahoo chart reader and its daily-close parser live here, apart from the level watch,
// so data collectors can use them without importing the watch's delivery modules.
// src/level-watch.ts still keeps its own copy of yahooChart and yahooDailyCloses; it moves
// onto this module after the redesign core lands (level-watch is a core file until then).

const positive = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;

export type DailyCloses = { timeZone: string; closes: { date: string; close: number }[] };
export const venueDay = (ms: number, timeZone: string) => new Intl.DateTimeFormat("sv-SE", { timeZone }).format(new Date(ms));
/** Yahoo dates a daily bar by its start in the exchange's own zone (UTC for crypto, New York for CME futures). */
export function yahooDailyCloses(payload: any, symbol: string): DailyCloses | undefined {
  const r = payload?.chart?.result?.[0], m = r?.meta, timeZone = m?.exchangeTimezoneName;
  if (!m || m.symbol !== symbol || typeof timeZone !== "string") return;
  const times = Array.isArray(r.timestamp) ? r.timestamp : [], closes = Array.isArray(r.indicators?.quote?.[0]?.close) ? r.indicators.quote[0].close : [];
  try {
    return { timeZone, closes: times.flatMap((t: unknown, i: number) => positive(t) && positive(closes[i]) ? [{ date: venueDay(t * 1000, timeZone), close: closes[i] as number }] : [])
      .sort((a: { date: string }, b: { date: string }) => a.date.localeCompare(b.date)) };
  } catch { return; } // an unknown zone name
}

/** Network limit after dispatch and body cap. The defaults serve short quote and bar reads;
 *  a whole daily history needs more of both. */
export type YahooChartLimits = { timeoutMs: number; maxBytes: number };
const SHORT_READ: YahooChartLimits = { timeoutMs: 10_000, maxBytes: 1_048_576 };

/** One bounded Yahoo chart read on the machine-wide polite host gate; undefined on any failure. */
export async function yahooChart(symbol: string, query: string, cacheMs: number, signal: AbortSignal, httpPolicy: PolitePolicy, limits: YahooChartLimits = SHORT_READ): Promise<unknown> {
  const requestStop = new AbortController(); let requestTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const response = await politeFetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?${query}`, {
      redirect: "error", signal: AbortSignal.any([signal, requestStop.signal]),
    }, { cacheMs, ...httpPolicy, beforeRequest: async () => {
      await httpPolicy.beforeRequest?.();
      // The run bounds queueing; the network limit starts only when the shared
      // host gate actually permits this symbol to dispatch.
      requestTimer = setTimeout(() => requestStop.abort(), limits.timeoutMs);
    } });
    if (!response.ok || !response.body) return;
    const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
    try { for (;;) { const r = await reader.read(); if (r.done) break; size += r.value.length; if (size > limits.maxBytes) return; chunks.push(r.value); } }
    finally { await reader.cancel().catch(() => {}); }
    signal.throwIfAborted();
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch { return; }
  finally { clearTimeout(requestTimer); }
}

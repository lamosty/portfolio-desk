import { politeFetch, type PolitePolicy } from "./polite-http";
import { cachedDataOnly, requireProviderAccess } from "./access";
import { deskTimeZone, deskZoneName } from "../config";

// Asia's own sessions for the morning read. The US-listed Korea and China funds
// trade in US hours only, so on their own they would miss a move in Asia's session. Two free Yahoo spark reads cover every row (the shared Yahoo gate spaces them ten
// seconds apart) and are cached ten minutes.
//
// The change is the last daily bar against the one before it. The 5-day range's chartPreviousClose is the
// close before the window, and the one-day range's previous close has been seen off for Taiwan and Hong Kong
// (Taiwan -2.0% against the daily bars' -2.6%, which Yahoo's own day change matched). The daily answer has
// no clock, so the quote time is the last point of the one-day five-minute read, which Yahoo stamps with the
// latest quote's time; Korea and Taiwan quotes have run about 20 minutes behind it.
export const ASIA_ROWS: readonly { symbol: string; label: string; perDollar?: true }[] = [
  { symbol: "^KS11", label: "Korean index" },
  { symbol: "000660.KS", label: "SK Hynix" },
  { symbol: "005930.KS", label: "Samsung" },
  { symbol: "^TWII", label: "Taiwan index" },
  { symbol: "2330.TW", label: "TSMC in Taipei" },
  { symbol: "^N225", label: "Nikkei" },
  { symbol: "^HSI", label: "Hang Seng" },
  // Yahoo quotes the won as won per dollar, so a rise is a weaker won.
  { symbol: "KRW=X", label: "won", perDollar: true },
];

export type AsiaRow = { symbol: string; label: string; changePct: number; close: number; previousClose: number; quoteTime: string | null }
  | { symbol: string; label: string; unavailable: string };
export type AsiaOvernight = { line: string; rows: AsiaRow[]; source: string } | { unavailable: string };
type SparkAnswer = Record<string, unknown>;
export type SparkRead = (query: { range: string; interval: string }) => Promise<SparkAnswer | undefined>;

// The total counts the wait on the shared Yahoo gate as well as the reads. The morning read calls macro beside
// market, and macro's own Yahoo reads (oil and gas) can hold the gate for half a minute before these two get a turn.
const CACHE_MS = 600_000, REQUEST_MS = 10_000, TOTAL_MS = 120_000, MAX_BYTES = 1_048_576;
/** Two daily bars stamped closer than this are one session counted twice. */
const SAME_SESSION_S = 20 * 3600;
const positive = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;

async function yahooSpark(query: { range: string; interval: string }, signal: AbortSignal, policy: PolitePolicy): Promise<SparkAnswer | undefined> {
  const stop = new AbortController(); let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const params = new URLSearchParams({ symbols: ASIA_ROWS.map(r => r.symbol).join(","), ...query });
    const response = await politeFetch(`https://query1.finance.yahoo.com/v8/finance/spark?${params}`, {
      redirect: "error", signal: AbortSignal.any([signal, stop.signal]),
    }, { cacheMs: CACHE_MS, ...policy, beforeRequest: async () => {
      await policy.beforeRequest?.();
      // Queueing on the shared host gate is bounded by the caller's signal; this limit starts at dispatch.
      timer = setTimeout(() => stop.abort(), REQUEST_MS);
    } });
    if (!response.ok || !response.body) { await response.body?.cancel().catch(() => {}); return; }
    const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
    try { for (;;) { const r = await reader.read(); if (r.done) break; size += r.value.length; if (size > MAX_BYTES) return; chunks.push(r.value); } }
    finally { await reader.cancel().catch(() => {}); }
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as SparkAnswer : undefined;
  } catch { return; }
  finally { clearTimeout(timer); }
}

/** The last two daily closes with the last bar's time in seconds; a same-session duplicate keeps the later bar. */
export function lastTwoCloses(entry: unknown): { previous: number; last: number; lastAt: number } | undefined {
  const t = (entry as { timestamp?: unknown })?.timestamp, c = (entry as { close?: unknown })?.close;
  if (!Array.isArray(t) || !Array.isArray(c) || t.length !== c.length) return;
  const bars = t.flatMap((at: unknown, i: number) => positive(at) && positive(c[i]) ? [{ at, close: c[i] as number }] : []);
  const sessions = bars.filter((b, i) => !(bars[i + 1] && bars[i + 1]!.at - b.at < SAME_SESSION_S));
  if (sessions.length < 2) return;
  return { previous: sessions.at(-2)!.close, last: sessions.at(-1)!.close, lastAt: sessions.at(-1)!.at };
}

/** The latest quote's time in seconds: the last stamp of the one-day five-minute read. */
export function lastQuoteAt(entry: unknown): number | undefined {
  const t = (entry as { timestamp?: unknown })?.timestamp;
  return Array.isArray(t) && positive(t.at(-1)) ? t.at(-1) as number : undefined;
}

export function asiaRows(daily: SparkAnswer, intraday: SparkAnswer | undefined): AsiaRow[] {
  return ASIA_ROWS.map(({ symbol, label }) => {
    const closes = lastTwoCloses(daily[symbol]);
    if (!closes) return { symbol, label, unavailable: "Yahoo gave fewer than two daily closes." };
    const quoteAt = intraday ? lastQuoteAt(intraday[symbol]) : undefined;
    // A quote more than a day past the last daily bar means the bars miss the latest session,
    // so the change would be an older day's dressed as today's.
    if (quoteAt !== undefined && quoteAt - closes.lastAt > 24 * 3600) return { symbol, label, unavailable: "Yahoo's daily bars miss the latest session." };
    return { symbol, label, changePct: Math.round((closes.last / closes.previous - 1) * 10_000) / 100, close: closes.last,
      previousClose: closes.previous, quoteTime: quoteAt === undefined ? null : new Date(quoteAt * 1000).toISOString() };
  });
}

/** One plain line: each move against its previous close, with its quote time in the desk's zone. */
export function asiaLine(rows: AsiaRow[], now: number): string {
  const zone = deskTimeZone(), day = (ms: number) => new Intl.DateTimeFormat("sv-SE", { timeZone: zone }).format(ms);
  const clock = (iso: string | null) => {
    if (!iso) return "time unknown";
    const ms = Date.parse(iso), hm = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: zone }).format(ms);
    return day(ms) === day(now) ? hm : `${new Intl.DateTimeFormat("en-GB", { weekday: "short", timeZone: zone }).format(ms)} ${hm}`;
  };
  const pct = (n: number) => `${n > 0 ? "+" : ""}${n.toFixed(1)}%`;
  const parts = rows.map(r => {
    if ("unavailable" in r) return `${r.label} no reading`;
    if (!ASIA_ROWS.find(a => a.symbol === r.symbol)?.perDollar) return `${r.label} ${pct(r.changePct)} (${clock(r.quoteTime)})`;
    const side = r.changePct > 0 ? ", a weaker won" : r.changePct < 0 ? ", a stronger won" : "";
    return `${r.label} ${Math.round(r.close).toLocaleString("en-US")} per dollar, ${pct(r.changePct)}${side} (${clock(r.quoteTime)})`;
  });
  return `Asia overnight, against each previous close (quote times ${deskZoneName(now)}): ${parts.join(", ")}.`;
}

/** The Asia line for the market tool; stored-only reads make no request. */
export async function asiaOvernight(options: { now?: () => number; read?: SparkRead; policy?: PolitePolicy; totalMs?: number } = {}): Promise<AsiaOvernight> {
  if (cachedDataOnly()) return { unavailable: "Stored-only read: no live Yahoo request is made." };
  try {
    requireProviderAccess("Yahoo");
    const totalMs = options.totalMs ?? TOTAL_MS, signal = AbortSignal.timeout(totalMs);
    const read = options.read ?? (query => yahooSpark(query, signal, options.policy ?? {}));
    const daily = await read({ range: "5d", interval: "1d" });
    if (!daily) return { unavailable: signal.aborted
      ? `The Asian markets read did not finish within ${Math.round(totalMs / 1000)} seconds, the wait in the shared Yahoo queue included.`
      : "Yahoo gave no daily closes for the Asian markets." };
    const intraday = await read({ range: "1d", interval: "5m" });
    const rows = asiaRows(daily, intraday);
    if (rows.every(r => "unavailable" in r)) return { unavailable: "Yahoo gave no usable daily closes for the Asian markets." };
    return { line: asiaLine(rows, (options.now ?? Date.now)()), rows,
      source: "Yahoo's free spark reads: daily closes for the change, the one-day five-minute read for the quote time." };
  } catch (e) {
    return { unavailable: `Yahoo: ${e instanceof Error ? e.message.replace(/\.$/, "") : "request failed"}.` };
  }
}

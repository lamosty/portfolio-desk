import { yahooChart } from "../level-watch";
import { politeFetch, type PolitePolicy } from "./polite-http";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const FIVE = 300_000;
export type YahooBar = { at: number; end: number; open: number; high: number; low: number; close: number; volume: number };
export type YahooBars = { symbol: string; previousClose: number; bars: YahooBar[] };
export type YahooSpark = { symbol: string; previousClose: number; points: { at: number; end: number; close: number }[] };
const positive = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;
const stamp = (n: unknown): n is number => positive(n) && Number.isInteger(n);
const symbolOK = (s: string) => /^[A-Z]{1,6}(?:[.-][AB])?$/.test(s) || s === "^VIX" || s === "^VIX3M";

export function readYahooVolumeMonth(root: string, symbol: string): YahooBars | undefined {
  if (!symbolOK(symbol)) return;
  try {
    const saved = JSON.parse(readFileSync(join(root, "cache", `stress-volume-${symbol}.json`), "utf8"));
    return parseYahooBars(saved, symbol);
  } catch { return; }
}
export function writeYahooVolumeMonth(root: string, data: YahooBars) {
  if (!symbolOK(data.symbol) || data.bars.length > 10_000) throw new Error("Invalid month volume file.");
  const directory = join(root, "cache"), file = join(directory, `stress-volume-${data.symbol}.json`), temp = `${file}.${randomUUID()}.tmp`;
  mkdirSync(directory, { recursive: true });
  const body = { chart: { result: [{ meta: { symbol: data.symbol, dataGranularity: "5m", chartPreviousClose: data.previousClose },
    timestamp: data.bars.map(b => b.at / 1000), indicators: { quote: [Object.fromEntries(["open", "high", "low", "close", "volume"].map(k => [k, data.bars.map(b => b[k as keyof YahooBar])]))] } }] } };
  writeFileSync(temp, JSON.stringify(body), { mode: 0o600 }); renameSync(temp, file);
}

export function yahooSymbolBatches(symbols: string[]): string[][] {
  if (symbols.some(s => !symbolOK(s))) throw new Error("Invalid Yahoo symbol.");
  const unique = [...new Set(symbols)], batches: string[][] = [];
  for (let i = 0; i < unique.length; i += 20) batches.push(unique.slice(i, i + 20));
  return batches;
}

/** One chart result of the given granularity with equal-length OHLCV columns, or a throw. */
function chartColumns(payload: any, symbol: string, granularity: "5m" | "1m", needsPreviousClose: boolean) {
  const result = payload?.chart?.result, r = result?.[0], q = r?.indicators?.quote?.[0];
  if (!Array.isArray(result) || result.length !== 1 || r?.meta?.symbol !== symbol || r.meta.dataGranularity !== granularity
    || needsPreviousClose && !positive(r.meta.chartPreviousClose) || !Array.isArray(r.timestamp) || r.timestamp.length > 10_000
    || !q || ["open", "high", "low", "close", "volume"].some(k => !Array.isArray(q[k]) || q[k].length !== r.timestamp.length))
    throw new Error(`Malformed or mismatched Yahoo ${granularity === "5m" ? "five-minute" : "one-minute"} bars.`);
  return { r, q };
}
function chartBar(q: any, i: number, t: number, step: number): YahooBar {
  if (![q.open[i], q.high[i], q.low[i], q.close[i]].every(positive) || typeof q.volume[i] !== "number"
    || !Number.isFinite(q.volume[i]) || q.volume[i] < 0 || q.low[i] > Math.min(q.open[i], q.close[i]) || q.high[i] < Math.max(q.open[i], q.close[i]))
    throw new Error("Invalid Yahoo bar values.");
  return { at: t * 1000, end: t * 1000 + step, open: q.open[i], high: q.high[i], low: q.low[i], close: q.close[i], volume: q.volume[i] };
}

export function parseYahooBars(payload: any, symbol: string): YahooBars {
  const { r, q } = chartColumns(payload, symbol, "5m", true);
  const bars: YahooBar[] = [];
  for (let i = 0; i < r.timestamp.length; i++) {
    const t = r.timestamp[i];
    if (!stamp(t) || i > 0 && t <= r.timestamp[i - 1]) throw new Error("Invalid Yahoo bar time.");
    if ([q.open[i], q.high[i], q.low[i], q.close[i], q.volume[i]].every(v => v === null)) continue;
    bars.push(chartBar(q, i, t, FIVE));
  }
  return { symbol, previousClose: r.meta.chartPreviousClose, bars };
}

export type YahooMinuteBars = { symbol: string; marketTime?: number; bars: YahooBar[] };
const MINUTE = 60_000, WEEK = 7 * 864e5;

/** Yahoo's live one-minute answer ends with the minute still in progress (null volume) and an
 * extra point stamped at the last trade time. Both are left out: a null-volume bar is a missing
 * minute, not a zero-volume one, and so is any bar that had not ended by Yahoo's last trade time. */
export function parseYahooMinuteBars(payload: any, symbol: string): YahooMinuteBars {
  const { r, q } = chartColumns(payload, symbol, "1m", false);
  const marketTime = stamp(r.meta.regularMarketTime) ? r.meta.regularMarketTime * 1000 : undefined;
  const bars: YahooBar[] = [];
  for (let i = 0; i < r.timestamp.length; i++) {
    const t = r.timestamp[i];
    if (!stamp(t) || i > 0 && t <= r.timestamp[i - 1]) throw new Error("Invalid Yahoo bar time.");
    if (t % 60 || [q.open[i], q.high[i], q.low[i], q.close[i], q.volume[i]].some(v => v === null)) continue;
    const bar = chartBar(q, i, t, MINUTE);
    if (marketTime === undefined || bar.end <= marketTime) bars.push(bar);
  }
  return { symbol, ...(marketTime !== undefined ? { marketTime } : {}), bars };
}

/** Regular-session one-minute bars between two instants (milliseconds). Yahoo serves at most
 * about a week of one-minute bars per request, and only for the last 30 days. A range still
 * open is cached about a minute; a closed one a day. */
export async function fetchYahooMinuteBars(symbol: string, from: number, to: number, signal: AbortSignal, policy: PolitePolicy = {}): Promise<YahooMinuteBars | undefined> {
  const now = policy.now?.() ?? Date.now();
  if (!symbolOK(symbol) || !Number.isFinite(from) || !Number.isFinite(to) || to <= from || to - from > WEEK || from < now - 30 * 864e5)
    throw new Error("Yahoo one-minute bars take one valid symbol and a range of at most seven days within the last 30.");
  const query = `interval=1m&period1=${Math.floor(from / 1000)}&period2=${Math.floor(to / 1000)}&includePrePost=false`;
  const body = await yahooChart(symbol, query, to > now ? 60_000 : 86_400_000, signal, policy);
  return body === undefined ? undefined : parseYahooMinuteBars(body, symbol);
}

export function parseYahooSpark(payload: unknown, symbols: string[]): Record<string, YahooSpark> {
  if (!symbols.length || symbols.length > 20 || new Set(symbols).size !== symbols.length || symbols.some(s => !symbolOK(s))
    || !payload || typeof payload !== "object" || Array.isArray(payload)
    || Object.keys(payload).length !== symbols.length || Object.keys(payload).some(s => !symbols.includes(s)))
    throw new Error("Malformed or mismatched Yahoo spark answer.");
  const rows: Record<string, YahooSpark> = {};
  for (const symbol of symbols) {
    const r = (payload as Record<string, any>)[symbol];
    // Yahoo uses null closes for a symbol with no bars yet, including VIX before its open.
    const closes = r && Array.isArray(r.timestamp) && !r.timestamp.length && r.close === null ? [] : r?.close;
    if (!r || r.symbol !== symbol || r.dataGranularity !== 300 || !positive(r.previousClose)
      || !Array.isArray(r.timestamp) || !Array.isArray(closes) || r.timestamp.length !== closes.length || r.timestamp.length > 1000)
      throw new Error("Malformed or mismatched Yahoo spark symbol.");
    const points: YahooSpark["points"] = [];
    for (let i = 0; i < r.timestamp.length; i++) {
      if (!stamp(r.timestamp[i]) || i > 0 && r.timestamp[i] <= r.timestamp[i - 1]) throw new Error("Invalid Yahoo spark time.");
      if (closes[i] === null) continue;
      if (!positive(closes[i])) throw new Error("Invalid Yahoo spark close.");
      points.push({ at: r.timestamp[i] * 1000, end: r.timestamp[i] * 1000 + FIVE, close: closes[i] });
    }
    rows[symbol] = { symbol, previousClose: r.previousClose, points };
  }
  return rows;
}

export async function fetchYahooBars(symbol: string, signal: AbortSignal, policy: PolitePolicy = {}): Promise<YahooBars | undefined> {
  const body = await yahooChart(symbol, "interval=5m&range=1d&includePrePost=true", 240_000, signal, policy);
  return body === undefined ? undefined : parseYahooBars(body, symbol);
}

/** One daily month read; the caller retains parsed bars for later volume comparisons. */
export async function fetchYahooMonth(symbol: string, signal: AbortSignal, policy: PolitePolicy = {}): Promise<YahooBars | undefined> {
  const body = await yahooChart(symbol, "interval=5m&range=1mo", 86_400_000, signal, policy);
  return body === undefined ? undefined : parseYahooBars(body, symbol);
}

export async function fetchYahooSpark(symbols: string[], signal: AbortSignal, policy: PolitePolicy = {}): Promise<Record<string, YahooSpark> | undefined> {
  if (!symbols.length || symbols.length > 20 || yahooSymbolBatches(symbols)[0]?.length !== symbols.length) throw new Error("Yahoo spark takes one to twenty distinct symbols.");
  const stop = new AbortController(); let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const response = await politeFetch(`https://query1.finance.yahoo.com/v8/finance/spark?${new URLSearchParams({ symbols: symbols.join(","), range: "1d", interval: "5m" })}`, {
      redirect: "error", signal: AbortSignal.any([signal, stop.signal]),
    }, { cacheMs: 240_000, ...policy, beforeRequest: async () => { await policy.beforeRequest?.(); timer = setTimeout(() => stop.abort(), 10_000); } });
    if (!response.ok || !response.body) return;
    const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
    try { for (;;) { const r = await reader.read(); if (r.done) break; size += r.value.length; if (size > 1048576) return; chunks.push(r.value); } }
    finally { await reader.cancel().catch(() => {}); }
    signal.throwIfAborted();
    return parseYahooSpark(JSON.parse(Buffer.concat(chunks).toString("utf8")), symbols);
  } catch { return; }
  finally { clearTimeout(timer); }
}

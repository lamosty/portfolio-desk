import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { politeFetch, type PolitePolicy } from "./polite-http";

export const EXCHANGE_FLOW_SOURCE = "Coin Metrics Community daily exchange flows";
export const EXCHANGE_FLOW_URL = "https://community-api.coinmetrics.io/v4/timeseries/asset-metrics";
const DAY = 86_400_000;
export const exchangeFlowDaySchema = z.object({ date: z.iso.date(), inflow: z.number().nonnegative(), outflow: z.number().nonnegative(),
  net: z.number(), reserve: z.number().nonnegative(), medianAbsNet: z.number().nonnegative().nullable(),
  netMultiple: z.number().nullable(), sampleDays: z.number().int().min(0).max(60), source: z.literal(EXCHANGE_FLOW_SOURCE) });
const fileSchema = z.object({ version: z.literal(1), lastAttemptAt: z.number().nonnegative().nullable(), day: exchangeFlowDaySchema.nullable() });
export type ExchangeFlowDay = z.infer<typeof exchangeFlowDaySchema>;
export type ExchangeFlowState = z.infer<typeof fileSchema>;
export type ExchangeFlowView = { available: boolean; lastDate: string | null; day: ExchangeFlowDay | null };
const date = (at: number) => new Date(at).toISOString().slice(0, 10);

export function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b), mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function parseExchangeFlow(body: unknown): ExchangeFlowDay {
  const envelope = z.object({ data: z.array(z.object({ asset: z.literal("btc"), time: z.string(),
    FlowInExNtv: z.string().min(1), FlowOutExNtv: z.string().min(1), SplyExNtv: z.string().min(1) })), next_page_url: z.string().nullish() }).parse(body);
  if (envelope.next_page_url) throw new Error("Exchange-flow response was truncated.");
  const number = (v: string) => { const n = Number(v); if (!v.trim() || !Number.isFinite(n) || n < 0) throw new Error("Invalid exchange-flow value."); return n; };
  const rows = envelope.data.map(r => {
    if (!/^\d{4}-\d{2}-\d{2}T00:00:00(?:\.0{1,9})?Z$/.test(r.time)) throw new Error("Invalid exchange-flow day.");
    const inflow = number(r.FlowInExNtv), outflow = number(r.FlowOutExNtv);
    return { date: z.iso.date().parse(r.time.slice(0, 10)), inflow, outflow, net: inflow - outflow, reserve: number(r.SplyExNtv) };
  }).sort((a, b) => a.date.localeCompare(b.date));
  if (!rows.length) throw new Error("Exchange-flow source returned no days.");
  for (let i = 1; i < rows.length; i++) if (Date.parse(rows[i]!.date) - Date.parse(rows[i - 1]!.date) !== DAY) throw new Error("Exchange-flow days are missing or duplicated.");
  const latest = rows.at(-1)!, previous = rows.slice(-61, -1), baseline = previous.length === 60 ? median(previous.map(r => Math.abs(r.net))) : null;
  // Exclude the current day from its comparison; a zero or incomplete baseline is unavailable, never infinity or zero.
  return { ...latest, medianAbsNet: baseline, netMultiple: baseline ? latest.net / baseline : null, sampleDays: previous.length, source: EXCHANGE_FLOW_SOURCE };
}

export function readExchangeFlow(root: string): ExchangeFlowState {
  const file = join(root, "btc-exchange-flow.json");
  if (!existsSync(file)) return { version: 1, lastAttemptAt: null, day: null };
  try { return fileSchema.parse(JSON.parse(readFileSync(file, "utf8"))); }
  catch { throw new Error("Invalid saved bitcoin exchange-flow state; retained file was not reset."); }
}

export function exchangeFlowView(state: ExchangeFlowState, now: number): ExchangeFlowView {
  const day = state.day;
  return { available: !!day && Date.parse(date(now)) - Date.parse(day.date) <= 2 * DAY && day.date < date(now), lastDate: day?.date ?? null, day };
}

export function savedExchangeFlow(root: string, now: number): ExchangeFlowView {
  try { return exchangeFlowView(readExchangeFlow(root), now); }
  catch { return { available: false, lastDate: null, day: null }; }
}

export function exchangeFlowDue(state: ExchangeFlowState, now: number): boolean {
  const midnight = Date.parse(date(now));
  return now >= midnight + 2 * 3_600_000 && (!state.day || state.day.date < date(midnight - DAY))
    && (state.lastAttemptAt === null || now - state.lastAttemptAt >= 1_800_000);
}

export function writeExchangeFlow(root: string, state: ExchangeFlowState): void {
  const file = join(root, "btc-exchange-flow.json"), temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(state), { mode: 0o600 }); renameSync(temp, file);
}

export async function fetchExchangeFlow(now: number, signal: AbortSignal, options: { fetch?: typeof fetch; httpPolicy?: PolitePolicy } = {}): Promise<ExchangeFlowDay> {
  const url = new URL(EXCHANGE_FLOW_URL);
  for (const [k, v] of Object.entries({ assets: "btc", metrics: "FlowInExNtv,FlowOutExNtv,SplyExNtv", frequency: "1d",
    start_time: date(now - 70 * DAY), end_time: date(Date.parse(date(now)) - DAY), page_size: "100" })) url.searchParams.set(k, v);
  const response = await politeFetch(url, { headers: { Accept: "application/json" }, signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) },
    { ...options.httpPolicy, fetch: options.fetch, deadline: (options.httpPolicy?.now ?? Date.now)() + 20_000 });
  if (!response.ok) throw new Error(`Exchange-flow source HTTP ${response.status}`);
  const day = parseExchangeFlow(await response.json());
  if (day.date >= date(now)) throw new Error("Exchange-flow source returned an unfinished UTC day.");
  return day;
}

/** Attempt time is committed before the request, including failures, so an outage cannot poll every minute. */
export async function refreshExchangeFlow(options: { root: string; now: number; signal: AbortSignal; dryRun?: boolean;
  load?: () => ExchangeFlowState; save?: (s: ExchangeFlowState) => void; fetchDay?: typeof fetchExchangeFlow }): Promise<ExchangeFlowView> {
  let state = (options.load ?? (() => readExchangeFlow(options.root)))();
  const save = options.save ?? (s => writeExchangeFlow(options.root, s));
  if (exchangeFlowDue(state, options.now)) {
    state = { ...state, lastAttemptAt: options.now };
    if (!options.dryRun) save(state);
    try {
      const day = await (options.fetchDay ?? fetchExchangeFlow)(options.now, options.signal);
      if (!state.day || day.date >= state.day.date) state = { ...state, day };
    }
    catch { /* Daily context never wakes the lead; keep the last published day and the attempt time. */ }
    if (!options.dryRun) save(state);
  }
  return exchangeFlowView(state, options.now);
}

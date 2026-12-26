import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { config } from "../config";
import { candlePeriod, toMonthly, toWeekly, type Candle } from "../calc/chart-range";
import { historyBars, type Bar } from "./bars";
import { sessionClock, settledUSSessionDate, US_SESSION_HOLIDAYS } from "./volume";

export const LONG_ADJUSTMENT = "split-adjusted price; dividends unadjusted";
const symbolPattern = /^[A-Z0-9][A-Z0-9.-]{0,31}$/;
const candleSchema = z.object({ date: z.iso.date(), open: z.number().positive(), high: z.number().positive(), low: z.number().positive(), close: z.number().positive(), volume: z.number().nonnegative().optional(), partial: z.boolean() });
const storedSchema = z.object({ version: z.literal(1), symbol: z.string(), source: z.literal("MarketData.app"), fetchedAt: z.iso.datetime(), adjustment: z.literal(LONG_ADJUSTMENT),
  weekly: z.array(candleSchema), monthly: z.array(candleSchema), monthlyUnavailable: z.boolean(), credits: z.object({ weekly: z.number(), monthly: z.number() }) });
export type LongBars = z.infer<typeof storedSchema>;
const longFile = (symbol: string) => join(config().dataDir, "long-bars", `${symbol}.json`);
export function readLongBars(symbol: string): LongBars | undefined {
  if (!symbolPattern.test(symbol)) return;
  const file = longFile(symbol);
  if (!existsSync(file)) return;
  try { const data = storedSchema.parse(JSON.parse(readFileSync(file, "utf8"))); return data.symbol === symbol ? data : undefined; }
  catch { return; }
}
export function firstFullDailyMonth(bars: Bar[]): string {
  const first = bars[0]?.date;
  if (!first) return "9999-12";
  const d = new Date(`${first.slice(0, 7)}-01T00:00:00Z`);
  while ([0, 6].includes(d.getUTCDay()) || US_SESSION_HOLIDAYS.has(d.toISOString().slice(0, 10))) d.setUTCDate(d.getUTCDate() + 1);
  if (first === d.toISOString().slice(0, 10)) return first.slice(0, 7);
  d.setUTCMonth(d.getUTCMonth() + 1, 1);
  return d.toISOString().slice(0, 7);
}
export function spliceCandles(daily: Candle[], provider: Candle[], monthly = false, cutoff = daily[0] ? candlePeriod(daily[0].date, monthly) : "9999") {
  const providerByPeriod = new Map(provider.filter(c => !c.partial).map(c => [candlePeriod(c.date, monthly), c]));
  // The first daily week may start midweek. Only fully covered periods establish
  // that both sources share the same split/dividend basis.
  const overlap = daily.filter((c, i) => !c.partial && (monthly ? candlePeriod(c.date, true) >= cutoff : i > 0))
    .flatMap(c => { const p = providerByPeriod.get(candlePeriod(c.date, monthly)); return p ? [Math.abs(c.close / p.close - 1) * 100] : []; }).sort((a, b) => a - b);
  const mid = Math.floor(overlap.length / 2), gap = overlap.length ? overlap.length % 2 ? overlap[mid]! : (overlap[mid - 1]! + overlap[mid]!) / 2 : null;
  const reason = gap === null ? "No completed overlapping candles to verify the price basis." : gap > 1 ? "Median overlapping close gap exceeds 1%; long-history splice refused." : undefined;
  const older = provider.filter(c => candlePeriod(c.date, monthly) < cutoff);
  return { candles: reason ? daily : [...older, ...daily.filter(c => candlePeriod(c.date, monthly) >= cutoff || !providerByPeriod.has(candlePeriod(c.date, monthly)))], medianGapPct: gap, overlap: overlap.length, extended: !reason && older.length > 0, ...(reason ? { reason } : {}) };
}
export function chartHistory(symbol: string, bars = historyBars(symbol), asOf = new Date().toISOString().slice(0, 10)) {
  const weekly = toWeekly(bars, asOf), monthly = toMonthly(bars, asOf), saved = readLongBars(symbol);
  if (!saved) return { weekly, monthly, extended: false, notes: [] as string[] };
  if (bars.some(b => b.provenance?.adjustment !== saved.adjustment)) return { weekly, monthly, extended: false, notes: ["Saved daily adjustment does not match the long-history store; splice refused."] };
  const w = spliceCandles(weekly, saved.weekly);
  const providerMonthly: Candle[] = saved.monthlyUnavailable ? toMonthly(saved.weekly, asOf).map(c => ({ ...c, approximated: true })) : saved.monthly;
  const m = spliceCandles(monthly, providerMonthly, true, firstFullDailyMonth(bars));
  return { weekly: w.candles, monthly: m.candles, extended: w.extended || m.extended,
    weeklySplice: w, monthlySplice: m, notes: [w.reason, m.reason].filter((s): s is string => !!s) };
}
export function longHistoryMaxCredits() {
  const value = Number(process.env.DESK_CHARTS_LONG_HISTORY_MAX_CREDITS ?? config().charts?.longHistory?.maxCredits ?? 0);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("charts.longHistory.maxCredits must be a nonnegative integer.");
  return value;
}
export function checkLongHistoryRoom(needed: number, cap: number, spent: number, budget: { budget: number; usedLast24h: number; inFlight: number; analystInFlight?: number; providerRemaining: number | null; reserveFloor: number }) {
  const rooms = [["run credit cap", cap - spent], ["desk daily budget", budget.budget - budget.usedLast24h - (budget.analystInFlight ?? budget.inFlight)],
    ...(budget.providerRemaining === null ? [] : [["provider paid room above reserve", budget.providerRemaining - budget.reserveFloor - budget.inFlight]])] as [string, number][];
  for (const [name, room] of rooms) if (room < needed) throw new Error(`Long history needs ${needed} credits reserved; ${name} has ${Math.max(0, room)}; shortfall ${needed - Math.max(0, room)} credits.`);
}
function parseCandles(body: Record<string, unknown>, monthly: boolean, through: string) {
  const dates = Array.isArray(body.t) ? body.t : [], rows: z.infer<typeof candleSchema>[] = [], droppedDates: string[] = [];
  for (let i = 0; i < dates.length; i++) {
    const timestamp = Number(dates[i]);
    if (!Number.isFinite(timestamp)) throw new Error("Invalid long-history candle timestamp.");
    const date = sessionClock(new Date(timestamp * 1000).toISOString()).date, key = candlePeriod(date, monthly);
    const end = monthly ? new Date(Date.UTC(Number(key.slice(0, 4)), Number(key.slice(5, 7)), 0)) : new Date(Date.parse(`${key}T00:00:00Z`) + 4 * 864e5);
    while ([0, 6].includes(end.getUTCDay()) || US_SESSION_HOLIDAYS.has(end.toISOString().slice(0, 10))) end.setUTCDate(end.getUTCDate() - 1);
    const endDate = end.toISOString().slice(0, 10), get = (field: string) => Array.isArray(body[field]) ? body[field][i] : undefined;
    const dateLabel = endDate > through ? through : endDate;
    if (["o", "h", "l", "c"].some(field => typeof get(field) === "number" && (get(field) as number) <= 0)) { droppedDates.push(dateLabel); continue; }
    const parsed = candleSchema.safeParse({ date: dateLabel, open: get("o"), high: get("h"), low: get("l"), close: get("c"), volume: get("v"), partial: endDate > through });
    if (!parsed.success) throw new Error(`Invalid long-history candle on ${dateLabel}: ${parsed.error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`);
    const c = parsed.data;
    if (c.low > Math.min(c.open, c.close) || c.high < Math.max(c.open, c.close) || c.high < c.low) throw new Error("Invalid long-history OHLC.");
    rows.push(c);
  }
  rows.sort((a, b) => a.date.localeCompare(b.date));
  const periods = new Set(rows.map(c => candlePeriod(c.date, monthly)));
  const first = rows[0]?.date, last = rows.at(-1)?.date;
  const gaps = [...new Set(droppedDates.filter(date => first && last && date > first && date < last && !periods.has(candlePeriod(date, monthly))))];
  return { candles: rows, dropped: droppedDates.length, gaps };
}
const creditRefusal = (e: unknown) => e instanceof Error && /^(Long history needs|Desk MarketData.app budget used|MarketData.app has .*credits left today)/.test(e.message);
export async function collectLongBars(symbols: string[], refresh = false, onResult?: (row: Record<string, unknown>) => void) {
  const cap = longHistoryMaxCredits();
  if (!cap) {
    const rows = [...new Set(symbols.map(raw => raw.trim().toUpperCase()))].map(symbol => ({ symbol, status: "refused", reason: "Long history is off: charts.longHistory.maxCredits defaults to 0.", credits: { weekly: 0, monthly: 0 }, creditsUsed: 0, droppedCandles: { weekly: 0, monthly: 0 } }));
    rows.forEach(row => onResult?.(row));
    return { off: true, creditsUsed: 0, rows, note: "Long history is off: charts.longHistory.maxCredits defaults to 0." };
  }
  const md = await import("./marketdata"), through = settledUSSessionDate(), from = "1900-01-01", credits = { weekly: 0, monthly: 0 };
  const attribution = { source: "runner" as const, job: "long-bars", runId: randomUUID() };
  const rows: Record<string, unknown>[] = [];
  for (const symbol of [...new Set(symbols.map(raw => raw.trim().toUpperCase()))]) {
    const costs = { weekly: 0, monthly: 0 }, droppedCandles = { weekly: 0, monthly: 0 };
    let result: Record<string, unknown>;
    try {
      if (!symbolPattern.test(symbol)) throw new Error("Invalid long-history symbol.");
      const existing = readLongBars(symbol);
      if (existsSync(longFile(symbol)) && !refresh) { result = { status: "skipped", skipped: true, reason: existing ? "Already stored; use --refresh to replace." : "Stored history is invalid; use --refresh to replace." }; continue; }
      const daily = historyBars(symbol);
      if (!daily.length || daily.some(b => b.provenance?.adjustment !== LONG_ADJUSTMENT || b.provenance?.currency !== "USD" || b.provenance?.session !== "regular")) {
        result = { status: "refused", reason: "Daily provenance is missing or differs from split-adjusted, dividend-unadjusted USD regular-session prices." }; continue;
      }
      const weeklyCeiling = Math.ceil((Math.ceil((Date.parse(through) - Date.parse(from)) / (7 * 864e5)) + 1) / 1000);
      const monthlyCeiling = Math.ceil((Number(through.slice(0, 4)) - 1900 + 1) * 12 / 1000);
      checkLongHistoryRoom(weeklyCeiling + monthlyCeiling, cap, credits.weekly + credits.monthly, md.budgetStatus());
      const request = async (monthly: boolean) => {
        const kind = monthly ? "monthly" : "weekly";
        const needed = monthly ? monthlyCeiling : weeklyCeiling;
        checkLongHistoryRoom(needed, cap, credits.weekly + credits.monthly, md.budgetStatus());
        return md.get(`/v1/stocks/candles/${monthly ? "M" : "W"}/${encodeURIComponent(symbol)}/`, { from, to: through, adjustsplits: "true", adjustdividends: "false" }, {
          mode: false, ttlOpenMin: 0, ttlClosedMin: 0, forceFresh: true, credits: needed, attribution,
          beforeRequest: () => checkLongHistoryRoom(needed, cap, credits.weekly + credits.monthly, md.budgetStatus()),
          onCredits: n => { credits[kind] += n; costs[kind] += n; } });
      };
      const w = parseCandles(await request(false), false, through); droppedCandles.weekly = w.dropped;
      if (w.gaps.length) throw new Error(`Dropped ${w.dropped} nonpositive-price weekly candles leave ${w.gaps.length} uncovered periods (first ${w.gaps[0]}); nothing stored.`);
      const weekly = w.candles;
      if (!weekly.length) { result = { status: "failed", reason: "Provider returned no valid weekly candles; nothing stored." }; continue; }
      let monthly: z.infer<typeof candleSchema>[] = [], monthlyUnavailable = false, monthlyBody: Record<string, unknown> | undefined;
      try { monthlyBody = await request(true); }
      catch (e) { if (creditRefusal(e)) throw e; monthlyUnavailable = true; }
      if (monthlyBody) {
        const m = parseCandles(monthlyBody, true, through); droppedCandles.monthly = m.dropped;
        if (m.gaps.length || m.dropped && !m.candles.length) throw new Error(`Dropped ${m.dropped} nonpositive-price monthly candles leave ${m.gaps.length || m.dropped} uncovered periods${m.gaps[0] ? ` (first ${m.gaps[0]})` : ""}; nothing stored.`);
        monthly = m.candles; monthlyUnavailable = !monthly.length;
      }
      const saved: LongBars = { version: 1, symbol, source: "MarketData.app", fetchedAt: new Date().toISOString(), adjustment: LONG_ADJUSTMENT, weekly, monthly, monthlyUnavailable, credits: costs };
      const directory = join(config().dataDir, "long-bars"); mkdirSync(directory, { recursive: true, mode: 0o700 }); chmodSync(directory, 0o700);
      const file = longFile(symbol), temp = `${file}.${randomUUID()}.tmp`;
      writeFileSync(temp, JSON.stringify(saved), { mode: 0o600, flag: "wx" }); renameSync(temp, file); chmodSync(file, 0o600);
      const history = chartHistory(symbol, daily, through);
      result = { status: "stored", reason: monthlyUnavailable ? "Saved weekly candles; monthly data unavailable, early months approximated from weekly." : "Saved weekly and monthly candles.",
        weeklyStart: weekly[0]!.date, monthlyStart: monthly[0]?.date ?? null, monthlyApproximated: monthlyUnavailable,
        weeklySplice: history.weeklySplice && { medianGapPct: history.weeklySplice.medianGapPct, overlap: history.weeklySplice.overlap, reason: history.weeklySplice.reason },
        monthlySplice: history.monthlySplice && { medianGapPct: history.monthlySplice.medianGapPct, overlap: history.monthlySplice.overlap, reason: history.monthlySplice.reason } };
    } catch (e) { result = { status: creditRefusal(e) ? "refused" : "failed", reason: e instanceof Error ? e.message : "Long-history collection failed." }; }
    finally {
      const row = { symbol, ...result!, credits: costs, creditsUsed: costs.weekly + costs.monthly, droppedCandles };
      rows.push(row); onResult?.(row);
    }
  }
  return { off: false, creditsUsed: credits.weekly + credits.monthly, monthlyCredits: credits.monthly, rows };
}

export async function defaultChartUniverse() {
  const [{ savedAccountBook }, { watchlistSymbols }] = await Promise.all([import("./account-book"), import("./watchlist")]);
  const saved = savedAccountBook()?.account;
  const held = saved?.positions.filter(p => p.quantity !== 0).map(p => p.option?.underlying ?? p.symbol) ?? [];
  return { symbols: [...new Set([...held, ...watchlistSymbols()].map(s => s.trim().toUpperCase()))].sort(),
    ...(!saved ? { note: "No saved account snapshot is available; using Favorites only." } : {}) };
}

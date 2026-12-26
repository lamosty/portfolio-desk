import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { config, ownTerms } from "../config";
import { candlePeriod, toWeekly, type Candle } from "../calc/chart-range";
import { WILLIAMS_LABEL, WILLIAMS_LIVE_FROM, WILLIAMS_RULE, williamsR } from "../calc/williams-r";
import { historyBars } from "./bars";
import { LONG_ADJUSTMENT, spliceCandles } from "./long-bars";
import { requireProviderAccess } from "./access";
import { sessionClock, US_SESSION_HOLIDAYS } from "./volume";
import { yahooChart } from "../level-watch";

const symbolSchema = z.string().regex(/^[A-Z0-9][A-Z0-9.-]{0,31}$/);
const candleSchema = z.object({ date: z.iso.date(), open: z.number().positive(), high: z.number().positive(), low: z.number().positive(), close: z.number().positive(), partial: z.literal(false) });
const storedSchema = z.object({ version: z.literal(1), symbol: symbolSchema, source: z.literal("Yahoo"), fetchedAt: z.iso.datetime(), adjustment: z.literal(LONG_ADJUSTMENT), weekly: z.array(candleSchema) });
const fileFor = (symbol: string) => join(config().dataDir, "weekly-history", `${symbolSchema.parse(symbol)}.json`);
function requireWeeklyCadence(rows: Candle[]) {
  const gaps = rows.slice(1).map((c, i) => (Date.parse(c.date) - Date.parse(rows[i]!.date)) / 864e5).sort((a, b) => a - b);
  // Skipped null rows can leave gaps; monthly responses typically span four or five weeks.
  if (gaps.length && gaps[Math.floor(gaps.length / 2)]! > 21) throw new Error("Yahoo returned non-weekly candle spacing; weekly history refused.");
}

export function parseWeeklyHistory(payload: unknown, symbol: string, asOf = new Date().toISOString().slice(0, 10)): Candle[] {
  const body = z.object({ chart: z.object({ result: z.array(z.object({ meta: z.object({ symbol: z.string() }), timestamp: z.array(z.number()), indicators: z.object({ quote: z.array(z.object({ open: z.array(z.number().nullable()), high: z.array(z.number().nullable()), low: z.array(z.number().nullable()), close: z.array(z.number().nullable()) })) }) })) }) }).parse(payload).chart.result[0];
  if (!body || body.meta.symbol !== symbol) throw new Error("Yahoo weekly history symbol does not match.");
  const prices = body.indicators.quote[0];
  if (!prices) throw new Error("Yahoo weekly prices missing.");
  const rows: Candle[] = [];
  for (let i = 0; i < body.timestamp.length; i++) {
    const period = candlePeriod(sessionClock(new Date(body.timestamp[i]! * 1000).toISOString()).date, false);
    if (period >= candlePeriod(asOf, false)) continue;
    const open = prices.open[i], high = prices.high[i], low = prices.low[i], close = prices.close[i];
    if ([open, high, low, close].some(v => typeof v !== "number" || !Number.isFinite(v) || v <= 0)) continue;
    if (low! > Math.min(open!, close!) || high! < Math.max(open!, close!) || high! < low!) throw new Error("Inconsistent Yahoo weekly OHLC.");
    const end = new Date(Date.parse(period) + 4 * 864e5);
    while ([0, 6].includes(end.getUTCDay()) || US_SESSION_HOLIDAYS.has(end.toISOString().slice(0, 10))) end.setUTCDate(end.getUTCDate() - 1);
    rows.push({ date: end.toISOString().slice(0, 10), open: open!, high: high!, low: low!, close: close!, partial: false });
  }
  rows.sort((a, b) => a.date.localeCompare(b.date));
  requireWeeklyCadence(rows);
  return rows;
}
export async function fetchWeeklyHistory(symbol: string, signal: AbortSignal) {
  symbolSchema.parse(symbol);
  requireProviderAccess("Yahoo");
  // Yahoo range=max returns monthly bars even with interval=1wk; explicit dates retain weekly bars.
  const weekly = parseWeeklyHistory(await yahooChart(symbol, `interval=1wk&period1=0&period2=${Math.floor(Date.now() / 1000)}`, 0, signal, {}), symbol);
  if (!weekly.length) throw new Error("Yahoo returned no completed weekly candles.");
  const saved = storedSchema.parse({ version: 1, symbol, source: "Yahoo", fetchedAt: new Date().toISOString(), adjustment: LONG_ADJUSTMENT, weekly });
  const directory = join(config().dataDir, "weekly-history");
  mkdirSync(directory, { recursive: true, mode: 0o700 }); chmodSync(directory, 0o700);
  const file = fileFor(symbol), temp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(saved), { mode: 0o600, flag: "wx" }); renameSync(temp, file); chmodSync(file, 0o600);
  return saved;
}
export function weeklyCandles(symbol: string, asOf = new Date().toISOString().slice(0, 10)) {
  const daily = toWeekly(historyBars(symbol).filter(b => b.date <= asOf), asOf);
  const fallback = (reason: string) => ({ candles: daily, firstWeek: daily[0]?.date ?? null, source: "Desk daily bars", note: `${reason} History from ${daily[0]?.date ?? "no available week"} only.` });
  const file = fileFor(symbol);
  if (!ownTerms("yahoo")) return fallback("Yahoo Finance is off in the source settings.");
  if (!existsSync(file)) return fallback("Yahoo weekly history is missing.");
  let saved: z.infer<typeof storedSchema>;
  try { saved = storedSchema.parse(JSON.parse(readFileSync(file, "utf8"))); if (saved.symbol !== symbol) throw new Error(); requireWeeklyCadence(saved.weekly); }
  catch { return fallback("Yahoo weekly history is invalid."); }
  const cutoff = daily[1] ? candlePeriod(daily[1].date, false) : "9999";
  const splice = spliceCandles(daily, saved.weekly.filter(c => c.date <= asOf), false, cutoff);
  if (splice.reason) return fallback(splice.reason);
  return { candles: splice.candles, firstWeek: splice.candles[0]?.date ?? null, source: "Yahoo weekly history and desk daily bars", note: "Whole Yahoo weeks before the second daily week; overlapping closes verified within 1%." };
}
const signed = (n: number) => `${n < 0 ? "−" : n > 0 ? "+" : ""}${Math.abs(n).toFixed(1)}%`;
function williamsFunds(detail: boolean, asOf: string) {
  return [["QQQ", "Nasdaq 100 fund"], ["SPY", "S&P 500 fund"]].map(([symbol, name]) => {
    try {
      const history = weeklyCandles(symbol!, asOf);
      if (!history.candles.length) return { symbol: symbol!, name: name!, unavailable: "No weekly candles available." };
      const { current, record, live } = williamsR(history.candles), { table, ...compact } = record;
      return { symbol: symbol!, name: name!, ...current, history: { firstWeek: history.firstWeek, note: history.note, source: history.source }, record: { ...compact, ...(detail ? { table } : {}) }, live };
    } catch { return { symbol: symbol!, name: name!, unavailable: "Weekly history could not be read." }; }
  });
}
export function williamsR14w(detail = false, asOf = new Date().toISOString().slice(0, 10)) {
  const funds = williamsFunds(detail, asOf);
  const values = funds.flatMap(f => !("value" in f) || f.value == null ? [] : [`${f.name} ${f.value < 0 ? "−" : ""}${Math.abs(f.value)}`]);
  const records = funds.flatMap(f => {
    if (!("record" in f)) return [];
    const e = f.record?.events, b = f.record?.allWeeks;
    return e && b && e.medianR13 !== null && b.medianR13 !== null && e.medianDrop13 !== null ? [`Since ${f.history!.firstWeek!.slice(0, 4)} the ${f.name}'s first reading at −90 or lower in 26 weeks came ${e.count} times; 13 weeks later it was up in ${e.up13} of ${e.complete13} completed outcomes, by a median of ${signed(e.medianR13)} against ${signed(b.medianR13)} for all weeks, after a median further drop of ${e.medianDrop13.toFixed(1)}%.`] : [];
  });
  const line = `14-week Williams %R: ${values.join(", ") || "unavailable"} (0 is the top of the 14-week range, −100 the bottom). ${WILLIAMS_LABEL} ${records.join(" ")}`.trim();
  // Every session reads the compact market answer: the line carries the record, detail adds the stats and events.
  if (!detail) return { label: WILLIAMS_LABEL, line, funds: funds.map(f => "unavailable" in f ? f : { symbol: f.symbol, name: f.name, asOf: f.asOf, value: f.value }) };
  return { label: WILLIAMS_LABEL, method: WILLIAMS_RULE, funds, line };
}
export function williamsScoreboard() {
  return { label: WILLIAMS_LABEL, liveFrom: WILLIAMS_LIVE_FROM, rule: WILLIAMS_RULE, funds: williamsFunds(true, new Date().toISOString().slice(0, 10)).map(f => {
    if (!("live" in f)) return { symbol: f.symbol, name: f.name, liveEvents: null, liveAllWeeks: null, line: f.unavailable };
    const e = f.live.events, baseline = f.live.allWeeks, latest = f.live.table.at(-1);
    const line = !e.count ? "No live event yet." : `${e.count} live event${e.count === 1 ? "" : "s"} (${e.count > 1 ? "latest " : ""}week of ${latest!.date}): 13 weeks later ${latest!.r13 === null ? "pending" : signed(latest!.r13)} against ${baseline.medianR13 === null ? "pending" : signed(baseline.medianR13)} for all weeks since 26 Nov 2026.`;
    return { symbol: f.symbol, name: f.name, liveEvents: { ...e, table: f.live.table }, liveAllWeeks: baseline, line };
  }) };
}

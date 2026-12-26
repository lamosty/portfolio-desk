import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { config, ownTerms } from "../config";
import { curveNow, curveRule, inversionStarts, vixCurveLine, VIX_CURVE_LABEL, VIX_CURVE_RULE, type CurveDay } from "../calc/vix-curve";
import { requireProviderAccess } from "./access";
import { settledUSSessionDate } from "./volume";
import { yahooChart } from "../level-watch";

// Yahoo's three-month VIX starts in January 2007. A full refetch each run keeps the funds' dividend adjustment
// consistent across the whole history; from 2007 each answer stays near 550 KB, under the chart reader's 1 MB cap.
const FROM_EPOCH = Date.parse("2007-01-01T00:00:00Z") / 1000;
export const VIX_CURVE_SERIES = [
  { symbol: "^VIX", file: "VIX", adjusted: false }, { symbol: "^VIX3M", file: "VIX3M", adjusted: false },
  { symbol: "SPY", file: "SPY", adjusted: true }, { symbol: "QQQ", file: "QQQ", adjusted: true },
] as const;
const rowSchema = z.object({ date: z.iso.date(), close: z.number().positive() });
const storedSchema = z.object({ version: z.literal(1), symbol: z.string(), source: z.literal("Yahoo"), fetchedAt: z.iso.datetime(),
  basis: z.enum(["index close", "dividend-adjusted close"]), rows: z.array(rowSchema).min(1) });
const directory = () => join(config().dataDir, "vix-curve");

/** Completed daily closes on the venue's own dates; adjusted closes for the funds. */
export function parseYahooDaily(payload: unknown, symbol: string, adjusted: boolean, now = new Date().toISOString()) {
  const r = (payload as any)?.chart?.result?.[0], zone = r?.meta?.exchangeTimezoneName;
  if (r?.meta?.symbol !== symbol || typeof zone !== "string" || !Array.isArray(r.timestamp)) throw new Error(`Yahoo ${symbol} daily history is invalid.`);
  const values: unknown[] = (adjusted ? r.indicators?.adjclose?.[0]?.adjclose : r.indicators?.quote?.[0]?.close) ?? [];
  const venueDay = new Intl.DateTimeFormat("sv-SE", { timeZone: zone }), through = settledUSSessionDate(now), rows: { date: string; close: number }[] = [];
  r.timestamp.forEach((t: unknown, i: number) => {
    const close = values[i];
    if (typeof t !== "number" || typeof close !== "number" || !Number.isFinite(close) || close <= 0) return;
    const date = venueDay.format(new Date(t * 1000));
    if (date <= through && date !== rows.at(-1)?.date) rows.push({ date, close });
  });
  // Yahoo can leave an index's newest daily bar empty until well into the next morning, while the chart's own
  // regular-market price already holds the closing level with its time. A settled session missing from the bars
  // takes that price when its time falls on that venue day. The funds keep their adjusted bars only.
  const at = r.meta.regularMarketTime, last = r.meta.regularMarketPrice;
  if (!adjusted && typeof at === "number" && typeof last === "number" && Number.isFinite(last) && last > 0) {
    const date = venueDay.format(new Date(at * 1000));
    if (date <= through && date > (rows.at(-1)?.date ?? "")) rows.push({ date, close: last });
  }
  if (rows.length < 250) throw new Error(`Yahoo ${symbol} returned ${rows.length} daily closes.`);
  return rows;
}

/** Network: the VIX curve watch only. Market reads use the saved files. */
export async function refreshVixCurve(signal: AbortSignal, now = new Date().toISOString(), chart = yahooChart) {
  requireProviderAccess("Yahoo");
  const saved: z.infer<typeof storedSchema>[] = [];
  for (const s of VIX_CURVE_SERIES) {
    const payload = await chart(s.symbol, `interval=1d&period1=${FROM_EPOCH}&period2=${Math.floor(Date.parse(now) / 1000)}`, 0, signal, {});
    if (payload === undefined) throw new Error(`Yahoo ${s.symbol} daily history was not read.`);
    saved.push(storedSchema.parse({ version: 1, symbol: s.symbol, source: "Yahoo", fetchedAt: now, basis: s.adjusted ? "dividend-adjusted close" : "index close", rows: parseYahooDaily(payload, s.symbol, s.adjusted, now) }));
  }
  // Written only when all four arrived, so the curve and the funds always share one fetch.
  mkdirSync(directory(), { recursive: true, mode: 0o700 });
  for (const [i, s] of VIX_CURVE_SERIES.entries()) {
    const file = join(directory(), `${s.file}.json`), temp = `${file}.${randomUUID()}.tmp`;
    writeFileSync(temp, JSON.stringify(saved[i]), { mode: 0o600, flag: "wx" }); renameSync(temp, file); chmodSync(file, 0o600);
  }
  return { through: saved[0]!.rows.at(-1)!.date };
}

export function readVixCurve() {
  if (!ownTerms("yahoo")) return;
  const read = (file: string) => {
    const path = join(directory(), `${file}.json`);
    return existsSync(path) ? storedSchema.parse(JSON.parse(readFileSync(path, "utf8"))) : undefined;
  };
  const [vix, vix3m, spy, qqq] = VIX_CURVE_SERIES.map(s => read(s.file));
  if (!vix || !vix3m || !spy || !qqq) return undefined;
  const later = new Map(vix3m.rows.map(r => [r.date, r.close]));
  // Same-date pairs only: a missing three-month value is never filled from a nearby day.
  const days: CurveDay[] = vix.rows.flatMap(r => later.has(r.date) ? [{ date: r.date, vix: r.close, vix3m: later.get(r.date)! }] : []);
  const closes = (s: typeof spy) => new Map(s.rows.map(r => [r.date, r.close]));
  return { fetchedAt: vix.fetchedAt, days, spy: closes(spy), qqq: closes(qqq) };
}

type CurveData = NonNullable<ReturnType<typeof readVixCurve>>;
function curveParts(data: CurveData) {
  const now = curveNow(data.days);
  if (!now) return undefined;
  const shared = data.days.filter(d => data.spy.has(d.date) && data.qqq.has(d.date));
  const rules = [{ name: "S&P 500 fund", rule: curveRule(shared, data.spy) }, { name: "Nasdaq 100 fund", rule: curveRule(shared, data.qqq) }];
  const starts = inversionStarts(shared, data.spy);
  return { now, rules, starts, line: vixCurveLine(now, rules, starts) };
}
const NO_PAIRS = "No same-date VIX and three-month VIX closes are saved.";

export function vixCurveFrom(data: CurveData, detail = false) {
  const parts = curveParts(data);
  if (!parts) return { label: VIX_CURVE_LABEL, unavailable: NO_PAIRS };
  const { calmBefore, flip, ...current } = parts.now;
  if (!detail) return { label: VIX_CURVE_LABEL, line: parts.line, ...current };
  return { label: VIX_CURVE_LABEL, method: VIX_CURVE_RULE, line: parts.line, ...current, calmBefore, flip, source: "Yahoo daily closes", fetchedAt: data.fetchedAt,
    rules: parts.rules.map(({ name, rule }) => ({ name, ...rule })), starts: parts.starts };
}

/** The market tool's view; the saved closes come from the VIX curve watch's last refresh. */
export function vixCurveView(detail = false, now = new Date().toISOString()) {
  try {
    if (!ownTerms("yahoo")) return { label: VIX_CURVE_LABEL, unavailable: "Yahoo Finance is off in the source settings." };
    const data = readVixCurve();
    return data ? datedVixCurve(data, detail, now) : { label: VIX_CURVE_LABEL, unavailable: "No VIX curve history saved yet; the VIX curve watch fills it after the US close." };
  } catch { return { label: VIX_CURVE_LABEL, unavailable: "The saved VIX curve history could not be read." }; }
}

/** The view with an out-of-date mark when later US sessions have closed than the saved pairs reach. */
export function datedVixCurve(data: CurveData, detail: boolean, now: string) {
  const view = vixCurveFrom(data, detail), last = data.days.at(-1)?.date, through = settledUSSessionDate(now);
  // A paused or failed watch leaves the last curve on disk; the line says so rather than pass an old shape off as today's.
  if (!("line" in view) || !last || last >= through) return view;
  return { ...view, stale: true as const, line: `Out of date: the saved closes stop at ${last}, and US sessions through ${through} have closed. ${view.line}` };
}

/** The saved VIX index closes, oldest first; empty when none are saved or the file can't be read. */
export function savedVixCloses(): { date: string; close: number }[] {
  if (!ownTerms("yahoo")) return [];
  try {
    const path = join(directory(), "VIX.json");
    return existsSync(path) ? storedSchema.parse(JSON.parse(readFileSync(path, "utf8"))).rows : [];
  } catch { return []; }
}

/** The watch's view: the latest close, the calm closes before it and the same line the market tool shows. */
export function vixCurveWatchView(): { unavailable: string } | (NonNullable<ReturnType<typeof curveNow>> & { line: string }) {
  const data = readVixCurve(), parts = data && curveParts(data);
  return parts ? { ...parts.now, line: parts.line } : { unavailable: data ? NO_PAIRS : "No VIX curve history is saved." };
}

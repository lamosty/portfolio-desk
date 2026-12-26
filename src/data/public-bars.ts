import type { Bar } from "./bars";
import { politeFetch } from "./polite-http";
import { sessionClock, settledUSSessionDate, usRegularCloseMinute } from "./volume";

/** Same public chart source as the site/level watcher. Use raw quote OHLC (split
 * adjusted, dividends unadjusted), never adjclose. The collector still verifies
 * overlap before merging; unknown currencies/venues cannot repair US histories. */
export function publicDailyRows(payload: any, symbol: string, from: string, through: string, fetchedAt: string): Bar[] {
  const r = payload?.chart?.result?.[0], m = r?.meta, q = r?.indicators?.quote?.[0];
  if (m?.symbol !== symbol || m.currency !== "USD" || m.exchangeTimezoneName !== "America/New_York"
    || !["EQUITY", "ETF"].includes(m.instrumentType) || !Array.isArray(r.timestamp) || !q) return [];
  const settled = settledUSSessionDate(fetchedAt), seen = new Set<string>();
  return r.timestamp.flatMap((t: unknown, i: number): Bar[] => {
    if (typeof t !== "number" || !Number.isFinite(t)) return [];
    const date = sessionClock(new Date(t * 1000).toISOString()).date;
    if (date < from || date > through || date > settled || usRegularCloseMinute(date) === undefined) return [];
    const [open, high, low, close] = [q.open?.[i], q.high?.[i], q.low?.[i], q.close?.[i]];
    if (![open, high, low, close].every(v => typeof v === "number" && Number.isFinite(v) && v > 0)
      || low > Math.min(open, close) || high < Math.max(open, close) || high < low) return [];
    if (seen.has(date)) throw new Error("Public daily source returned duplicate sessions.");
    seen.add(date);
    const volume = q.volume?.[i];
    return [{ date, open, high, low, close, ...(typeof volume === "number" && Number.isFinite(volume) && volume >= 0 ? { volume } : {}) }];
  }).sort((a: Bar, b: Bar) => a.date.localeCompare(b.date));
}

/** The daily endpoint can leave the latest close null after extended trading ends.
 * Its minute endpoint still supplies the regular session. Historical days require
 * every regular minute; the latest day may use the dated final regular quote and
 * day range, with the actual opening minute. Never substitute an after-hours mark. */
export function publicMinuteDailyRows(payload: any, symbol: string, from: string, through: string, fetchedAt: string): Bar[] {
  const r = payload?.chart?.result?.[0], m = r?.meta, q = r?.indicators?.quote?.[0];
  if (m?.symbol !== symbol || m.currency !== "USD" || m.exchangeTimezoneName !== "America/New_York"
    || !["EQUITY", "ETF"].includes(m.instrumentType) || !Array.isArray(r.timestamp) || !q) return [];
  const settled = settledUSSessionDate(fetchedAt), days = new Map<string, Map<number, Bar>>();
  for (let i = 0; i < r.timestamp.length; i++) {
    const t = r.timestamp[i];
    if (typeof t !== "number" || !Number.isFinite(t) || t % 60 !== 0) continue;
    const clock = sessionClock(new Date(t * 1000).toISOString()), end = usRegularCloseMinute(clock.date);
    if (clock.date < from || clock.date > through || clock.date > settled || end === undefined || clock.minute < 570 || clock.minute >= end) continue;
    const [open, high, low, close] = [q.open?.[i], q.high?.[i], q.low?.[i], q.close?.[i]];
    if (![open, high, low, close].every(v => typeof v === "number" && Number.isFinite(v) && v > 0)
      || low > Math.min(open, close) || high < Math.max(open, close)) continue;
    const day = days.get(clock.date) ?? new Map<number, Bar>();
    if (day.has(clock.minute)) throw new Error("Public minute source returned duplicate minutes.");
    day.set(clock.minute, { date: clock.date, open, high, low, close }); days.set(clock.date, day);
  }
  const quoteAt = typeof m.regularMarketTime === "number" && Number.isFinite(m.regularMarketTime)
    && m.regularMarketTime > 0 && m.regularMarketTime * 1000 <= Date.parse(fetchedAt)
    ? sessionClock(new Date(m.regularMarketTime * 1000).toISOString()) : undefined;
  return [...days].flatMap(([date, minutes]): Bar[] => {
    const end = usRegularCloseMinute(date)!, first = minutes.get(570);
    if (!first) return [];
    const observed = [...minutes.values()];
    const [high, low, close] = [m.regularMarketDayHigh, m.regularMarketDayLow, m.regularMarketPrice];
    if (quoteAt?.date === date && quoteAt.minute === end
      && [high, low, close].every(v => typeof v === "number" && Number.isFinite(v) && v > 0)
      && low <= Math.min(first.open!, close, ...observed.map(b => b.low!))
      && high >= Math.max(first.open!, close, ...observed.map(b => b.high!))) {
      const volume = m.regularMarketVolume;
      return [{ date, open: first.open, high, low, close,
        ...(typeof volume === "number" && Number.isFinite(volume) && volume >= 0 ? { volume } : {}) }];
    }
    if (minutes.size !== end - 570) return [];
    // Keep aggregate volume unknown: a closing-auction volume publication can
    // differ from the sum of the minute rows even when their prices are complete.
    return [{ date, open: first.open, high: Math.max(...observed.map(b => b.high!)),
      low: Math.min(...observed.map(b => b.low!)), close: minutes.get(end - 1)!.close }];
  }).sort((a, b) => a.date.localeCompare(b.date));
}

export async function publicDailyBars(symbol: string, from: string, through: string) {
  const name = symbol.replace(/\./g, "-");
  const fetchRows = async (interval: "1d" | "1m", start: string) => {
    const query = new URLSearchParams({ interval, period1: String(Date.parse(start + "T00:00:00Z") / 1000),
      period2: String(Date.parse(through + "T00:00:00Z") / 1000 + 86400), includePrePost: "false" });
    const response = await politeFetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(name)}?${query}`, { signal: AbortSignal.timeout(25_000) });
    if (!response.ok) throw new Error("Public daily history unavailable.");
    const fetchedAt = new Date().toISOString();
    return { rows: (interval === "1m" ? publicMinuteDailyRows : publicDailyRows)(await response.json(), name, start, through, fetchedAt),
      source: interval === "1m" ? "yahoo-chart-regular-minutes" : "yahoo-chart-daily", fetchedAt };
  };
  const recent = through === settledUSSessionDate() && Date.now() - Date.parse(from) <= 6 * 864e5;
  let minute: Awaited<ReturnType<typeof fetchRows>> | undefined;
  if (recent) {
    minute = await fetchRows("1m", from);
    const have = new Set(minute.rows.map(b => b.date));
    const expected: string[] = [];
    for (let t = Date.parse(from); t <= Date.parse(through); t += 864e5) {
      const date = new Date(t).toISOString().slice(0, 10); if (usRegularCloseMinute(date) !== undefined) expected.push(date);
    }
    if (expected.length && expected.every(d => have.has(d))) return minute;
  }
  const daily = await fetchRows("1d", from);
  if (through === settledUSSessionDate() && !daily.rows.some(b => b.date === through)) {
    minute ??= await fetchRows("1m", through);
    const tail = minute.rows.find(b => b.date === through);
    if (tail) daily.rows.push(tail);
    if (tail) daily.source = "yahoo-chart-daily-and-regular-minutes";
  }
  return daily;
}

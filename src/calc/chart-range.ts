import type { Bar } from "../data/bars";
import { US_SESSION_HOLIDAYS } from "../data/volume";

export type Candle = Bar & { partial: boolean; approximated?: boolean };
export type ChartRange = { top: number; bottom: number; start: string; end: string; break?: { date: string; direction: "up" | "down"; close: number } };
export const MAX_RANGE_RATIO = 2.5;

export function candlePeriod(date: string, monthly: boolean) {
  if (monthly) return date.slice(0, 7);
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - (d.getUTCDay() + 6) % 7);
  return d.toISOString().slice(0, 10);
}

function aggregate(bars: Bar[], monthly: boolean, asOf = bars.at(-1)?.date ?? ""): Candle[] {
  const groups = new Map<string, Bar[]>();
  for (const bar of [...bars].sort((a, b) => a.date.localeCompare(b.date))) {
    if (bar.complete === false) continue;
    const key = candlePeriod(bar.date, monthly), group = groups.get(key) ?? [];
    group.push(bar); groups.set(key, group);
  }
  return [...groups].map(([key, group]) => {
    const first = group[0]!, last = group.at(-1)!;
    // A later calendar period proves holiday-shortened periods finished. For the
    // latest one, the caller supplies its observation date, never a holiday guess.
    const end = monthly ? new Date(Date.UTC(Number(key.slice(0, 4)), Number(key.slice(5, 7)), 0)) : new Date(Date.parse(`${key}T00:00:00Z`) + 4 * 864e5);
    while ([0, 6].includes(end.getUTCDay()) || US_SESSION_HOLIDAYS.has(end.toISOString().slice(0, 10))) end.setUTCDate(end.getUTCDate() - 1);
    return { date: last.date, open: first.open, high: group.every(b => b.high !== undefined) ? Math.max(...group.map(b => b.high!)) : undefined,
      low: group.every(b => b.low !== undefined) ? Math.min(...group.map(b => b.low!)) : undefined, close: last.close,
      volume: group.every(b => b.volume !== undefined) ? group.reduce((n, b) => n + b.volume!, 0) : undefined,
      partial: candlePeriod(asOf, monthly) === key && asOf <= end.toISOString().slice(0, 10) && last.date < end.toISOString().slice(0, 10) };
  });
}

export const toWeekly = (bars: Bar[], asOf?: string) => aggregate(bars, false, asOf);
export const toMonthly = (bars: Bar[], asOf?: string) => aggregate(bars, true, asOf);

export function findRange(candles: Candle[], { minLength }: { minLength: number }): ChartRange | undefined {
  if (!Number.isInteger(minLength) || minLength < 2) throw new Error("Range length must be at least two candles.");
  const completed = candles.filter(c => !c.partial);
  const runs: ChartRange[] = [];
  let start = 0, active: ChartRange | undefined;
  for (let i = 0; i < completed.length; i++) {
    const bar = completed[i]!;
    if (active) {
      if (bar.close > active.top || bar.close < active.bottom) {
        runs.push({ ...active, break: { date: bar.date, direction: bar.close > active.top ? "up" : "down", close: bar.close } });
        active = undefined; start = i;
      } else { active.end = bar.date; continue; }
    }
    while (i - start + 1 >= minLength) {
      const closes = completed.slice(start, i + 1).map(b => b.close), top = Math.max(...closes), bottom = Math.min(...closes);
      if (bottom > 0 && top / bottom <= MAX_RANGE_RATIO) { active = { top, bottom, start: completed[start]!.date, end: bar.date }; break; }
      start++;
    }
  }
  if (active) return active;
  const last = completed.at(-1);
  if (!last) return;
  const cutoff = new Date(`${last.date}T00:00:00Z`);
  if (minLength === 12) cutoff.setUTCMonth(cutoff.getUTCMonth() - 24);
  else cutoff.setUTCDate(cutoff.getUTCDate() - 104 * 7);
  for (let i = runs.length - 1; i >= 0; i--) {
    if (runs[i]!.break!.date >= cutoff.toISOString().slice(0, 10)) return runs[i];
  }
}

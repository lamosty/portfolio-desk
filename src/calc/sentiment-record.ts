import type { Bar } from "../data/bars";
import { sentimentPercentile, type SentimentReading } from "../data/sentiment";

const MONTHS = [1, 3, 6, 12] as const;
const dayMs = 864e5;
const round = (v: number) => Math.round(v * 1000) / 1000;
function afterMonths(date: string, months: number) {
  const d = new Date(date + "T12:00:00Z"), day = d.getUTCDate();
  d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last)); return d.toISOString().slice(0, 10);
}
function nextBar(bars: Bar[], date: string, strictly = false) {
  let lo = 0, hi = bars.length;
  while (lo < hi) { const mid = (lo + hi) >>> 1; if (bars[mid]!.date < date || strictly && bars[mid]!.date === date) lo = mid + 1; else hi = mid; }
  return bars[lo];
}
type Outcome = { date: string; end: string; value: number };
function summary(rows: Outcome[]) {
  const sorted = rows.map(r => r.value).sort((a, b) => a - b), n = rows.length, m = Math.floor(n / 2);
  let lastEnd = "", nonOverlapping = 0;
  for (const r of rows) if (r.date > lastEnd) { nonOverlapping++; lastEnd = r.end; }
  return { n, nonOverlapping, overlapping: n - nonOverlapping, thin: nonOverlapping < 30,
    meanPct: n ? round(rows.reduce((s, r) => s + r.value, 0) / n) : null,
    medianPct: n ? round(n % 2 ? sorted[m]! : (sorted[m - 1]! + sorted[m]!) / 2) : null,
    positivePct: n ? round(rows.filter(r => r.value > 0).length / n * 100) : null,
    from: rows[0]?.date ?? null, through: rows.at(-1)?.date ?? null, outcomesThrough: rows.at(-1)?.end ?? null };
}
/** Descriptive records, never an edge label. Expanding prior-only percentiles avoid future thresholds. */
export function sentimentRecord(readings: SentimentReading[], input: Record<string, Bar[]>, asOf: string) {
  const rows = [...readings].filter(r => r.availableDate <= asOf && r.date <= asOf).sort((a, b) => a.date.localeCompare(b.date));
  const ranked = rows.map((r, i) => ({ ...r, percentile: i < 30 ? null : sentimentPercentile(rows.slice(0, i).map(x => x.value), r.value) }));
  return { version: 1, computedAt: new Date().toISOString(), asOf, gauge: rows[0]?.gauge ?? null,
    observationWindow: { from: rows[0]?.date ?? null, through: rows.at(-1)?.date ?? null, count: rows.length },
    method: "Expanding prior-only midrank percentiles after 30 readings; bottom <=10 and top >=90. Entry is the first stored close strictly after availability date (at most 7 calendar days later); weekend readings mapping to one entry use the latest reading. Outcomes are price returns to the first stored close on/after 1/3/6/12 calendar months (at most 7 days later), never beyond asOf. All-days baselines use every stored entry close in the same eligible reading window. No filled bars, total-return claim, significance test or measured-edge verdict.",
    limitations: ["Overlapping windows are dependent; nonOverlapping is a greedy count of disjoint entry/outcome windows, not independent market cycles. Fewer than 30 disjoint windows is thin.", "Downloaded history is the issuer's current retrospective series, not a point-in-time vintage archive; publication/revision timing before collection is not independently verified.", "Local bar coverage and price adjustment basis limit comparability. Crypto sentiment versus equity benchmarks is cross-market evidence, not a stock-retail survey.", "NASDAQCOM is the Nasdaq Composite, not the Nasdaq 100. SP500 is the available FRED S&P 500 span; each instrument retains its actual window."],
    instruments: Object.entries(input).map(([symbol, inputBars]) => {
      const bars = [...new Map(inputBars.filter(b => b.complete !== false && b.date <= asOf && b.close > 0 && Number.isFinite(b.close)).map(b => [b.date, b])).values()].sort((a, b) => a.date.localeCompare(b.date));
      const entries = new Map<string, typeof ranked[number]>();
      for (const r of ranked.filter(r => r.percentile !== null)) {
        const b = nextBar(bars, r.availableDate, true);
        if (b && Date.parse(b.date) - Date.parse(r.availableDate) <= 7 * dayMs) entries.set(b.date, r);
      }
      const eligible = ranked.filter(r => r.percentile !== null);
      const start = eligible[0]?.availableDate, end = eligible.at(-1)?.availableDate;
      const firstEntry = start ? nextBar(bars, start, true)?.date : undefined;
      const lastEntry = end ? (nextBar(bars, end, true)?.date ?? bars.at(-1)?.date) : undefined;
      return { symbol, bars: { count: bars.length, from: bars[0]?.date ?? null, through: bars.at(-1)?.date ?? null,
        sources: [...new Set(bars.map(b => b.provenance?.source ?? "unknown"))], adjustmentBases: [...new Set(bars.map(b => b.provenance?.adjustment ?? "unknown"))] },
        horizons: MONTHS.map(months => {
          const all: Outcome[] = [], top: Outcome[] = [], bottom: Outcome[] = [];
          for (const b of bars) {
            if (!firstEntry || !lastEntry || b.date < firstEntry || b.date > lastEntry) continue;
            const target = afterMonths(b.date, months), out = nextBar(bars, target);
            if (!out || Date.parse(out.date) - Date.parse(target) > 7 * dayMs) continue;
            const o = { date: b.date, end: out.date, value: (out.close / b.close - 1) * 100 }; all.push(o);
            const r = entries.get(b.date); if (r?.percentile !== null && r?.percentile !== undefined) {
              if (r.percentile >= 90) top.push(o); if (r.percentile <= 10) bottom.push(o);
            }
          }
          const baseline = summary(all), high = summary(top), low = summary(bottom);
          return { months, allDays: baseline, topTenth: high, bottomTenth: low,
            topMeanMinusAllPp: high.meanPct === null || baseline.meanPct === null ? null : round(high.meanPct - baseline.meanPct),
            bottomMeanMinusAllPp: low.meanPct === null || baseline.meanPct === null ? null : round(low.meanPct - baseline.meanPct) };
        }) };
    }) };
}
export type SentimentRecord = ReturnType<typeof sentimentRecord>;

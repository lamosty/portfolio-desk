import { z } from "zod";
import { fredSeries, type Series } from "./fred";
import type { Bar } from "./bars";
import { FRED_SENTIMENT_GAUGES, sentimentRoot, type SentimentReading } from "./sentiment";

export const SENTIMENT_FRED_START = "1900-01-01";
export const SENTIMENT_FRED_BENCHMARKS = ["NASDAQCOM", "SP500"] as const;
const seriesSchema = z.object({ id: z.string(), title: z.string(), units: z.string(), frequency: z.string(), obs: z.array(z.object({ date: z.iso.date(), value: z.number().finite() })) });
function validSeries(s: Series, id: string) {
  const expectedUnits: Record<string, string> = { VIXCLS: "Index", VXVCLS: "Index", BAMLH0A0HYM2: "Percent", NASDAQCOM: "Index Feb 5, 1971=100", SP500: "Index" };
  return s.id === id && !s.obs.some((r, i) => i > 0 && r.date <= s.obs[i - 1]!.date)
    && (!expectedUnits[id] || s.units === expectedUnits[id] && /^Daily(?:,|$)/.test(s.frequency));
}
export function fredSentimentReadings(got: ReadonlyMap<string, Series>, collectedAt: string): SentimentReading[] {
  const through = collectedAt.slice(0, 10);
  return FRED_SENTIMENT_GAUGES.flatMap(g => {
    const primary = got.get(g.series[0]!), secondary = g.series[1] ? got.get(g.series[1]) : undefined;
    if (!primary || g.series.length > 1 && !secondary) return [];
    const byDate = new Map(secondary?.obs.map(o => [o.date, o.value]));
    return primary.obs.flatMap(o => {
      const denominator = secondary ? byDate.get(o.date) : 1;
      // Never use the nearest date or fill a missing VIX3M observation.
      if (o.date > through || !Number.isFinite(o.value) || o.value < 0 || denominator === undefined || !Number.isFinite(denominator) || denominator <= 0) return [];
      const parts = [{ id: primary.id, date: o.date, value: o.value, source: `https://fred.stlouisfed.org/series/${primary.id}` },
        ...(secondary ? [{ id: secondary.id, date: o.date, value: denominator, source: `https://fred.stlouisfed.org/series/${secondary.id}` }] : [])];
      return [{ gauge: g.id, date: o.date, availableDate: o.date, value: o.value / denominator, collectedAt,
        source: parts[0]!.source, components: parts }];
    });
  });
}
/** Acquisition only. MCP reads never call this function. Errors are deliberately independent per series. */
export async function collectFredSentiment(_root = sentimentRoot(), read = fredSeries, now = new Date().toISOString()) {
  const ids = [...new Set([...FRED_SENTIMENT_GAUGES.flatMap(g => g.series), ...SENTIMENT_FRED_BENCHMARKS])];
  const got = new Map<string, Series>(), coverage: { id: string; count: number; from: string | null; through: string | null; status: string }[] = [];
  // Sequential series keep the existing shared FRED queue bounded. Each reader owns its two paced calls.
  for (const id of ids) {
    try {
      const s = seriesSchema.parse(await read(id, SENTIMENT_FRED_START));
      if (!validSeries(s, id)) throw new Error();
      got.set(id, s); coverage.push({ id, count: s.obs.length, from: s.obs[0]?.date ?? null, through: s.obs.at(-1)?.date ?? null, status: "ok" });
    } catch { coverage.push({ id, count: 0, from: null, through: null, status: "unavailable" }); }
  }
  const readings = fredSentimentReadings(got, now);
  return { at: now, status: coverage.every(s => s.status === "ok") ? "ok" : "partial", series: coverage, readings };
}
export function fredBenchmarkBars(series: Series | undefined): Bar[] {
  return (series?.obs ?? []).filter(o => o.value > 0).map(o => ({ date: o.date, close: o.value,
    provenance: { source: `https://fred.stlouisfed.org/series/${series!.id}`, adjustment: "published index level; price return, not dividends", session: "daily index close" } }));
}

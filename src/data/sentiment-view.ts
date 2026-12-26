import type { SentimentRecord } from "../calc/sentiment-record";
import type { carrierPair } from "../calc/sentiment-downside";
import type { sentimentEvents } from "./sentiment-events";
import type { sentimentPanel } from "./sentiment-read";
import type { sectors } from "../tools";

export type SentimentView = "records" | "sectors";
// One table schema, rather than repeating eleven field names for every benchmark row.
export const SENTIMENT_RECORD_COLUMNS = ["benchmark", "topMeanPct", "bottomMeanPct", "allMeanPct", "topN", "bottomN", "allN", "topDisjoint", "bottomDisjoint", "allDisjoint", "thin"];
export function compactRecord(record: SentimentRecord | "untested") {
  if (record === "untested") return record;
  const rows = [...record.instruments].sort((a, b) => (a.bars.from ?? "9999").localeCompare(b.bars.from ?? "9999") || a.symbol.localeCompare(b.symbol)).flatMap(i => {
    const h = i.horizons.find(h => h.months === 12);
    if (!h || !h.allDays.n) return [];
    const groups = [h.topTenth, h.bottomTenth, h.allDays];
    return [[i.symbol, ...groups.map(g => g.meanPct), ...groups.map(g => g.n), ...groups.map(g => g.nonOverlapping), groups.some(g => g.thin)]];
  });
  return rows.length ? rows : "untested";
}
export function compactSentimentPanel(panel: ReturnType<typeof sentimentPanel>) {
  const missing: string[] = [];
  const gauges = panel.gauges.flatMap(g => {
    if (!g.available || !("observationDate" in g)) {
      missing.push(g.id); return [];
    }
    return [{ id: g.id, value: g.value, date: g.observationDate, source: g.components && g.components.length > 1 ? g.components.map(p => p.source) : g.source, units: g.units, stale: g.stale,
      percentile: g.percentile, ...(g.id === "crypto-fear-greed" ? { attribution: g.attribution } : {}),
      record: compactRecord(g.record), ...(g.recordStale ? { recordStale: true } : {}),
      ...(g.recordCoverage?.missing.length ? { missingBenchmarks: g.recordCoverage.missing } : {}),
      ...(g.recordError ? { recordError: g.recordError } : {}) }];
  });
  return { asOf: panel.asOf, gauges, unavailable: missing, recordColumns: SENTIMENT_RECORD_COLUMNS,
    recordBasis: "12-month price returns; prior-only deciles; longest benchmark history first. Thin = any group below 30 disjoint windows. Full windows/horizons: view=records.",
    note: "Own-history midranks. Unavailable = untested; reasons: view=records. No composite/verdict. Crypto is not stock flows. NASDAQCOM is Composite." };
}
export function compactSentimentEvents(e: ReturnType<typeof sentimentEvents>) {
  return { from: e.from, through: e.through,
    fomc: e.fomc,
    rows: [...e.macro.map(r => ({ date: r.date, what: r.release, status: r.dateStatus, source: r.source })),
      ...e.earnings.map(r => ({ date: String(r.date), what: `${r.symbol} earnings`, status: String(r.dateStatus), source: String(r.source) }))]
      .sort((a, b) => a.date.localeCompare(b.date) || a.what.localeCompare(b.what)),
    missing: e.missing.map(m => m.type) };
}
export function compactCarrierPair(pair: ReturnType<typeof carrierPair>) {
  return { equalWeight: pair.equalWeight, capWeight: pair.capWeight, asOf: pair.asOf,
    windows: pair.windows.map(w => {
      if ("unavailable" in w) return { sessions: w.sessions, from: w.from, through: w.through,
        unavailable: w.missingDates ? "Missing equal-weight bars." : w.unavailable,
        ...(w.missingDates ? { missingSessions: w.missingDates.length } : {}) };
      const { sources, adjustmentBases, ...summary } = w; return summary;
    }) };
}
export function compactSentimentSectors(s: Awaited<ReturnType<typeof sectors>>) {
  const rows = s.themes.filter(r => typeof r.median20d === "number" && Number.isFinite(r.median20d))
    .sort((a, b) => b.median20d! - a.median20d! || a.theme.localeCompare(b.theme));
  const brief = (r: typeof rows[number]) => ({ theme: r.theme, median20d: r.median20d, members: r.members });
  return { asOf: s.asOf, covered: rows.length, unavailable: s.themes.length - rows.length,
    strongest: rows.slice(0, 5).map(brief), weakest: [...rows].reverse().slice(0, 5).map(brief),
    basis: "Median 20-session price return, current members restated; no flow/causal claim. Details: view=sectors." };
}

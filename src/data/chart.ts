import { chartContext } from "../calc/chart-context";
import { historyBars } from "./bars";
import { readChartStudySummary } from "./chart-study";
import { writeChartPng } from "../chart-png";
import { CHART_NOTE } from "../chart-svg";
import { chartHistory } from "./long-bars";
import { compactFloorMap, floorMap } from "../calc/floor-map";
import { readFloorRecord } from "./floor-study";

export { CHART_NOTE } from "../chart-svg";

/** Stored data only: intentionally no account, quote, provider or live VWAP imports. */
export async function readChart(args: { symbol: string; image?: "weekly" | "monthly" }) {
  const symbol = args.symbol.trim().toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9 .^/\-]{0,31}$/.test(symbol)) throw new Error("Invalid chart symbol.");
  const bars = historyBars(symbol), context = chartContext(bars), saved = readChartStudySummary(), last = bars.at(-1);
  const history = chartHistory(symbol, bars);
  const floorOptions = { dailyClose: last, weeklyCandles: history.weekly };
  const floorRecord = readFloorRecord();
  const floors = { weekly: compactFloorMap(floorMap(history.weekly, "weekly", floorOptions)), ...(history.monthly.filter(c => !c.partial).length >= 36 ? { monthly: compactFloorMap(floorMap(history.monthly, "monthly", floorOptions)) } : {}), ...(history.notes.length ? { historyNotes: history.notes } : {}), ...(floorRecord ? { floorRecord } : {}) };
  const recent = context.signals.map(s => ({ pattern: s.pattern, date: s.date, direction: s.direction,
    trigger: s.levels.trigger, triggerBasis: s.levels.triggerBasis,
    invalidation: s.levels.invalidation, invalidationBasis: s.levels.invalidationBasis,
    target: s.levels.target, ...(s.levels.target !== null ? { targetBasis: s.levels.targetBasis } : {}) }));
  let image: Awaited<ReturnType<typeof writeChartPng>> | { unavailable: string } | undefined;
  if (args.image) {
    try { image = await writeChartPng({ symbol, image: args.image }); }
    catch (e) { image = { unavailable: e instanceof Error ? e.message : "Chart image failed." }; }
  }
  const response = (signals: typeof recent) => ({ symbol, asOf: context.asOf, close: context.close, sessions: context.sessions,
    ...(image ? { image } : {}), floorMap: floors,
    source: "local completed daily bars", creditsUsed: 0,
    priceBasis: last ? { currency: last.provenance?.currency ?? null, adjustment: last.provenance?.adjustment ?? "unknown", session: last.provenance?.session ?? "unknown", source: last.provenance?.source ?? "unknown" } : null,
    signalWindow: { sessions: 20, from: bars.at(-20)?.date ?? bars[0]?.date ?? null, levelsAsOf: "signal confirmation close; may since have been crossed", total: recent.length, shown: signals.length, omitted: recent.length - signals.length, selection: "oldest entries omitted only to fit 12000 MCP JSON characters" },
    signals,
    levelSemantics: "Targets are geometric or prior-extreme references, not price forecasts. Invalidations are confirmation-date references, not backtested stops.",
    ...(saved.summary ? { baseRates: Object.fromEntries([...new Set(signals.map(s => s.pattern))].map(pattern => [pattern, saved.summary.patterns[pattern]])) } : {}),
    current: context.current,
    ...(saved.summary ? { study: { date: saved.summary.studyDate, sessions: saved.summary.horizonSessions, descriptive: true, edgeInferenceEnabled: false, directionAdjusted: true, survivorshipBias: true, scope: "pooled desk-study universe; baseRates keyed by signal pattern", returnBasis: "Directional price moves; dividends, costs and borrow excluded; not realized trade returns.", hitRateBasis: "Historical strictly positive direction-adjusted close-to-close return at the stated session horizon; not target/stop success or current-signal odds.", caveat: "Random dates ignore clustering; level comparisons confound depth and touch selection. No edge or reflexivity inference.", levelReactions: saved.summary.levelReactions } } : { studyNote: saved.note }),
    ...(!last ? { unavailable: "No complete local daily bars for this symbol." } : {}), note: CHART_NOTE });
  // Deduplicate pooled statistics, then retain the newest confirmations if a busy
  // window still exceeds the budget. Count escaped JSON text plus 100 characters
  // for the server's MCP content wrapper, rather than budgeting only signal rows.
  let output = response(recent), omitted = 0;
  while (output.signals.length && JSON.stringify(JSON.stringify(output)).length + 100 > 12000) output = response(recent.slice(++omitted));
  return output;
}

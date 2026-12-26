import { expectedHistorySessions } from "../data/volume";
import { quantile } from "./report-moves";
import type { FlowControl, FlowSweep } from "./flow";
import type { Bar } from "../data/bars";

const WINDOWS = [1, 5, 20, 60] as const;
const THIN_N = 30; // Predeclared name-date count, not contract count or a proven-edge threshold.
type Context = Pick<FlowControl, "resultsInsideExpiry" | "sessionsToExpiry">;
type Observation = { symbol: string; date: string; side: "call" | "put"; contexts: Context[] };
const key = (s: { symbol: string; date: string; side: string }) => `${s.symbol}:${s.date}:${s.side}`;

/** Raw flags remain intact. Stock outcomes are one name/date/side per cohort,
 * including when ten strikes flag. A flag excludes that name's whole direction
 * from controls on that date, across every results and DTE stratum and run. */
export function flowObservations(sweeps: FlowSweep[]) {
  const flagged = new Map<string, Observation>(), controls = new Map<string, Observation>();
  const add = (map: Map<string, Observation>, s: { symbol: string; date: string; side: "call" | "put" }, context: Context) => {
    const id = key(s), observation = map.get(id) ?? { ...s, contexts: [] };
    observation.contexts.push(context); map.set(id, observation);
  };
  for (const s of sweeps) for (const f of s.flags) add(flagged, { symbol: s.symbol, date: s.date, side: f.side }, f);
  for (const s of sweeps) for (const c of s.controlContracts) if (!flagged.has(key({ ...s, side: c.side }))) add(controls, { symbol: s.symbol, date: s.date, side: c.side }, c);
  return { flagged: [...flagged.values()], controls: [...controls.values()] };
}

const rounded = (n: number | null) => n === null ? null : Math.round(n * 1e6) / 1e6;
function stats(rows: { symbol: string; date: string; stock: number; spy: number }[]) {
  const values = (field: "stock" | "spy") => {
    const xs = rows.map(r => r[field]);
    return { hitRatePct: xs.length ? rounded(100 * xs.filter(x => x > 0).length / xs.length) : null,
      meanPct: xs.length ? rounded(xs.reduce((a, b) => a + b, 0) / xs.length) : null, medianPct: rounded(quantile(xs, .5)) };
  };
  const symbolDates = new Set(rows.map(r => `${r.symbol}:${r.date}`)).size;
  return { n: rows.length, distinctNames: new Set(rows.map(r => r.symbol)).size, distinctSymbolDates: symbolDates, thin: symbolDates < THIN_N,
    ...values("stock"), spyDirectional: values("spy") };
}

/** Stored closes only. A calendar independent of stock/SPY availability prevents
 * a missing session from silently shifting a 5-session result to session 6.
 * Every stock and SPY close in a counted window must be present and complete. */
export function flowRecord(sweeps: FlowSweep[], getBars: (symbol: string) => Bar[], asOf: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf) || !Number.isFinite(Date.parse(asOf)) || new Date(asOf).toISOString().slice(0, 10) !== asOf) throw new Error("asOf must be YYYY-MM-DD.");
  const eligible = sweeps.filter(s => s.date <= asOf && s.ruleVersion === 1), observations = flowObservations(eligible);
  const spyBars = getBars("SPY"), earliest = eligible.map(s => s.date).sort()[0] ?? asOf;
  const sessions = expectedHistorySessions(spyBars.map(b => b.date), asOf, earliest), prices = new Map<string, Map<string, Bar>>();
  const bars = (symbol: string) => {
    if (!prices.has(symbol)) prices.set(symbol, new Map((symbol === "SPY" ? spyBars : getBars(symbol)).filter(b => b.date <= asOf).map(b => [b.date, b])));
    return prices.get(symbol)!;
  };
  const calculateWindow = (o: Observation, n: number) => {
    const i = sessions.indexOf(o.date), dates = i < 0 ? [] : sessions.slice(i, i + n + 1);
    if (dates.length !== n + 1 || dates.some(d => d < "2026-01-01" || d > "2028-12-31")) return undefined;
    const full = (symbol: string) => {
      const rows = dates.map(d => bars(symbol).get(d));
      if (rows.some(b => !b || b.complete === false || !Number.isFinite(b.close) || b.close <= 0)) return undefined;
      const basis = new Set(rows.map(b => b?.provenance?.adjustment).filter(Boolean)), currency = new Set(rows.map(b => b?.provenance?.currency).filter(Boolean));
      if (basis.size > 1 || currency.size > 1) return undefined;
      return (rows.at(-1)!.close / rows[0]!.close - 1) * 100 * (o.side === "call" ? 1 : -1);
    };
    const stock = full(o.symbol), spy = full("SPY");
    return stock === undefined || spy === undefined ? undefined : { symbol: o.symbol, date: o.date, stock, spy };
  };
  const outcomes = new Map<string, ReturnType<typeof calculateWindow>>();
  const window = (o: Observation, n: number) => {
    const id = `${key(o)}:${n}`;
    if (!outcomes.has(id)) outcomes.set(id, calculateWindow(o, n));
    return outcomes.get(id);
  };
  const cohorts = [];
  for (const side of ["call", "put"] as const) for (const results of ["all", "inside", "outside", "unknown"] as const) for (const expiry of ["all", "same_day", "later"] as const) {
    const matches = (o: Observation) => o.side === side && o.contexts.some(c =>
      (results === "all" || results === "inside" && c.resultsInsideExpiry === true || results === "outside" && c.resultsInsideExpiry === false || results === "unknown" && c.resultsInsideExpiry === null)
      && (expiry === "all" || expiry === "same_day" && c.sessionsToExpiry === 0 || expiry === "later" && c.sessionsToExpiry > 0));
    const flag = observations.flagged.filter(matches), control = observations.controls.filter(matches);
    cohorts.push({ side, resultsInsideExpiry: results, expiry, flaggedObservations: flag.length, controlObservations: control.length,
      windows: WINDOWS.map(sessions => {
        const f = flag.flatMap(o => { const w = window(o, sessions); return w ? [w] : []; });
        const c = control.flatMap(o => { const w = window(o, sessions); return w ? [w] : []; });
        return { sessions, flagged: stats(f), control: stats(c), excludedFlagged: flag.length - f.length, excludedControl: control.length - c.length };
      }) });
  }
  return { ruleVersion: 1, asOf, sweeps: eligible.length, contractFlags: eligible.reduce((n, s) => n + s.flags.length, 0),
    partialSweeps: eligible.filter(s => s.incomplete > 0).length, cohorts,
    method: "Private grading only; no alerts or owner-facing tool. Price returns from flag-day close to 1/5/20/60 sessions, signed up for calls and down for puts. SPY is signed identically over each matched full window. Hits are strictly positive; ties do not hit. Raw contracts never multiply stock observations. Overall cohorts dedupe symbol/date/side; each results/DTE split dedupes separately and splits must not be summed as independent observations. Controls exclude every flagged name/date in the matching direction across all runs and strata. Unknown results timing/coverage is separate. Live results labels are captured scheduled calendar evidence, not retrospective proof of actual release times. Only complete stock+SPY windows with consistent stored adjustment/currency bases count. Thin means fewer than 30 distinct symbol-date observations, not a significance test. Partial-chain coverage is reported; no trade aggressor is inferred." };
}

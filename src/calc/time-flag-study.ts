import type { Bar } from "../data/bars";
import { statistics } from "./event-study";
import type { ExitEntry } from "./exit-rule-study";

export const CASH_FUNDS = ["SGOV", "BIL"] as const;
const CASH_SOURCES = [...CASH_FUNDS, "flat4Pct"] as const;
type CashSource = typeof CASH_SOURCES[number];
type DailyBars = ReadonlyMap<string, Bar>;
type ForwardCase = { date: string; excessPp: number };
type FlaggedCase = ForwardCase & { advantagePp: number; inBand: boolean; priorStop: boolean; cashSource: CashSource };
type TimeFlagCase = ForwardCase | FlaggedCase;
const DROP_REASONS = ["overlap", "beyondLastBar", "missingSession", "missingPrice", "missingBenchmark"] as const;
const COST = 0.001;
const RESAMPLES = 2_000;
const price = (value: number | undefined): value is number => value !== undefined && Number.isFinite(value) && value > 0;
const flagged = (entry: TimeFlagCase): entry is FlaggedCase => "advantagePp" in entry;

function cashReturn(start: string, end: string, cash: Partial<Record<typeof CASH_FUNDS[number], DailyBars>>) {
  for (const source of CASH_FUNDS) {
    const entry = cash[source]?.get(start)?.open, exit = cash[source]?.get(end)?.close;
    if (price(entry) && price(exit)) return { source, growth: exit / entry };
  }
  const days = (Date.parse(end) - Date.parse(start)) / 864e5;
  return { source: "flat4Pct" as const, growth: 1.04 ** (days / 365) };
}

export function scoreTimeFlagSample(bars: readonly (Bar | undefined)[], entries: readonly ExitEntry[],
  benchmark: DailyBars, cash: Partial<Record<typeof CASH_FUNDS[number], DailyBars>> = {}) {
  const cases: TimeFlagCase[] = [];
  const dropped = Object.fromEntries(DROP_REASONS.map(reason => [reason, 0])) as Record<typeof DROP_REASONS[number], number>;
  let occupiedThrough = -1;
  for (const entry of entries) {
    if (entry.index <= occupiedThrough) { dropped.overlap++; continue; }
    const endIndex = entry.index + 59;
    if (endIndex >= bars.length) { dropped.beyondLastBar++; continue; }
    const window = bars.slice(entry.index, endIndex + 1);
    if (!window.every((bar): bar is Bar => bar !== undefined && price(bar.close))) { dropped.missingSession++; continue; }
    const [reference, sell, end] = [window[19]!, window[20]!, window[59]!];
    const entryPrice = entry.price;
    if (!price(entryPrice) || !price(sell.open)) { dropped.missingPrice++; continue; }
    const benchmarkStart = benchmark.get(reference.date)?.close, benchmarkEnd = benchmark.get(end.date)?.close;
    if (!price(benchmarkStart) || !price(benchmarkEnd)) { dropped.missingBenchmark++; continue; }
    const observation = { date: window[0]!.date, excessPp: 100 * (end.close / reference.close - benchmarkEnd / benchmarkStart) };
    if (reference.close * 100 < entryPrice * 103) {
      const { source, growth } = cashReturn(sell.date, end.date, cash);
      cases.push({ ...observation, cashSource: source, inBand: reference.close * 100 >= entryPrice * 97,
        priorStop: window.slice(0, 19).some(bar => bar.close * 100 <= entryPrice * 93),
        advantagePp: 100 * (sell.open * growth - end.close) * (1 - COST) / (entryPrice * (1 + COST)) });
    } else cases.push(observation);
    occupiedThrough = endIndex;
  }
  return { cases, dropped };
}

type Sample = ReturnType<typeof scoreTimeFlagSample>;

function clusterInterval(entries: FlaggedCase[]) {
  const byMonth = new Map<string, number[]>();
  for (const { date, advantagePp } of entries) {
    const month = date.slice(0, 7), values = byMonth.get(month) ?? [];
    values.push(advantagePp);
    byMonth.set(month, values);
  }
  const months = [...byMonth.values()];
  if (months.length < 2) return { months: months.length, mean95Pp: null, median95Pp: null };

  let state = 0x741a0e2d;
  const means: number[] = [], medians: number[] = [];
  for (let draw = 0; draw < RESAMPLES; draw++) {
    const sample: number[] = [];
    for (let month = 0; month < months.length; month++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      for (const value of months[Math.floor(state / 2 ** 32 * months.length)]!) sample.push(value);
    }
    const summary = statistics(sample);
    means.push(summary.meanPct!);
    medians.push(summary.medianPct!);
  }
  const middle95 = (values: number[]): [number, number] => {
    values.sort((a, b) => a - b);
    return [values[49]!, values[1949]!];
  };
  return { months: months.length, mean95Pp: middle95(means), median95Pp: middle95(medians) };
}

function actionSummary(entries: FlaggedCase[]) {
  const { count, meanPct, medianPct } = statistics(entries.map(entry => entry.advantagePp));
  const confidence = clusterInterval(entries);
  const cashSources = Object.fromEntries(CASH_SOURCES.map(source => [source, entries.filter(entry => entry.cashSource === source).length]));
  return { count, meanSellAdvantagePp: meanPct, medianSellAdvantagePp: medianPct, ...confidence, cashSources };
}

function forwardSummary(cases: TimeFlagCase[]) {
  const { count, meanPct, medianPct } = statistics(cases.map(entry => entry.excessPp));
  return { count, meanExcessPp: meanPct, medianExcessPp: medianPct };
}

export function summarizeTimeFlagSamples(samples: readonly Sample[]) {
  const cases = samples.flatMap(sample => sample.cases).sort((a, b) => a.date.localeCompare(b.date));
  const from = cases[0]?.date ?? null, through = cases.at(-1)?.date ?? null;
  const allFlagged = cases.filter(flagged), inBand = allFlagged.filter(entry => entry.inBand), noPriorStop = allFlagged.filter(entry => !entry.priorStop);
  const midpoint = allFlagged[Math.floor((allFlagged.length - 1) / 2)]?.date ?? null;
  const full = actionSummary(allFlagged);
  const earlier = actionSummary(allFlagged.filter(entry => midpoint && entry.date <= midpoint));
  const recent = actionSummary(allFlagged.filter(entry => midpoint && entry.date > midpoint));
  const thin = full.count < 200;
  const positive = (result: typeof full) => (result.mean95Pp?.[0] ?? 0) > 0 && (result.median95Pp?.[0] ?? 0) > 0;
  const dropped = Object.fromEntries(DROP_REASONS.map(reason => [reason, samples.reduce((count, sample) => count + sample.dropped[reason], 0)]));
  return { count: cases.length, from, through, midpoint, dropped, thin, passes: !thin && positive(full) && positive(recent),
    action: { full, earlier, recent, inBand: actionSummary(inBand), noPriorStop: actionSummary(noPriorStop) },
    forward: { flagged: forwardSummary(allFlagged), unflagged: forwardSummary(cases.filter(entry => !flagged(entry))),
      inBand: forwardSummary(inBand), noPriorStop: forwardSummary(noPriorStop) } };
}

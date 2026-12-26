import type { Bar } from "../data/bars";

export const EXIT_HORIZONS = [60, 120, "over366Days"] as const;
const CLOSE_LINES = { line7: 7, line10: 10, line15: 15, line20: 20, line25: 25, breakEven7: 7, breakEven10: 10 } as const;
export const EXIT_RULES = ["hold", ...Object.keys(CLOSE_LINES) as (keyof typeof CLOSE_LINES)[], "timeStop"] as const;
const MAX_HORIZON = EXIT_HORIZONS[1];
type Horizon = typeof EXIT_HORIZONS[number];
type Rule = typeof EXIT_RULES[number];
type Phase = "open" | "close";
type MaybeBar = Bar | undefined;
export type ExitEntry = { index: number; price?: number; benchmarkPhase: Phase };
type CashSource = "SGOV" | "BIL" | "flat4Pct" | "none";
type Fund = "sp500" | "nasdaq100";
type PriceHistory = ReadonlyMap<string, Bar>;
export type ExitMarket = Record<Fund, PriceHistory> & Partial<Record<"SGOV" | "BIL", PriceHistory>>;
export type ExitOutcome = { returnPct: number; stockGainPct: number; taxableSaleYear: number | null; cashSource: CashSource };
type Comparison = { outcomes: Record<Rule, ExitOutcome>; benchmarks: Record<Fund, number> };
export type ExitStudyCase = { symbol: string; date: string; outcomes: Partial<Record<Horizon, Comparison>> };
const DROP_REASONS = ["overlap", "beyondLastBar", "missingSession", "missingEntryPrice", "missingExitOpen", "missingBenchmarkPrice"] as const;
type DropReason = typeof DROP_REASONS[number];
export type ExitSample = { cases: ExitStudyCase[]; dropped: Record<DropReason, number>; yearDropped: Record<DropReason, number> };
const price = (value: number | undefined): value is number => value !== undefined && Number.isFinite(value) && value > 0;
const DAY_MS = 86_400_000;
const COST_PER_SIDE = 0.001;
const TAX_RATES = [0.33, 0.40] as const;
const FUNDS = ["sp500", "nasdaq100"] as const;
const CASH_FUNDS = ["SGOV", "BIL"] as const;
const ALTERNATIVES = EXIT_RULES.filter(rule => rule !== "hold");
const VARIANTS = ALTERNATIVES.length * EXIT_HORIZONS.length;
const ADJUSTED_ALPHA = 0.05 / VARIANTS;
const BOOTSTRAP_DRAWS = 20_000;

export function alignExitBars(bars: Bar[], sessions: readonly string[]): MaybeBar[] {
  const first = bars[0]?.date, last = bars.at(-1)?.date;
  if (!first || !last) return [];
  const byDate = new Map(bars.map(bar => [bar.date, bar]));
  const firstSession = sessions[0], lastSession = sessions.at(-1);
  // Older bars can warm up a breakout even when their benchmark prices are unavailable.
  return [
    ...bars.filter(bar => firstSession !== undefined && bar.date < firstSession),
    ...sessions.filter(day => first <= day && day <= last).map(day => byDate.get(day)),
    ...bars.filter(bar => lastSession !== undefined && bar.date > lastSession),
  ];
}

export function breakoutEntries(bars: readonly MaybeBar[]): ExitEntry[] {
  const entries: ExitEntry[] = [], maxima: number[] = [];
  let runStart = 0;
  for (const [index, bar] of bars.entries()) {
    if (!bar) {
      maxima.length = 0;
      runStart = index + 1;
      continue;
    }
    if (maxima.length && maxima[0]! < index - 251) maxima.shift();
    if (index - runStart >= 251 && bar.close >= bars[maxima[0]!]!.close) {
      entries.push({ index: index + 1, price: bars[index + 1]?.open, benchmarkPhase: "open" });
    }
    while (maxima.length && bars[maxima.at(-1)!]!.close <= bar.close) maxima.pop();
    maxima.push(index);
  }
  return entries;
}

type HoldingEventBase = { key: string; symbol: string; date: string; time?: string };
type HoldingFill = HoldingEventBase & { kind: "fill"; side: "BUY" | "SELL"; currency: string; quantity: number; price: number;
  order?: string; openClose?: string; brokerClose?: number };
export type HoldingEvent = HoldingFill | (HoldingEventBase & { kind: "transfer"; quantity: number })
  | (HoldingEventBase & { kind: "split"; quantity: number });

export function openingBuys(events: readonly HoldingEvent[]) {
  const openings: { fill: HoldingFill; quantity: number; value: number }[] = [];
  const positions = new Map<string, { quantity: number; opening?: typeof openings[number] }>();
  const ordered = [...events].sort((a, b) => a.date.localeCompare(b.date) || (a.time ?? "").localeCompare(b.time ?? ""));
  for (const event of ordered) {
    const position = positions.get(event.key) ?? { quantity: 0 };
    positions.set(event.key, position);
    if (event.kind === "split") { position.quantity *= event.quantity; continue; }
    if (event.kind === "transfer") {
      position.quantity = Math.max(0, position.quantity + event.quantity);
    } else if (event.side === "BUY") {
      const opening = position.opening;
      if (position.quantity === 0 && event.openClose !== "C") {
        position.opening = { fill: event, quantity: event.quantity, value: event.price * event.quantity };
        openings.push(position.opening);
      } else if (event.order && opening?.fill.order === event.order && opening.fill.date === event.date) {
        opening.quantity += event.quantity;
        opening.value += event.price * event.quantity;
      }
      if (position.quantity !== 0 || event.openClose !== "C") position.quantity += event.quantity;
    } else {
      position.quantity -= event.quantity;
      if (event.openClose === "C") position.quantity = Math.max(0, position.quantity);
    }
    // Fractional executions can leave floating-point dust after the last sale.
    if (Math.abs(position.quantity) < 1e-8) position.quantity = 0;
    if (position.quantity <= 0) position.opening = undefined;
  }
  return openings.map(({ fill, quantity, value }) => ({ ...fill, price: value / quantity }));
}

function exitIndex(bars: readonly Bar[], entryPrice: number, end: number, rule: Rule) {
  if (rule === "timeStop" && bars[19]!.close < entryPrice) return 20;
  if (rule === "hold" || rule === "timeStop") return end;
  let line = entryPrice * (100 - CLOSE_LINES[rule]);
  const movesToEntry = rule === "breakEven7" || rule === "breakEven10";
  for (let index = 0; index < end; index++) {
    const close = bars[index]!.close * 100;
    if (close <= line) return index + 1;
    if (movesToEntry && close >= entryPrice * 120) line = entryPrice * 100;
  }
  return end;
}

function cashCarry(sale: string, end: string, market: ExitMarket): { ratio: number; source: CashSource } {
  if (sale === end) return { ratio: 1, source: "none" };
  for (const fund of CASH_FUNDS) {
    const start = market[fund]?.get(sale)?.open, finish = market[fund]?.get(end)?.open;
    if (price(start) && price(finish)) return { ratio: finish / start, source: fund };
  }
  const days = (Date.parse(end) - Date.parse(sale)) / DAY_MS;
  return { ratio: 1.04 ** (days / 365), source: "flat4Pct" };
}

function gradeComparison(bars: readonly Bar[], end: number, entryPrice: number, market: ExitMarket): Comparison | DropReason {
  const entryDate = bars[0]!.date, endDate = bars[end]!.date;
  const benchmarks = {} as Comparison["benchmarks"];
  for (const fund of FUNDS) {
    const start = market[fund].get(entryDate)?.open, finish = market[fund].get(endDate)?.open;
    if (!price(start) || !price(finish)) return "missingBenchmarkPrice";
    benchmarks[fund] = (finish / start - 1) * 100;
  }
  const outcomes = {} as Comparison["outcomes"];
  const anniversary = `${Number(entryDate.slice(0, 4)) + 1}${entryDate.slice(4)}`;
  for (const rule of EXIT_RULES) {
    const sale = bars[exitIndex(bars, entryPrice, end, rule)]!;
    if (!price(sale.open)) return "missingExitOpen";
    const saleRatio = sale.open * (1 - COST_PER_SIDE) / (entryPrice * (1 + COST_PER_SIDE));
    const { ratio, source } = cashCarry(sale.date, endDate, market);
    outcomes[rule] = { returnPct: (saleRatio * ratio - 1) * 100, stockGainPct: (saleRatio - 1) * 100,
      taxableSaleYear: sale.date <= anniversary ? Number(sale.date.slice(0, 4)) : null, cashSource: source };
  }
  return { outcomes, benchmarks };
}

function blankDrops() {
  return Object.fromEntries(DROP_REASONS.map(reason => [reason, 0])) as ExitSample["dropped"];
}

export function scoreExitSample(symbol: string, bars: readonly MaybeBar[], entries: readonly ExitEntry[], market: ExitMarket): ExitSample {
  const cases: ExitStudyCase[] = [], dropped = blankDrops(), yearDropped = blankDrops();
  let occupiedUntil = 0, yearOccupiedUntil = 0;
  for (const entry of entries) {
    if (entry.index < occupiedUntil) { dropped.overlap++; continue; }
    const end = entry.index + MAX_HORIZON;
    if (end >= bars.length) { dropped.beyondLastBar++; continue; }
    const window = bars.slice(entry.index, end + 1);
    if (!window.every((bar): bar is Bar => bar !== undefined)) { dropped.missingSession++; continue; }
    const entryPrice = window[0]!.open;
    if (entry.benchmarkPhase !== "open" || !price(entryPrice)) { dropped.missingEntryPrice++; continue; }
    const sixty = gradeComparison(window, 60, entryPrice, market);
    const hundredTwenty = gradeComparison(window, 120, entryPrice, market);
    if (typeof sixty === "string") { dropped[sixty]++; continue; }
    if (typeof hundredTwenty === "string") { dropped[hundredTwenty]++; continue; }
    const date = window[0]!.date;
    const studyCase: ExitStudyCase = { symbol, date, outcomes: { 60: sixty, 120: hundredTwenty } };
    cases.push(studyCase);
    occupiedUntil = end;

    if (entry.index < yearOccupiedUntil) { yearDropped.overlap++; continue; }
    const cutoff = new Date(Date.parse(date) + 366 * DAY_MS).toISOString().slice(0, 10);
    let longEnd = end;
    while (longEnd < bars.length && (!bars[longEnd] || bars[longEnd]!.date <= cutoff)) longEnd++;
    if (longEnd >= bars.length) { yearDropped.beyondLastBar++; continue; }
    const longWindow = bars.slice(entry.index, longEnd + 1);
    if (!longWindow.every((bar): bar is Bar => bar !== undefined)) { yearDropped.missingSession++; continue; }
    const longComparison = gradeComparison(longWindow, longEnd - entry.index, entryPrice, market);
    if (typeof longComparison === "string") { yearDropped[longComparison]++; continue; }
    studyCase.outcomes.over366Days = longComparison;
    yearOccupiedUntil = longEnd;
  }
  return { cases, dropped, yearDropped };
}

const mean = (values: readonly number[]) => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;

function quantile(sorted: readonly number[], fraction: number) {
  const position = (sorted.length - 1) * fraction, floor = Math.floor(position);
  const start = sorted[floor]!, end = sorted[Math.ceil(position)]!;
  return start + (end - start) * (position - floor);
}

function distribution(values: number[]) {
  values.sort((a, b) => a - b);
  return { meanPct: mean(values), medianPct: values.length ? quantile(values, 0.5) : null,
    worstTenthPct: mean(values.slice(0, Math.ceil(values.length / 10))), worstPct: values[0] ?? null };
}

function addSale(netByYear: Map<number, number>, outcome: ExitOutcome) {
  if (outcome.taxableSaleYear === null) return;
  const year = outcome.taxableSaleYear;
  netByYear.set(year, (netByYear.get(year) ?? 0) + outcome.stockGainPct);
}

function taxableTotal(netByYear: Iterable<number>) {
  let taxable = 0;
  for (const net of netByYear) taxable += Math.max(0, net);
  return taxable;
}

const taxForCase = (outcome: ExitOutcome, rate: number) =>
  outcome.taxableSaleYear === null ? 0 : Math.max(0, outcome.stockGainPct) * rate;

function taxedDistribution(outcomes: ExitOutcome[], returns: number[], rate: number) {
  const netByYear = new Map<number, number>();
  for (const outcome of outcomes) addSale(netByYear, outcome);
  const average = mean(returns);
  const { meanPct: _unused, ...tails } = distribution(returns.map((value, index) => value - taxForCase(outcomes[index]!, rate)));
  return { meanPct: average === null ? null : average - rate * taxableTotal(netByYear.values()) / outcomes.length, approximate: tails };
}

function summarizeReturns(outcomes: ExitOutcome[], returns: number[]) {
  const afterTax = TAX_RATES.map(rate => taxedDistribution(outcomes, returns, rate));
  return { beforeTax: distribution(returns), afterTax33: afterTax[0]!, afterTax40: afterTax[1]! };
}

function describeRule(comparisons: Comparison[], rule: Rule) {
  const outcomes = comparisons.map(comparison => comparison.outcomes[rule]);
  const cashSources: Record<CashSource, number> = { SGOV: 0, BIL: 0, flat4Pct: 0, none: 0 };
  for (const outcome of outcomes) cashSources[outcome.cashSource]++;
  return { rule, cashSources, returns: summarizeReturns(outcomes, outcomes.map(outcome => outcome.returnPct)),
    excess: {
      sp500: summarizeReturns(outcomes, comparisons.map(({ benchmarks, outcomes }) => outcomes[rule].returnPct - benchmarks.sp500)),
      nasdaq100: summarizeReturns(outcomes, comparisons.map(({ benchmarks, outcomes }) => outcomes[rule].returnPct - benchmarks.nasdaq100)),
    } };
}

type CaseWithComparison = { symbol: string; date: string; comparison: Comparison };

function pairedSums(cases: CaseWithComparison[], rule: Rule) {
  let raw = 0;
  const ruleNet = new Map<number, number>(), holdNet = new Map<number, number>();
  for (const { comparison: { outcomes } } of cases) {
    raw += outcomes[rule].returnPct - outcomes.hold.returnPct;
    addSale(ruleNet, outcomes[rule]);
    addSale(holdNet, outcomes.hold);
  }
  return { count: cases.length, raw, ruleNet, holdNet };
}

function pairedPoint(cases: CaseWithComparison[], rule: Rule) {
  const { count, raw, ruleNet, holdNet } = pairedSums(cases, rule);
  return count ? (raw - TAX_RATES[0] * (taxableTotal(ruleNet.values()) - taxableTotal(holdNet.values()))) / count : null;
}

type Interval = { low: number; high: number };
function clusterBootstrap(cases: CaseWithComparison[], rule: Rule, by: "month" | "symbol") {
  const groups = new Map<string, CaseWithComparison[]>();
  for (const entry of cases) {
    const key = by === "month" ? entry.date.slice(0, 7) : entry.symbol;
    const group = groups.get(key) ?? [];
    group.push(entry);
    groups.set(key, group);
  }
  if (groups.size < 2) return { count: groups.size, nominal: null, adjusted: null };
  const clusters = [...groups.values()].map(group => pairedSums(group, rule));
  const years = [...new Set(clusters.flatMap(({ ruleNet, holdNet }) => [...ruleNet.keys(), ...holdNet.keys()]))];
  const stride = 2 + years.length * 2;
  const data = new Float64Array(clusters.length * stride);
  clusters.forEach(({ count, raw, ruleNet, holdNet }, index) => {
    const offset = index * stride;
    data[offset] = count;
    data[offset + 1] = raw;
    years.forEach((year, index) => {
      data[offset + 2 + index * 2] = ruleNet.get(year) ?? 0;
      data[offset + 3 + index * 2] = holdNet.get(year) ?? 0;
    });
  });
  const values: number[] = [], sums = new Float64Array(stride);
  let seed = by === "month" ? 20261124 : 20261125;
  for (let draw = 0; draw < BOOTSTRAP_DRAWS; draw++) {
    sums.fill(0);
    for (let selection = 0; selection < clusters.length; selection++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const offset = Math.floor(seed * clusters.length / 0x100000000) * stride;
      for (let item = 0; item < stride; item++) sums[item] = sums[item]! + data[offset + item]!;
    }
    let netDifference = 0;
    for (let item = 2; item < stride; item += 2) {
      netDifference += Math.max(0, sums[item]!) - Math.max(0, sums[item + 1]!);
    }
    values.push((sums[1]! - TAX_RATES[0] * netDifference) / sums[0]!);
  }
  values.sort((a, b) => a - b);
  const interval = (alpha: number): Interval => ({ low: quantile(values, alpha / 2), high: quantile(values, 1 - alpha / 2) });
  return { count: clusters.length, nominal: interval(0.05), adjusted: interval(ADJUSTED_ALPHA) };
}

function widest(month: Interval | null, symbol: Interval | null) {
  if (!month || !symbol) return null;
  return month.high - month.low >= symbol.high - symbol.low ? { by: "month" as const, ...month } : { by: "symbol" as const, ...symbol };
}

function inferredAdvantage(training: CaseWithComparison[], heldOut: CaseWithComparison[], rule: Rule) {
  const month = clusterBootstrap(training, rule, "month"), symbol = clusterBootstrap(training, rule, "symbol");
  const heldOutPp = pairedPoint(heldOut, rule);
  return { trainingPp: pairedPoint(training, rule), heldOutPp, month, symbol,
    nominal: widest(month.nominal, symbol.nominal), adjusted: widest(month.adjusted, symbol.adjusted),
    passes: month.adjusted !== null && month.adjusted.low > 0 && symbol.adjusted !== null && symbol.adjusted.low > 0
      && heldOutPp !== null && heldOutPp > 0 };
}

const difference = (value: number | null, control: number | null) => value === null || control === null ? null : value - control;

function summarizeHorizon(cases: ExitStudyCase[], horizon: Horizon, infer: boolean) {
  const eligible = cases.flatMap(entry => {
    const comparison = entry.outcomes[horizon];
    return comparison ? [{ symbol: entry.symbol, date: entry.date, comparison }] : [];
  });
  const count = eligible.length, comparisons = eligible.map(entry => entry.comparison);
  const cutoff = infer ? eligible[Math.floor(count * 0.7)]?.date ?? null : null;
  const training = cutoff ? eligible.filter(entry => entry.date < cutoff) : [];
  const heldOut = cutoff ? eligible.filter(entry => entry.date >= cutoff) : [];
  const hold = describeRule(comparisons, "hold");
  const alternatives = ALTERNATIVES.map(rule => {
    const row = describeRule(comparisons, rule), { returns } = row;
    const tail = (outcome: Pick<ReturnType<typeof distribution>, "worstTenthPct" | "worstPct">,
      control: Pick<ReturnType<typeof distribution>, "worstTenthPct" | "worstPct">) =>
      ({ worstTenthPp: difference(outcome.worstTenthPct, control.worstTenthPct), worstPp: difference(outcome.worstPct, control.worstPct) });
    return { ...row, advantageAfterTax33Pp: pairedPoint(eligible, rule),
      advantageBeforeTaxPp: difference(returns.beforeTax.meanPct, hold.returns.beforeTax.meanPct),
      advantageAfterTax40Pp: difference(returns.afterTax40.meanPct, hold.returns.afterTax40.meanPct),
      riskChange: { beforeTax: tail(returns.beforeTax, hold.returns.beforeTax),
        afterTax33Approximate: tail(returns.afterTax33.approximate, hold.returns.afterTax33.approximate),
        afterTax40Approximate: tail(returns.afterTax40.approximate, hold.returns.afterTax40.approximate) },
      inference: infer ? inferredAdvantage(training, heldOut, rule) : null };
  });
  return { horizon, count, from: eligible[0]?.date ?? null, through: eligible.at(-1)?.date ?? null,
    symbolsWithCases: new Set(eligible.map(entry => entry.symbol)).size,
    cutoff, trainingCount: training.length, heldOutCount: heldOut.length,
    benchmarks: { sp500: distribution(comparisons.map(c => c.benchmarks.sp500)), nasdaq100: distribution(comparisons.map(c => c.benchmarks.nasdaq100)) },
    hold, alternatives };
}

export function summarizeExitSamples(samples: readonly ExitSample[], infer: boolean) {
  const cases = samples.flatMap(sample => sample.cases).sort((a, b) => a.date.localeCompare(b.date));
  const countDrops = (key: "dropped" | "yearDropped") =>
    Object.fromEntries(DROP_REASONS.map(reason => [reason, samples.reduce((sum, sample) => sum + sample[key][reason], 0)]));
  const describePeriod = (period: ExitStudyCase[]) => ({
    count: period.length, from: period[0]?.date ?? null, through: period.at(-1)?.date ?? null,
    usesFullRows: period.length > 0 && period.length === cases.length,
    rows: period.length && period.length !== cases.length ? EXIT_HORIZONS.map(horizon => summarizeHorizon(period, horizon, false)) : [],
  });
  return { count: cases.length, from: cases[0]?.date ?? null, through: cases.at(-1)?.date ?? null,
    dropped: countDrops("dropped"), yearDropped: countDrops("yearDropped"),
    rows: EXIT_HORIZONS.map(horizon => summarizeHorizon(cases, horizon, infer)),
    since2021: describePeriod(cases.filter(entry => entry.date >= "2021-01-01")),
    before2021: describePeriod(cases.filter(entry => entry.date < "2021-01-01")),
    inferenceTest: infer ? { variants: VARIANTS, adjustedConfidencePct: (1 - ADJUSTED_ALPHA) * 100, draws: BOOTSTRAP_DRAWS } : null };
}

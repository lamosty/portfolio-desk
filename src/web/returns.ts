import { createHash } from "node:crypto";
import { deskTimeZone, config } from "../config";
import { historyBars, type Bar } from "../data/bars";
import { flexWealth, wealthFlowCoverage, type FlexWealth, type WealthFlows } from "../data/flex";
import { expectedHistorySessions, settledUSSessionDate } from "../data/volume";
import { brokerReportedReturns, readWealthPoints, type WealthPoint } from "../wealth";
import { adjustedCloses, benchmarkBasisLine, INDEX_FUNDS, readFundDistributions, WITHHOLDING_FOOTNOTE } from "../data/fund-distributions";

export const RETURN_METHOD = "Return with deposits and withdrawals taken out; money added or taken out counts from the end of its day.";
type Valuation = { date: string; nav: number; currency: string; settled: boolean };
export type ReturnInput = { valuations: Valuation[]; flows: WealthFlows[]; benchmark: Pick<Bar, "date" | "close">[];
  fx: Pick<Bar, "date" | "close">[]; sessions: string[]; startDate: string; through: string; currency: "EUR" | "USD";
  /** What the benchmark series is, shown under the chart; the caller knows whether dividends were added. */
  benchmarkNote?: string };
const positive = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;

/** Daily linking with end-of-day external flows; not intraday TWR. */
export function dailyReturns(input: ReturnInput) {
  // A cash flow belongs to its own civil day, including weekends. Missing NAV
  // on that day is a gap; moving the cash to Monday can invent a large return.
  const dates = [...new Set([...input.sessions, ...input.valuations.map(v => v.date),
    ...input.flows.flatMap(f => f.rows.filter(r => r.amount !== 0).map(r => r.date))])]
    .filter(d => d >= input.startDate && d <= input.through).sort();
  const valuations = new Map(input.valuations.map(v => [v.date, v]));
  const fx = new Map(input.fx.map(v => [v.date, v.close])), benchmark = new Map(input.benchmark.map(v => [v.date, v.close]));
  const baseline = dates[0], first = baseline ? valuations.get(baseline) : undefined;
  const startFx = baseline ? fx.get(baseline) : undefined, startBenchmark = baseline ? benchmark.get(baseline) : undefined;
  const conversion = (native: string, rate: number) => native === input.currency ? 1 : native === "EUR" && input.currency === "USD" ? rate : native === "USD" && input.currency === "EUR" ? 1 / rate : undefined;
  let linked = 1, known = !!first && first.settled && positive(first.nav), todayPct: number | null = null;
  let todayChange = null as { amount: number; currency: string; date: string } | null;
  const history = dates.map((date, index) => {
    const end = valuations.get(date), previousDate = dates[index - 1], previous = previousDate ? valuations.get(previousDate) : undefined;
    const reasons: string[] = [], rate = fx.get(date), q = benchmark.get(date);
    if (!end?.settled || !Number.isFinite(end.nav) || end.nav < 0) reasons.push("Daily account statement missing");
    if (!positive(rate) || !positive(startFx)) reasons.push("Daily euro–dollar rate missing");
    if (!positive(q) || !positive(startBenchmark)) reasons.push("Nasdaq 100 close missing");
    let dayFactor: number | undefined, dayMoney: number | undefined;
    if (index > 0) {
      // Inclusive statement coverage is required for each actual dated daily link.
      const coverage = wealthFlowCoverage(input.flows, previousDate!, date, end?.currency ?? "");
      const flow = coverage?.rows.filter(r => r.date > previousDate! && r.date <= date).reduce((sum, r) => sum + r.amount, 0);
      if (!coverage) reasons.push("Deposits and withdrawals not fully covered");
      if (!end?.settled || !Number.isFinite(end.nav) || end.nav < 0 || !previous?.settled || !positive(previous.nav) || previous.currency !== end.currency || !coverage) known = false;
      else {
        dayFactor = (end.nav - flow!) / previous.nav; dayMoney = end.nav - flow! - previous.nav;
        if (!Number.isFinite(dayFactor) || dayFactor < 0) { dayFactor = undefined; known = false; reasons.push("Daily return could not be calculated"); }
        else if (known) linked *= dayFactor;
      }
    }
    const startConversion = first && positive(startFx) ? conversion(first.currency, startFx) : undefined;
    const endConversion = end && positive(rate) ? conversion(end.currency, rate) : undefined;
    const portfolioPct = known && positive(startConversion) && positive(endConversion) && positive(rate) && positive(startFx) ? (linked * endConversion / startConversion - 1) * 100 : null;
    const benchmarkPct = positive(q) && positive(startBenchmark) && positive(rate) && positive(startFx)
      ? (q / startBenchmark * (input.currency === "EUR" ? startFx / rate : 1) - 1) * 100 : null;
    const previousFx = previousDate ? fx.get(previousDate) : undefined;
    const previousConversion = previous && positive(previousFx) ? conversion(previous.currency, previousFx) : undefined;
    // The last link's money result in the statement currency, flows taken out; the same in both variants.
    todayChange = dayFactor !== undefined && dayMoney !== undefined ? { amount: Math.round(dayMoney), currency: end!.currency, date } : null;
    todayPct = dayFactor !== undefined && positive(previousConversion) && positive(endConversion) && positive(rate) ? (dayFactor * endConversion / previousConversion - 1) * 100 : null;
    if (portfolioPct === null && !reasons.length) reasons.push("Return since the start is unavailable after a statement gap");
    return { date, portfolioPct, benchmarkPct, ...(reasons.length ? { gap: reasons.join("; ") } : {}) };
  });
  const last = history.at(-1), common = history.findLast(p => p.portfolioPct !== null && p.benchmarkPct !== null);
  return { history, startDate: baseline ?? input.startDate, through: input.through, currency: input.currency,
    portfolioPct: last?.portfolioPct ?? null, benchmarkPct: last?.benchmarkPct ?? null, todayPct, todayChange,
    gapPp: common ? common.portfolioPct! - common.benchmarkPct! : null, gapDate: common?.date,
    note: RETURN_METHOD, basis: "daily_end_of_day_flows", benchmarkNote: input.benchmarkNote ?? "Nasdaq 100 price return, tracked by QQQ, without dividend reinvestment.",
    gaps: history.filter(p => p.gap).map(p => ({ date: p.date, reason: p.gap! })) };
}

export function returnInputs(points: WealthPoint[], statements: FlexWealth[], account?: string) {
  const selectedAccount = account ?? statements[0]?.account;
  const scope = selectedAccount ? createHash("sha256").update(selectedAccount).digest("hex") : points.at(-1)?.accountKey;
  const selected = statements.filter(s => createHash("sha256").update(s.account).digest("hex") === scope);
  const scoped = points.filter(p => p.accountKey === scope);
  const valuations: Valuation[] = scoped.map(p => ({ date: p.date, nav: p.nav, currency: p.currency, settled: p.source === "flex_eod" && p.valuationDate === p.date }));
  const conflicted = new Set<string>();
  for (const s of selected) for (const p of s.dailyNav ?? (s.nav !== undefined ? [{ date: s.date, nav: s.nav, fx: s.fx }] : [])) {
    if (conflicted.has(p.date)) continue;
    const previous = valuations.find(v => v.date === p.date && v.settled);
    // Conflicting reported values are missing evidence, not an arbitrary winning file.
    if (previous && (previous.nav !== p.nav || previous.currency !== s.currency)) { previous.settled = false; conflicted.add(p.date); continue; }
    const index = valuations.findIndex(v => v.date === p.date);
    const value = { date: p.date, nav: p.nav, currency: s.currency, settled: true };
    if (index < 0) valuations.push(value); else valuations[index] = value;
  }
  return { valuations, flows: [...scoped.flatMap(p => p.flows), ...selected.map(s => s.flows)], selected };
}

/** Dollars per euro for each day. Each statement's own rate comes first, so the benchmark converts at the
 * statement's rate; the euro-dollar close only fills days without a statement. */
export function benchmarkFx(selected: FlexWealth[], eurusd: Pick<Bar, "date" | "close">[]) {
  const fx: Pick<Bar, "date" | "close">[] = [], rated = new Set<string>();
  for (const s of selected) for (const p of s.dailyNav ?? [{ date: s.date, fx: s.fx }]) {
    if (rated.has(p.date)) continue;
    const rate = s.currency === "EUR" && positive(p.fx.USD) ? 1 / p.fx.USD : s.currency === "USD" && positive(p.fx.EUR) ? p.fx.EUR : undefined;
    if (positive(rate)) { fx.push({ date: p.date, close: rate }); rated.add(p.date); }
  }
  for (const b of eurusd) if (!rated.has(b.date)) { fx.push(b); rated.add(b.date); }
  return fx;
}

/** Dollars per euro at each day's close from the broker's own statements, with nothing filled in. */
export const statementEuroRates = () => benchmarkFx(flexWealth(config().ibkr.account), []);

/** The display default: 31 December, ten days into the new year at the earliest, so that "this week" has a base in early January. */
export function defaultReturnStart(today: string) {
  const day = new Date(`${today}T12:00:00Z`); day.setUTCDate(day.getUTCDate() - 10);
  return `${day.getUTCFullYear() - 1}-12-31`;
}

export function portfolioPerformance(requestedStart?: string) {
  const points = readWealthPoints(), statements = flexWealth(config().ibkr.account);
  const { valuations, flows, selected } = returnInputs(points, statements, config().ibkr.account);
  // The Nasdaq 100 line is QQQ with dividends reinvested when the distributions record allows, the same
  // series the weekly comparison uses.
  const adjusted = adjustedCloses(historyBars("QQQ").filter(b => b.complete !== false), readFundDistributions(INDEX_FUNDS.nasdaq.symbol));
  const benchmark = adjusted.closes, fx = benchmarkFx(selected, historyBars("EURUSD"));
  const through = valuations.map(v => v.date).filter(d => d <= settledUSSessionDate()).sort().at(-1) ?? settledUSSessionDate();
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: deskTimeZone() }).format(new Date());
  const startDate = requestedStart ?? defaultReturnStart(today);
  const rolling = new Date(`${through}T12:00:00Z`); rolling.setUTCFullYear(rolling.getUTCFullYear() - 1);
  const rollingStart = rolling.toISOString().slice(0, 10);
  const sessions = expectedHistorySessions(benchmark.map(b => b.date), through, rollingStart < startDate ? rollingStart : startDate);
  const input = { valuations, flows, benchmark, fx, sessions, through };
  const benchmarkNote = (currency: "EUR" | "USD") => `${benchmarkBasisLine(INDEX_FUNDS.nasdaq.index, INDEX_FUNDS.nasdaq.symbol, adjusted, currency, through)} ${WITHHOLDING_FOOTNOTE}`;
  const variants = Object.fromEntries((["EUR", "USD"] as const).map(currency => [currency, {
    start: dailyReturns({ ...input, startDate, currency, benchmarkNote: benchmarkNote(currency) }),
    year: dailyReturns({ ...input, startDate: rollingStart, currency, benchmarkNote: benchmarkNote(currency) }),
  }]));
  return { ...variants.EUR!.start, chosenStart: startDate, variants, selectedWindow: "start", selectedCurrency: "EUR",
    brokerReported: brokerReportedReturns(selected, config().ibkr.account) };
}

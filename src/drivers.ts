import { historyBars, type Bar } from "./data/bars";
import { config } from "./config";
import type { FlexWealth } from "./data/flex";
import { expectedHistorySessions } from "./data/volume";
import { completedTradingWeek } from "./trades-vs-nothing";
import type { WealthPoint } from "./wealth";
import { adjustedCloses, readFundDistributions, type FundDistributions } from "./data/fund-distributions";
import { closeReturns, driverDays, fitDrivers, portfolioSensitivities, roundSensitivities, splitLine, splitPeriod,
  type Close, type DriverDay, type DriverFit, type DriverSeries, type PeriodSplit, type Sensitivities } from "./calc/drivers";

// Account wiring for the three-driver split (see src/calc/drivers.ts for the method).
//
// Account side: the broker's own daily time-weighted returns in euros, so deposits and
// withdrawals never count as gains. Driver side: SPY, QQQ and bitcoin at the US close,
// converted to euros at each statement's own rate. Earlier-closing exchange marks would
// misalign the driver returns with US-session account returns.

/** Sensitivities follow the current book: fit on at most the last three months of days. */
export const ACCOUNT_FIT_DAYS = 63;
/** Single names use a year of daily closes before the date they are measured for. */
export const STOCK_FIT_DAYS = 252;
export const DRIVER_SYMBOLS = { market: "SPY", nasdaq: "QQQ", bitcoin: "BTC" } as const;

const closes = (rows: Bar[]): Close[] => rows.filter(b => b.complete !== false && b.close > 0).map(b => ({ date: b.date, close: b.close }));

export function usdDrivers(history: (s: string) => Bar[] = historyBars): DriverSeries {
  return { market: closes(history(DRIVER_SYMBOLS.market)), nasdaq: closes(history(DRIVER_SYMBOLS.nasdaq)), bitcoin: closes(history(DRIVER_SYMBOLS.bitcoin)) };
}

function accountCurrencyReason(points: WealthPoint[], statements: FlexWealth[]): string | undefined {
  const currencies = [...new Set([...points, ...statements].map(p => p.currency))];
  return currencies.some(c => c !== "EUR") ? `Account currency ${currencies.join(" / ")}: the three-driver account method requires EUR throughout.` : undefined;
}

/** Broker daily returns, compounded into US-session intervals (a statement on a US holiday
 * folds into the next US session), each paired with the euro driver moves over the interval. */
export function accountDriverDays(points: WealthPoint[], statements: FlexWealth[], history: (s: string) => Bar[] = historyBars,
  distributions: (symbol: string) => FundDistributions | undefined = readFundDistributions): DriverDay[] {
  if (accountCurrencyReason(points, statements)) return [];
  const fx = new Map(statements.flatMap(s => { const usd = s.fx.USD, eur = s.fx.EUR; return usd && eur && usd > 0 && eur > 0 ? [[s.date, usd / eur] as const] : []; }));
  const inEur = (rows: Close[]) => rows.flatMap(b => fx.has(b.date) ? [{ date: b.date, close: b.close * fx.get(b.date)! }] : []);
  const prices = usdDrivers(history);
  // The broker's returns include dividends received, so the index drivers reinvest theirs too: the same
  // dividend-adjusted series as the weekly comparison's headline. Single-name fits keep price closes.
  const usd: DriverSeries = { ...prices, market: adjustedCloses(prices.market, distributions(DRIVER_SYMBOLS.market)).closes,
    nasdaq: adjustedCloses(prices.nasdaq, distributions(DRIVER_SYMBOLS.nasdaq)).closes };
  const drivers: DriverSeries = { market: inEur(usd.market), nasdaq: inEur(usd.nasdaq), bitcoin: inEur(usd.bitcoin) };
  const first = points[0]?.date, last = points.at(-1)?.date;
  if (!first || !last) return [];
  const sessions = new Set(expectedHistorySessions(usd.market.map(b => b.date).filter(d => d >= first), last, first));
  const statementDates = new Set(statements.map(s => s.date));
  const target: { date: string; prevDate: string; y: number }[] = [];
  let prevDate = first, factor = 1, open = false, broken = false;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!, b = points[i]!, r = b.nativeReturn;
    // A missing or discontinuous broker return breaks the chain until the next US session.
    // Match wealthSummary's native-period and adjacent-NAV checks before fitting.
    const required = [...sessions].filter(d => d > a.date && d <= b.date);
    if (a.accountKey !== b.accountKey || a.returnBasis !== "broker_reported" || b.returnBasis !== "broker_reported"
      || !r || r.through !== b.date || r.from <= a.date
      || !required.every(d => d >= r.from && d === b.date && statementDates.has(d))
      || !(Math.abs(r.startingNav - a.nav) <= 1e-5) || !(Math.abs(r.endingNav - b.nav) <= 1e-5)) broken = true;
    else { factor *= 1 + r.twrPct / 100; open = true; }
    if (!sessions.has(b.date)) continue;
    if (open && !broken) target.push({ date: b.date, prevDate, y: factor - 1 });
    prevDate = b.date; factor = 1; open = false; broken = false;
  }
  return driverDays(target, drivers);
}

const pct = (x: number) => Math.round(x * 1000) / 10;

export type AccountDrivers = {
  fit?: { days: number; from: string; through: string; sensitivities: Sensitivities; explainedPct: number };
  week?: PeriodSplit; sinceDeal?: PeriodSplit; sinceRestart?: PeriodSplit;
  line: string; notKnown: string[]; method: string;
};

/** The Sunday line: this week and since the deal began, with the sensitivities behind them. */
export function accountDrivers(points: WealthPoint[], statements: FlexWealth[], now = new Date().toISOString(),
  history: (s: string) => Bar[] = historyBars, drivers = config().drivers): AccountDrivers {
  const deal = drivers?.deal;
  const days = accountDriverDays(points, statements, history);
  const notKnown: string[] = [];
  const through = days.at(-1)?.date;
  const fit = fitDrivers(days.slice(-ACCOUNT_FIT_DAYS));
  const method = "Broker daily time-weighted returns in euros, regressed with an intercept on the S&P 500 (SPY), the Nasdaq 100's lead over it (QQQ minus SPY) and bitcoin, all at the US close (the two funds with dividends reinvested when their distributions record is saved) and in euros at each statement's rate, over at most the last 63 US sessions. Each driver's points are its sensitivity times its compounded move over the period; picks and timing is the rest. The ± is a 95% margin from day-to-day noise and the uncertainty in the sensitivities: inside it, the leftover can't be told from zero. Sensitivities are fitted on a window that includes the period itself. A session without a broker return or a driver close is left out and disclosed. Currency moves are not a separate driver.";
  const currencyReason = accountCurrencyReason(points, statements);
  if (currencyReason) return { line: `Three-driver split unavailable. ${currencyReason}`, notKnown: [currencyReason], method };
  if (!fit || !through) return { line: "Three-driver split not known yet (fewer than 20 days of broker returns).", notKnown: ["Fewer than 20 days of broker returns and driver closes."], method };
  const period = (label: string, baseline: string, end: string) => {
    const inside = days.filter(d => d.date > baseline && d.date <= end);
    const expected = expectedHistorySessions([], end, baseline).filter(d => d > baseline);
    const missing = expected.filter(d => !inside.some(x => x.date === d));
    if (missing.length) { notKnown.push(`${label}: no broker return or driver close for ${missing.join(", ")}.`); return undefined; }
    return splitPeriod(inside, fit);
  };
  const completed = completedTradingWeek(now);
  const weekEnd = completed.through <= through ? completed.through : undefined;
  if (!weekEnd) notKnown.push(`This week: broker returns reach only ${through}; the week ends ${completed.through}.`);
  const week = weekEnd ? period("This week", completed.baseline, weekEnd) : undefined;
  const dealLabel = deal ? `Since ${new Date(`${deal.from}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}` : undefined;
  const sinceDeal = deal ? period(dealLabel!, deal.baseline, through < deal.through ? through : deal.through) : undefined;
  // The weekly page opens with the owner's result since the configured restart baseline, not only since the deal,
  // so the long record stays in view.
  const restart = drivers?.restart;
  const restartLabel = restart ? `Since ${new Date(`${restart.baseline}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}` : undefined;
  const sinceRestart = restart ? period(restartLabel!, restart.baseline, through) : undefined;
  const s = roundSensitivities(fit.betas);
  const parts = [week ? `This week: ${splitLine(week)}` : "This week: not known.",
    ...(deal ? [sinceDeal ? `${dealLabel}: ${splitLine(sinceDeal)}` : `${dealLabel}: not known.`] : []),
    ...(restart ? [sinceRestart ? `${restartLabel}: ${splitLine(sinceRestart)}` : `${restartLabel}: not known.`] : []),
    `Your account moved like ${s.market.toFixed(2)} of the S&P 500, ${s.tilt.toFixed(2)} of the tech tilt and ${s.bitcoin.toFixed(2)} of bitcoin; those three explain ${Math.round(fit.r2 * 100)}% of its daily moves over the last ${fit.days} sessions.`];
  return { fit: { days: fit.days, from: fit.from, through: fit.through, sensitivities: s, explainedPct: pct(fit.r2) },
    ...(week ? { week } : {}), ...(sinceDeal ? { sinceDeal } : {}), ...(sinceRestart ? { sinceRestart } : {}), line: parts.join(" "), notKnown, method };
}

/** Tracked funds are the drivers themselves; their sensitivities are exact by construction. */
const TWINS: Record<string, Sensitivities> = {
  SPY: { market: 1, tilt: 0, bitcoin: 0 }, VOO: { market: 1, tilt: 0, bitcoin: 0 }, IVV: { market: 1, tilt: 0, bitcoin: 0 },
  QQQ: { market: 1, tilt: 1, bitcoin: 0 }, QQQM: { market: 1, tilt: 1, bitcoin: 0 },
  BTC: { market: 0, tilt: 0, bitcoin: 1 }, IBIT: { market: 0, tilt: 0, bitcoin: 1 },
};
export const twinSensitivities = (symbol: string): Sensitivities | undefined =>
  config().drivers?.instrumentFactors?.[symbol.toUpperCase()] ?? TWINS[symbol.toUpperCase()];

export type StockReading = { symbol: string; sensitivities: Sensitivities; explainedPct: number; days: number; from: string; through: string; twin?: boolean };

function staleStockReason(last: string | undefined, before: string): string | undefined {
  return last && expectedHistorySessions([], before, last).filter(d => d > last && d < before).length > 3
    ? `stale history; last bar ${last}` : undefined;
}

/** A single name's three sensitivities from up to a year of daily closes strictly before
 * `before` (no look-ahead into a call's own window). Undefined with too little history. */
export function stockSensitivities(symbol: string, before: string, history: (s: string) => Bar[] = historyBars, drivers = usdDrivers(history)): StockReading | undefined {
  return stockSensitivityResult(symbol, before, history, drivers).reading;
}

function stockSensitivityResult(symbol: string, before: string, history: (s: string) => Bar[], drivers: DriverSeries): { reading?: StockReading; reason?: string } {
  const twin = twinSensitivities(symbol);
  if (twin) return { reading: { symbol, sensitivities: twin, explainedPct: 100, days: 0, from: before, through: before, twin: true } };
  const rows = closes(history(symbol)).filter(b => b.date < before);
  const stale = staleStockReason(rows.at(-1)?.date, before);
  if (stale) return { reason: stale };
  const fit: DriverFit | undefined = fitDrivers(driverDays(closeReturns(rows).slice(-STOCK_FIT_DAYS), drivers), 60);
  if (!fit) return { reason: "under 60 days of history or missing driver closes" };
  const staleFit = staleStockReason(fit.through, before);
  return staleFit ? { reason: staleFit } : { reading: { symbol, sensitivities: fit.betas, explainedPct: pct(fit.r2), days: fit.days, from: fit.from, through: fit.through } };
}


export type HiddenBet = {
  before: Sensitivities; after: Sensitivities; addedPct: number; buy?: StockReading;
  /** Omitted holdings make the measured subtotal incomplete; unknown weights stay unknown. */
  leftOut: { symbol: string; weightPct: number | null; reason: string }[]; leftOutPct: number;
  line: string; method: string;
};
const LABEL: Record<keyof Sensitivities, string> = { market: "market", tilt: "tech tilt", bitcoin: "bitcoin" };

/** What a proposed buy does to the portfolio's three sensitivities, paid from cash: today's
 * holdings by weight times each one's sensitivities, before and after adding the buy's weight.
 * Options held count as left out; the buy itself may be an option counted at its delta. */
export function hiddenBet(holdings: { symbol: string; assetClass: string; currency: string; weightPct: number | null }[],
  add: { symbol: string; weightPct: number }, today: string, history: (s: string) => Bar[] = historyBars): HiddenBet {
  const after = new Date(Date.parse(`${today}T12:00:00Z`) + 864e5).toISOString().slice(0, 10);
  const memo = new Map<string, Bar[]>();
  const read = (s: string) => { if (!memo.has(s)) memo.set(s, history(s)); return memo.get(s)!; };
  const drivers = usdDrivers(read);
  const leftOut: HiddenBet["leftOut"] = [], items: { weight: number; betas: Sensitivities }[] = [];
  for (const h of holdings) {
    if (h.weightPct === null || !Number.isFinite(h.weightPct)) { leftOut.push({ symbol: h.symbol, weightPct: null, reason: "weight unknown" }); continue; }
    if (h.weightPct === 0) continue;
    const twin = twinSensitivities(h.symbol);
    if (h.assetClass !== "STK") { leftOut.push({ symbol: h.symbol, weightPct: h.weightPct, reason: "option or other non-share holding" }); continue; }
    // Dollar sensitivities on a euro listing would mix in the currency; only exact twins pass.
    if (!twin && h.currency !== "USD") { leftOut.push({ symbol: h.symbol, weightPct: h.weightPct, reason: "non-dollar listing" }); continue; }
    const { reading: r, reason } = stockSensitivityResult(h.symbol, after, read, drivers);
    if (!r) { leftOut.push({ symbol: h.symbol, weightPct: h.weightPct, reason: reason! }); continue; }
    items.push({ weight: h.weightPct / 100, betas: r.sensitivities });
  }
  const before = portfolioSensitivities(items);
  const { reading: buy, reason: buyReason } = stockSensitivityResult(add.symbol, after, read, drivers);
  const afterS = buy ? portfolioSensitivities([...items, { weight: add.weightPct / 100, betas: buy.sensitivities }]) : before;
  const b = roundSensitivities(before), a = roundSensitivities(afterS);
  const leftOutPct = Math.round(leftOut.reduce((s, x) => s + (x.weightPct === null ? 0 : Math.abs(x.weightPct)), 0) * 10) / 10;
  const order = (["market", "tilt", "bitcoin"] as const).slice().sort((x, y) => Math.abs(afterS[y] - before[y]) - Math.abs(afterS[x] - before[x]));
  const moves = order.map(k => `${LABEL[k]} ${b[k].toFixed(2)} to ${a[k].toFixed(2)}`).join(", ");
  const omissions = leftOut.map(x => `${x.symbol}: ${x.reason}`).join("; ");
  const tail = leftOut.length ? ` Reading incomplete: ${leftOutPct.toFixed(1)}% of known portfolio weights left out (${omissions}).` : "";
  const line = buy
    ? `Hidden bets, if paid from cash: ${moves}.${tail}`
    : `Hidden bets: no reading for ${add.symbol} (${buyReason}); today the portfolio is ${b.market.toFixed(2)} of the market, ${b.tilt.toFixed(2)} of the tech tilt and ${b.bitcoin.toFixed(2)} of bitcoin.${tail}`;
  return { before: b, after: a, addedPct: Math.round(add.weightPct * 100) / 100, ...(buy ? { buy: { ...buy, sensitivities: roundSensitivities(buy.sensitivities) } } : {}),
    leftOut, leftOutPct, line,
    method: "Each holding's sensitivities to the S&P 500 (SPY), the Nasdaq 100's lead over it (QQQ minus SPY) and bitcoin, from up to a year of daily dollar closes; driver funds and configured instrument factors use exact sensitivities. Portfolio sensitivity is the weighted sum, cash counting as zero. The buy is added at its share of the portfolio (an option at its delta), paid from cash. Single-name sensitivities are rough; a change under 0.02 is noise. The levels come from each holding's past year, so they differ from the Sunday line's fit of the account over its own window; compare before with after, never this level with that line." };
}

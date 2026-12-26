import { accountOutput } from "../mcp-output";
import { todayReturn, holdingToday, previousUSClose, dateText } from "../web/first-page";
import { readStressState } from "../stress-watch";
import { readLevelObservations } from "../site-data";
import { quoteAge } from "../../web/js/market-tape.js";
import { watcherRows } from "../web/prices";
import { savedSessionCloses } from "../web/closing-prices";
import { realHistory } from "../web/market-history";
import { statementEuroRates } from "../web/returns";
import { readPlayMoney, playMoneyText } from "../play-money";
import { config } from "../config";
import { cachedDataOnly, withCachedData } from "../data/access";
import { recordWealth } from "../wealth";
import { hyperliquid } from "../data/hyperliquid";
import { bars, historyBars } from "../data/bars";
import { currentFlexRecord, flexAccountCosts, flexClosingPositions, flexLotAges, flexTrades, type FlexTrade } from "../data/flex";
import { savedAccountBook } from "../data/account-book";
import { startFlexRefresh, statementCoverage } from "../data/flex-refresh";
import { combinedReadingFills, readingFillInstant, savedAccountReadings } from "../data/account-readings";
import type { LiveFill, LiveSnapshot } from "../data/ibkr";
import { earnings } from "../data/marketdata";
import { beforeResults } from "../data/earnings";
import { quoteSession, sessionClock, usRegularCloseMinute } from "../data/volume";
import { round, snapshot } from "../calc/indicators";
import { themesOf } from "../calc/themes";
import { nyDate } from "../grade";
import { periodMirror, type MirrorPeriod } from "../mirror";
import { ownerIntents } from "../store";
import { maybeRebuildState } from "../state-rebuild";
import { dailyHistory, accountView, closingPrice, intentView, tradeHistory, type Holding } from "./shared";

const EURO_DOLLAR_RATES = ["EURUSD=X", "EURUSD"];

/** A listed US share with a non-zero position value: the only lines whose results dates the provider knows. */
function activeUSStock(h: Holding): boolean {
  return h.currency === "USD" && h.assetClass === "STK" && /^[A-Z]{1,5}$/.test(h.symbol)
    && !h.option && h.quantity !== 0 && h.last !== 0 && h.weightPct !== 0
    // Without a weight, the mark alone must show a value.
    && (h.weightPct !== null || (typeof h.last === "number" && Number.isFinite(h.last)));
}

/** Same owner record as scoreboard, without grading paper ideas. Site callers stay cache-only. */
export async function ownerTradingRecord(args: { period?: MirrorPeriod; detail?: boolean } = {}) {
  const hist = await tradeHistory("");
  return periodMirror({ ...hist, period: args.period ?? "all", detail: args.detail,
    today: nyDate(new Date().toISOString()), history: historyBars });
}

export async function account(args: { absolute?: boolean; refreshFlex?: boolean; detail?: boolean; sessionDate?: string }) {
  const flexRefresh = args.refreshFlex ? startFlexRefresh(true) : undefined;
  const v = await accountView();
  let stateRebuildWarning: string | undefined;
  if (!cachedDataOnly() && v.source === "ibkr_live") {
    const rb = maybeRebuildState(config().dataDir, { trigger: "account_live" });
    if (rb && !rb.ok) stateRebuildWarning = `Derived state could not be updated after live account reading: ${rb.error}`;
  }
  const sharedMark = v.holdings.length && v.holdings.every(h => h.markAsOf === v.holdings[0]!.markAsOf && h.markBasis === v.holdings[0]!.markBasis) ? v.holdings[0] : undefined;
  const markAsOf = sharedMark?.markAsOf ?? v.asOf;
  const markBasis = sharedMark?.markBasis ?? (v.source === "ibkr_live" ? "account_snapshot" : v.source === "ibkr_last_live" ? "saved_account_mark" : "statement_mark");
  const navObservation = cachedDataOnly() ? { status: "not_recorded", reason: "Read-only cached view; no new wealth observation." }
    : v.source !== "ibkr_live" ? { status: "not_recorded", reason: "Fallback book; no new wealth observation." } : recordWealth(v.wealthSnapshot);
  const now = new Date().toISOString(), today = nyDate(now);
  const recentSince = nyDate(new Date(Date.parse(now) - 10 * 864e5).toISOString());
  const trades = flexTrades(recentSince);
  const current = scopedStatement(trades, v.accountId);
  const confirmed = statementExecutions(current?.trades ?? []);
  const fillsToday = v.fillsToday.map(fill => showLiveFill(fill, today, confirmed));
  const recentLive = v.readingFills?.filter(fill => v.source === "flex_eod" || fill.date !== today)
    .map(fill => showLiveFill(fill, fill.date, confirmed));
  const recentEod = trades?.trades.slice(0, 30).map(showStatementTrade);
  const statementCash = flexAccountCosts(v.accountId, recentSince, today, current);
  const lots = flexLotAges();
  const intents = ownerIntents();
  // A view built from the statement has no wealth snapshot: the play pot then takes the newer saved picture.
  const book = v.wealthSnapshot ? undefined : savedAccountBook();
  const play = readPlayMoney(undefined, v.wealthSnapshot ?? book?.account, v.wealthSnapshot ? "reading" : book?.kind, config().dataDir);
  // Results dates only for active US stocks: a zero-value line with a non-US-style
  // symbol is refused by the provider with HTTP 400 on every call. A null
  // weight (fallback NAV unavailable) must not let them through, so a non-zero value is checked
  // from the mark and quantity as well as from the weight.
  const earningsSyms = [...new Set(v.holdings.filter(h => activeUSStock(h) && (h.weightPct === null || Math.abs(h.weightPct) >= 0.05) || !!h.option).map(h => h.option?.underlying ?? h.symbol))];
  const results = new Map(await Promise.all(earningsSyms.map(async sym => {
    try { return [sym, beforeResults(await earnings(sym))] as const; }
    catch { return [sym, undefined] as const; }
  })));
  const result = {
    source: v.source,
    asOf: v.asOf,
    navObservation,
    statement: statementCoverage(),
    ...(args.refreshFlex ? { flexRefresh } : {}),
    ...(v.note ? { note: v.note } : {}),
    ...(v.valuationNote ? { valuationNote: v.valuationNote } : {}),
    ...(stateRebuildWarning ? { stateRebuildWarning } : {}),
    baseCurrency: v.baseCurrency,
    markAsOf, markTimeBasis: v.source === "ibkr_live" ? "account snapshot/statement reporting time; individual market-price time unavailable"
      : "Account markAsOf and markBasis apply unless a holding overrides them: dated local closes or retained book marks, not live prices.", markTradeAt: null, markBasis,
    ...(args.absolute && v.navBase ? { navBase: Math.round(v.navBase) } : {}),
    cashPct: v.cashPct,
    ...(v.cashPctByCurrency ? { cashPctByCurrency: v.cashPctByCurrency } : {}),
    investedPct: v.investedPct,
    playMoney: { ...play, text: playMoneyText(play), ...(!args.detail ? { counted: undefined, unlabelled: undefined, notCounted: undefined } : {}) },
    holdings: v.holdings.map((h) => {
      const snap = h.option ? undefined : snapshot(bars(h.symbol));
      return {
        symbol: h.symbol,
        ...(results.get(h.option?.underlying ?? h.symbol) ? { beforeResults: results.get(h.option?.underlying ?? h.symbol) } : {}),
        currency: h.currency,
        weightPct: h.weightPct,
        ...(h.weightUnavailable ? { weightUnavailable: h.weightUnavailable } : {}),
        quantity: h.quantity,
        last: h.last,
        ...(h.markAsOf && h.markAsOf !== markAsOf ? { markAsOf: h.markAsOf } : {}),
        ...(h.markBasis && h.markBasis !== markBasis ? { markBasis: h.markBasis } : {}),
        ...(!h.option ? { dailyHistory: dailyHistory(h.symbol, args.detail) } : {}),
        unrealizedPct: h.unrealizedPct,
        ...(snap ? { chg1d: snap.chg1d, chg20d: snap.chg20d, trend: snap.trend, barsAsOf: snap.asOf } : {}),
        ...(!h.option && lots.has(h.symbol) ? { heldOver1yPct: lots.get(h.symbol)!.over1yPct, ...(lots.get(h.symbol)!.nextCrossing ? { nextLotCrosses1y: lots.get(h.symbol)!.nextCrossing } : {}) } : {}),
        ...(h.option ? { option: h.option } : { themes: themesOf(h.symbol).slice(0, 3) }),
        ...(!h.option && intents.has(h.symbol) ? { ownerIntent: intentView(intents.get(h.symbol)) } : {}),
      };
    }),
    fillsToday,
    restingOrders: v.restingOrders,
    ...(recentLive?.length ? { recentTradesLastLive: { asOf: v.readingFillsAsOf, trades: recentLive } } : {}),
    recentTradesEod: trades ? { asOf: trades.asOf, trades: recentEod! } : undefined,
    ...(statementCash.length ? { statementCash } : {}),
    ...([...fillsToday, ...(recentLive ?? []), ...(recentEod ?? [])].some(t => t.commission === null) ? { costsNote: "Commission is unavailable for live-only fills and for statement rows without a reported commission." } : {}),
    ...(args.sessionDate ? { session: completedSession(args.sessionDate, now, v.accountId, args.absolute) } : {}),
    budgets: config().budgets,
  };
  const names = Object.fromEntries(v.holdings.map(h => [h.symbol, config().dailyPage?.instruments?.[h.symbol]?.name ?? h.symbol]));
  const prices = watcherRows(readLevelObservations().observations, symbol => ({ symbol, currency: "USD", continuous: symbol.endsWith("=F") || symbol.endsWith("-USD") || symbol === "EURUSD=X", crypto: symbol.endsWith("-USD") }), now);
  // After the bell a US holding counts at its regular close, as on the site: the saved closes
  // replace the watcher's later trades, and the holdings' saved bars carry the settled close.
  const usHoldings = v.holdings.filter(h => !h.option && h.currency === "USD").map(h => h.symbol);
  for (const row of savedSessionCloses(now, undefined, usHoldings)) {
    const i = prices.findIndex(p => p.symbol === row.symbol && p.currency === "USD");
    if (i >= 0) prices[i] = row; else prices.push(row);
  }
  const histories = Object.fromEntries([...EURO_DOLLAR_RATES.map(symbol => {
    // Yahoo's pair lives with the tape's saved levels, not in the bar cache.
    const rows = symbol === "EURUSD=X" ? realHistory(symbol)?.bars ?? [] : bars(symbol);
    return [symbol, rows.map(({ date, close }) => ({ date, close }))];
  }), ...usHoldings.map(symbol => [symbol, bars(symbol).slice(-5).map(({ date, close }) => ({ date, close }))])]);
  if (!prices.some(p => p.symbol === "EURUSD=X" || p.symbol === "EURUSD")) {
    for (const sym of EURO_DOLLAR_RATES) {
      const rows = histories[sym] ?? [], last = rows.at(-1);
      if (last) prices.push({ symbol: sym, currency: "USD", price: last.close, at: last.date, source: "Saved close", label: "Snapshot" });
    }
  }
  const opening = await accountOpening(result, { prices, histories, names, euroCloses: statementEuroRates() }, now, v.accountId);
  return { ...result, ...opening };
}

type DatedFill = ReturnType<typeof combinedReadingFills>[number];
type SessionExecution = { fill?: DatedFill; trade?: FlexTrade; unresolvedOverlap?: boolean };

function scopedStatement(record: ReturnType<typeof flexTrades>, account?: string) {
  return account && record?.account === account ? currentFlexRecord(record) : undefined;
}

function statementExecutions(trades: FlexTrade[]) {
  const byId = new Map<string, FlexTrade[]>();
  for (const trade of trades) {
    if (!trade.execId) continue;
    const rows = byId.get(trade.execId) ?? [];
    rows.push(trade);
    byId.set(trade.execId, rows);
  }
  return byId;
}

function sameInstrument(a: { symbol: string; conId?: number; currency: string }, b: typeof a) {
  return a.currency === b.currency && (a.conId && b.conId ? a.conId === b.conId : a.symbol.replace(/\s+/g, "") === b.symbol.replace(/\s+/g, ""));
}

function sameExecution(fill: LiveFill, date: string | null, trade: FlexTrade) {
  const tradeDate = trade.time ? sessionClock(trade.time).date : trade.date;
  return date === tradeDate && sameInstrument(fill, trade) && fill.secType === trade.assetClass
    && fill.side === trade.side && Math.abs(fill.quantity) === trade.quantity && fill.price === trade.price;
}

function confirmedTrade(fill: LiveFill, date: string | null, byId: ReturnType<typeof statementExecutions>) {
  const matching = fill.execId ? byId.get(fill.execId) : undefined;
  return matching?.length === 1 && !matching[0]!.executionIssues && sameExecution(fill, date, matching[0]!) ? matching[0] : undefined;
}

function showCommission(trade?: FlexTrade) {
  return { commission: trade?.fees ?? null, ...(trade?.fees !== undefined ? { commissionCurrency: trade.commissionCurrency || trade.currency } : {}) };
}

function showLiveFill<T extends LiveFill>(fill: T, date: string | null, byId: ReturnType<typeof statementExecutions>) {
  const trade = confirmedTrade(fill, date, byId);
  return { ...fill, confirmation: trade ? "statement_confirmed" : "live_only", ...showCommission(trade) };
}

function showStatementTrade(t: FlexTrade) {
  return { date: t.date, symbol: t.symbol, side: t.side, quantity: t.quantity, price: t.price, currency: t.currency,
    ...(t.time ? { time: t.time } : {}), ...showCommission(t), ...(t.assignmentCash !== undefined ? { assignmentCash: t.assignmentCash } : {}) };
}

function completedSession(date: string, now: string, account?: string, absolute?: boolean) {
  const clock = sessionClock(now), minute = usRegularCloseMinute(date);
  const unavailable = (reason: string) => ({ date, fills: [], return: { pct: null, reason } });
  if (minute === undefined) return unavailable("No regular New York session is verified for that date.");
  if (date > clock.date || (date === clock.date && clock.minute < minute)) return unavailable("The New York session has not closed yet.");
  let previous: ReturnType<typeof previousUSClose>, closeAt: string;
  try { previous = previousUSClose(`${date}T12:00:00Z`); }
  catch { return unavailable("The prior regular New York close is unavailable."); }
  closeAt = previousUSClose(`${date}T23:00:00Z`).at;
  const utcThrough = new Date(Date.parse(`${date}T12:00:00Z`) + 864e5).toISOString().slice(0, 10);
  const readings = savedAccountReadings(account, previous.date, utcThrough);
  const savedFills = combinedReadingFills(readings);
  const statement = scopedStatement(flexTrades(previous.date, previous.at), account);
  const inWindow = (at: string) => previous.at < at && at <= closeAt;
  const statementFills = statement?.trades.filter(t => (previous.date <= t.date && t.date <= date) || (t.time && inWindow(t.time))) ?? [];
  const byId = statementExecutions(statementFills);
  const live = savedFills.filter(f => {
    const at = readingFillInstant(f);
    if (at) return inWindow(at);
    const witnesses = f.execId ? byId.get(f.execId) : undefined;
    return witnesses?.some(t => t.time && inWindow(t.time));
  });
  const sessionTrades = statementFills.filter(t => t.time ? inWindow(t.time) : previous.date <= t.date && t.date <= date);
  const confirmed = new Set<FlexTrade>();
  const executions: SessionExecution[] = live.map(fill => {
    const trade = confirmedTrade(fill, fill.date, byId);
    if (trade && (!trade.time || inWindow(trade.time))) { confirmed.add(trade); return { fill, trade }; }
    // Similar economic details alone cannot identify a statement execution. Retain
    // both witnesses in the output and avoid counting an uncertain overlap as extra P&L.
    const unresolvedOverlap = !!(fill.execId && byId.has(fill.execId))
      || sessionTrades.some(t => (!t.execId || !fill.execId) && sameExecution(fill, fill.date, t));
    return { fill, unresolvedOverlap };
  });
  for (const trade of sessionTrades) if (!confirmed.has(trade)) executions.push({ trade });
  const fills = executions.map(({ trade, fill }) => {
    if (trade) {
      const fields = trade.executionIssues;
      return { ...showStatementTrade(trade), ...(fill ? { time: fill.time, date: fill.date } : {}),
        ...(fields ? { unverifiedFields: fields, side: fields.includes("side") ? null : trade.side,
          quantity: fields.includes("quantity") ? null : trade.quantity, price: fields.includes("price") ? null : trade.price } : {}),
        confirmation: fields ? "statement_unverified" : "statement_confirmed" };
    }
    const { execId, conId, underlying, secType, ...row } = fill!;
    return { ...row, commission: null, confirmation: "live_only" };
  });
  const firstCoveredDate = statement?.firstCoveredDate ?? statement?.coveredFrom;
  const statementCovered = !!statement && !!firstCoveredDate && firstCoveredDate <= previous.date && date <= statement.coveredUntil
    && !statement.coverageGaps?.some(gap => gap.from <= date && previous.date <= gap.to);
  const statementCash = flexAccountCosts(account, date, date, statement);
  const caveats = [!statementCovered ? "Flex coverage for the close-to-close window is incomplete." : undefined,
    fills.some(f => f.confirmation === "live_only") ? "Flex has yet to confirm some fills." : undefined,
    fills.some(f => f.commission === null) ? "Some commissions are unavailable." : undefined].filter(Boolean);
  return { date, fills, ...(statementCash.length ? { statementCash } : {}), ...(caveats.length ? { note: caveats.join(" ") } : {}),
    return: sessionProfit({ account, date, closeAt, previous, readings, savedFills, statementFills, executions, statement, statementCovered, absolute }) };
}

function sessionProfit({ account, date, closeAt, previous, readings, savedFills, statementFills, executions, statement, statementCovered, absolute }: {
  account?: string; date: string; closeAt: string; previous: { date: string; at: string }; readings: LiveSnapshot[]; savedFills: DatedFill[];
  statementFills: FlexTrade[]; executions: SessionExecution[]; statement?: ReturnType<typeof scopedStatement>; statementCovered: boolean; absolute?: boolean;
}) {
  // Cash balances and external flows are not fully reconstructed here.
  const basis = "Positions-and-fills attribution from regular closes, dated exchange rates and known commissions; cash returns and flows are not included.";
  const unavailable = (reason: string) => ({ pct: null, priorClose: previous.date, basis, reason });
  const positive = (n: number | undefined): n is number => n !== undefined && Number.isFinite(n) && n > 0;
  const priorBook = flexClosingPositions(account, previous.date), closingBook = flexClosingPositions(account, date);
  const closingBooks = new Map([[previous.date, priorBook], [date, closingBook]]);
  const cashReports = [...(priorBook?.cashActivity ?? []), ...(statement?.cashActivity ?? [])];
  const priorCash = cashReports.flatMap(r => r.rows.filter(row => !row.day || row.day === previous.date));
  const cashCovered = cashReports.some(r => r.complete);
  const cashBetween = (from: string, through?: string) => priorCash.some(row => !row.at || row.at > from && (!through || row.at <= through));
  const postCloseCash = cashBetween(previous.at);
  const priorTimes = [...savedFills.filter(f => f.date === previous.date).map(readingFillInstant),
    ...statementFills.map(t => t.time)].filter((at): at is string => !!at && sessionClock(at).date === previous.date);
  const afterCloseTrades = priorTimes.some(at => at > previous.at);
  const uncertainPriorActivity = statementFills.some(t => t.date === previous.date && !t.time);
  const positionTransfers = priorCash.filter(row => row.positionTransfer).map(row => row.at);
  const positionChanges = [...priorTimes, ...positionTransfers];
  const closeInterval = (at: string): [string, string] => at < previous.at ? [at, previous.at] : [previous.at, at];
  const candidates = readings.filter(r => {
    if (sessionClock(r.fetchedAt).date !== previous.date || !/^[A-Z]{3}$/.test(r.baseCurrency)) return false;
    const [from, through] = closeInterval(r.fetchedAt);
    return from === through || !uncertainPriorActivity && !positionChanges.some(at => !at || from < at && at <= through);
  });
  const nearest = [...candidates.filter(r => r.fetchedAt >= previous.at), ...candidates.filter(r => r.fetchedAt < previous.at).reverse()];
  const exact = nearest[0]?.fetchedAt === previous.at ? nearest[0] : undefined;
  const flexPositions = priorBook?.positionsReported && !uncertainPriorActivity && !afterCloseTrades
    && !positionTransfers.some(at => !at || at > previous.at) ? priorBook : undefined;
  const currency = exact?.baseCurrency ?? flexPositions?.baseCurrency ?? nearest[0]?.baseCurrency;
  if (!currency || !/^[A-Z]{3}$/.test(currency)) return unavailable(`No saved account reading or Flex positions establish opening quantities at the ${previous.date} close.`);
  const nativeNav = [...(priorBook?.navs ?? []).filter(row => row.currency === currency).map(row => row.value),
    ...(statement?.navRows ?? []).filter(row => row.account === account && row.date === previous.date && row.reportingDay === previous.date && row.currency === currency).map(row => row.value)]
    .filter(positive);
  const nativeIssue = postCloseCash ? "Flex's end-of-day value can include a cash movement after the regular close or with an unknown time."
    : afterCloseTrades || uncertainPriorActivity ? "Flex's end-of-day value can include after-hours trades."
    : !cashCovered ? "Flex does not verify cash movements through the end of that day."
    : nativeNav.some(nav => nav !== nativeNav[0]) ? "Flex reports conflicting end-of-day values." : undefined;
  const hasNav = (r: LiveSnapshot) => r.netLiquidationAvailable !== false && r.baseCurrency === currency && positive(r.netLiquidation);
  const exactNav = exact && hasNav(exact) ? exact.netLiquidation : undefined;
  const verifiedNav = exactNav ?? (!nativeIssue ? nativeNav[0] : undefined);
  const repricing = verifiedNav === undefined && cashCovered
    ? nearest.find(r => hasNav(r) && !cashBetween(...closeInterval(r.fetchedAt))) : undefined;
  const reading = repricing ?? nearest[0];
  const positionBook = exact || repricing ? undefined : flexPositions;
  if (verifiedNav === undefined && !repricing) {
    return unavailable(`No verified account value at the ${previous.date} close. ${nativeIssue ?? "The saved reading lacks a usable value or there was a cash movement between it and the close."}`);
  }
  const positions = positionBook ? positionBook.positions.map(p => ({ ...p, marketValue: undefined }))
    : reading!.positions.map(p => ({ ...p, assetClass: p.secType, multiplier: p.option?.multiplier }));

  const sessionReadings = readings.filter(r => sessionClock(r.fetchedAt).date === date && r.baseCurrency === currency);
  const afterClose = sessionReadings.find(r => r.fetchedAt >= closeAt);
  if (!afterClose && !statementCovered) return unavailable("No saved reading at or after the requested close and no Flex statement covering the session's trades.");
  const sessionReading = afterClose ?? sessionReadings.at(-1);
  const fx = (from: string, reading?: LiveSnapshot) => {
    const rate = reading?.fx[from];
    return from === currency ? 1 : positive(rate) ? rate : undefined;
  };
  const tradeFx = (trade: FlexTrade | undefined, from: string, day: string) => trade?.pricingDate === day && trade.fxBaseCurrency === currency
    && trade.currency === from && positive(trade.fxRateToBase) ? trade.fxRateToBase : undefined;
  const datedFx = (from: string, day: string, reading?: LiveSnapshot) => {
    const book = closingBooks.get(day);
    const brokerRate = fx(from, reading)
      ?? (book?.wealth?.currency === currency && positive(book.wealth.fx[from]) ? book.wealth.fx[from] : undefined)
      ?? (book?.baseCurrency === currency ? book.positions.find(p => p.currency === from && positive(p.fxRateToBase))?.fxRateToBase : undefined)
      ?? statementFills.map(t => tradeFx(t, from, day)).find(positive);
    if (brokerRate !== undefined) return brokerRate;
    if ((from === "EUR" && currency === "USD") || (from === "USD" && currency === "EUR")) {
      for (const symbol of EURO_DOLLAR_RATES) {
        const rate = closingPrice(historyBars(symbol).find(b => b.date === day), false);
        if (rate?.verifiedRegularClose && rate.currency === "USD" && positive(rate.price)) return from === "EUR" ? rate.price : 1 / rate.price;
      }
    }
  };
  const close = (instrument: { symbol: string; currency: string; conId?: number }, day: string, assetClass: string) => {
    const marks = [
      ...(closingBooks.get(day)?.positions.filter(p => p.assetClass === assetClass && sameInstrument(p, instrument)).map(p => p.markPrice) ?? []),
      ...statementFills.filter(t => !t.executionIssues && t.pricingDate === day && t.assetClass === assetClass && sameInstrument(t, instrument)).map(t => t.closePrice),
    ].filter(p => positive(p) || (assetClass === "OPT" && p === 0));
    if (marks.length) return marks.every(p => p === marks[0]) ? { price: marks[0] } : { issue: "conflicting broker closes" };
    const bar = closingPrice(historyBars(instrument.symbol).find(b => b.date === day), false);
    if (bar?.verifiedRegularClose && bar.currency === instrument.currency && positive(bar.price)) {
      if (bar.adjustmentBasis === "unadjusted price; dividends unadjusted") return { price: bar.price };
      return { issue: "close has no verified as-traded basis" };
    }
    return {};
  };
  const splits = [...(statement?.corporateActions ?? []), ...(priorBook?.corporateActions ?? []), ...(closingBook?.corporateActions ?? [])]
    .filter(a => a.account === account && previous.date < a.date && a.date <= date);
  const crossesSplit = (p: { symbol: string; currency: string; conId?: number }) => splits.some(a => sameInstrument(a, p)
    || a.symbol === p.symbol && (!a.currency || a.currency === p.currency) || a.conId !== undefined && a.conId === p.conId);
  const omitted = new Set<string>(), missingOpening = new Set<string>();
  let openingValue = verifiedNav ?? repricing!.netLiquidation, heldProfit = 0, tradeProfit = 0, pricedLines = 0;
  for (const p of positions) {
    if (!p.quantity) continue;
    const start = close(p, previous.date, p.assetClass), startFx = datedFx(p.currency, previous.date, reading), multiplier = p.multiplier ?? (p.assetClass === "STK" ? 1 : undefined);
    if (verifiedNav === undefined) {
      if (start.price !== undefined && positive(startFx) && positive(multiplier) && p.marketValue !== undefined)
        openingValue += (p.quantity * multiplier * start.price - p.marketValue) * startFx;
      else missingOpening.add(`${p.symbol} (${start.issue ?? (start.price === undefined ? "prior close" : !positive(startFx) ? `${p.currency} FX` : "position value or multiplier")})`);
    }
    const end = close(p, date, p.assetClass), endFx = datedFx(p.currency, date, sessionReading);
    const issue = crossesSplit(p) ? "share split in the session" : start.issue ?? end.issue
      ?? (start.price === undefined ? "prior close" : end.price === undefined ? "session close" : !positive(startFx) ? `${p.currency} prior-close FX` : !positive(endFx) ? `${p.currency} FX` : !positive(multiplier) ? "contract multiplier" : undefined);
    if (issue) omitted.add(`${p.symbol} position (${issue})`);
    // Both endpoints are values in the account's currency, not a local price move at end FX.
    else { heldProfit += p.quantity * multiplier! * (end.price! * endFx! - start.price! * startFx!); pricedLines++; }
  }
  if (missingOpening.size) return unavailable(`Opening account value needs ${[...missingOpening].join(", ")}.`);
  if (!positive(openingValue)) return unavailable("The opening account value is unavailable or nonpositive.");

  const commissioned = new Set<string>();
  for (const { trade, fill, unresolvedOverlap } of executions) {
    const execution = trade ?? fill!;
    const type = trade?.assetClass ?? fill!.secType;
    const time = fill ? readingFillInstant(fill) : trade?.time;
    const label = `${execution.symbol || "Unidentified"} ${trade?.executionIssues?.includes("side") ? "" : `${execution.side.toLowerCase()} `}fill`;
    if (!time) { omitted.add(`${label} (execution time unavailable)`); continue; }
    if (time <= previous.at || time > closeAt) continue;
    const tradeDay = sessionClock(time).date;
    const feeId = trade?.execId ? `execution:${trade.execId}` : trade?.transactionID ? `transaction:${trade.transactionID}` : undefined;
    if (trade?.fees !== undefined && (!feeId || !commissioned.has(feeId))) {
      const commissionCurrency = trade.commissionCurrency || trade.currency;
      const feeReading = tradeDay === date ? sessionReading : tradeDay === previous.date ? reading : undefined;
      const commissionFx = trade.fees === 0 || commissionCurrency === currency ? 1
        : tradeFx(trade, commissionCurrency, tradeDay) ?? datedFx(commissionCurrency, tradeDay, feeReading);
      if (positive(commissionFx)) {
        tradeProfit += trade.fees * commissionFx;
        pricedLines++;
        if (feeId) commissioned.add(feeId);
      } else omitted.add(`${label} commission (${commissionCurrency || "currency"} FX)`);
    }
    if (trade?.executionIssues) { omitted.add(`${label} (unverified execution ${trade.executionIssues.join(", ")})`); continue; }
    if (unresolvedOverlap) {
      omitted.add(`${label} (overlap with Flex unresolved)`); continue;
    }
    const end = close(execution, date, type);
    const rate = execution.currency === currency ? 1 : tradeFx(trade, execution.currency, tradeDay) ?? datedFx(execution.currency, date, sessionReading);
    const multiplier = trade?.multiplier ?? positions.find(p => sameInstrument(p, execution))?.multiplier
      ?? sessionReading?.positions.find(p => sameInstrument(p, execution))?.option?.multiplier ?? (type === "STK" ? 1 : undefined);
    const issue = crossesSplit(execution) ? "share split in the session" : end.issue
      ?? (end.price === undefined ? "session close" : !positive(rate) ? `${execution.currency} FX` : !positive(multiplier) ? "contract multiplier" : undefined);
    if (issue) {
      omitted.add(`${label} (${issue})`);
    } else {
      tradeProfit += (execution.side === "SELL" ? -1 : 1) * Math.abs(execution.quantity) * multiplier! * (end.price! - execution.price) * rate!;
      pricedLines++;
    }
  }
  if (!pricedLines && omitted.size) return unavailable(`No profit lines could be priced. Missing ${[...omitted].join(", ")}.`);
  return { pct: round((heldProfit + tradeProfit) / openingValue * 100), openingAsOf: positionBook ? previous.date : reading!.fetchedAt, priorClose: previous.date, basis,
    heldPositionsPct: round(heldProfit / openingValue * 100), tradesPct: round(tradeProfit / openingValue * 100),
    ...(absolute ? { currency, heldPositionsProfit: round(heldProfit), tradesProfit: round(tradeProfit) } : {}),
    ...(omitted.size ? { reason: `Partial return. Missing ${[...omitted].join(", ")}.` } : {}) };
}

/** The stress watch's saved bitcoin perpetual price, when no current site observation exists: the
 * reading must be as fresh as the index perpetual rows, and the move uses the oldest mark 3.5 to 4.5 hours old. */
function savedBitcoinPerpetual(now: string) {
  try {
    const ms = Date.parse(now), state = readStressState(config().dataDir, ms), snap = state.subjects.BTC?.snapshot;
    if (!snap?.price || snap.readingAt === null || snap.readingAt - ms > 5000 || ms - snap.readingAt > 300_000) return undefined;
    const mark = state.marks.BTC.filter(m => ms - m.at >= 3.5 * 3_600_000 && ms - m.at <= 4.5 * 3_600_000).sort((a, b) => a.at - b.at)[0];
    return { price: snap.price, mark, source: { source: "Hyperliquid perpetual mark saved by the stress watch", asOf: new Date(snap.readingAt).toISOString(), price: snap.price,
      ...(mark ? { markAsOf: new Date(mark.at).toISOString(), markPrice: mark.price } : {}) } };
  } catch { return undefined; }
}

/** Outside the regular session without today's figure: the newest finished session from saved account
 * readings, and each stock holding's stored close that session against the stored close before it. */
function finishedSessionOpening(acct: Parameters<typeof todayReturn>[0]["account"], now: string, accountId?: string) {
  const date = previousUSClose(now).date, session = completedSession(date, now, accountId, false);
  const closes = (acct?.holdings ?? []).flatMap(h => {
    if (h.option || !h.weightPct) return [];
    const rows = bars(h.symbol), i = rows.findIndex(b => b.date === date), last = rows[i], prior = rows[i - 1];
    return last && prior && last.close > 0 && prior.close > 0 ? [{ symbol: h.symbol, pct: (last.close / prior.close - 1) * 100, priorDate: prior.date }] : [];
  }).sort((a, b) => Math.abs(b.pct) - Math.abs(a.pct)).slice(0, 2);
  return { date, session, closes };
}

async function accountOpening(acct: Parameters<typeof todayReturn>[0]["account"], inputs: Omit<Parameters<typeof todayReturn>[0], "account">, now: string, accountId?: string): Promise<{ openWith: string; openWithAsOf: string; openWithSources: unknown }> {
  const perpetuals = await withCachedData(() => hyperliquid.quotes(["SPY", "QQQ", "USO"]));
  const signed = (n: number) => `${n < 0 ? "−" : "+"}${Math.abs(n).toFixed(1)}%`;
  const unavailable = (label: string, row?: { at: string }) => `${label} current move unavailable (${row ? `saved price from ${row.at}` : "no saved price"})`;
  const moves = ([ ["SPY", "S&P 500"], ["QQQ", "Nasdaq 100"], ["USO", "oil fund"] ] as const).map(([sym, label]) => {
    const p = perpetuals?.[sym];
    if (p && "price" in p && p.changeSinceUsClosePct !== null && Date.parse(now) - Date.parse(p.at) >= -5000 && Date.parse(now) - Date.parse(p.at) <= 300_000)
      return `${sym === "USO" ? "oil" : label} perpetual ${signed(p.changeSinceUsClosePct)} since the last US close`;
    const oil = sym === "USO" ? inputs.prices.find(p => p.symbol === "CL=F" && p.currency === "USD") : undefined;
    const row = oil ?? inputs.prices.find(p => p.symbol === sym && p.currency === "USD");
    const name = oil ? "oil" : label, currentSession = quoteSession(now);
    const sessionMatches = row && (oil || quoteSession(row.at) === currentSession && ["regular", "premarket", "after_hours"].includes(currentSession));
    return row && sessionMatches && quoteAge(row, Date.parse(now)).current && sessionClock(row.at).date === sessionClock(now).date && typeof row.changePct === "number" && Number.isFinite(row.changePct)
      ? `${name} ${signed(row.changePct)}${currentSession === "after_hours" ? " after hours" : currentSession === "premarket" ? " premarket" : ""}` : unavailable(name, row);
  });
  const bitcoin = inputs.prices.filter(p => p.symbol === "BTC-USD" && p.currency === "USD").sort((a,b) => Date.parse(b.at) - Date.parse(a.at))[0];
  const bitcoinMove = bitcoin && quoteAge(bitcoin, Date.parse(now)).current && typeof bitcoin.changePct === "number" && Number.isFinite(bitcoin.changePct) ? bitcoin.changePct : undefined;
  const perpetual = bitcoinMove === undefined ? savedBitcoinPerpetual(now) : undefined;
  moves.push(bitcoinMove !== undefined ? `bitcoin ${signed(bitcoinMove)}`
    : perpetual ? `bitcoin perpetual ${perpetual.mark ? `${signed((perpetual.price / perpetual.mark.price - 1) * 100)} over the last 4 hours` : `$${Math.round(perpetual.price).toLocaleString("en-US")}, no move available`}`
    : unavailable("bitcoin", bitcoin));
  const day = todayReturn({ ...inputs, account: acct }, now);
  let finished: ReturnType<typeof finishedSessionOpening> | undefined;
  if (day.portfolioPct === null && quoteSession(now) !== "regular") {
    try { finished = finishedSessionOpening(acct, now, accountId); } catch { finished = undefined; }
    if (finished && finished.session.return.pct === null && !finished.closes.length) finished = undefined;
  }
  const sessionReturn = finished?.session.return;
  const session = sessionReturn && sessionReturn.pct !== null && sessionReturn.pct !== undefined ? { ...sessionReturn, pct: sessionReturn.pct } : undefined;
  const sessionNote = finished && "note" in finished.session ? finished.session.note : undefined;
  const holdings = acct?.holdings.flatMap(h => {
    const move = holdingToday(h, { prices: inputs.prices, account: acct, histories: inputs.histories }, now);
    return move?.freshness.state === "fresh" ? [{ symbol: h.symbol, ...move }] : [];
  }).sort((a,b) => Math.abs(b.pct) - Math.abs(a.pct)).slice(0, 2) ?? [];
  const leftOut = acct?.holdings.filter(h => h.weightPct !== 0 && holdingToday(h, { prices: inputs.prices, account: acct, histories: inputs.histories }, now)?.freshness.state !== "fresh").map(h => inputs.names[h.symbol] ?? h.symbol) ?? [];
  const plain = (text: string) => text.replace(/\. (?=[A-Z])/g, "; ").replace(/\.$/, "");
  const accountText = session && finished ? `${signed(session.pct)} from holdings and trades in the ${dateText(finished.date)} session${acct?.baseCurrency === "EUR" ? " in euros" : acct?.baseCurrency ? ` in ${acct.baseCurrency}` : ""} (cash and deposits not counted)`
    : day.portfolioPct === null ? `today unavailable (${plain(day.portfolioReason ?? "Fresh account return unavailable")})` : `${signed(day.portfolioPct)} today in euros`;
  // A finished session's closes replace today's moves, so nothing current is claimed or left out.
  const ledBy = finished ? `${finished.closes.length ? `, led at the close by ${finished.closes.map(h => `${inputs.names[h.symbol] ?? h.symbol} ${signed(h.pct)}`).join(" and ")}` : ""}${session && sessionNote ? `; ${plain(sessionNote)}` : ""}`
    : `${holdings.length ? `, led by ${holdings.map(h => `${inputs.names[h.symbol] ?? h.symbol} ${signed(h.pct)}`).join(" and ")}` : ""}${leftOut.length && !day.note?.includes("Leaves out") ? `; current holding moves left out: ${leftOut.join(", ")}` : ""}${day.note ? `; ${plain(day.note)}` : ""}`;
  return { openWith: `${moves.join(", ")}; your account ${accountText}${ledBy} (read as of ${now}).`, openWithAsOf: now,
    openWithSources: { indexes: "SPY and QQQ fund returns; perpetual-contract returns when supplied outside US hours", oil: "USO fund return or oil perpetual",
      bitcoin: bitcoinMove === undefined && perpetual ? perpetual.source : bitcoin ? { source: bitcoin.source, asOf: bitcoin.at } : "Fresh BTC-USD site observation unavailable",
      account: session && finished ? { asOf: acct?.asOf, session: finished.date, basis: session.basis, priorClose: session.priorClose, heldPositionsPct: session.heldPositionsPct, tradesPct: session.tradesPct, reason: day.portfolioReason }
        : { asOf: acct?.asOf, basis: "Same euro-denominated todayReturn and holdingToday calculations as the first page", reason: day.portfolioReason },
      holdings: finished ? finished.closes.map(h => ({ symbol: h.symbol, session: finished!.date, priorClose: h.priorDate })) : holdings.map(h => ({ symbol: h.symbol, asOf: h.at })), sitePrices: inputs.prices, perpetuals } };
}

/** MCP-only view; statement trade totals precede the legacy reader's 30-row cap. */
export async function accountMcp(args: Parameters<typeof account>[0]) {
  const full = await account(args);
  if (args.detail) return full;
  const trades = flexTrades(nyDate(new Date(Date.now() - 10 * 864e5).toISOString()));
  return accountOutput(full, false, trades?.trades.length);
}

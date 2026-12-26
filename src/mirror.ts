import type { FlexTrade } from "./data/flex";
import type { LiveFill } from "./data/ibkr";
import { callDirection, isIntent, originOf, type Idea } from "./store";

// The owner's own trading read back to them: what they did this week, and whether they traded a
// logged idea. A mirror for the conversation, never a rule. Plain functions over executions.

export type Trade = {
  execId?: string;
  multiplier?: number;
  /** Public provenance; native account identities remain in the private Flex reader. */
  accountLabel?: string;
  date: string;
  underlying: string;
  side: "BUY" | "SELL";
  assetClass: string;
  realizedBase: number;
  realizedAvailable?: boolean;
  symbol?: string;
  price?: number;
  quantity?: number;
  fees?: number;
  currency?: string;
  description?: string;
  valueBase?: number;
  openClose?: string;
  lotDetailAvailable?: boolean;
  /** For options: the exposure the execution adds (a bought call or sold put is long). */
  optionDirection?: Idea["direction"];
};

export const addDays = (day: string, n: number) => new Date(Date.parse(`${day.slice(0, 10)}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const dayGap = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 864e5;

/** Offset-bearing timestamps are instants; native IB date/time strings are already New York dates. */
export function tradingDay(value: string, fallback: string) {
  if (/T.*(?:Z|[+-]\d{2}:?\d{2})$/.test(value) && Number.isFinite(Date.parse(value)))
    return new Date(value).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  return value.match(/^(\d{4})-?(\d{2})-?(\d{2})/)?.slice(1).join("-") ?? fallback;
}

const decisionKey = (t: { date: string; symbol?: string; underlying?: string; side: string; assetClass: string; accountLabel?: string }) =>
  JSON.stringify([t.accountLabel, t.symbol ?? t.underlying, t.side, t.date, t.assetClass]);
function grouped<T>(rows: T[], key: (row: T) => string): T[][] {
  const groups = new Map<string, T[]>();
  for (const row of rows) { const k = key(row); groups.set(k, [...(groups.get(k) ?? []), row]); }
  return [...groups.values()];
}

/** Keep raw executions for coverage/reconciliation; decision statistics use these daily groups. */
export function aggregateTrades(rows: Trade[]): Trade[] {
  return grouped(rows.map(t => ({ ...t, date: tradingDay(t.date, t.date) })), decisionKey).map(xs => {
    const first = xs[0]!, quantitiesKnown = xs.every(t => t.quantity !== undefined && Number.isFinite(t.quantity) && t.quantity > 0);
    const quantity = quantitiesKnown ? xs.reduce((n, t) => n + t.quantity!, 0) : undefined;
    const price = xs.length === 1 ? first.price : quantity && xs.every(t => t.price !== undefined && Number.isFinite(t.price) && t.price > 0)
      ? xs.reduce((n, t) => n + t.price! * t.quantity!, 0) / quantity : undefined;
    return { ...first, quantity, price,
      fees: xs.every(t => t.fees !== undefined) ? xs.reduce((n, t) => n + t.fees!, 0) : undefined,
      valueBase: xs.every(t => t.valueBase !== undefined) ? xs.reduce((n, t) => n + t.valueBase!, 0) : undefined,
      realizedBase: xs.reduce((n, t) => n + t.realizedBase, 0), realizedAvailable: xs.every(t => t.realizedAvailable !== false),
      openClose: xs.every(t => t.openClose === first.openClose) ? first.openClose : undefined,
      lotDetailAvailable: xs.some(t => t.lotDetailAvailable === false) ? false : first.lotDetailAvailable };
  });
}

/** Direction of an option execution from its OCC symbol (…YYMMDD C|P strike) and side. */
export function optionDirection(symbol: string, side: Trade["side"]): Idea["direction"] | undefined {
  const right = symbol.replace(/\s+/g, "").match(/\d{6}([CP])\d{8}$/)?.[1];
  if (!right) return undefined;
  return (right === "C") === (side === "BUY") ? "long" : "short";
}

/** Unknown statement coverage cannot establish whether an unidentified saved fill is new. */
export type FillMerge = {
  status: "ambiguous_overlap";
  note: string;
  unmergedFills: (LiveFill & { date: string })[];
};

/** Preserve the dated coverage rule; use native execution identity when coverage is unknown. */
export function mergeTrades(flex: FlexTrade[], live: (LiveFill & { date?: string })[], today: string, flexCoveredUntil: string): { trades: Trade[]; tradeMerge?: FillMerge } {
  const make = (date: string, symbol: string, underlying: string, side: Trade["side"], assetClass: string, realizedBase: number): Trade => {
    const dir = assetClass === "OPT" ? optionDirection(symbol, side) : undefined;
    return { date, underlying, side, assetClass, realizedBase, ...(dir ? { optionDirection: dir } : {}) };
  };
  const fromFlex = flex.map((t) => ({ ...make(t.date, t.symbol, t.underlying, t.side, t.assetClass, t.realizedBase), execId: t.execId, multiplier: t.multiplier, symbol: t.symbol, price: t.price, quantity: t.quantity, fees: t.fees, currency: t.currency, description: t.description,
    valueBase: t.fxRateToBase && t.fxRateToBase > 0 ? t.quantity * t.price * t.fxRateToBase : undefined,
    ...(t.accountLabel ? { accountLabel: t.accountLabel } : {}), openClose: t.openClose, realizedAvailable: t.realizedAvailable, lotDetailAvailable: t.lotDetailAvailable }));
  const fromLive: Trade[] = [], unmergedFills: FillMerge["unmergedFills"] = [];
  for (const f of live) {
    const date = f.date ?? tradingDay(f.time, today);
    if (date <= flexCoveredUntil) continue;
    const side = f.side === "SELL" ? "SELL" : "BUY";
    if (!flexCoveredUntil && flex.length) {
      const matching = f.execId ? flex.filter(t => t.execId === f.execId) : [];
      // An ID match with contradictory native details is evidence of a conflict, not a
      // verified duplicate. Similar date/price/size alone never certifies identity.
      if (matching.length && matching.every(t => t.date === date && t.symbol === f.symbol && t.underlying === (f.underlying || f.symbol)
        && t.side === side && t.assetClass === f.secType && t.quantity === f.quantity && t.price === f.price && t.currency === f.currency)) continue;
      if (!f.execId || flex.some(t => !t.execId || t.execId === f.execId)) {
        unmergedFills.push({ ...f, date }); continue;
      }
    }
    fromLive.push({ ...make(date, f.symbol, f.underlying || f.symbol, side, f.secType, 0), execId: f.execId, symbol: f.symbol, price: f.price, quantity: Math.abs(f.quantity), currency: f.currency, realizedAvailable: false });
  }
  return { trades: [...fromFlex, ...fromLive], ...(unmergedFills.length ? { tradeMerge: {
    status: "ambiguous_overlap" as const,
    note: "Statement coverage is unknown; saved fills without a verified distinct execution identity may overlap the statement. Merged execution count and totals are unavailable; other summaries use only unambiguous executions. Unmerged fill evidence is retained.",
    unmergedFills,
  } } : {}) };
}

/** Convenience for dated/identity-resolved callers; public mirrors retain merge evidence too. */
export function toTrades(flex: FlexTrade[], live: LiveFill[], today: string, flexCoveredUntil: string): Trade[] {
  return mergeTrades(flex, live, today, flexCoveredUntil).trades;
}

const windowMerge = (merge: FillMerge | undefined, included: (date: string) => boolean): FillMerge | undefined => {
  const unmergedFills = merge?.unmergedFills.filter(f => included(f.date));
  return unmergedFills?.length ? { ...merge!, unmergedFills } : undefined;
};

/**
 * Does this execution act on the idea's direction? Shares by side; options by the exposure they add,
 * except a covered call, whose own leg is the call sold against the shares.
 */
const matches = (t: Trade, idea: Pick<Idea, "symbol" | "direction" | "action">) => {
  if (t.underlying !== idea.symbol) return false;
  if (t.assetClass !== "OPT") return t.side === (callDirection(idea) === "short" ? "SELL" : "BUY");
  return t.optionDirection === (/covered/i.test(idea.action) ? "short" : idea.direction);
};

/**
 * Candidate matches in the 3 days before logging or the 5 after. Date-only executions
 * cannot establish ordering within a day, or causal attribution. Undefined while coverage is open.
 */
export function actedOn(idea: Pick<Idea, "symbol" | "direction" | "action" | "createdAt">, trades: Trade[], coveredUntil: string): "candidate_match" | "no" | undefined {
  const day = new Date(idea.createdAt).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  const hits = trades.filter((t) => matches(t, idea) && t.date >= addDays(day, -3) && t.date <= addDays(day, 5));
  if (hits.length) return "candidate_match";
  return coveredUntil >= addDays(day, 5) ? "no" : undefined;
}

export function weekMirror(trades: Trade[], since: string, navBase: number | undefined, ideas: Idea[], coveredUntil: string, merge?: FillMerge) {
  const recent = trades.filter((t) => t.date >= since);
  const fillMerge = windowMerge(merge, date => date >= since);
  const shares = recent.filter((t) => t.assetClass !== "OPT");
  const names = (xs: Trade[], side: Trade["side"]) => [...new Set(xs.filter((t) => t.side === side).map((t) => t.underlying))];
  const dates = (s: string, side: Trade["side"]) => shares.filter((t) => t.underlying === s && t.side === side).map((t) => t.date);
  const realized = recent.reduce((a, t) => a + t.realizedBase, 0);
  const checked = ideas.filter((i) => i.createdAt.slice(0, 10) >= since && originOf(i) !== "desk" && !isIntent(i));
  const acted = checked.map((i) => actedOn(i, trades, coveredUntil));
  return {
    since,
    tradeDataThrough: coveredUntil,
    executions: fillMerge ? null : recent.length,
    ...(fillMerge ? { observedExecutions: recent.length, fillMerge } : {}),
    bought: names(recent, "BUY"),
    sold: names(recent, "SELL"),
    // Shares bought and sold within five days; option spreads open with a buy and a sell, so they're excluded.
    quickRoundTrips: names(shares, "BUY").filter((s) => dates(s, "BUY").some((b) => dates(s, "SELL").some((x) => dayGap(b, x) <= 5))),
    ...(navBase && !fillMerge ? { realizedPctNav: Math.round((realized / navBase) * 10_000) / 100 } : {}),
    ideasChecked: checked.length,
    candidateMatches: acted.filter((a) => a === "candidate_match").length,
  };
}

export type MirrorPeriod = "30d" | "90d" | "all";
const pctRound = (n: number) => Math.round(n * 100) / 100;
const mean = (xs: number[]) => xs.length ? pctRound(xs.reduce((a, x) => a + x, 0) / xs.length) : undefined;
const median = (xs: number[]) => {
  const s = xs.toSorted((a, b) => a - b), n = s.length;
  return n ? (s[Math.floor((n - 1) / 2)]! + s[Math.floor(n / 2)]!) / 2 : undefined;
};

/** Daily decisions, with outcomes reconstructed from the broker's matched FIFO lot detail. */
export function periodMirror(input: {
  period: MirrorPeriod; detail?: boolean; today: string; trades: Trade[]; closedLots: import("./data/flex").ClosedLot[];
  coveredFrom?: string; coveredUntil: string; firstTradeDate?: string; tradeMerge?: FillMerge; coverageGaps?: import("./data/flex").FlexCoverageGap[];
  navBase?: number; navAsOf?: string; baseCurrency?: string; history: (symbol: string) => import("./data/bars").Bar[];
}) {
  const { period, today, history } = input;
  const since = period === "all" ? input.firstTradeDate ?? input.coveredFrom ?? today : addDays(today, period === "30d" ? -29 : -89);
  const trades = input.trades.map(t => ({ ...t, date: tradingDay(t.date, today) })).filter((t) => t.date >= since && t.date <= today);
  const fillMerge = windowMerge(input.tradeMerge, date => date >= since && date <= today);
  const rawLots = input.closedLots.filter((t) => t.date >= since && t.date <= today);
  const decisions = aggregateTrades(trades);
  // A sale can close several opening lots. Sum profit and basis before computing its return;
  // quantity-weight holding ages so a tiny old lot cannot dominate the decision's age.
  const lots = grouped(rawLots, decisionKey).map(xs => {
    const first = xs[0]!;
    if (xs.length === 1) return { ...first, holdingDays: first.opened && first.opened <= first.date ? dayGap(first.date, first.opened) : undefined };
    const realizedBase = xs.every(l => l.realizedBase !== undefined) ? xs.reduce((n, l) => n + l.realizedBase!, 0) : undefined;
    const basis = xs.map(l => l.costBase ?? (l.returnPct && l.realizedBase !== undefined ? Math.abs(l.realizedBase / l.returnPct * 100) : undefined));
    const cost = basis.every(n => n !== undefined && n > 0) ? basis.reduce<number>((n, x) => n + x!, 0) : undefined;
    const quantity = xs.every(l => l.quantity !== undefined && l.quantity > 0) ? xs.reduce((n, l) => n + l.quantity!, 0) : undefined;
    const holdingDays = quantity && xs.every(l => l.opened && l.opened <= l.date)
      ? xs.reduce((n, l) => n + dayGap(l.date, l.opened!) * l.quantity!, 0) / quantity : undefined;
    return { ...first, realizedBase, returnPct: cost && realizedBase !== undefined ? realizedBase / cost * 100 : undefined, holdingDays };
  });
  const outcome = (l: typeof lots[number]) => l.realizedBase ?? l.returnPct;
  const winners = lots.filter((l) => (outcome(l) ?? 0) > 0), losers = lots.filter((l) => (outcome(l) ?? 0) < 0);
  const known = lots.filter((l) => outcome(l) !== undefined);
  const holding = (l: typeof lots[number]) => {
    const n = l.holdingDays;
    return n !== undefined && Number.isFinite(n) ? n : undefined;
  };
  const days = (ls: typeof lots) => ls.map(holding).filter((x): x is number => x !== undefined);
  const returns = (ls: typeof lots) => ls.map((l) => l.returnPct).filter((x): x is number => x !== undefined);
  const quick = lots.filter((l) => l.assetClass === "STK" && l.side === "SELL" && holding(l) !== undefined && holding(l)! <= 5);
  const navPct = (xs: { realizedBase?: number; realizedAvailable?: boolean }[]) => input.coveredFrom && input.coveredUntil && input.navBase && input.navBase > 0 && xs.every((t) => t.realizedBase !== undefined && t.realizedAvailable !== false)
    ? pctRound(xs.reduce((a, t) => a + t.realizedBase!, 0) / input.navBase * 100) : undefined;
  const benchmark = history("SPY").filter((b) => b.date <= today && b.complete !== false);
  const sessions = benchmark.map((b) => b.date), bench = new Map(benchmark.map((b) => [b.date, b.close]));
  const memo = new Map<string, Map<string, number>>();
  const closes = (symbol: string) => {
    if (!memo.has(symbol)) memo.set(symbol, new Map(history(symbol).filter((b) => b.date <= today && b.complete !== false).map((b) => [b.date, b.close])));
    return memo.get(symbol)!;
  };
  const positive = (x: number | undefined): x is number => x !== undefined && Number.isFinite(x) && x > 0;
  const allPresent = (dates: string[], b: Map<string, number>) => dates.every((d) => positive(b.get(d)));
  const buysAfterRun: { symbol: string; date: string; prior20Pct: number; status: string; pct20?: number; spyPct20?: number; vsSpyPp20?: number; through?: string }[] = [];
  const soldEarly: { symbol: string; date: string; risePct: number; peakDate: string; sessionsObserved: number; complete: boolean }[] = [];
  const coverage = { buys: 0, buyLookbackMissing: 0, buyOutcomePending: 0, buyOutcomeMissing: 0,
    closingShareSells: 0, sellPriceMissing: 0, sellFuturePending: 0, sellFutureMissing: 0, sellComplete: 0 };
  for (const t of decisions.filter((t) => t.assetClass === "STK")) {
    const symbol = t.symbol ?? t.underlying, b = closes(symbol);
    if (t.side === "BUY" && t.openClose === "O") {
      coverage.buys++;
      const prior = sessions.findLastIndex((d) => d < t.date), past = sessions.slice(Math.max(0, prior - 20), prior + 1);
      if (past.length !== 21 || !allPresent(past, b)) { coverage.buyLookbackMissing++; continue; }
      const prior20Pct = (b.get(past.at(-1)!)! / b.get(past[0]!)! - 1) * 100;
      if (prior20Pct <= 20 + 1e-9) continue;
      // Both instruments share the trade-day close; intraday fills cannot supply a simultaneous SPY mark.
      const start = sessions.indexOf(t.date), window = start < 0 ? [] : sessions.slice(start, start + 21);
      const row: typeof buysAfterRun[number] = { symbol, date: t.date, prior20Pct: pctRound(prior20Pct), status: "unavailable" };
      if (start < 0) { coverage.buyOutcomeMissing++; row.status = "missing trade-day session"; }
      else if (window.length !== 21) { coverage.buyOutcomePending++; row.status = "pending 20 sessions"; }
      else if (!allPresent(window, b) || !allPresent(window, bench)) { coverage.buyOutcomeMissing++; row.status = "missing closes"; }
      else {
        const end = window.at(-1)!;
        const pct = (b.get(end)! / b.get(t.date)! - 1) * 100, spyPct = (bench.get(end)! / bench.get(t.date)! - 1) * 100;
        Object.assign(row, { status: "observed", pct20: pctRound(pct), spyPct20: pctRound(spyPct), vsSpyPp20: pctRound(pct - spyPct), through: end });
      }
      buysAfterRun.push(row);
    }
    if (t.side === "SELL" && t.openClose === "C") {
      coverage.closingShareSells++;
      if (!positive(t.price)) { coverage.sellPriceMissing++; continue; }
      if (!bench.has(t.date)) { coverage.sellFutureMissing++; continue; }
      const future = sessions.filter((d) => d > t.date).slice(0, 60);
      const observed = future.filter((d) => positive(b.get(d)));
      const complete = future.length === 60 && observed.length === 60;
      if (future.length < 60) coverage.sellFuturePending++;
      if (observed.length !== future.length || !future.length && !sessions.length) coverage.sellFutureMissing++;
      if (complete) coverage.sellComplete++;
      const peakDate = observed.reduce<string | undefined>((best, d) => !best || b.get(d)! > b.get(best)! ? d : best, undefined);
      const rise = peakDate ? (b.get(peakDate)! / t.price - 1) * 100 : undefined;
      // A qualifying observed move is evidence even while the rest of the 60-session window is pending.
      if (peakDate && rise !== undefined && rise > 15 + 1e-9) soldEarly.push({ symbol, date: t.date, risePct: pctRound(rise), peakDate, sessionsObserved: observed.length, complete });
    }
  }
  const sales = decisions.filter(t => t.assetClass === "STK" && t.side === "SELL" && t.openClose === "C").map(t => {
    const symbol = t.symbol ?? t.underlying, prices = closes(symbol);
    const latest = [...prices].filter(([date, close]) => date >= t.date && positive(close)).at(-1);
    const change = (price?: number) => positive(t.price) && positive(price) ? (price / t.price - 1) * 100 : undefined;
    const checkpoint = (n: number) => {
      const saleSessionKnown = bench.has(t.date);
      const dates = sessions.filter(d => d > t.date), date = saleSessionKnown ? dates[n - 1] : undefined;
      const price = date ? prices.get(date) : undefined;
      return { sessions: n, date, price, changePct: change(price),
        status: !saleSessionKnown ? "missing sale session" : !date ? "pending" : !positive(price) || !positive(t.price) ? "missing price" : "observed" };
    };
    return { symbol, name: t.description || undefined, date: t.date, soldPrice: t.price, quantity: t.quantity, fees: t.fees, currency: t.currency,
      saleValueBase: t.valueBase, currentPrice: latest?.[1], priceAsOf: latest?.[0], changePct: change(latest?.[1]),
      after20: checkpoint(20), after60: checkpoint(60) };
  }).toSorted((a, b) => b.date.localeCompare(a.date) || a.symbol.localeCompare(b.symbol));
  const saleSummary = (read: (r: typeof sales[number]) => number | undefined) => {
    const observed = sales.filter(r => read(r) !== undefined), weighted = observed.filter(r => positive(r.saleValueBase));
    const weight = weighted.reduce((n, r) => n + r.saleValueBase!, 0);
    return { higher: observed.filter(r => read(r)! > 1e-9).length, lower: observed.filter(r => read(r)! < -1e-9).length,
      flat: observed.filter(r => Math.abs(read(r)!) <= 1e-9).length, observed: observed.length, missing: sales.length - observed.length,
      sizeWeightedAvgChangePct: weight ? pctRound(weighted.reduce((n, r) => n + read(r)! * r.saleValueBase!, 0) / weight) : undefined,
      weightedSamples: weighted.length, weightMissing: observed.length - weighted.length };
  };
  const saleFollowThrough = { total: sales.length, current: saleSummary(r => r.changePct),
    after20: saleSummary(r => r.after20.status === "observed" ? r.after20.changePct : undefined),
    after60: saleSummary(r => r.after60.status === "observed" ? r.after60.changePct : undefined),
    definition: "Daily closing price change from the quantity-weighted sale price. Checkpoints are exactly the 20th and 60th SPY sessions after sale day, not peaks. Averages are weighted by gross sale value in statement base currency at execution FX, excluding missing prices/weights. Current means latest cached close on or after sale day, with its date retained." };
  const realizedBySymbol = grouped(trades.filter(t => t.openClose === "C"), t => t.underlying).map(xs => {
    const reported = xs.filter(t => t.realizedAvailable !== false), reportedRealizedBase = reported.reduce((n, t) => n + t.realizedBase, 0);
    return { symbol: xs[0]!.underlying, name: xs.find(t => t.assetClass === "STK" && t.description)?.description,
      reportedRealizedBase: reported.length ? reportedRealizedBase : undefined,
      reportedRealizedPctNav: reported.length && input.navBase && input.navBase > 0 ? pctRound(reportedRealizedBase / input.navBase * 100) : undefined,
      complete: reported.length === xs.length && !fillMerge, decisions: aggregateTrades(xs).length };
  }).toSorted((a, b) => Math.abs(b.reportedRealizedBase ?? 0) - Math.abs(a.reportedRealizedBase ?? 0) || a.symbol.localeCompare(b.symbol));
  const completedBuys = buysAfterRun.filter((r) => r.status === "observed");
  // Display examples only; every aggregate above/below still uses the complete period.
  const recentFirst = (a: { date: string; symbol: string }, b: { date: string; symbol: string }) => b.date.localeCompare(a.date) || a.symbol.localeCompare(b.symbol);
  const buyRows = input.detail ? buysAfterRun : [...new Set([
    ...completedBuys.toSorted((a, b) => b.vsSpyPp20! - a.vsSpyPp20!).slice(0, 2),
    ...completedBuys.toSorted((a, b) => a.vsSpyPp20! - b.vsSpyPp20!).slice(0, 2),
    ...buysAfterRun.toSorted(recentFirst).slice(0, 2),
  ])].toSorted(recentFirst);
  const sellRows = input.detail ? soldEarly : [...new Set([
    ...soldEarly.toSorted((a, b) => b.risePct - a.risePct).slice(0, 2),
    ...soldEarly.toSorted(recentFirst).slice(0, 2),
  ])].toSorted(recentFirst);
  const closedExecs = trades.filter((t) => t.openClose === "C");
  const sum = (xs: { realizedBase?: number }[]) => xs.reduce((a, t) => a + (t.realizedBase ?? 0), 0);
  const hindsightBestClose60 = { hindsightOnly: true, definition: "HINDSIGHT ONLY: best daily close in the next 60 SPY sessions, excluding sale day, compared with the quantity-weighted sale price; rows qualify above 15%. Not an achievable exit or fixed-horizon result.",
    count: soldEarly.length, rows: sellRows, rowsShown: sellRows.length, rowsOmitted: soldEarly.length - sellRows.length,
    selection: input.detail ? "All matching rows." : "Up to two largest hindsight rises and two most recent sales; overlapping examples shown once." };
  return {
    period, since, through: today, rowDetail: input.detail ? "full" : "examples",
    realizedPctNav: input.coveredFrom && input.coveredFrom <= since && input.coveredUntil >= today ? navPct(trades) : undefined,
    reportedRealizedPctNav: navPct(trades.filter((t) => t.realizedAvailable !== false)),
    outcomes: { unit: "closed trade per symbol, side and New York day", closedLots: lots.length, winners: winners.length, losers: losers.length,
      flat: known.length - winners.length - losers.length, winRatePct: known.length ? pctRound(winners.length / known.length * 100) : undefined,
      avgWinningPct: mean(returns(winners)), avgLosingPct: mean(returns(losers)),
      winningReturnSamples: returns(winners).length, losingReturnSamples: returns(losers).length,
      medianHoldingDays: median(days(lots)), holdingSamples: days(lots).length,
      medianWinnerHoldingDays: median(days(winners)), medianLoserHoldingDays: median(days(losers)),
      winnerHoldingSamples: days(winners).length, loserHoldingSamples: days(losers).length },
    quickRoundTrips: { unit: "long share sale decisions with quantity-weighted holding age within 5 calendar days", count: quick.length, realizedPctNav: navPct(quick) },
    buysAfterRun: { count: buysAfterRun.length, observed20: completedBuys.length,
      avgPct20: mean(completedBuys.map((r) => r.pct20!)), avgSpyPct20: mean(completedBuys.map((r) => r.spyPct20!)),
      avgVsSpyPp20: mean(completedBuys.map((r) => r.vsSpyPp20!)), rows: buyRows,
      rowsShown: buyRows.length, rowsOmitted: buysAfterRun.length - buyRows.length,
      selection: input.detail ? "All matching rows." : "Up to two largest and two smallest observed 20-session returns versus SPY, plus two most recent buys; overlapping examples shown once. A sample, not the distribution." },
    hindsightBestClose60,
    // Deprecated alias for desk clients; no site renderer uses hindsight to judge sales.
    soldEarly: hindsightBestClose60,
    sales, saleFollowThrough, realizedBySymbol, baseCurrency: input.baseCurrency,
    coverage: { decisions: decisions.length, rawClosedLots: rawLots.length, firstTradeDate: input.firstTradeDate, statementFrom: input.coveredFrom, statementThrough: input.coveredUntil,
      ...(input.coverageGaps?.length ? { coverageGaps: input.coverageGaps } : {}),
      windowStartsBeforeStatement: !input.coveredFrom || since < input.coveredFrom,
      statementEndsBeforeWindow: !input.coveredUntil || input.coveredUntil < today,
      benchmarkFrom: sessions[0], benchmarkThrough: sessions.at(-1), navAsOf: input.navAsOf,
      executions: fillMerge ? null : trades.length,
      ...(fillMerge ? { observedExecutions: trades.length, fillMerge } : {}),
      closedExecutions: closedExecs.length,
      closedExecutionsWithoutLotDetail: closedExecs.filter((t) => t.lotDetailAvailable === false).length,
      realizedMissing: trades.filter((t) => t.realizedAvailable === false).length,
      lotOutcomeMissing: lots.length - known.length, lotBasisMissing: lots.filter((l) => l.returnPct === undefined).length,
      lotOpeningDateMissing: lots.filter((l) => holding(l) === undefined).length,
      closedLotPnlReconciles: closedExecs.every((t) => t.realizedAvailable !== false) && lots.every((l) => l.realizedBase !== undefined)
        ? Math.abs(sum(closedExecs) - sum(lots)) < 0.01 : undefined,
      shareExecutionsWithoutOpenClose: trades.filter((t) => t.assetClass === "STK" && !["O", "C"].includes(t.openClose ?? "")).length,
      ...coverage },
    method: "All counts and summaries use every matching observation in the period. Default rows are selected examples; scoreboard with the same period and detail=true returns the complete lists. Realized P&L is the broker's FIFO result divided by current NAV, not account return or TWR; uncovered statement days or live fills without reported P&L make the complete total unavailable; reportedRealizedPctNav includes only reported executions through statementThrough. Executions are grouped by symbol, side and New York trading day, with quantity-weighted price and summed quantity and reported fees. Closed FIFO lots are grouped on the same key; closedLots retains its legacy name but counts closed decisions. Win rate includes flat decisions; each decision return is summed reported P&L / summed absolute lot cost basis, averaged equally across decisions. Holding age per decision is quantity-weighted across its lots in calendar days; the displayed typical age is the median of decisions. Price patterns cover opening share buys and closing share sells only, not options or short-cover buys. The run uses 20 SPY sessions ending before the buy date; subsequent share and SPY price returns share the trade-day close and the next 20 sessions. Hindsight-only peaks use the quantity-weighted sale price and daily closes in the next 60 SPY sessions, excluding the sale day. Sales compare that same sale price with the latest available cached close, whose date is retained; it may precede today. Closes are source prices, not dividend/FX-adjusted total returns. Missing closes and unfinished windows are counted; no absent observation is a zero. Raw execution coverage and realized totals retain their original units; outcome and pattern counts use daily decisions. Missing quantity or basis makes the affected weighted statistic unavailable. Since-start means the available current-account statement, not lifetime history. Scoreboard excludes predecessor accounts until their portfolio value is reconstructed; the separate trading pack uses the full allowlisted history.",
  };
}

import { config } from "../config";
import { cachedDataOnly } from "../data/access";
import { barHistoryStatus, bars, type Bar } from "../data/bars";
import { currentFlexRecord, flexClosingPositions, flexPositions, flexTrades } from "../data/flex";
import { flexRevision, startFlexRefresh } from "../data/flex-refresh";
import { liveSnapshot, type LiveSnapshot } from "../data/ibkr";
import { establishedAccount, isUSPrimaryListing, lastAccountReading, readingNewerThanStatement, recentAccountFills, statementDate } from "../data/account-readings";
import { restingOrdersView } from "../data/resting-orders";
import { earnings } from "../data/marketdata";
import { earningsWindow } from "../data/earnings";
import { settledUSSessionDate, sessionClock, usRegularCloseMinute } from "../data/volume";
import { round } from "../calc/indicators";
import { type Strategy } from "../calc/options";
import { nyDate } from "../grade";
import { mergeTrades } from "../mirror";
import { type Idea } from "../store";


// Tool implementations. Each returns plain data; the model does the judging.

function closingPrice(bar?: Bar | null, detail = true) {
  const evidence = bar ? { date: bar.date, price: bar.close, source: bar.provenance?.source ?? "unknown",
    adjustmentBasis: bar.provenance?.adjustment ?? "unknown", session: bar.provenance?.session ?? "unknown",
    currency: bar.provenance?.currency ?? null, fetchedAt: bar.provenance?.fetchedAt ?? null,
    verifiedRegularClose: bar.complete !== false && bar.provenance?.session === "regular" && !!bar.provenance?.source && bar.provenance.source !== "local-history-unknown" && !!bar.provenance.adjustment && bar.provenance.adjustment !== "unknown",
    complete: bar.complete !== false, volumeComplete: bar.volumeComplete === true, volumeBasis: bar.provenance?.volumeBasis ?? "unknown" } : null;
  return detail || !evidence ? evidence : { ...evidence, fetchedAt: undefined, volumeBasis: undefined };
}
function followThroughPrice(bar: Bar | undefined, detail: boolean) {
  const evidence = closingPrice(bar);
  if (!evidence || detail) return evidence;
  // Keep the dated price, source, units and verification flags beside every signal.
  // Fetch and volume provenance is available on detail, without repeating it on every idea.
  const { fetchedAt, volumeComplete, volumeBasis, ...summary } = evidence;
  return summary;
}
/** The mark in an account snapshot is independent of the dated daily closing price. */
function dateCoverage(dates: string[], detail = false) {
  return detail ? dates : dates.length ? { count: dates.length, first: dates[0]!, last: dates.at(-1)! } : { count: 0 };
}
function dailyHistory(symbol: string, detail = false) {
  const status = barHistoryStatus(symbol, bars(config().benchmark).map(b => b.date));
  const mixed = status.sources.length > 1 || status.adjustmentBases.length > 1;
  const calendar = "calendarVerified" in status && status.calendarVerified === false
    ? { calendarVerified: false, calendarBasis: status.calendarBasis } : undefined;
  const unverifiedCalendar = !!calendar;
  return { ...(detail ? { ...status, latest: undefined } : { asOf: status.asOf, completeBars: status.completeBars,
      ...(mixed ? { sources: status.sources, adjustmentBases: status.adjustmentBases } : {}) }),
    ...calendar,
    expectedThrough: unverifiedCalendar ? null : settledUSSessionDate(), closingPrice: closingPrice(status.latest, detail),
    missingSessions: dateCoverage(status.missingSessions, detail), incompleteDates: dateCoverage(status.incompleteDates, detail),
    coverage: (unverifiedCalendar ? `Non-US venue calendar unverified; complete coverage cannot be established. ${status.asOf === null ? "No complete daily history; " : ""}${status.incompleteDates.length} partial daily observation${status.incompleteDates.length === 1 ? "" : "s"} excluded.` : status.asOf !== null && !status.missingSessions.length && !status.incompleteDates.length ? "Complete daily history." : `${status.asOf === null ? "No complete daily history; " : ""}${status.missingSessions.length} missing benchmark session${status.missingSessions.length === 1 ? "" : "s"}; ${status.incompleteDates.length} partial daily observation${status.incompleteDates.length === 1 ? "" : "s"} excluded.`)
      + (mixed ? " History sources or adjustment bases differ; use detail for full evidence." : "") };
}

/** Only hoist facts shared by every available close. Missing prices stay null; differences stay local. */
function sharedClosingPrices<T extends { dailyHistory: { closingPrice: ReturnType<typeof closingPrice> } }>(rows: T[]) {
  const prices = rows.flatMap(row => row.dailyHistory.closingPrice ? [row.dailyHistory.closingPrice] : []);
  const defaults: Partial<NonNullable<ReturnType<typeof closingPrice>>> = {};
  for (const field of ["source", "adjustmentBasis", "session", "currency", "fetchedAt", "verifiedRegularClose", "complete", "volumeComplete", "volumeBasis"] as const) {
    const value = prices[0]?.[field];
    if (value !== undefined && prices.every(price => price[field] === value)) Object.assign(defaults, { [field]: value });
  }
  return {
    closingPriceDefaults: defaults,
    closingPriceBasis: "Merge closingPriceDefaults with each non-null rows[].dailyHistory.closingPrice; row fields take precedence.",
    rows: rows.map(row => {
      const price = row.dailyHistory.closingPrice;
      const local: Partial<NonNullable<typeof price>> | null = price ? { ...price } : null;
      if (local) for (const field of Object.keys(defaults) as (keyof typeof defaults)[]) delete local[field];
      return { ...row, dailyHistory: { ...row.dailyHistory, closingPrice: local } };
    }),
  };
}

// ---------- account ----------

export type Holding = {
  symbol: string;
  assetClass: string;
  currency: string;
  quantity: number;
  weightPct: number | null;
  weightUnavailable?: string;
  last?: number;
  unrealizedPct?: number;
  markAsOf?: string;
  markBasis?: string;
  markNote?: string;
  option?: { underlying: string; right: string; strike: number; expiry: string; multiplier: number };
};

type AccountView = {
  accountId?: string;
  wealthSnapshot?: LiveSnapshot;
  source: "ibkr_live" | "ibkr_last_live" | "flex_eod";
  asOf: string;
  note?: string;
  baseCurrency: string;
  /** Currency -> base-currency rate, for converting USD premiums into NAV share. */
  fxToBase: Record<string, number>;
  navBase?: number;
  cashPct?: number;
  /** Each currency's cash as a share of NAV, so Today's return can move dollar cash with the euro. */
  cashPctByCurrency?: Record<string, number>;
  investedPct: number | null;
  holdings: Holding[];
  fillsToday: LiveSnapshot["fills"];
  readingFills?: ReturnType<typeof recentAccountFills>;
  readingFillsAsOf?: string;
  restingOrders: ReturnType<typeof restingOrdersView>;
  valuationNote?: string;
};

let liveCache: { at: number; view: AccountView; flexRevision: string } | undefined;

/** A reading's cash per currency as a share of NAV; absent when any currency lacks a rate. */
export function cashPctByCurrency(s: Pick<LiveSnapshot, "cashByCurrency" | "fx" | "baseCurrency">, nav: number | undefined) {
  if (!s.cashByCurrency || !Object.keys(s.cashByCurrency).length || !nav || !(nav > 0)) return undefined;
  const out: Record<string, number> = {};
  for (const [currency, amount] of Object.entries(s.cashByCurrency)) {
    const fx = currency === s.baseCurrency ? 1 : s.fx[currency];
    if (fx === undefined || !(fx > 0) || !Number.isFinite(amount)) return undefined;
    out[currency] = round(amount * fx / nav * 100)!;
  }
  return out;
}

function withReadingFills(view: Omit<AccountView, "fillsToday" | "readingFills" | "readingFillsAsOf">, latest?: LiveSnapshot): AccountView {
  let fills: AccountView["readingFills"];
  return {
    ...view,
    readingFillsAsOf: latest?.fetchedAt,
    get readingFills() {
      if (!latest) return undefined;
      const from = nyDate(new Date(Date.now() - 10 * 864e5).toISOString());
      return fills ??= recentAccountFills(latest, from);
    },
    get fillsToday() {
      if (view.source === "flex_eod") return [];
      // A minute-long view can straddle New York midnight.
      const today = nyDate(new Date().toISOString());
      return this.readingFills?.filter(f => f.date === today).map(({ date, ...fill }) => fill) ?? [];
    },
    get restingOrders() {
      return cachedDataOnly() && view.source === "ibkr_live" ? restingOrdersView(view.wealthSnapshot, false) : view.restingOrders;
    },
  };
}

// Live and fallback views are both cached for a minute so a down TWS does not cost a timeout per call.
async function accountView(): Promise<AccountView> {
  startFlexRefresh();
  if (liveCache && liveCache.flexRevision === flexRevision() && Date.now() - liveCache.at < 60_000) {
    return liveCache.view;
  }
  let liveError = "";
  try {
    const s = await liveSnapshot();
    const nlv = s.netLiquidation;
    const holdings: Holding[] = s.positions.map((p) => {
      const fx = p.currency === s.baseCurrency ? 1 : s.fx[p.currency];
      const usableFx = fx !== undefined && Number.isFinite(fx) && fx > 0;
      const mult = p.option?.multiplier ?? 1;
      const cost = p.avgCost * Math.abs(p.quantity) * mult;
      return {
        symbol: p.symbol,
        assetClass: p.secType,
        currency: p.currency,
        quantity: p.quantity,
        weightPct: nlv > 0 && usableFx ? round(((p.marketValue * fx!) / nlv) * 100)! : null,
        ...(!usableFx ? { weightUnavailable: `No FX rate from ${p.currency} to ${s.baseCurrency}.` } : nlv <= 0 ? { weightUnavailable: "NAV unavailable." } : {}),
        last: round(p.marketPrice),
        unrealizedPct: cost ? round((p.unrealizedPnl / cost) * 100, 1) : undefined,
        ...(p.option ? { option: p.option } : {}),
      };
    });
    const view = withReadingFills({
      accountId: s.account,
      wealthSnapshot: s,
      source: "ibkr_live",
      asOf: s.fetchedAt,
      baseCurrency: s.baseCurrency,
      fxToBase: s.fx,
      navBase: nlv,
      cashPct: nlv ? round((s.totalCash / nlv) * 100) : undefined,
      cashPctByCurrency: cashPctByCurrency(s, nlv),
      investedPct: holdings.some((h) => h.weightPct === null) ? null : round(holdings.reduce((a, h) => a + h.weightPct!, 0))!,
      holdings: holdings.sort((a, b) => (b.weightPct ?? -Infinity) - (a.weightPct ?? -Infinity)),
      restingOrders: restingOrdersView(s, true),
      ...(s.accounts > 1 ? { note: `${s.accounts} accounts visible; showing the configured/first one.` } : {}),
    }, s);
    liveCache = { at: Date.now(), flexRevision: flexRevision(), view };
    return view;
  } catch (e) {
    liveError = (e as Error).message;
  }
  const f = flexPositions();
  const readingWarnings: string[] = [];
  const saved = lastAccountReading(f?.account, readingWarnings);
  const s = saved && readingNewerThanStatement(saved, f?.asOf) ? saved : undefined;
  if (!f && !s) throw new Error(`IBKR live unavailable (${liveError}) and no saved live reading or Flex statement found.${readingWarnings.length ? ` ${readingWarnings.join(" ")}` : ""}`);
  const baseCurrency = s?.baseCurrency ?? f?.baseCurrency ?? "unknown";
  const fxToBase: Record<string, number> = s ? { ...s.fx } : { [baseCurrency]: 1 };
  if (!s) for (const p of f!.positions) if (p.currency && p.fxRateToBase) fxToBase[p.currency] = p.fxRateToBase;
  const asOf = s?.fetchedAt ?? f!.asOf, source = s ? "ibkr_last_live" : "flex_eod";
  const positions = s ? s.positions.map(p => {
    const fx = p.currency === baseCurrency ? 1 : fxToBase[p.currency];
    const usableFx = fx !== undefined && Number.isFinite(fx) && fx > 0;
    return { symbol: p.symbol, assetClass: p.secType, currency: p.currency, primaryExchange: p.primaryExchange, exchange: p.exchange,
      quantity: p.quantity, markPrice: p.marketPrice, valueBase: usableFx ? p.marketValue * fx! : undefined,
      avgCost: p.avgCost, option: p.option, unrealizedPct: p.avgCost ? round(p.unrealizedPnl / (p.avgCost * Math.abs(p.quantity) * (p.option?.multiplier ?? 1)) * 100, 1) : undefined };
  }) : f!.positions;
  const readingDay = s ? nyDate(s.fetchedAt) : statementDate(f!.asOf);
  const readingClock = s ? sessionClock(s.fetchedAt) : undefined;
  const sessionEnd = usRegularCloseMinute(readingDay);
  const splitRecord = flexTrades(readingDay), account = s?.account ?? f?.account;
  // One valuation path for both dated books. No extra quote calls: only complete, sourced,
  // currency-matched regular closes newer than the book can replace its retained marks.
  const marked = positions.map(original => {
    let p = original;
    const close = p.assetClass === "STK" ? bars(p.symbol).at(-1) : undefined;
    // A primary US listing and known session end must establish that the close follows the reading.
    const sameSessionLater = close?.date === readingDay && p.currency === "USD" && isUSPrimaryListing("primaryExchange" in p ? p.primaryExchange : undefined) && readingClock && sessionEnd !== undefined && readingClock.minute < sessionEnd;
    let useClose = close && (close.date > readingDay || sameSessionLater) && closingPrice(close)?.verifiedRegularClose && close.provenance?.currency === p.currency;
    let markNote: string | undefined;
    if (useClose) {
      const actions = [...(splitRecord?.corporateActions ?? []), ...(flexClosingPositions(account, close!.date)?.corporateActions ?? [])]
        .filter(a => a.account === account && a.symbol === p.symbol && a.currency === p.currency && a.assetClass === "STK" && readingDay < a.date && a.date <= close!.date);
      // Repeated statement witnesses confirm a split; they must never multiply it twice.
      const groups = new Map<string, Set<number | undefined>>();
      for (const a of actions) {
        const key = a.date, ratios = groups.get(key) ?? new Set<number | undefined>();
        ratios.add(a.ratio); groups.set(key, ratios);
      }
      const known = [...groups.values()].every(ratios => ratios.size === 1 && [...ratios].every(r => r !== undefined && Number.isFinite(r) && r > 0));
      const ratio = [...groups.values()].reduce((factor, ratios) => factor * ([...ratios][0] ?? NaN), 1);
      if (!known || !Number.isFinite(ratio) || ratio <= 0) {
        useClose = false;
        markNote = `Share split ratio unavailable or conflicting; retained the book's mark from ${asOf}.`;
      } else if (ratio !== 1) {
        p = { ...p, quantity: p.quantity * ratio, ...(p.avgCost !== undefined ? { avgCost: p.avgCost / ratio } : {}) };
        markNote = `Share count and cost reconciled for a ${ratio}-for-1 split since ${readingDay}.`;
      }
    }
    const last = useClose ? close!.close : p.markPrice, fx = p.currency === baseCurrency ? 1 : fxToBase[p.currency];
    const valueBase = useClose ? last !== undefined && fx !== undefined && fx > 0 ? last * p.quantity * (p.option?.multiplier ?? 1) * fx : undefined : p.valueBase;
    return { p, last, valueBase, markNote, markAsOf: useClose ? close!.date : asOf,
      markBasis: useClose ? "dated_close" : s ? "saved_account_mark" : "statement_mark" };
  });
  const originalNav = s ? s.netLiquidationAvailable === false ? undefined : s.netLiquidation : f!.navBase;
  const repriced = marked.filter(m => m.markBasis === "dated_close");
  const navBase = originalNav !== undefined && repriced.every(m => m.valueBase !== undefined && m.p.valueBase !== undefined && Number.isFinite(m.p.valueBase))
    ? originalNav + repriced.reduce((sum, m) => sum + m.valueBase! - m.p.valueBase!, 0) : undefined;
  const holdings: Holding[] = marked.map(({ p, last, valueBase, markAsOf, markBasis, markNote }) => ({
    symbol: p.symbol,
    assetClass: p.assetClass,
    currency: p.currency,
    quantity: p.quantity,
    weightPct: navBase && valueBase !== undefined && Number.isFinite(valueBase) ? round(valueBase / navBase * 100)! : null,
    ...(!navBase || valueBase === undefined || !Number.isFinite(valueBase) ? { weightUnavailable: "Fallback value, FX rate or NAV unavailable." } : {}),
    last, markAsOf, markBasis, ...(markNote ? { markNote } : {}),
    unrealizedPct: markBasis === "dated_close" && p.avgCost ? round((last! / p.avgCost - 1) * Math.sign(p.quantity) * 100, 1) : p.unrealizedPct,
    ...(p.option ? { option: p.option } : {}),
  }));
  const disconnected = liveError.includes("not connected to the broker");
  const connectionNote = disconnected ? " This is expected while the same broker username is logged in elsewhere; it is not a desk fault." : "";
  const view = withReadingFills({
    accountId: establishedAccount(f?.account),
    source, asOf,
    note: (s ? `${disconnected ? "Broker not connected" : `IBKR live unavailable (${liveError})`}; showing the book as last read live at ${s.fetchedAt}. Later trades are not included.${connectionNote}`
      : `IBKR live unavailable (${liveError}); using the end-of-day Flex statement. Today's trades are not included.${connectionNote}`) + (readingWarnings.length ? ` ${readingWarnings.join(" ")}` : ""),
    valuationNote: "Fallback valuation uses newer verified local regular closing prices where available, otherwise the dated book's marks. Known share splits reconcile quantities and costs; an unknown split ratio retains the older dated mark. Cash and exchange rates remain those of the book; weights use its NAV plus observed price changes, not a fresh broker NAV. Mark dates and bases are shared at account level unless a holding overrides them.",
    baseCurrency,
    fxToBase,
    navBase,
    cashPct: navBase && (s?.totalCash ?? f?.cashBase) !== undefined ? round((s?.totalCash ?? f!.cashBase!) / navBase * 100) : undefined,
    cashPctByCurrency: s ? cashPctByCurrency(s, navBase) : undefined,
    investedPct: holdings.some((h) => h.weightPct === null) ? null : round(holdings.reduce((a, h) => a + h.weightPct!, 0))!,
    holdings: holdings.sort((a, b) => (b.weightPct ?? -Infinity) - (a.weightPct ?? -Infinity)),
    restingOrders: restingOrdersView(saved, false),
  }, saved);
  liveCache = { at: Date.now(), flexRevision: flexRevision(), view };
  return view;
}

/** Held weight by symbol (underlying for options), from the cached live view or the Flex statement. */
async function heldWeights(): Promise<Map<string, number>> {
  const v = await accountView().catch(() => undefined);
  const m = new Map<string, number>();
  for (const h of v?.holdings ?? []) {
    const k = h.option?.underlying ?? h.symbol;
    m.set(k, (m.get(k) ?? 0) + (h.weightPct ?? NaN));
  }
  return m;
}

/** What the owner said about a holding (their latest idea for it), so answers keep their horizon. */
function intentView(i: Idea | undefined) {
  if (!i) return undefined;
  return { since: i.createdAt.slice(0, 10), action: i.action, horizonDays: i.horizonDays, thesis: i.thesis.length > 240 ? `${i.thesis.slice(0, 240)}…` : i.thesis, ...(i.deskView ? { deskView: i.deskView } : {}) };
}

/** The owner's executions since a date: the Flex history plus today's live fills when TWS is up. */
async function tradeHistory(since: string) {
  const merged = flexTrades(since), f = merged && currentFlexRecord(merged);
  const acct = await accountView().catch(() => undefined);
  const coveredUntil = f?.coveredUntil ?? "";
  const today = nyDate(new Date().toISOString());
  const fills = acct?.readingFills?.flatMap(fill => fill.date ? [{ ...fill, date: fill.date }] : []) ?? acct?.fillsToday ?? [];
  return { ...mergeTrades(f?.trades ?? [], fills, today, coveredUntil), coveredUntil, navBase: acct?.navBase, navAsOf: acct?.asOf, baseCurrency: acct?.baseCurrency, closedLots: f?.closedLots ?? [], coveredFrom: f?.coveredFrom, coverageGaps: f?.coverageGaps, firstTradeDate: f?.firstTradeDate };
}

// ---------- sectors ----------

export function sectorHoldings() {
  // Sector price reads never connect to the broker. Already read account weights or a local
  // Flex statement remain available with their source/date; account() refreshes the live book.
  const flex = liveCache ? undefined : flexPositions();
  const weights = new Map<string, number>();
  for (const h of liveCache?.view.holdings ?? flex?.positions ?? []) {
    const key = h.option?.underlying ?? h.symbol;
    weights.set(key, (weights.get(key) ?? 0) + (h.weightPct ?? NaN));
  }
  return { weights, heldWeightsAsOf: liveCache?.view.asOf ?? flex?.asOf ?? null, heldWeightsSource: liveCache?.view.source === "ibkr_live" ? "ibkr_cached" : liveCache?.view.source ?? (flex ? "flex_eod" : "unavailable") };
}

/** Candidate lists can come from research, scan rows, or the current account. */
async function candidateSymbols(args: { symbol?: string; symbols?: string[]; universe?: "holdings" }) {
  let candidates = [...(args.symbols ?? []), ...(args.symbol ? [args.symbol] : [])];
  if (args.universe === "holdings") {
    const v = await accountView();
    candidates = candidates.concat(v.holdings.filter((h) => h.currency === "USD" && (h.assetClass === "STK" || !!h.option)).map((h) => h.option?.underlying ?? h.symbol));
  }
  return [...new Set(candidates.map((s) => s.trim().toUpperCase()).filter(Boolean))];
}

// Which way each structure profits, for grading: a sold put or put spread is a bet on the stock not falling.
const DIRECTION: Record<Strategy, Idea["direction"]> = {
  short_put: "long", covered_call: "long", long_call: "long", call_debit_spread: "long", put_credit_spread: "long",
  long_put: "short", put_debit_spread: "short", call_credit_spread: "short",
};

// ---------- earnings ----------

// MarketData lists future dates before companies confirm them (e.g. megacaps "during market hours").
const EARNINGS_DATE_NOTE = "Each date is labelled estimated or confirmed. Recorded issuer confirmations take precedence; the provider's differing date/time remains visible. Provider future dates are projections, even when their report time is populated.";

async function optionEarningsRisk(symbol: string, expiry: string) {
  try { return earningsWindow(await earnings(symbol), expiry); }
  catch (e) { return { spansEarnings: null, earningsBeforeExpiry: null, earningsUnavailable: (e as Error).message }; }
}

export { tradeHistory, accountView, closingPrice, dailyHistory, intentView, sharedClosingPrices, heldWeights, EARNINGS_DATE_NOTE, candidateSymbols, optionEarningsRisk, DIRECTION, dateCoverage, followThroughPrice };
export type { AccountView };

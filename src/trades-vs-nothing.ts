import { appendFileSync, chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { config, type DeskConfig } from "./config";
import { savedAccountReadings, statementDate } from "./data/account-readings";
import { historyBars, type Bar } from "./data/bars";
import { parseFlexPositions, type FlexWealth, type WealthFlows } from "./data/flex";
import type { LivePosition, LiveSnapshot } from "./data/ibkr";
import { expectedHistorySessions, sessionClock, settledUSSessionDate, usRegularCloseMinute } from "./data/volume";
import type { WealthPoint } from "./wealth";
import type { BasketBarRequest } from "./data/collect-bars";
import { cachedDataOnly } from "./data/access";

type Position = Pick<LivePosition, "symbol" | "currency" | "quantity" | "option" | "conId" | "exchange" | "primaryExchange"> & { mark?: number; valueEur?: number; secType: string };
export type UntouchedBasket = { currency: string; cash: number; positions: Position[]; fx: Record<string, number>; nativeMarks: boolean;
  bitcoinAnchors?: { symbol: string; currency: string; date: string; mark: number }[] };
export type TradesPeriod = {
  from: string; through: string; actualPct?: number; doingNothingPct?: number; differencePp?: number;
  actualSource?: "broker_reported" | "wealth_points"; unpricedSharePct?: number; line: string; notKnown: string[];
  unpricedItems?: { symbol: string; sharePct?: number; reason: string }[];
  proxies?: { symbol: string; substitute: string; method: string }[];
};
type BrokerPeriod = { from: string; through: string; twrPct: number; currency: string };
type Summary = (points: WealthPoint[], sessions: string[], flows: WealthFlows[]) => { twrPct?: number; coverage: { gaps: { reason: string }[] } };
export type TradesInput = { points: WealthPoint[]; statements: FlexWealth[]; brokerPeriods: BrokerPeriod[]; summarize: Summary; account?: string;
  now?: string; history?: (symbol: string) => Bar[]; readings?: LiveSnapshot[]; dataDir?: string; persist?: boolean;
  pricing?: DeskConfig["tradesVsNothing"] };
const day = (date: string, offset: number) => new Date(Date.parse(`${date}T12:00:00Z`) + offset * 864e5).toISOString().slice(0, 10);
const finite = (n: number | undefined): n is number => n !== undefined && Number.isFinite(n);
const positive = (n: number | undefined): n is number => finite(n) && n > 0;
const rounded = (n: number) => Math.round(n * 10) / 10;
const signed = (n: number) => `${rounded(n) < 0 ? "−" : "+"}${Math.abs(rounded(n)).toFixed(1)}`;
const isoExpiry = (s: string) => statementDate(s);
const identity = (p: Position) => p.option ? `${p.option.underlying}|${p.option.right}|${p.option.strike}|${isoExpiry(p.option.expiry)}|${p.currency}|${p.option.multiplier}` : `${p.symbol}|${p.currency}|${p.secType}`;

/** Calendar completion is independent of whether Friday's candles arrived. */
export function completedTradingWeek(now = new Date().toISOString()) {
  const settled = settledUSSessionDate(now), weekday = new Date(`${settled}T12:00:00Z`).getUTCDay();
  let monday = day(settled, 1 - weekday);
  let sessions = expectedHistorySessions([], day(monday, 4), monday);
  if (!sessions.length || sessions.at(-1)! > settled) {
    monday = day(monday, -7); sessions = expectedHistorySessions([], day(monday, 4), monday);
  }
  return { from: sessions[0] ?? monday, through: sessions.at(-1) ?? day(monday, 4),
    baseline: previousSession(sessions[0] ?? monday) };
}

function previousSession(date: string) {
  let prior = day(date, -1);
  while ([0, 6].includes(new Date(`${prior}T12:00:00Z`).getUTCDay()) || (prior >= "2026-01-01" && prior <= "2028-12-31" && usRegularCloseMinute(prior) === undefined)) prior = day(prior, -1);
  return prior;
}

/** Exact dated closes only: stale bars or mismatched currencies never silently price a basket. */
export function untouchedReturn(basket: UntouchedBasket, baseline: string, through: string,
  history: (symbol: string) => Bar[], readings: LiveSnapshot[] = [], pricing = config().tradesVsNothing) {
  const notKnown: string[] = [], unpriced = new Map<number, string>(), proxies = new Map<string, { symbol: string; substitute: string; method: string }>();
  const unsupportedBitcoin = new Set<number>();
  const close = (symbol: string, date: string, currency?: string) => {
    const b = history(symbol).find(b => b.date === date && b.complete !== false);
    if (!b || !positive(b.close)) return undefined;
    const quoted = b.provenance?.currency;
    if (quoted && currency && quoted !== currency && !(quoted === "GBX" && currency === "GBP")) return undefined;
    // Older collector rows labelled configured pence quotes with the contract's GBP
    // cash currency. New basket rows explicitly retain GBX instead.
    const londonPence = pricing?.pencePrefixedGbp?.includes(symbol) && currency === "GBP" && quoted === "GBP" && b.provenance?.source === "ibkr-tws-historical-bars";
    return b.close / ((quoted === "GBX" && currency === "GBP") || londonPence ? 100 : 1);
  };
  const fx = (currency: string, date: string): number | undefined => {
    if (currency === "EUR") return 1;
    const direct = close(`${currency}EUR`, date), inverse = close(`EUR${currency}`, date);
    if (positive(direct)) return direct;
    if (positive(inverse)) return 1 / inverse;
    const eurusd = close("EURUSD", date), usd = currency === "USD" ? 1 : close(`${currency}USD`, date);
    return positive(eurusd) && positive(usd) ? usd / eurusd : undefined;
  };
  const stockClose = (p: Position, date: string, i: number) => {
    const native = close(p.symbol, date, p.currency);
    if (finite(native)) return native;
    const route = pricing?.proxies?.find(r => r.symbol === p.symbol && r.currency === p.currency);
    if (route?.kind === "bitcoin" && (!/^BTC-[A-Z]{3}$/.test(route.substitute) || route.substitute !== `BTC-${route.currency}`)) {
      unsupportedBitcoin.add(i);
      return;
    }
    if (route?.kind === "listing") {
      const substitute = close(route.substitute, date, route.substituteCurrency), substituteFx = fx(route.substituteCurrency, date), nativeFx = fx(p.currency, date);
      if (positive(substitute) && positive(substituteFx) && positive(nativeFx)) {
        proxies.set(p.symbol, { symbol: p.symbol, substitute: route.substitute, method: route.label });
        return substitute * substituteFx / nativeFx;
      }
    }
    const bitcoinAnchor = basket.bitcoinAnchors?.find(a => a.symbol === p.symbol && a.currency === p.currency);
    if (route?.kind === "bitcoin" && bitcoinAnchor) {
      const bitcoin = close(route.substitute, date, p.currency), anchor = close(route.substitute, bitcoinAnchor.date, p.currency);
      if (positive(bitcoin) && positive(anchor) && positive(bitcoinAnchor.mark)) {
        proxies.set(p.symbol, { symbol: p.symbol, substitute: route.substitute, method: route.label });
        return bitcoin * bitcoinAnchor.mark / anchor;
      }
    }
  };
  if (basket.currency !== "EUR") notKnown.push("The starting account base currency is not EUR.");
  if (!finite(basket.cash)) notKnown.push("Starting cash is missing.");
  const startValues = basket.positions.map((p, i) => {
    const rate = basket.nativeMarks ? basket.fx[p.currency] : fx(p.currency, baseline);
    const price = basket.nativeMarks ? p.mark : p.option ? p.mark : stockClose(p, baseline, i);
    if (!basket.nativeMarks && p.option) unpriced.set(i, "Starting option mark is not a verified previous-session close.");
    if (!["STK", "OPT"].includes(p.secType) || p.secType === "OPT" && !p.option) unpriced.set(i, "Instrument type cannot be priced as shares or a known option.");
    if (finite(price) && positive(rate)) return p.quantity * (p.option?.multiplier ?? 1) * price * rate;
    unpriced.set(i, "Starting close or FX is missing; carrying the starting reading's value.");
    if (finite(p.valueEur)) return p.valueEur;
    notKnown.push(`Starting value is missing for ${p.symbol}.`); return 0;
  });
  const start = basket.cash + startValues.reduce((sum, n) => sum + n, 0);
  let end = basket.cash;
  for (let i = 0; i < basket.positions.length; i++) {
    const p = basket.positions[i]!, multiplier = p.option?.multiplier ?? 1;
    let price: number | undefined, rate = fx(p.currency, through);
    if (p.option) {
      const expiry = isoExpiry(p.option.expiry);
      // Expired contracts keep their cash settlement/intrinsic payoff; no reinvestment.
      if (expiry > baseline && expiry <= through && /^[PC]$/.test(p.option.right) && positive(multiplier)) {
        const expirySession = usRegularCloseMinute(expiry) !== undefined ? expiry : previousSession(day(expiry, 1));
        const underlying = close(p.option.underlying, expirySession, p.currency);
        if (finite(underlying)) price = p.option.right === "P" ? Math.max(0, p.option.strike - underlying) : Math.max(0, underlying - p.option.strike);
      } else {
        const endReading = readings.filter(r => {
          const c = sessionClock(r.fetchedAt);
          return c.date === through && c.minute >= (usRegularCloseMinute(through) ?? 960);
        }).at(-1);
        const held = endReading?.positions.find(x => identity({ ...x, mark: x.marketPrice }) === identity(p));
        if (held && finite(held.marketPrice) && held.marketPrice >= 0) price = held.marketPrice;
      }
      if (!finite(price) || !finite(rate)) {
        // A closed contract is not worth zero. Carry its last observed mark and disclose it.
        const last = readings.filter(r => sessionClock(r.fetchedAt).date <= through).flatMap(r => r.positions
          .filter(x => identity({ ...x, mark: x.marketPrice }) === identity(p)).map(x => ({ price: x.marketPrice, rate: r.fx[p.currency] }))).at(-1);
        price = last?.price ?? p.mark; rate = last?.rate ?? basket.fx[p.currency]; unpriced.set(i, "End option mark or expiry close is missing; carrying the last known mark.");
      }
    } else price = stockClose(p, through, i);
    if (!finite(price) || !positive(rate)) { end += startValues[i]!; unpriced.set(i, "End close or FX is missing; carrying the starting value."); }
    else end += p.quantity * multiplier * price * rate;
  }
  if (!positive(start)) notKnown.push("Starting portfolio value is not positive.");
  const unpricedItems = [...unpriced].map(([i, reason]) => ({ symbol: basket.positions[i]!.symbol,
    sharePct: positive(start) ? Math.abs(startValues[i]!) / start * 100 : undefined,
    reason: unsupportedBitcoin.has(i) ? "Bitcoin proxy must name a BTC pair in the holding's currency; carrying the starting value." : reason }));
  const unpricedSharePct = positive(start) ? unpricedItems.reduce((sum, p) => sum + p.sharePct!, 0) : undefined;
  if (unpriced.size) notKnown.push(...(unpricedSharePct !== undefined && unpricedSharePct > 2
    ? [`Unpriced holdings exceed 2% of the starting portfolio (${unpricedSharePct.toFixed(2)}%).`] : []));
  return { doingNothingPct: !notKnown.length ? (end / start - 1) * 100 : undefined, unpricedSharePct, unpricedItems, proxies: [...proxies.values()], notKnown };
}

function periodLine(label: string, p: Omit<TradesPeriod, "line">) {
  return finite(p.differencePp) && finite(p.actualPct) && finite(p.doingNothingPct)
    ? `${label} ${signed(p.differencePp)} points (you ${signed(p.actualPct)}%, untouched ${signed(p.doingNothingPct)}%)`
    : `${label} not known (${p.notKnown.join(" ")})`;
}

/** One locked O_APPEND write, fsynced, never replacing an existing history or week. */
export function appendTradesWeek(file: string, week: TradesPeriod, accountKey: string): boolean {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const lock = `${file}.lock`;
  let fd: number;
  try { fd = openSync(lock, "wx", 0o600); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") return false; throw e; }
  try {
    if (readTradesHistory(file, accountKey).some(p => p.through === week.through)) return false;
    const out = openSync(file, "a", 0o600);
    try { chmodSync(file, 0o600); appendFileSync(out, JSON.stringify({ ...week, accountKey }) + "\n"); fsyncSync(out); }
    finally { closeSync(out); }
    return true;
  } finally { closeSync(fd); unlinkSync(lock); }
}

function readTradesHistory(file: string, accountKey: string): TradesPeriod[] {
  if (!existsSync(file)) return [];
  // A truncated record is an error, never permission to append a duplicate.
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map(s => JSON.parse(s) as TradesPeriod & { accountKey: string }).filter(p => p.accountKey === accountKey);
}

function yearlyBasket(dataDir: string, account: string, baseline: string): UntouchedBasket | undefined {
  const dir = join(dataDir, "flex/history");
  if (!existsSync(dir)) return undefined;
  for (const name of readdirSync(dir).filter(n => /^account-.*\.xml$/.test(n)).sort().reverse()) {
    const xml = readFileSync(join(dir, name), "utf8"), p = parseFlexPositions(xml);
    if (p.account !== account || statementDate(p.asOf) !== baseline || !finite(p.cashBase)) continue;
    return { currency: p.baseCurrency ?? "unknown", cash: p.cashBase, nativeMarks: true,
      fx: Object.fromEntries([["EUR", 1], ...p.positions.filter(x => finite(x.fxRateToBase)).map(x => [x.currency, x.fxRateToBase!])]),
      positions: p.positions.filter(x => x.quantity !== 0).map(x => {
        const tag = [...xml.matchAll(/<OpenPosition\b[^>]*\/>/g)].map(m => Object.fromEntries([...m[0].matchAll(/([A-Za-z]+)="([^"]*)"/g)].map(a => [a[1]!, a[2]!]))).find(a => a.symbol === x.symbol && a.currency === x.currency);
        const conId = Number(tag?.conid);
        return { symbol: x.symbol, currency: x.currency, secType: x.assetClass, ...(Number.isSafeInteger(conId) && conId > 0 ? { conId } : {}),
          quantity: x.quantity, mark: x.markPrice, valueEur: x.valueBase, option: x.option };
      }) };
  }
}

function readingBasket(readings: LiveSnapshot[], firstSession: string): UntouchedBasket | undefined {
  const before = readings.filter(r => { const c = sessionClock(r.fetchedAt); return c.date < firstSession || c.date === firstSession && c.minute < 570; }).at(-1);
  return before ? { currency: before.baseCurrency, cash: before.totalCash, fx: before.fx, nativeMarks: false,
    positions: before.positions.filter(p => p.quantity !== 0).map(p => ({ ...p, mark: p.marketPrice, valueEur: p.marketValue * (before.fx[p.currency] ?? NaN) })) } : undefined;
}

/** IBKR's own returns linked from `from` through `through`: a year-to-date figure plus the
 * daily statements after it. A statement that starts on a Saturday reports its return from the
 * Monday (its dailyReturn), and nothing trades at weekends, so only Saturdays and Sundays may
 * fall between two periods; a missing weekday breaks the chain and the period stays not known.
 * Each step takes the longest period that doesn't pass `through`. Conflicting copies of one
 * period are dropped. */
export function linkedBrokerReturn(statements: FlexWealth[], from: string, through: string, currency: string) {
  const unique = new Map<string, { from: string; through: string; twrPct: number } | null>();
  for (const s of statements) {
    const r = s.reportedReturn ?? s.dailyReturn;
    if (!r || s.currency !== currency) continue;
    const key = `${r.from}|${r.through}`;
    if (!unique.has(key)) unique.set(key, { from: r.from, through: r.through, twrPct: r.twrPct });
    else if (unique.get(key)?.twrPct !== r.twrPct) unique.set(key, null);
  }
  const periods = [...unique.values()].filter((p): p is NonNullable<typeof p> => !!p);
  const weekendOnly = (a: string, b: string) => {
    for (let d = a; d < b; d = day(d, 1)) if (![0, 6].includes(new Date(`${d}T12:00:00Z`).getUTCDay())) return false;
    return true;
  };
  let next = from, factor = 1, links = 0;
  while (next <= through) {
    const p = periods.filter(p => p.from >= next && p.through <= through && weekendOnly(next, p.from)).sort((a, b) => b.through.localeCompare(a.through))[0];
    if (!p) return undefined;
    factor *= 1 + p.twrPct / 100; links++; next = day(p.through, 1);
  }
  return links ? { from, through, twrPct: (factor - 1) * 100, links } : undefined;
}

export function tradesVsNothing(input: TradesInput) {
  const now = input.now ?? new Date().toISOString(), history = input.history ?? historyBars, dataDir = input.dataDir ?? config().dataDir;
  const pricing = input.pricing ?? config().tradesVsNothing;
  const account = input.account ?? input.statements[0]?.account, accountKey = account ? createHash("sha256").update(account).digest("hex") : "";
  const scopeMismatch = !account || input.points.some(p => p.accountKey !== accountKey) || input.statements.some(s => s.account !== account);
  if (scopeMismatch) {
    const completed = completedTradingWeek(now), through = settledUSSessionDate(now);
    const unknown = (from: string, end: string): TradesPeriod => ({ from, through: end,
      notKnown: ["Saved returns and starting holdings do not establish the same selected account."],
      line: "not known (Saved returns and starting holdings do not establish the same selected account.)" });
    const week = unknown(completed.from, completed.through), year = unknown(`${through.slice(0, 4)}-01-01`, through);
    return { week, year, scopeMatches: false, line: `Your trades against doing nothing: this week ${week.line}; this year ${year.line}.`,
      historyError: undefined, method: "Account scopes must match before comparing returns or saving a week." };
  }
  const readings = (input.readings ?? savedAccountReadings(account)).filter(r => r.account === account).sort((a, b) => a.fetchedAt.localeCompare(b.fetchedAt));
  const completed = completedTradingWeek(now), through = settledUSSessionDate(now), yearFrom = `${through.slice(0, 4)}-01-01`;
  const annualBasket = yearlyBasket(dataDir, account, day(yearFrom, -1));
  const bitcoinAnchors = annualBasket?.positions.flatMap(p => positive(p.mark) && pricing?.proxies?.some(r => r.kind === "bitcoin" && r.symbol === p.symbol && r.currency === p.currency)
    ? [{ symbol: p.symbol, currency: p.currency, date: day(yearFrom, -1), mark: p.mark }] : []);
  if (annualBasket) annualBasket.bitcoinAnchors = bitcoinAnchors;
  const flows = input.statements.flatMap(s => [s.flows]);
  const calculate = (from: string, end: string, baseline: string, basket?: UntouchedBasket): TradesPeriod => {
    const notKnown: string[] = [];
    const native = input.brokerPeriods.find(p => p.from === from && p.through === end && p.currency === "EUR");
    const points = input.points.filter(p => p.date >= baseline && p.date <= end);
    const local = !native && points[0]?.date === baseline && points.at(-1)?.date === end && points.every(p => p.currency === "EUR")
      ? input.summarize(points, expectedHistorySessions([], end, baseline), flows) : undefined;
    const linked = !native && !finite(local?.twrPct) ? linkedBrokerReturn(input.statements, from, end, "EUR") : undefined;
    const actualPct = native?.twrPct ?? local?.twrPct ?? linked?.twrPct;
    const actualSource = native || !finite(local?.twrPct) && linked ? "broker_reported" as const : finite(actualPct) ? "wealth_points" as const : undefined;
    if (!finite(actualPct)) notKnown.push("Exact time-weighted return is unavailable for this period.", ...new Set(local?.coverage.gaps.map(g => g.reason) ?? []));
    const untouched = basket ? untouchedReturn(basket, baseline, end, history, readings, pricing) : undefined;
    if (!basket) notKnown.push("Starting holdings and cash are missing.");
    notKnown.push(...(untouched?.notKnown ?? []));
    const doingNothingPct = untouched?.doingNothingPct;
    const result = { from, through: end, actualPct, actualSource, doingNothingPct, unpricedSharePct: untouched?.unpricedSharePct, unpricedItems: untouched?.unpricedItems, proxies: untouched?.proxies,
      differencePp: finite(actualPct) && finite(doingNothingPct) ? rounded(actualPct - doingNothingPct) : undefined, notKnown };
    return { ...result, line: periodLine("", result).trim() };
  };
  const basket = readingBasket(readings, completed.from);
  if (basket) basket.bitcoinAnchors = bitcoinAnchors;
  const file = join(dataDir, "trades-vs-nothing.jsonl");
  const archived = accountKey ? readTradesHistory(file, accountKey).find(p => p.through === completed.through) : undefined;
  const week = archived ?? calculate(completed.from, completed.through, completed.baseline, basket);
  const year = calculate(yearFrom, through, day(yearFrom, -1), annualBasket);
  let historyError: string | undefined;
  if (!archived && input.persist !== false && !week.notKnown.length && accountKey) {
    try { if (!appendTradesWeek(file, week, accountKey)) historyError = "Weekly history is busy; this result has not been saved."; }
    catch { historyError = "Weekly history could not be saved; existing records were preserved."; }
  }
  const proxyMethods = [...new Set([...(week.proxies ?? []), ...(year.proxies ?? [])].map(p => p.method))];
  return { week, year, scopeMatches: true, line: `Your trades against doing nothing: ${periodLine("this week", week)}; ${periodLine("this year", year)}.`, historyError,
    method: "Only the selected account, in EUR. Actual is the exact-period broker-reported time-weighted return when available, otherwise the daily native statement return series, otherwise IBKR's own period returns linked across weekends (a year-to-date figure plus the daily statements after it); deposits and withdrawals are not gains. The untouched basket keeps starting quantities and cash, using dated end closes and FX. Missing prices carry their last mark and are disclosed; over 2% unpriced is not known. Dividends and cash interest enter actual returns but not the price-only basket, slightly flattering trading." + (proxyMethods.length ? ` Proxies used: ${proxyMethods.join("; ")}.` : "") };
}

/** Prepare a newly computed period, then run the same read-only calculator over stored evidence. */
export async function tradesVsNothingWithBackfill(input: TradesInput,
  collect?: (requests: BasketBarRequest[]) => Promise<unknown>) {
  const initial = tradesVsNothing({ ...input, persist: false });
  if (cachedDataOnly() || !initial.scopeMatches) return initial;
  const now = input.now ?? new Date().toISOString(), account = input.account ?? input.statements[0]!.account,
    history = input.history ?? historyBars, dataDir = input.dataDir ?? config().dataDir;
  const pricing = input.pricing ?? config().tradesVsNothing;
  const readings = (input.readings ?? savedAccountReadings(account)).filter(r => r.account === account).sort((a, b) => a.fetchedAt.localeCompare(b.fetchedAt));
  const week = completedTradingWeek(now), end = settledUSSessionDate(now), yearBase = `${end.slice(0, 4)}-01-01`;
  const periods = [{ basket: readingBasket(readings, week.from), from: week.baseline, through: week.through },
    { basket: yearlyBasket(dataDir, account, day(yearBase, -1)), from: day(yearBase, -1), through: end }];
  const requests = new Map<string, BasketBarRequest>();
  const add = (r: BasketBarRequest) => {
    const key = `${r.symbol}|${r.currency}|${r.kind ?? "stock"}`, prior = requests.get(key);
    requests.set(key, { ...r, from: prior && prior.from < r.from ? prior.from : r.from, through: prior && prior.through > r.through ? prior.through : r.through });
  };
  for (const { basket, from, through } of periods) for (const p of basket?.positions ?? []) {
    if (!["STK", "OPT"].includes(p.secType)) continue;
    add({ symbol: p.option?.underlying ?? p.symbol, currency: p.currency, from, through,
      ...(!p.option ? { conId: p.conId, exchange: p.exchange, primaryExchange: p.primaryExchange } : {}) });
    if (p.currency !== "EUR") add({ symbol: `EUR${p.currency}`, currency: p.currency, from, through, kind: "fx" });
  }
  const backfill = collect ?? (await import("./data/collect-bars")).collectBasketBars;
  let backfillError: string | undefined;
  try {
    await backfill([...requests.values()]);
    const proxies: BasketBarRequest[] = [];
    for (const { basket, from, through } of periods) for (const p of basket?.positions ?? []) {
      const route = pricing?.proxies?.find(r => r.symbol === p.symbol && r.currency === p.currency);
      if (p.secType !== "STK" || !route) continue;
      const nativeDates = new Set(history(p.symbol).filter(b => !b.provenance?.currency || b.provenance.currency === p.currency).map(b => b.date));
      if (nativeDates.has(through) && (basket!.nativeMarks || nativeDates.has(from))) continue;
      if (route.kind === "listing") {
        proxies.push({ symbol: route.substitute, currency: route.substituteCurrency, from, through });
        if (route.substituteCurrency !== "EUR") proxies.push({ symbol: `EUR${route.substituteCurrency}`, currency: route.substituteCurrency, from, through, kind: "fx" });
      } else if (/^BTC-[A-Z]{3}$/.test(route.substitute) && route.substitute === `BTC-${route.currency}`)
        proxies.push({ symbol: route.substitute, currency: route.currency, from: day(yearBase, -1), through, kind: "bitcoin" });
    }
    if (proxies.length) await backfill(proxies);
  } catch { backfillError = "Basket price backfill stopped; unavailable prices remain unpriced."; }
  return { ...tradesVsNothing(input), backfillError };
}

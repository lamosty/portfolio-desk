import { loadSymbolBookContext } from "../store-readers";
import { readWatchlist, watchlistCoverage, watchlistSymbols } from "../data/watchlist";
import { config } from "../config";
import { shortInterest } from "../data/finra";
import { heldPositioning } from "../data/positioning-line";
import { positioningRecord } from "../data/positioning-record";
import { symbolVwap } from "../data/vwap";
import { allSymbols, bars, lastSession, nonUSHistory } from "../data/bars";
import { candleSessions, earnings, intradayCandles, optionChain, type IntradayCandle } from "../data/marketdata";
import type { YahooMinuteBars } from "../data/yahoo-bars";
import { fundamentals } from "../data/fundamentals";
import { beforeResults, earningsWindow, isPendingEarnings } from "../data/earnings";
import { settledUSSessionDate, relativeSessionVolume, sessionClock, usRegularCloseMinute } from "../data/volume";
import { filingText } from "../data/filing-text";
import { companyEvents, companyFor, discoverPurchases, insiderHistoryView, form4, insiderFilings, purchaseDiscoveryView, stakeDiscoveryView, stakeFilings } from "../data/sec";
import { levels, ret, round, snapshot, type Snapshot } from "../calc/indicators";
import { loadThemes, symbolStats, themesOf } from "../calc/themes";
import { ownerIntents } from "../store";
import { dailyHistory, accountView, heldWeights, intentView, EARNINGS_DATE_NOTE } from "./shared";
import { freshnessFields } from "../data/freshness";
import { cachedDataOnly } from "../data/access";

/** The fundamentals price is a live quote with its own asOf; during US regular hours
 * an old one says late (src/data/freshness.ts). Everything else in economics is filed data. */
export function fundamentalsWithFreshness<T>(economics: T, now?: string): T {
  const e = economics as { valuation?: { price?: { asOf?: string } | null } } | null | undefined;
  const price = e?.valuation?.price;
  if (!price || typeof price !== "object") return economics;
  return { ...e, valuation: { ...e!.valuation, price: { ...price, ...freshnessFields(price.asOf, now) } } } as T;
}


// ---------- insiders ----------

const INSIDER_CODES: Record<string, string> = {
  P: "purchase (open-market or private)", S: "open-market sale", M: "exercise or conversion (often RSU vesting)", X: "option exercise", F: "shares withheld for tax",
  A: "grant or award", G: "gift", C: "conversion", D: "sold back to the company", J: "other",
};

type InsiderRow = { filed: string; date: string; owner: string; role: string; code: string; shares: number; price?: number; planMarked: boolean };

/** Buys, sales split by the filing's 10b5-1 box, and routine transactions; dollars only where a price was reported. */
export function summarizeInsiders(rows: InsiderRow[]) {
  const total = (xs: InsiderRow[]) => {
    const priced = xs.filter((x) => x.price !== undefined);
    return {
      count: xs.length,
      shares: xs.reduce((a, x) => a + x.shares, 0),
      valueUsd: Math.round(priced.reduce((a, x) => a + x.shares * x.price!, 0)),
      ...(priced.length < xs.length ? { sharesWithoutPrice: xs.filter((x) => x.price === undefined).reduce((a, x) => a + x.shares, 0) } : {}),
      insiders: [...new Set(xs.map((x) => `${x.owner} (${x.role})`))],
    };
  };
  const sales = rows.filter((r) => r.code === "S");
  const other: Record<string, number> = {};
  for (const r of rows.filter((x) => x.code !== "P" && x.code !== "S")) other[INSIDER_CODES[r.code] ?? r.code] = (other[INSIDER_CODES[r.code] ?? r.code] ?? 0) + 1;
  return {
    openMarketBuys: total(rows.filter((r) => r.code === "P")),
    salesNotMarked10b5_1: total(sales.filter((r) => !r.planMarked)),
    salesInFilingsMarked10b5_1: total(sales.filter((r) => r.planMarked)),
    otherTransactions: other,
  };
}

export async function insiders(args: { mode?: "insiders" | "events" | "filing" | "short_interest" | "stakes" | "history"; accession?: string; maxChars?: number; symbol?: string; symbols?: string[]; universe?: "themes" | "holdings"; days?: number; detail?: boolean; limit?: number; offset?: number }) {
  if (args.mode === "filing") {
    if (!args.symbol || !args.accession || args.symbols || args.universe) throw new Error("mode=filing requires one symbol and accession; symbols/universe are not supported.");
    return filingText(args.symbol, args.accession, args.maxChars);
  }
  if (args.accession !== undefined || args.maxChars !== undefined) throw new Error("accession/maxChars require mode=filing.");
  if (args.mode === "history") {
    const selected = args.symbol ? [args.symbol] : args.symbols ?? (args.universe === "holdings" ? [...(await heldWeights()).keys()]
      : args.universe === "themes" ? Object.entries(loadThemes().universes).filter(([k]) => !k.startsWith("_") && k !== "inverse").flatMap(([, xs]) => xs) : undefined);
    return insiderHistoryView(selected, args);
  }
  if (args.mode === "stakes") {
    const acct = args.universe === "holdings" && !args.symbol && !args.symbols ? await accountView() : undefined;
    const symbols = args.symbol ? [args.symbol] : args.symbols ?? (acct ? acct.holdings.map((h) => h.option?.underlying ?? h.symbol)
      : args.universe === "themes" ? Object.entries(loadThemes().universes).filter(([k]) => !["_theme_etfs", "inverse"].includes(k)).flatMap(([, xs]) => xs) : undefined);
    const result = await stakeFilings(symbols, args.days ?? 7);
    return { ...stakeDiscoveryView(result, args), ...(acct ? { universeSource: acct.source, universeAsOf: acct.asOf } : {}) };
  }
  if (args.mode === "short_interest") {
    const acct = !args.symbol && !args.symbols && args.universe !== "themes" ? await accountView() : undefined;
    const holdings = acct?.holdings ?? [];
    const excluded = new Set(holdings.filter((h) => h.currency !== "USD" || !["STK", "OPT"].includes(h.assetClass)).map((h) => h.option?.underlying ?? h.symbol));
    const symbols = args.symbol ? [args.symbol] : args.symbols ?? (acct
      ? holdings.map((h) => h.option?.underlying ?? h.symbol).filter((s) => !excluded.has(s))
      : Object.entries(loadThemes().universes).filter(([k]) => !["_theme_etfs", "inverse"].includes(k)).flatMap(([, xs]) => xs));
    const result = await shortInterest(symbols);
    return { ...result, rows: [...result.rows, ...[...excluded].map((symbol) => ({ symbol, status: "not_covered", source: result.source,
      note: "Holdings lookup covers USD equities and equity-option underlyings only; this holding does not identify an unambiguous US equity symbol." }))],
      ...(acct ? { universeSource: acct.source, universeAsOf: acct.asOf } : {}) };
  }
  if (args.mode === "events") {
    const acct = args.universe === "holdings" && !args.symbol && !args.symbols ? await accountView() : undefined;
    const symbols = args.symbol ? [args.symbol] : args.symbols ?? (acct
      ? acct.holdings.map((h) => h.option?.underlying ?? h.symbol)
      : Object.entries(loadThemes().universes).filter(([k]) => !["_theme_etfs", "inverse"].includes(k)).flatMap(([, xs]) => xs));
    const events = await companyEvents(symbols, args.days ?? 7);
    return { ...events, ...(acct ? { universeSource: acct.source, universeAsOf: acct.asOf } : {}) };
  }
  if (!args.symbol) {
    const u = loadThemes();
    const universe = args.symbols ?? Object.entries(u.universes).filter(([k]) => !["_theme_etfs", "inverse"].includes(k)).flatMap(([, xs]) => xs);
    return purchaseDiscoveryView(await discoverPurchases(universe, args.days ?? 30), args);
  }
  const sym = args.symbol.toUpperCase();
  const days = args.days ?? 90;
  const co = await companyFor(sym);
  if (!co) return { symbol: sym, note: "No SEC registration found for this ticker (not a US filer); insider filings unavailable." };
  const since = new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
  const refs = await insiderFilings(co.cik, since);
  const rows: InsiderRow[] = [];
  const errors: string[] = [];
  // Amendments (4/A) restate earlier filings; counting both would double the totals.
  const f4s = refs.filter((r) => r.form === "4");
  for (const r of f4s.slice(0, 40)) {
    try {
      const f = await form4(co.cik, r);
      for (const t of f.transactions) rows.push({ filed: r.filed, date: t.date, owner: f.owner, role: f.role, code: t.code, shares: t.shares, ...(t.price ? { price: t.price } : {}), planMarked: f.planned10b5_1 });
    } catch (e) {
      errors.push((e as Error).message);
    }
  }
  return {
    symbol: sym,
    company: co.name,
    since,
    summary: {
      ...summarizeInsiders(rows),
      form144Notices: refs.filter((r) => r.form === "144").length,
      amendmentsNotCounted: refs.filter((r) => r.form === "4/A").length,
      ...(f4s.length > 40 ? { note: `${f4s.length} Form 4 filings; the newest 40 are included.` } : {}),
    },
    transactions: rows.slice(0, 25).map((r) => ({ date: r.date, owner: r.owner, role: r.role, type: INSIDER_CODES[r.code] ?? r.code, shares: r.shares, ...(r.price ? { price: r.price } : {}), filingMarked10b5_1: r.planMarked })),
    ...(errors.length ? { errors } : {}),
    note: "Open-market buys by officers and directors are the meaningful signal. The 10b5-1 box is ticked per filing (at least one trade in it was pre-scheduled), so a filing mixing planned and discretionary trades needs its footnotes. Tax withholding and grants are routine; a Form 144 is a notice of an intended sale. Dollar totals cover trades with a reported price.",
    source: `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${co.cik}&type=4&dateb=&owner=include&count=40`,
  };
}

// ---------- same-minute volume ----------

export type VolumeReaders = {
  intradayCandles: (symbol: string, day: string) => Promise<IntradayCandle[]>;
  candleSessions: (symbol: string, from: string, to: string) => Promise<string[]>;
  yahooMinuteBars: (symbol: string, from: number, to: number) => Promise<YahooMinuteBars | undefined>;
};
// The Yahoo reader loads on first use: yahoo-bars pulls in the level watch and the whole store,
// which this tool and its test fixtures otherwise never load.
const liveVolumeReaders: VolumeReaders = { intradayCandles, candleSessions,
  yahooMinuteBars: async (s, from, to) => (await import("../data/yahoo-bars")).fetchYahooMinuteBars(s, from, to, AbortSignal.timeout(60_000)) };
const DAY = 864e5, YAHOO_WINDOW = 7 * DAY;
const nextDate = (date: string, days: number) => new Date(Date.parse(`${date}T12:00:00Z`) + days * DAY).toISOString().slice(0, 10);

/** Why today's provider minute bars can't be trusted during the regular session, or undefined.
 * Without IBKR the bars come from MarketData, whose minute bars run about 20 minutes late. */
export function volumeFallbackReason(current: IntradayCandle[] | undefined, currentError: string | undefined, now: string): string | undefined {
  const clock = sessionClock(now), close = usRegularCloseMinute(clock.date);
  if (close === undefined || clock.minute < 570 || clock.minute >= close) return;
  if (currentError !== undefined || !current) return `today's minute bars unavailable (${currentError ?? "no answer"})`;
  if (!current.length) return "no minute bars for today yet";
  const last = current.filter((r) => Number.isFinite(Date.parse(r.time))).at(-1);
  const behind = last ? Math.round((Date.parse(now) - Date.parse(last.time) - 60_000) / 60_000) : undefined;
  const lag = behind === undefined ? "no minute bars for today yet" : `minute bars ${behind} minutes behind`;
  const viaIbkr = current.length > 0 && current.every((r) => r.source === "ibkr");
  if (!viaIbkr) return `IBKR down; ${current.length && current.every((r) => r.source === "marketdata") ? "MarketData " : ""}${lag}`;
  return behind !== undefined && behind > 5 ? `IBKR ${lag}` : undefined;
}

/** Today and the baseline from one provider, Yahoo, so the sessions stay comparable. */
async function yahooSessionVolume(sym: string, n: number, now: string, read: VolumeReaders["yahooMinuteBars"]) {
  const today = sessionClock(now).date, nowMs = Date.parse(now), dates: string[] = [];
  // Yahoo keeps one-minute bars for 30 days; leave a day of margin for the earliest window.
  for (let d = nextDate(today, -1); dates.length < n && Date.parse(`${d}T00:00:00Z`) >= nowMs - 29 * DAY; d = nextDate(d, -1)) {
    const outsideCalendar = d < "2026-01-01" || d > "2028-12-31", weekday = new Date(`${d}T12:00:00Z`).getUTCDay();
    if (usRegularCloseMinute(d) !== undefined || outsideCalendar && weekday && weekday !== 6) dates.push(d);
  }
  // A New York date runs from its UTC midnight to the next one with the whole regular session inside.
  const todayStart = Date.parse(`${today}T00:00:00Z`), windows: [number, number][] = [];
  const earliest = dates.length ? Date.parse(`${dates.at(-1)}T00:00:00Z`) : todayStart;
  for (let end = todayStart; end > earliest; end -= YAHOO_WINDOW) windows.push([Math.max(earliest, end - YAHOO_WINDOW), end]);
  const toCandles = (bars: YahooMinuteBars["bars"]): IntradayCandle[] => bars.flatMap((b) => {
    const t = new Date(b.at).toISOString(), clock = sessionClock(t), close = usRegularCloseMinute(clock.date) ?? 960;
    if (clock.minute < 570 || clock.minute >= close) return [];
    // The candle type's source names the broker paths only; this one is plainly Yahoo.
    return [{ time: t, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, volumeUnit: "shares" as const, source: "yahoo" as unknown as IntradayCandle["source"] }];
  });
  const current = await read(sym, todayStart, todayStart + DAY);
  if (!current) throw new Error("Yahoo one-minute bars for today unavailable (request failed or refused).");
  const byDate = new Map<string, IntradayCandle[]>(dates.map((d) => [d, []]));
  const failures: { date: string; provider: string; error: string }[] = [];
  for (const [from, to] of windows) {
    try {
      const got = await read(sym, from, to);
      if (!got) throw new Error("request failed or refused");
      for (const c of toCandles(got.bars)) byDate.get(sessionClock(c.time).date)?.push(c);
    } catch (e) {
      failures.push({ date: `${new Date(from).toISOString().slice(0, 10)} to ${new Date(to - 1).toISOString().slice(0, 10)}`, provider: "yahoo", error: (e as Error).message });
    }
  }
  const history = dates.reverse().map((date) => ({ date, candles: byDate.get(date)! }));
  return { ...relativeSessionVolume(toCandles(current.bars), history, now), sources: ["yahoo"], requestedBaselineSessions: n, providerFailures: failures,
    sourceNote: "Yahoo's public one-minute chart bars, regular session only, for today and every baseline session. The minute still in progress and any point after Yahoo's last trade time are left out.",
    costEstimate: { maxNewRequests: windows.length + 1, maxNewCredits: 1, note: `Yahoo costs no MarketData credits: one request for today (cached about a minute) and one per seven-day window of prior sessions (cached a day). Today's broker minute bars were read first to decide the fallback; without IBKR that read is one MarketData credit unless cached.` } };
}

/** Same-minute relative volume. During the regular session, stale or non-IBKR minute bars switch
 * today and the baseline to Yahoo; if Yahoo fails too, the provider answer stands with the Yahoo
 * error added. Never throws. */
export async function intradayVolumeView(sym: string, n: number, now: string, read: VolumeReaders = liveVolumeReaders): Promise<Record<string, unknown>> {
  const today = sessionClock(now).date;
  let current: IntradayCandle[] | undefined, currentError: string | undefined;
  try { current = await read.intradayCandles(sym, today); } catch (e) { currentError = (e as Error).message; }
  const fallbackReason = volumeFallbackReason(current, currentError, now);
  const yahooFailures: { date: string; provider: string; error: string }[] = [];
  // Site page reads and the synthetic demo make no outside request (test/web.test.ts counts them),
  // so there the provider answer stands, as it did before this fallback existed.
  const yahooBlocked = read === liveVolumeReaders && (cachedDataOnly() || process.env.DESK_DEMO === "1");
  if (fallbackReason && !yahooBlocked) {
    try { return { ...await yahooSessionVolume(sym, n, now, read.yahooMinuteBars), fallbackReason }; }
    catch (e) { yahooFailures.push({ date: today, provider: "yahoo", error: (e as Error).message }); }
  }
  const extra = fallbackReason ? { fallbackReason: `${fallbackReason}; ${yahooBlocked ? "this read makes no live Yahoo request" : "the Yahoo fallback failed too"}` } : {};
  try {
    if (currentError !== undefined) throw new Error(currentError);
    const from = new Date(Date.parse(`${today}T12:00:00Z`) - (n * 3 + 10) * DAY).toISOString().slice(0, 10);
    const dates = (await read.candleSessions(sym, from, today)).filter((d) => d < today).slice(-n);
    const history: { date: string; candles: IntradayCandle[] }[] = [];
    const failures: { date: string; provider?: string; error: string }[] = [];
    for (const date of dates) {
      try { history.push({ date, candles: await read.intradayCandles(sym, date) }); }
      catch (e) { failures.push({ date, error: (e as Error).message }); }
    }
    const sources = [...new Set([...current!, ...history.flatMap((h) => h.candles)].map((r) => r.source ?? "unknown"))];
    return { ...(sources.length > 1 ? { unavailable: "Minute volume providers differ across sessions; no comparable RVOL.", sources } : relativeSessionVolume(current!, history, now)), sources, requestedBaselineSessions: n, providerFailures: [...failures, ...yahooFailures], ...extra,
      costEstimate: { maxNewRequests: n + 2, maxNewCredits: n + 2, note: "One daily session-date query plus one minute-candle query per date (<=960 candles/date); cache hits cost zero." } };
  } catch (e) { return { unavailable: (e as Error).message, ...(yahooFailures.length ? { providerFailures: yahooFailures } : {}), ...extra }; }
}

// ---------- symbol ----------

export async function symbol(args: { withVwap?: boolean; vwapAnchor?: string; symbol: string; peers?: string[]; withOptions?: boolean; withVolume?: boolean; volumeSessions?: number; withFundamentals?: boolean; detail?: boolean }) {
  const sym = args.symbol.toUpperCase();
  const peers = args.peers?.map(s => s.trim().toUpperCase());
  if (peers && (peers.length < 2 || peers.length > 4 || new Set([sym, ...peers]).size !== peers.length + 1 || peers.some(s => !/^[A-Z0-9][A-Z0-9.-]{0,11}$/.test(s)))) throw new Error("Pass two to four distinct peer tickers, excluding the company itself.");
  const bookCtx = loadSymbolBookContext(sym);
  const b = bars(sym);
  const snap = snapshot(b);
  const bench = bars(config().benchmark).map((x) => x.close);
  const c = b.map((x) => x.close);
  const rs = (n: number) => {
    const own = ret(c, n);
    const mkt = ret(bench, n);
    return own !== undefined && mkt !== undefined ? round(own - mkt, 1) : undefined;
  };
  const held = (await heldWeights()).get(sym);
  // Held names only; withOptions=true also refreshes a positioning chain older than today (one more credit).
  const positioning = await heldPositioning(sym, !!args.withOptions);
  const record = positioningRecord(sym, !!args.detail);
  let earningsRows: Awaited<ReturnType<typeof earnings>> | { error: string } = [];
  try {
    earningsRows = await earnings(sym);
  } catch (e) {
    earningsRows = { error: (e as Error).message };
  }
  const today = sessionClock(new Date().toISOString()).date;
  const next = Array.isArray(earningsRows) ? earningsRows.find((r) => isPendingEarnings(r) && r.reportDate >= today) : undefined;
  let optionsView: unknown;
  if (args.withOptions && snap) {
    try {
      optionsView = await atmVol(sym, snap.close, Array.isArray(earningsRows) ? earningsRows : undefined);
    } catch (e) {
      optionsView = { error: (e as Error).message };
    }
  }
  let intradayVolume: unknown;
  if (args.withVolume) intradayVolume = await intradayVolumeView(sym, args.volumeSessions ?? 10, new Date().toISOString());
  let vwap: unknown;
  if (args.withVwap || args.vwapAnchor) {
    try { vwap = await symbolVwap(sym, args.vwapAnchor, Array.isArray(earningsRows) ? earningsRows : undefined); }
    catch (e) { vwap = { unavailable: (e as Error).message }; }
  }
  let economics: unknown;
  if (args.withFundamentals || peers) {
    try { economics = fundamentalsWithFreshness(await fundamentals(sym, args.detail)); }
    catch (e) { economics = { unavailable: (e as Error).message }; }
  }
  const peerValuation = peers ? await Promise.all([sym, ...peers].map(async ticker => {
    let data: any = economics;
    if (ticker !== sym) {
      try { data = fundamentalsWithFreshness(await fundamentals(ticker)); }
      catch (e) { data = { unavailable: (e as Error).message }; }
    }
    const metric = (m: any) => typeof m?.value === "number" && Number.isFinite(m.value)
      ? { value: m.value, ...(m.warning ? { warning: m.warning } : {}) } : { value: null, reason: m?.reason || data?.unavailable || "Figure unavailable" };
    return { symbol: ticker, company: data?.company ?? ticker, reportingCurrency: data?.reportingCurrency ?? null, latestQuarterEnd: data?.latestQuarterEnd ?? null,
      ...(!data?.latestQuarterEnd ? { reason: data?.unavailable ?? "Latest quarter end unavailable" } : {}), price: data?.valuation?.price ?? null,
      priceSales: metric(data?.valuation?.priceSales), evSales: metric(data?.valuation?.evSales),
      priceFreeCashFlow: metric(data?.valuation?.priceFreeCashFlow), priceEarningsReported: metric(data?.valuation?.priceEarningsGaap),
      salesGrowthYoyPct: metric(data?.ttm?.revenueGrowthPct), operatingMarginPct: metric(data?.ttm?.operatingMarginPct),
      profitBeforeTax: metric(data?.ttm?.profitBeforeTax), profitBeforeTaxGrowthYoyPct: metric(data?.ttm?.profitBeforeTaxGrowthPct), netIncomeGrowthYoyPct: metric(data?.ttm?.netIncomeGrowthPct) };
  })) : "not checked: pass peers (two or more) before backing a buy or sale";
  const results = held !== undefined && Array.isArray(earningsRows) ? beforeResults(earningsRows) : undefined;
  return {
    symbol: sym,
    peerValuation,
    ...(results ? { beforeResults: results } : {}),
    bookContext: bookCtx,
    dailyHistory: dailyHistory(sym, args.detail),
    ...(args.withFundamentals ? { fundamentals: economics } : {}),
    ...(snap ? { technicals: snap } : { technicals: "no local bars; use quotes() and web research" }),
    relativeToSpy: { d20: rs(20), d60: rs(60), d120: rs(120) },
    levels: levels(b),
    themes: themesOf(sym),
    heldWeightPct: held === undefined ? undefined : round(held) ?? null,
    ...(positioning ? { positioning } : {}),
    ...(record ? { positioningRecord: record } : {}),
    ...(ownerIntents().has(sym) ? { ownerIntent: intentView(ownerIntents().get(sym)) } : {}),
    earnings: Array.isArray(earningsRows) ? { next, ...(next ? { dateNote: EARNINGS_DATE_NOTE } : {}), recent: earningsRows.filter((r) => r.reportDate < today).slice(-4) } : earningsRows,
    ...(optionsView ? { options: optionsView } : {}),
    ...(args.withVolume ? { intradayVolume } : {}),
    ...(args.withVwap || args.vwapAnchor ? { vwap } : {}),
  };
}

/** ATM implied vol and the priced move to expiry (or through the next earnings date). One credit. */
async function atmVol(sym: string, spot: number, earningsRows?: Awaited<ReturnType<typeof earnings>>) {
  const today = sessionClock(new Date().toISOString()).date;
  const next = earningsRows?.find((r) => isPendingEarnings(r) && r.reportDate >= today);
  const earningsDate = next?.reportDate;
  const dte = earningsDate ? Math.max(7, Math.ceil((Date.parse(earningsDate) - Date.now()) / 864e5) + 3) : 30;
  const rows = await optionChain(sym, { dte, side: "call", strikeRange: [spot * 0.95, spot * 1.05] });
  const atm = rows.sort((a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot))[0];
  if (!atm?.iv) return { note: "no option data" };
  return {
    expiration: atm.expiration,
    dte: atm.dte,
    atmIvPct: round(atm.iv * 100, 1),
    expectedMove1SdPct: round(atm.iv * Math.sqrt(atm.dte / 365) * 100, 1),
    ...(earningsRows ? earningsWindow(earningsRows, atm.expiration) : { spansEarnings: null, earningsUnavailable: "No upcoming report date available; this does not prove no earnings before expiry." }),
    updated: atm.updated,
  };
}

// ---------- scan ----------

const PRESETS = {
  momentum: "Strongest 20/60-session relative strength.",
  leaders_pullback: "Strong relative strength (score >= 75), still above the 50-day, pulled back near the 20-day (RSI 38-58).",
  breakouts: "Within 2% of the 52-week high on above-average volume (RVOL >= 1.3).",
  oversold_uptrend: "Above the 200-day but RSI below 35.",
  laggards_turning: "Weak over 60 sessions and below the 200-day, but back above the 20-day with rising volume.",
  big_movers: "Largest absolute moves in the last session.",
  high_rvol: "Highest volume versus the 20-day average in the last session.",
} as const;
export type Preset = keyof typeof PRESETS;

export async function scan(args: { preset: Preset; limit?: number; universe?: "themes" | "all" | "holdings" | "watchlist" }) {
  const held = await heldWeights();
  const watchlist = args.universe === "watchlist" ? readWatchlist() : undefined;
  const universe =
    args.universe === "watchlist" ? watchlistSymbols(watchlist).filter(s => !nonUSHistory(bars(s)))
      : args.universe === "holdings"
      ? [...held.keys()]
      : args.universe === "all"
        ? allSymbols()
        : [...new Set(Object.entries(loadThemes().universes).filter(([k]) => !k.startsWith("_") && k !== "inverse").flatMap(([, v]) => v))];
  const stats = symbolStats(universe);
  const order = (key: "r20" | "r60") => new Map([...stats].sort((a, b) => a[1][key] - b[1][key]).map(([s], i, arr) => [s, i / Math.max(arr.length - 1, 1)]));
  const p20 = order("r20");
  const p60 = order("r60");
  type Row = Snapshot & { symbol: string; score: number };
  const rows: Row[] = [];
  for (const s of stats.keys()) {
    const snap = snapshot(bars(s));
    if (snap) rows.push({ ...snap, symbol: s, score: Math.round((((p20.get(s) ?? 0) + (p60.get(s) ?? 0)) / 2) * 100) });
  }
  const f: Record<Preset, (r: Row) => boolean> = {
    momentum: () => true,
    leaders_pullback: (r) => r.score >= 75 && (r.vsSma50 ?? -1) > 0 && Math.abs(r.vsSma20 ?? 99) <= 3 && (r.rsi14 ?? 0) >= 38 && (r.rsi14 ?? 100) <= 58,
    breakouts: (r) => (r.from52wHigh ?? -99) >= -2 && (r.rvol20 ?? 0) >= 1.3,
    oversold_uptrend: (r) => (r.vsSma200 ?? -1) > 0 && (r.rsi14 ?? 100) < 35,
    laggards_turning: (r) => (r.chg60d ?? 0) < 0 && (r.vsSma200 ?? 0) < 0 && (r.vsSma20 ?? -1) > 0 && (r.chg5d ?? 0) > 0 && (r.rvol20 ?? 0) >= 1.2,
    big_movers: () => true,
    high_rvol: (r) => r.rvol20 !== undefined,
  };
  const sort: Record<Preset, (a: Row, b: Row) => number> = {
    momentum: (a, b) => b.score - a.score,
    leaders_pullback: (a, b) => b.score - a.score,
    breakouts: (a, b) => (b.rvol20 ?? 0) - (a.rvol20 ?? 0),
    oversold_uptrend: (a, b) => (a.rsi14 ?? 0) - (b.rsi14 ?? 0),
    laggards_turning: (a, b) => (b.chg5d ?? 0) - (a.chg5d ?? 0),
    big_movers: (a, b) => Math.abs(b.chg1d ?? 0) - Math.abs(a.chg1d ?? 0),
    high_rvol: (a, b) => (b.rvol20 ?? 0) - (a.rvol20 ?? 0),
  };
  const hits = rows.filter(f[args.preset]).sort(sort[args.preset]);
  return {
    preset: args.preset,
    definition: PRESETS[args.preset],
    ...(args.universe === "watchlist" ? { watchlist: watchlist ? watchlistCoverage(watchlist, new Set(rows.map(r => r.symbol)))
      : { status: "source_missing", reason: "Private owner watchlist is absent; no membership inferred from themes or legacy lists.", entries: [] } } : {}),
    asOf: lastSession(),
    scanned: rows.length,
    coverage: { universeMembers: universe.length, scanned: rows.length, currentSession: rows.filter(r => r.asOf === settledUSSessionDate()).length, stale: rows.filter(r => r.asOf !== settledUSSessionDate()).length },
    unavailable: { rvol20: rows.filter((r) => r.rvol20 === undefined).length, from52wHigh: rows.filter((r) => r.from52wHigh === undefined).length },
    matches: hits.length,
    rows: hits.slice(0, args.limit ?? 15).map((r) => ({
      symbol: r.symbol,
      asOf: r.asOf, dailyHistory: dailyHistory(r.symbol),
      themes: themesOf(r.symbol).slice(0, 2),
      close: r.close,
      chg1d: r.chg1d,
      chg20d: r.chg20d,
      chg60d: r.chg60d,
      rsScore: r.score,
      trend: r.trend,
      rsi14: r.rsi14,
      vsSma50: r.vsSma50,
      from52wHigh: r.from52wHigh,
      rvol20: r.rvol20,
      ...(held.has(r.symbol) ? { heldWeightPct: round(held.get(r.symbol)) ?? null } : {}),
    })),
  };
}

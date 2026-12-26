import { TAPE_ROWS, GIANTS } from "../../web/js/market-tape.js";
import { realHistory } from "../web/market-history";
import { themeRanks } from "../calc/themes";
import { SECTOR_SYMBOL_PATTERN, sectorRelativeReturns } from "../calc/sectors-relative";
import { morningWarning, MORNING_WARNING_IDS } from "../morning-warning";
import { sentimentPanel, sentimentCycleInputs } from "../data/sentiment-read";
import { sentimentEvents } from "../data/sentiment-events";
import { carrierPair } from "../calc/sentiment-downside";
import { compactCarrierPair, compactSentimentEvents, compactSentimentPanel, compactSentimentSectors, type SentimentView } from "../data/sentiment-view";
import { frontMonthWtiCloses } from "../web/prices";
import { readCdsView } from "../data/dtcc-cds";
import { FED_PATH_SERIES, fedPathView, readFedPathContracts } from "../data/fed-path";
import { MARKET } from "../data/market-universe";
import { config } from "../config";
import { williamsR14w } from "../data/weekly-history";
import { savedVixCloses, vixCurveView } from "../data/vix-curve";
import { VIX_INDEX, vixIndexQuote } from "../data/vix-index-quote";
import { withCachedData } from "../data/access";
import { cryptoMarket, cryptoSpot } from "../data/crypto";
import { btcFlowLines } from "../data/btc-flows";
import { asiaOvernight } from "../data/asia-overnight";
import { hyperliquid } from "../data/hyperliquid";
import { EURO_SYMBOL, euroNow, euroQuoteRow } from "../data/euro-live";
import { freshnessFields, usRegularSessionOpen } from "../data/freshness";
import { dailyThemeMove } from "../calc/theme-moves";
import { breadthHistory, breadthReadings, currentBreadth50d, deskBreadthSource } from "../calc/breadth";
import { breadthView } from "../calc/breadth-view";
import { bars, lastSession } from "../data/bars";
import { beforeDeadline, FredError, refiningMargin, boeAssets, changeView, savedCentralBankSeries, fredFreshness, fredCalendarDates, releaseCalendarView, fredSeries, fredStaleAfterDays, MACRO_FRED_SERIES, MACRO_ROWS, MACRO_LIQUIDITY, globalLiquidityView, levelView, monthlyView, pbocAssets, yoyView, type Series } from "../data/fred";
import { LIQUIDITY_STUDY_FILE, liquidityLine, liquidityStudyLabel, NET_LIQUIDITY_DEFINITION, netLiquidityView, UNTESTED_LABEL } from "../calc/liquidity";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { budgetStatus, quote } from "../data/marketdata";
import { settledUSSessionDate, quoteTiming } from "../data/volume";
import { round, snapshot } from "../calc/indicators";
import { loadThemes, symbolStats, themePresentation, themeView } from "../calc/themes";
import { dailyHistory, sharedClosingPrices, sectorHoldings } from "./shared";
import { readLeadersView } from "../leaders";
import { europeView } from "../data/europe-view";
import { compactLeaders } from "../why-read";
import { realLevelsView } from "../data/real-levels";


// ---------- market ----------



function vixCloses() {
  return { history: savedVixCloses(), source: "Yahoo" };
}

/** The live euro rate and coin spot prices carry asOf, and late during US regular hours (src/data/freshness.ts). */
export function updatedFreshness<T extends object>(euro: T, now?: string) {
  return "updated" in euro && typeof euro.updated === "string" ? { ...euro, ...freshnessFields(euro.updated, now) } : euro;
}
export function liveCryptoFreshness<T extends object>(crypto: T, now?: string): T {
  // An unavailable read has no assets list; it stays as it is.
  if (!("assets" in crypto) || !Array.isArray(crypto.assets)) return crypto;
  return { ...crypto, assets: (crypto.assets as { spot: unknown }[]).map(asset => {
    const spot = asset.spot as { priceUsd?: { asOf?: string } } | null;
    return spot && typeof spot === "object" && spot.priceUsd ? { ...asset, spot: { ...spot, ...freshnessFields(spot.priceUsd.asOf, now) } } : asset;
  }) };
}

export async function market(args: { breadthSessions?: number; detail?: boolean } = {}) {
  // Started first: its two Yahoo reads wait on the shared Yahoo gate while the stored reads below run.
  const asiaRead = asiaOvernight();
  const rows = MARKET.map(([s, label]) => {
    const snap = snapshot(bars(s));
    return snap ? { symbol: s, label, dailyHistory: dailyHistory(s, args.detail), asOf: snap.asOf, close: snap.close, chg1d: snap.chg1d, chg5d: snap.chg5d, chg20d: snap.chg20d, ytd: snap.ytd, trend: snap.trend, vsSma50: snap.vsSma50, rsi14: snap.rsi14, vsSma200:snap.vsSma200, rvol20:snap.rvol20 } : { symbol: s, label, missing: true, dailyHistory: dailyHistory(s, args.detail) };
  });
  const breadthSource = deskBreadthSource(), { members } = breadthSource;
  const stats = symbolStats(members);
  const st = [...stats.values()];
  const histories = breadthSource.readHistories();
  const priceBases = [...histories.values()].flatMap(rows => rows.at(-1)?.provenance ? [rows.at(-1)!.provenance!] : []);
  const breadth = breadthHistory(members, histories, breadthSource.dates, args.breadthSessions);
  // The headline 50-day number is stated only for the latest completed session at full coverage;
  // otherwise a stale close could be mistaken for today's. History rows keep their own dates and coverage.
  const now50d = currentBreadth50d(breadth.comparison?.asOf, breadth.comparison?.above50d.currentPct, breadth.comparison?.above50d.sharedCovered ?? 0, breadth.universeMembers, settledUSSessionDate());
  const readings = breadthReadings(members,histories,bars(config().benchmark).map(b=>b.date));
  if (now50d.unknown) readings.readings.pctAbove50d!.value = null;
  const perpetuals = await hyperliquid.market();
  // The tape's EURUSD=X row below is a dated Yahoo close; this is the live rate, or a plain line saying there is none.
  const euroLive = await euroNow();
  return {
    lastSession: lastSession(), expectedThrough: settledUSSessionDate(),
    ...(perpetuals ? { perpetuals } : {}),
    // During US regular hours every other price below is a dated close, never a live one.
    ...(usRegularSessionOpen(new Date().toISOString()) ? { livePrices: "Only euroNow and crypto spot are live here, each with its asOf; rows, tape and giants are dated closes. Live share prices: quotes." } : {}),
    euroNow: updatedFreshness(euroLive),
    crypto: liveCryptoFreshness(await cryptoMarket()),
    bitcoinFlows: btcFlowLines(config().dataDir, Date.now()),
    asiaOvernight: await asiaRead,
    // Crypto has its own block above; the default read leaves out its empty tape rows.
    ...realLevelsView(TAPE_ROWS.filter(r=>r.realSymbol&&(args.detail||!r.crypto)).map(r=>{
      const symbol=r.realSymbol!,stored=realHistory(symbol),vix=symbol==='^VIX'?vixCloses():undefined,history=vix?vix.history:stored?.currency===r.currency?stored.bars:[];
      const snap=snapshot(history);
      return {symbol,currency:r.currency,source:vix?vix.source:'Yahoo',...snap,close:history.at(-1)?.close,
        closeChangeAbs:history.length>1?history.at(-1)!.close-history.at(-2)!.close:undefined,closes30:history.slice(-30).map(({date,close})=>({date,close}))};
    }),settledUSSessionDate(),args.detail),
    giants:GIANTS.map(([symbol,label])=>{const history=bars(symbol!);return {symbol:symbol!,label,...snapshot(history),closes30:history.slice(-30).map(({date,close})=>({date,close}))};}),
    ...sharedClosingPrices(rows),
    // Beside breadth, not inside it: the breadth evidence keeps its own size budget (test/breadth-data.test.ts).
    williamsR14w: williamsR14w(args.detail),
    vixCurve: vixCurveView(args.detail),
    breadth: {
      stocks: st.length,
      priceEvidence: { sources: [...new Set(priceBases.map(p => p.source))], adjustmentBases: [...new Set(priceBases.map(p => p.adjustment ?? "unknown"))], incompleteBarsExcluded: true },
      summaryBasis: "Same stocks on both named days; raw daily percentages remain in latest/history.",
      coverage: { universeMembers: members.length, covered50d: breadth.comparison?.above50d.sharedCovered ?? 0, covered200d: breadth.comparison?.above200d.sharedCovered ?? 0, from: breadth.comparison?.from ?? null, asOf: breadth.comparison?.asOf ?? null },
      pctAbove50d: now50d.pctAbove50d ?? undefined,
      ...(now50d.unknown ? { pctAbove50dUnknown: now50d.unknown } : {}),
      pctAbove200d: breadth.comparison?.above200d.currentPct ?? undefined,
      pctUp20d: st.length ? round((st.filter((x) => x.r20 > 0).length / st.length) * 100, 0) : undefined,
      pctUpLastSession: breadth.latest?.changeDenominator ? round(breadth.latest.advancing / breadth.latest.changeDenominator * 100, 3) : undefined,
      ...breadthView(breadth, args.detail),
      ...(now50d.unknown && breadth.latest ? { latest: { ...breadth.latest, pctAbove50d: null } } : {}),
      ...readings,
    },
    note: "Dated complete daily closes from the local bar store; dailyHistory names source, adjustment basis and missing sessions. Unknown legacy provenance remains explicit; an observation without verifiedRegularClose must not be stated as a confirmed regular-session close. Breadth comparisons use the same stocks on both days, with lost/gained coverage counts. Use quotes() for intraday prices.",
  };
}

/** Stored sentiment and the desk's existing cycle inputs, without a synthesized verdict. */
export async function sentiment(args: { view?: SentimentView } = {}) {
  return withCachedData(async () => {
    if (args.view === "records") return { view: "records" as const, ...sentimentPanel() };
    if (args.view === "sectors") {
      const s = await sectors({ limit: Number.MAX_SAFE_INTEGER, detail: true });
      const { heldWeightsAsOf, heldWeightsSource, ...sectorEvidence } = s;
      return { view: "sectors" as const, asOf: s.asOf, sectors: { ...sectorEvidence, themes: s.themes.map(({ heldWeightPct, held, ...row }) => row) } };
    }
    const { downsideInputs, ...cycleInputs } = sentimentCycleInputs();
    let sectorRows: unknown;
    try {
      sectorRows = compactSentimentSectors(await sectors({ limit: Number.MAX_SAFE_INTEGER }));
    } catch { sectorRows = { unavailable: "Stored sector/theme leadership cannot be read." }; }
    return { view: "summary" as const, ...compactSentimentPanel(sentimentPanel()), cycleInputs, downside: { inputs: downsideInputs, events: compactSentimentEvents(sentimentEvents()),
      carriers: { equalAgainstCap: [carrierPair("RSP", "SPY", bars("RSP"), bars("SPY")), carrierPair("QQQE", "QQQ", bars("QQQE"), bars("QQQ"))].map(compactCarrierPair), sectors: sectorRows } } };
  });
}

// ---------- macro ----------

const MACRO = MACRO_ROWS;
const LIQUIDITY = MACRO_LIQUIDITY;

// At one FRED request per ten seconds only part of the list may fit.
// Bound the queue to this call. Late reads cannot populate a cache for the next one.
const MACRO_DEADLINE_MS = 30_000;

/** The study's label from its result file in the data folder; the untested label when it is missing or unreadable. */
export function readLiquidityStudyLabel(dataDir = config().dataDir): string {
  try { return liquidityStudyLabel(JSON.parse(readFileSync(join(dataDir, LIQUIDITY_STUDY_FILE), "utf8"))); }
  catch { return UNTESTED_LABEL; }
}

type Missing = { id: string; reason: string };
const missingReason = (read: { error: unknown } | { late: true }) => "late" in read ? "timed out"
  : read.error instanceof FredError && read.error.diagnosis === "request timed out" ? "timed out"
  : read.error instanceof FredError && read.error.paused ? "paused by provider"
  : read.error instanceof FredError && read.error.diagnosis === "API key missing" ? "no key"
  : (read.error as Error).message;

/** deadlineMs is a test seam; the tool always uses MACRO_DEADLINE_MS. */
export async function macro(args: { extra?: string[] }, deadlineMs = MACRO_DEADLINE_MS) {
  const until = Date.now() + deadlineMs;
  const asOf = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/New_York" }).format(new Date());
  // Enough history for year-over-year on monthly series that publish two months late.
  const start = new Date(Date.now() - 800 * 864e5).toISOString().slice(0, 10);
  const extra = (args.extra ?? []).map((x) => x.toUpperCase());
  const macroIds = [...new Set([...MORNING_WARNING_IDS, ...MACRO_FRED_SERIES.filter(s => s.group !== "fed" && s.group !== "extra").map(s => s.id), ...extra])];
  const fedOnly = new Set(FED_PATH_SERIES.filter(id => !macroIds.includes(id)));
  const ids = [...macroIds, ...fedOnly];
  const got = new Map<string, Series>();
  const saved = new Map<string, { savedAt: string; reason: string }>();
  const missing: Missing[] = [];
  const fedMissing: Missing[] = [];
  const errors: string[] = [];
  const stop = new AbortController();
  const deadline = AbortSignal.any([stop.signal, AbortSignal.timeout(deadlineMs)]);
  // Cancelled two seconds early so its saved closes still arrive inside the deadline.
  const oil = beforeDeadline(frontMonthWtiCloses(AbortSignal.timeout(Math.max(0, deadlineMs - 2_000))), until);
  const fedRead = readFedPathContracts(asOf, until);
  // Complete the six warning inputs first. One FRED request outstanding at a time
  // lets us stop the entire queue when the next paced start would miss the deadline.
  const queue = [...new Set([...extra, ...ids])].filter(id => !MORNING_WARNING_IDS.includes(id));
  const settle = async (id: string, work?: Promise<Series>) => {
    const read = work ? await beforeDeadline(work, until) :
      deadline.aborted || Date.now() >= until ? { late: true as const } :
      await beforeDeadline(fredSeries(id, start, deadline, until), until);
    if ("value" in read) return void got.set(read.value.id, read.value);
    const reason = missingReason(read);
    if (!work && reason === "timed out") stop.abort();
    if ("error" in read && !fedOnly.has(id)) errors.push(work ? (read.error as Error).message : `${id}: ${(read.error as Error).message}`);
    const copy = work ? savedCentralBankSeries(id) : undefined;
    if (copy) { got.set(copy.data.id, copy.data); saved.set(copy.data.id, { savedAt: copy.savedAt, reason }); }
    else (fedOnly.has(id) ? fedMissing : missing).push({ id, reason });
  };
  const centralBanks = Promise.all([settle("BOE-RPQB75A", boeAssets(start)), settle("PBOC_ASSETS", pbocAssets())]);
  const europe = europeView(config().dataDir, asOf);
  missing.push(...europe.missing);
  for (const id of MORNING_WARNING_IDS) await settle(id);
  const calendarRead = await fredCalendarDates(asOf, until, deadline);
  if (calendarRead.expired) stop.abort();
  for (const id of queue) await settle(id);
  await centralBanks;
  const dated = (id: string) => ({ ...(got.has(id) ? fredFreshness(got.get(id)!) : {}), ...(saved.has(id) ? { fromSavedCopy: saved.get(id) } : {}) });
  const rows = MACRO.map((m) => {
    const s = got.get(m.id);
    if (!s) return { id: m.id, label: m.label, missing: true };
    const from = dated(m.id);
    const view = m.kind === "yoy" ? yoyView(s.obs) : m.kind === "change" ? changeView(s.obs) : m.kind === "monthly" ? monthlyView(s.obs) : levelView(s.obs);
    return { id: m.id, label: m.label, units: m.kind === "yoy" ? "% year over year" : m.kind === "change" ? "thousands of jobs" : s.units, ...view, ...(m.id==="DGS10"&&s.obs.length>1?{chg1dAbs:s.obs.at(-1)!.value-s.obs.at(-2)!.value}:{}), ...from };
  });
  // Net liquidity in $ billions (src/calc/liquidity.ts), dated where all three parts have reported.
  const [w, t, rrp] = LIQUIDITY.map((id) => got.get(id));
  const netInputs = { balanceSheet: w?.obs ?? [], treasuryAccount: t?.obs ?? [], reverseRepo: rrp?.obs ?? [] };
  const netLiquidity = w?.obs.length && t && rrp ? { ...netLiquidityView(netInputs), definition: NET_LIQUIDITY_DEFINITION } : undefined;
  const lag = (id: string) => fredStaleAfterDays(id) ?? 10;
  const liquidity = liquidityLine({ ...netInputs, reserves: got.get("WRESBAL")?.obs ?? [], sofr: got.get("SOFR")?.obs ?? [], iorb: got.get("IORB")?.obs ?? [], swapLines: got.get("SWPT")?.obs ?? [] },
    asOf, { netLiquidity: Math.max(lag("WALCL"), lag("WTREGEN")), reserves: lag("WRESBAL"), repoGap: lag("SOFR"), swapLines: lag("SWPT") }, readLiquidityStudyLabel());
  const extraRows = extra.map((id) => {
    const s = got.get(id);
    const view = /^(monthly|quarterly|annual)/i.test(s?.frequency ?? "") ? monthlyView(s!.obs) : levelView(s?.obs ?? []);
    return s ? { id, title: s.title, units: s.units, frequency: s.frequency, ...view, ...dated(id) } : { id, missing: true };
  });
  const releaseRows = MACRO_FRED_SERIES.filter(s => s.group === "release").flatMap(spec => {
    const s = got.get(spec.id);
    return s ? [{ id: s.id, title: s.title, units: s.units, ...monthlyView(s.obs), ...dated(s.id) }] : [];
  });
  const lastValues = [...rows, ...extraRows, ...releaseRows].map(row => ({ ...row, obs: got.get(row.id)?.obs }));
  const oilRead = await oil;
  const wti = "value" in oilRead ? oilRead.value : undefined;
  if (!wti) missing.push({ id: "CL=F", reason: "late" in oilRead ? "timed out" : "front-month WTI futures closes unavailable" });
  const { dates: releaseDates, through, observedAt, coverage } = calendarRead;
  const releaseCalendar = { observedAt, coverage, ...releaseCalendarView(releaseDates, asOf, through, lastValues) };
  for (const row of [...rows, ...extraRows]) if (got.has(row.id)) Object.assign(row, fredFreshness(got.get(row.id)!, releaseDates));
  for (const c of releaseCalendar.coverage) if (c.status === "unavailable") missing.push({ id: `release-dates-${c.releaseId}`, reason: c.error ?? "unavailable" });
  const { window: fedWindow, contracts: fedContracts } = await fedRead;
  const fedView = fedPathView(asOf, fedWindow.decisions, fedWindow.allDecisions, fedContracts, got);
  const fedPath = { ...fedView, missing: [...fedView.missing.filter(row => !fedMissing.some(failed => failed.id === row.id)), ...fedMissing],
    calendarCoverage: fedWindow.calendar.coverage, calendarMissing: fedWindow.calendar.missing };
  return {
    rows,
    aiCreditSwaps: readCdsView(config().dataDir, asOf),
    fedPath,
    refiningMargin: refiningMargin(got.get("DCOILWTICO")?.obs??[],got.get("DGASNYH")?.obs??[],got.get("DHOILNYH")?.obs??[]),
    morningWarning: morningWarning(got, asOf, wti, fedPath),
    releaseCalendar,
    ...(netLiquidity ? { netLiquidity } : {}),
    liquidityLine: liquidity,
    globalLiquidity: globalLiquidityView(got),
    europe: europe.series,
    ...(extraRows.length ? { extra: extraRows } : {}),
    ...(errors.length ? { errors } : {}),
    ...(missing.length ? { missing } : {}),
    note: "US macro via FRED (St. Louis Fed). Reads use your key and report unavailable series in missing. The deadline is 30 seconds. savedAt is the observation retrieval time. No FRED response is saved. A stale observation must not be read as current. globalLiquidity adds five central banks' gross total assets from FRED and official BoE/PBOC feeds, dated local-currency changes and USD conversion. These assets are separate from US netLiquidity. liquidityLine is one ready dated sentence on net liquidity, bank reserves, the repo rate (SOFR) against the reserve rate (IORB) and Fed swap-line use; a part without current data says so in place, and its last sentence says whether the desk's liquidity study found a tested edge. Each row shows its latest reading's date. WTI and Brent are EIA spot prices, a few days behind and can differ a lot from the front-month futures quoted in the news. The warning table's oil row judges that official spot too, with settled front-month WTI futures closes (Yahoo CL=F) beside it for context only. Its fedRiseOdds line gives the market's odds of a rise at each of the next two Fed meetings, also context, never a red. fedPath adds dated market-implied Fed probabilities from Yahoo monthly Fed Funds futures closes using CME FedWatch's methodology: market pricing, not a forecast. europe comes from the desk's own saved store, never a live read: the euro rate is the European Central Bank's daily reference rate in US dollars per euro (range and percentile since 2007), and Dutch gas is Dutch TTF front-month futures closes from Yahoo in euros per MWh, kept from October 2017; a series missing, unreadable or past its stale-after days is listed in missing instead of shown.",
    source: "https://fred.stlouisfed.org",
  };
}

export async function sectors(args: { theme?: string; detail?: boolean; limit?: number; offset?: number; rankTrail?: boolean; symbols?: string[] }) {
  if (args.symbols && (!args.symbols.length || args.symbols.length > 20 || args.symbols.some(s => !SECTOR_SYMBOL_PATTERN.test(s.trim())))) throw new Error("symbols needs 1–20 valid stock symbols.");
  const { weights, heldWeightsAsOf, heldWeightsSource } = sectorHoldings();
  const v = themeView(weights);
  const rankSessions=bars(config().benchmark).map(b=>b.date);
  const ranks=themeRanks(v.themes,new Map([...new Set(v.themes.flatMap(t=>t.constituents))].map(s=>[s,bars(s)])),rankSessions,args.rankTrail);
  const presentation = themePresentation(v, args);
  const universe = loadThemes();
  const symbols = [...new Set((args.symbols ?? []).map(s => s.trim().toUpperCase()))];
  const relativeSymbols = [...new Set(["SPY", "QQQ", ...symbols, ...presentation.themes.flatMap(row => Object.entries(universe.universes)
    .filter(([key]) => (universe.universeMeta?.[key]?.label ?? key) === row.theme).flatMap(([, xs]) => xs))])];
  const relative = sectorRelativeReturns(new Map(relativeSymbols.map(s => [s, bars(s)])));
  const sessions = bars(config().benchmark).map((b) => b.date);
  const themes = presentation.themes.map((row) => {
    const members = Object.entries(universe.universes).filter(([key]) => (universe.universeMeta?.[key]?.label ?? key) === row.theme).flatMap(([, xs]) => xs);
    return { ...row, ...ranks.get(row.theme), relativeReturns: relative.measure(members), dailyMove: dailyThemeMove(members, new Map(members.map((s) => [s, bars(s)])), sessions, args.detail) };
  });
  return { leaders: compactLeaders(readLeadersView(config().dataDir), config().dataDir), asOf: v.asOf, heldWeightsAsOf, heldWeightsSource, excludedStaleMembers: v.excludedStale, ...(v.membership ? { membership: v.membership } : {}), ...presentation, themes,
    relativePerformance: { ...relative.context, stocks: symbols.map(symbol => ({ symbol, ...relative.measure([symbol]) })) },
    method: "Sorted by raw median 20-session return. Breadth changes use the same dated constituents at both ends over 5/20 benchmark sessions, excluding missing/stale bars; separate 50/200-day denominators. Prior membership snapshots restrict comparisons to the intersection; otherwise the current basket is restated historically. Newly making highs = first strict 252-session closing high in the interval for a member not making one at its start, with full aligned history. Price rotation, not measured fund flows." };
}

/** A coin row uses the stock rows' price, change, time and source fields. It has no timing field,
 * which describes the US share session, and its change is against the spot price a day earlier. */
async function cryptoQuoteRow(symbol: string, coin: "BTC" | "ETH") {
  const spot = await cryptoSpot(coin);
  if ("unavailable" in spot) return { symbol, error: spot.error };
  const day = spot.changes["1d"];
  return { symbol, last: spot.priceUsd.value, ...(day && "pct" in day ? { changePct: day.pct } : {}), updated: spot.priceUsd.asOf,
    source: "Coinbase spot price",
    changeBasis: "Against the Coinbase spot price 24 hours earlier, because crypto trades around the clock and has no US close." };
}

export async function quotes(args: { symbols: string[] }) {
  const max = config().marketdata.maxQuoteSymbols;
  const out = [];
  for (const s of args.symbols.slice(0, max)) {
    // Only these spellings are coins; plain BTC and ETH are fund tickers and stay on the stock route.
    const coin = /^(BTC|ETH)-USD$/i.exec(s.trim())?.[1]?.toUpperCase() as "BTC" | "ETH" | undefined;
    // Coin and euro rows carry their price time in `updated`; updatedFreshness reads that field for both.
    if (coin) { out.push(updatedFreshness(await cryptoQuoteRow(s.trim().toUpperCase(), coin))); continue; }
    // The stock route builds a US share contract and can't price a currency pair; see euro-live.ts.
    if (EURO_SYMBOL.test(s.trim())) { out.push(updatedFreshness(await euroQuoteRow(s.trim().toUpperCase()))); continue; }
    // The VIX family are Cboe indexes, not shares: the stock route asks the broker for a share called VIX and gets nothing.
    if (VIX_INDEX.test(s.trim())) { out.push(updatedFreshness(await vixIndexQuote(s.trim().toUpperCase()))); continue; }
    try {
      const q = await quote(s, { waitForReader: true });
      const timing = quoteTiming(q);
      // Snapshot time, as quotesOutput's stale mark: a MarketData fallback can lag while its last trade looks recent.
      out.push({ ...q, timing, ...freshnessFields(timing.snapshotUpdatedAt ?? timing.lastTrade.at) });
    } catch (e) {
      out.push({ symbol: s.toUpperCase(), error: (e as Error).message });
    }
  }
  const perpetuals = await hyperliquid.quotes(args.symbols.slice(0, max));
  return { quotes: out.map(q => ({ ...q, ...(perpetuals?.[q.symbol.toUpperCase()] ? { perpetual: perpetuals[q.symbol.toUpperCase()] } : {}) })), note: "US-listed symbols: live-permission IBKR snapshots when available, otherwise MarketData.app. BTC-USD and ETH-USD are Coinbase spot prices with a 24-hour change. EURUSD (also EUR.USD, EURUSD=X, EUR/USD) is the live euro rate: IBKR's bid-ask midpoint, else Kraken's, with the spread; with neither, an error and no price. VIX, VIX9D and VIX3M (with or without ^) are the Cboe index levels from Yahoo's chart, with Yahoo's own time. Each quote names its source and field sources. timing separates last exchange trade time/session from bid/ask local receipt times; unavailable exchange times/sessions stay unknown. A snapshot update does not date the last trade. Session windows use the scheduled US equity calendar, 2026–2028. Held marks also come from account().", budget: budgetStatus() };
}

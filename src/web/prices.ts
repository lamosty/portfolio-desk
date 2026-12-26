import { politeFetch } from "../data/polite-http";
import { IBApi, EventName, SecType } from "@stoqey/ib";
import { config, ownTerms } from "../config";
import { withCachedData, withLivePrices, requireProviderAccess } from "../data/access";
import { bars, sessionBehind } from "../data/bars";
import { loadLevelsForRead } from "../store-readers";
import { MARKET } from "../data/market-universe";
import { quoteSession, usRegularCloseMinute } from "../data/volume";
import { TAPE_ROWS, GIANTS, quoteAge } from "../../web/js/market-tape.js";
import { realHistory, saveRealHistory } from "./market-history";
import { currencyCloses } from "../data/real-levels";
import { sessionInstant } from "../price-watch-model";
import { readLevelObservations } from "../site-data";
import { collectSessionCloses } from "./closing-prices";
import type { WtiFutureCloses } from "../morning-warning";

export type SitePrice = { symbol: string; currency: string; price: number; at: string;
  source: string; label: "Live" | "Delayed" | "Snapshot" | "Synthetic"; sessionClose?: string; observedAt?: string; changePct?: number; previousClose?: number; previousCloseDate?: string; quoteDay?: string; closeChangePct?: number; basisMismatch?: boolean };
export type PriceTarget = { symbol: string; currency: string; crypto?: boolean; continuous?: boolean };
const positive = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;
/** NY venue clock, not fixed European hours (DST weeks differ). */
export function continuousHours(at:string) {
 const clock = new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',weekday:'short',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date(at));
 const p=Object.fromEntries(clock.map(p=>[p.type,p.value])),minute=Number(p.hour)*60+Number(p.minute);
 return p.weekday!=='Sat' && (p.weekday!=='Sun'||minute>=1080) && (p.weekday!=='Fri'||minute<1020);
}
const nyDay=(at:string)=>new Intl.DateTimeFormat('sv-SE',{timeZone:'America/New_York'}).format(new Date(at));
export const equityHours = (at: string) => ["premarket", "regular", "after_hours"].includes(quoteSession(at));
export function priceLabel(source: string, at: string, now: string, realtime = false, symbol?:string): SitePrice["label"] {
  const candidate:SitePrice["label"]=source === "Coinbase" || source === "IBKR" && realtime ? "Live" : source === "Yahoo" || source === "MarketData" ? "Delayed" : "Snapshot";
  return quoteAge({symbol,at,label:candidate},Date.parse(now)).current?candidate:"Snapshot";
}

/** One non-overlapping loop for the entire server, cancelled with its final subscriber. */
export class SharedPrices {
  private clients = new Set<(rows: SitePrice[]) => void>();
  private timer?: ReturnType<typeof setTimeout>;
  private active?: AbortController;
  private generation = 0;
  constructor(private poll: (signal: AbortSignal) => Promise<SitePrice[]>, private interval = 10_000, private readSaved:()=>SitePrice[]=()=>[]) {}
  /** Read only the existing shared observations; never subscribe or poll. */
  savedRows():SitePrice[] { return this.readSaved().map(row=>({...row})); }
  /** One read without a subscriber, for the demo, whose first visit should already have every price. */
  async readOnce() { await this.poll(new AbortController().signal).catch(()=>[]); }
  subscribe(client: (rows: SitePrice[]) => void) {
    this.clients.add(client);
    if (this.clients.size === 1) { this.generation++; void this.tick(this.generation); }
    return () => { this.clients.delete(client); if (!this.clients.size) this.pause(); };
  }
  private pause() { this.generation++; clearTimeout(this.timer); this.timer = undefined; this.active?.abort(); this.active = undefined; }
  private async tick(generation: number) {
    const controller = new AbortController(); this.active = controller;
    const began = Date.now();
    try {
      const rows = await this.poll(controller.signal);
      if (generation === this.generation) for (const client of [...this.clients]) { try { client(rows); } catch { this.clients.delete(client); } }
    } catch { /* Provider loss is soft; the next loop can recover. No raw provider errors. */ }
    finally {
      if (generation === this.generation && this.clients.size) {
        this.active = undefined;
        this.timer = setTimeout(() => void this.tick(generation), Math.max(0, this.interval - (Date.now() - began)));
      } else if (generation === this.generation) this.pause();
    }
  }
  close() { this.clients.clear(); this.pause(); }
}

/** Dedicated read-only socket: no account, order, shared-client or paid-data calls. */
export async function brokerPrices(targets: PriceTarget[], signal: AbortSignal): Promise<SitePrice[]> {
  const cfg = config(), settings = cfg.sitePrices?.ibkr, clientId = settings?.clientId;
  // An absent/invalid allocation means Yahoo fallback, never an invented client id.
  if (cfg.ibkr.enabled === false || !Number.isSafeInteger(clientId) || clientId! <= 0 || clientId === cfg.ibkr.clientId || clientId === cfg.orders?.connection?.clientId || signal.aborted) return [];
  requireProviderAccess("IBKR");
  const ib = new IBApi({ host: settings?.host ?? "127.0.0.1", port: settings?.port ?? 4001 });
  return new Promise(resolve => {
    const rows = new Map<number, { target: PriceTarget; price?: number; at?: string; type?: number }>();
    let finished = false;
    const finish = () => {
      if (finished) return; finished = true;
      clearTimeout(timer); signal.removeEventListener("abort", finish);
      const now = new Date().toISOString();
      const result = [...rows.values()].flatMap(r => positive(r.price) && r.at && r.type === 1 ? [{ ...r.target, price: r.price, at: r.at, source: "IBKR", label: priceLabel("IBKR", r.at, now, true) }] : []);
      try { for (const id of rows.keys()) ib.cancelMktData(id); ib.disconnect(); } catch { /* Socket already gone. */ }
      ib.removeAllListeners();
      ib.on(EventName.error, () => {}); // Absorb late socket errors after disconnect.
      resolve(signal.aborted ? [] : result);
    };
    const timer = setTimeout(finish, 6500);
    signal.addEventListener("abort", finish, { once: true });
    ib.on(EventName.error, (_error, code) => { if ([502, 504, 326, 1100, 2110].includes(Number(code))) { rows.clear(); finish(); } });
    ib.on(EventName.info, (_message, code) => { if ([1100, 2110].includes(Number(code))) { rows.clear(); finish(); } });
    ib.on(EventName.disconnected, () => { rows.clear(); finish(); });
    ib.on(EventName.marketDataType, (id, type) => { const row = rows.get(id); if (row) row.type = type; });
    ib.on(EventName.tickPrice, (id, field, price) => { const row = rows.get(id); if (row && field === 4 && positive(price)) row.price = price; });
    ib.on(EventName.tickString, (id, field, value) => { const row = rows.get(id); if (row && field === 45 && positive(Number(value))) row.at = new Date(Number(value) * 1000).toISOString(); });
    ib.once(EventName.nextValidId, () => {
      if (finished) return;
      ib.reqMarketDataType(1);
      targets.forEach((target, index) => {
        const id = index + 1; rows.set(id, { target });
        // Streaming ticks are cancelled within this single short snapshot batch. IB's
        // regulatory snapshots can incur fees; do not request those here.
        ib.reqMktData(id, { symbol: target.symbol, currency: "USD", exchange: "SMART", secType: SecType.STK }, "", false, false);
      });
    });
    try { ib.connect(clientId!); } catch { finish(); }
  });
}

async function publicJSON(url: string, source: "Yahoo" | "Coinbase", signal: AbortSignal, deadlineMs = 3000) {
  requireProviderAccess(source);
  const response = await politeFetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(deadlineMs)]) });
  if (!response.ok) throw new Error("Public price unavailable");
  return response.json();
}
/** One Yahoo series (the chart and spark endpoints share its shape) as a site price. */
function yahooRow(target: PriceTarget, series: any): SitePrice | undefined {
  const meta = series?.meta;
  if (meta?.currency !== target.currency || meta.symbol !== target.symbol) return;
  const price = meta.regularMarketPrice, stamp = meta.regularMarketTime;
  const previousClose = meta.chartPreviousClose;
  // Extended-hours observations come from the dated minute series, not regularMarketPrice.
  const timestamps: number[] = series.timestamp ?? [], closes: unknown[] = series.indicators?.quote?.[0]?.close ?? [];
  const last = timestamps.findLastIndex((t, i) => Number.isFinite(t) && positive(closes[i]));
  const at = new Date((last >= 0 ? timestamps[last]! : stamp) * 1000).toISOString();
  const value = last >= 0 ? closes[last] : price;
  if (positive(value) && Number.isFinite(Date.parse(at))) return { ...target, price: value, at, source: "Yahoo", label: priceLabel("Yahoo", at, new Date().toISOString(), false, target.symbol), quoteDay:nyDay(at), ...(positive(previousClose)?{previousClose,changePct:(Number(value)/previousClose-1)*100}:{}) };
}
export async function publicPrice(target: PriceTarget, signal: AbortSignal, deadlineMs = 3000): Promise<SitePrice | undefined> {
  if (target.crypto) {
    const data = await publicJSON(`https://api.exchange.coinbase.com/products/${encodeURIComponent(target.symbol.endsWith("-USD") ? target.symbol : `${target.symbol}-USD`)}/ticker`, "Coinbase", signal, deadlineMs);
    const price = Number(data.price), at = data.time;
    if (positive(price) && typeof at === "string" && Number.isFinite(Date.parse(at))) return { ...target, price, at, source: "Coinbase", label: priceLabel("Coinbase", at, new Date().toISOString()) };
  } else {
    const data = await publicJSON(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(target.symbol)}?interval=1m&range=1d&includePrePost=true`, "Yahoo", signal, deadlineMs);
    return yahooRow(target, data.chart?.result?.[0]);
  }
}
// Yahoo's batched endpoint takes at most 20 symbols. Every outside host allows one request per ten
// seconds across the machine (polite-http), shared with the level watcher, so the site asks Yahoo at
// most twice a minute. A batch may wait in that host queue before it gives up.
export const SPARK_SYMBOLS = 20, SPARK_CALLS = 2, YAHOO_ROUND_MS = 60_000, YAHOO_DEADLINE_MS = 30_000;
/** Up to 20 symbols in one request; five-minute bars still end at the latest trade. */
export async function sparkPrices(targets: PriceTarget[], signal: AbortSignal): Promise<SitePrice[]> {
  const batch = targets.slice(0, SPARK_SYMBOLS), bySymbol = new Map(batch.map(t => [t.symbol, t]));
  if (!batch.length) return [];
  const data = await publicJSON(`https://query1.finance.yahoo.com/v7/finance/spark?symbols=${batch.map(t => encodeURIComponent(t.symbol)).join(",")}&range=1d&interval=5m&includePrePost=true`, "Yahoo", signal, YAHOO_DEADLINE_MS);
  return (Array.isArray(data?.spark?.result) ? data.spark.result : []).flatMap((r: any) => {
    const target = bySymbol.get(r?.symbol), row = target && yahooRow(target, r.response?.[0]);
    return row ? [row] : [];
  });
}

export async function publicHistory(target:PriceTarget,signal:AbortSignal,deadlineMs=YAHOO_DEADLINE_MS) {
 const data=await publicJSON(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(target.symbol)}?interval=1d&range=3mo`,"Yahoo",signal,deadlineMs);
 const result=data.chart?.result?.[0],meta=result?.meta;
 if(meta?.symbol!==target.symbol||meta.currency!==target.currency)return;
 const q=result.indicators?.quote?.[0],today=nyDay(new Date().toISOString()),venueDay=(t:number)=>new Intl.DateTimeFormat('sv-SE',{timeZone:meta.exchangeTimezoneName??'America/New_York'}).format(new Date(t*1000));
 const provenance={source:'Yahoo',currency:target.currency,calendar:'venue_unverified' as const};
 const rows=target.symbol.endsWith('=X')?currencyCloses(result,new Date().toISOString()).filter(b=>b.date<today).map(b=>({...b,provenance}))
  :(result.timestamp??[]).flatMap((t:number,i:number)=>{
  const date=venueDay(t),close=q?.close?.[i];
  return date<today&&positive(close)?[{date,close,provenance}]:[];
 });
 if(rows.length)saveRealHistory(target.symbol,target.currency,rows,today);
}
/** Settled daily closes only. Provider loss keeps the cached dates visible to the calculator. */
export async function frontMonthWtiCloses(signal: AbortSignal): Promise<WtiFutureCloses | undefined> {
 if (!ownTerms("yahoo")) return;
 const today=nyDay(new Date().toISOString());
 const cached=()=>{
  const data=realHistory("CL=F");
  if(data?.currency!=="USD"||!Array.isArray(data.bars)||!data.bars.length)return;
  return {obs:data.bars.map(b=>({date:b.date,value:b.close})),source:"front-month future",fetchedDay:data.fetchedDay};
 };
 let saved:WtiFutureCloses|undefined;
 try {
  saved=cached();
  if(saved?.fetchedDay===today)return saved;
  // The shared polite queue can exceed 30 seconds before the request begins.
  await publicHistory({symbol:"CL=F",currency:"USD"},signal,60_000);
  return cached()??saved;
 } catch { return saved; }
}
/** The level watcher's own quotes (MarketData in US hours, else Yahoo) as site prices, each aged by its
 * quote time: USD only, and only inside the symbol's own trading hours, since a quote stamped outside
 * them is not a trade and the saved close stands. Crypto trades at all hours, weekends included. The live stream and the first paint share it. */
export function watcherRows(observations: ReturnType<typeof readLevelObservations>["observations"], target: (symbol: string) => PriceTarget | undefined, now: string): SitePrice[] {
  return Object.entries(observations).flatMap(([symbol, o]) => {
    const t = target(symbol), at = new Date(o.at).toISOString(), source = o.source === "marketdata" ? "MarketData" : "Yahoo";
    if (!t || t.currency !== "USD" || !(t.crypto || (t.continuous ? continuousHours(at) : equityHours(at)))) return [];
    return [{ ...t, price: o.price, at, source, label: priceLabel(source, at, now, false, symbol), quoteDay: nyDay(at),
      ...(o.previousClose !== undefined ? { previousClose: o.previousClose, previousCloseDate: o.previousCloseDate, changePct: (o.price / o.previousClose - 1) * 100 } : {}) }];
  });
}
// The level watcher polls every five minutes; its quote stands in for Yahoo while it is this recent.
const WATCHER_COVERS_MS = 10 * 60_000;
export function createSitePrices(account: () => Promise<{ holdings: { symbol: string; currency: string; option?: { underlying: string } }[] }>, watcher: () => ReturnType<typeof readLevelObservations>["observations"] = () => readLevelObservations().observations) {
  const retained = new Map<string, SitePrice>();
  const historyAttempts = new Map<string,string>();
  // The newest outside observation per symbol, kept until a newer one arrives: a price that cannot be
  // refreshed in time keeps its own time and ages, rather than turning blank.
  const observed = new Map<string, SitePrice>(), tried = new Map<string, number>();
  const keep = (row: SitePrice) => { const had = observed.get(row.symbol); if (!had || Date.parse(row.at) >= Date.parse(had.at)) observed.set(row.symbol, row); };
  let round: Promise<void> | undefined, roundAt = 0, rounds = 0, cryptoTurn = 0;
  // One Yahoo round at a time, at most once a minute and never more than two requests: batches of the
  // symbols tried longest ago, the first page's own first (priority order), and every fifth round one
  // stale daily history in place of a batch. It runs beside the ten-second loop, which shows what the
  // rounds have brought so far.
  const yahooRound = (due: PriceTarget[], now: string) => {
    if (!ownTerms("yahoo") || round || Date.now() - roundAt < YAHOO_ROUND_MS || !due.length) return;
    roundAt = Date.now();
    const signal = AbortSignal.timeout(SPARK_CALLS * YAHOO_DEADLINE_MS), historyTurn = rounds++ % 5 === 4;
    round = (async () => {
      let calls = 0;
      const stale = historyTurn && due.find(t => t.continuous && realHistory(t.symbol)?.fetchedDay !== nyDay(now) && historyAttempts.get(t.symbol) !== now.slice(0, 13));
      if (stale) { historyAttempts.set(stale.symbol, now.slice(0, 13)); calls++; await publicHistory(stale, signal).catch(() => {}); }
      const order = due.toSorted((a, b) => (tried.get(a.symbol) ?? 0) - (tried.get(b.symbol) ?? 0));
      for (let offset = 0; calls < SPARK_CALLS && offset < order.length && !signal.aborted; offset += SPARK_SYMBOLS, calls++) {
        const batch = order.slice(offset, offset + SPARK_SYMBOLS), at = Date.now();
        for (const t of batch) tried.set(t.symbol, at);
        try { for (const row of await sparkPrices(batch, signal)) keep(row); } catch { /* Provider loss is soft; the rows keep their last time. */ }
      }
    })().finally(() => { round = undefined; });
  };
  return new SharedPrices(async signal => {
    const cfg = config();
    const acct = await withCachedData(account).catch(() => ({ holdings: [] }));
    if (signal.aborted) return [];
    const targets = new Map<string, PriceTarget>();
    for (const [symbol] of MARKET) targets.set(symbol, { symbol, currency: "USD" });
    for (const [symbol] of GIANTS) if(symbol)targets.set(symbol,{symbol,currency:'USD'});
    for (const row of TAPE_ROWS) {
      if(row.realSymbol)targets.set(row.realSymbol,{symbol:row.realSymbol,currency:row.currency,continuous:true,...(row.crypto?{crypto:true}:{})});
      if(row.futuresSymbol)targets.set(row.futuresSymbol,{symbol:row.futuresSymbol,currency:'USD',continuous:true});
    }
    for (const level of loadLevelsForRead().levels) {
      const instrument = cfg.dailyPage?.instruments?.[level.symbol];
      const crypto = instrument?.kind === "crypto" && ["BTC", "ETH", "BTC-USD", "ETH-USD"].includes(level.symbol);
      const symbol = crypto && !level.symbol.endsWith("-USD") ? `${level.symbol}-USD` : level.symbol;
      targets.set(symbol, { symbol, currency: instrument?.currency ?? "USD", ...(crypto ? { crypto: true } : {}) });
    }
    for (const h of acct.holdings) targets.set(h.option?.underlying ?? h.symbol, { symbol: h.option?.underlying ?? h.symbol, currency: h.currency });
    // Use product identities so the BTC ETF can never receive the bitcoin spot price.
    for (const symbol of ["BTC-USD", "ETH-USD"]) targets.set(symbol, { symbol, currency: "USD", crypto: true,continuous:true });
    // The first page's evidence first: Today's Nasdaq and euro rate, holdings, Book lines, then the tape.
    const first = ["QQQ", "EURUSD=X", ...acct.holdings.map(h => h.option?.underlying ?? h.symbol), ...loadLevelsForRead().levels.map(l => l.symbol), ...TAPE_ROWS.flatMap(r => [r.realSymbol, r.futuresSymbol])];
    const rank = (symbol: string) => { const i = first.indexOf(symbol); return i < 0 ? first.length : i; };
    const now = new Date().toISOString(), open = equityHours(now), all = [...targets.values()].sort((a, b) => rank(a.symbol) - rank(b.symbol));
    const snapshots = all.flatMap((target): SitePrice[] => {
      if (target.crypto && process.env.DESK_DEMO !== '1') { const previous = retained.get(target.symbol); return previous ? [{ ...previous, label: "Snapshot" as const }] : []; }
      const history = target.continuous ? realHistory(target.symbol)?.bars??[] : withCachedData(() => bars(target.symbol)), last = history.at(-1), prev = history.at(-2);
      // A cached US lookalike must not price a foreign holding.
      if (!last || target.currency !== (last.provenance?.currency ?? "USD")) return [];
      const at = new Date(sessionInstant(last.date, usRegularCloseMinute(last.date) ?? 960)).toISOString();
      // The demo has no feed: its last bar is its price, and the bar before it the close it moved from.
      // Every row names that day as its close, so a repaint keeps the move the page was served with.
      if (process.env.DESK_DEMO === "1") return prev ? [{ ...target, price: last.close, at: target.continuous && target.symbol !== "^TNX" ? now : at, source: "Synthetic", label: "Synthetic" as const,
        previousClose: prev.close, previousCloseDate: prev.date, quoteDay: last.date, changePct: (last.close / prev.close - 1) * 100, closeChangePct: (last.close / prev.close - 1) * 100, ...(at <= now ? { sessionClose: last.date } : {}) }] : [];
      return [{ ...target, price: last.close, at, source: last.provenance?.source === "local-history-unknown" ? "Saved close" : last.provenance?.source ?? "Saved close", label: "Snapshot" as const,
        previousClose:last.close,previousCloseDate:last.date,quoteDay:last.date, ...(prev && prev.close > 0 ? { changePct: (last.close / prev.close - 1) * 100,closeChangePct:(last.close / prev.close - 1) * 100 } : {}) }];
    });
    if (process.env.DESK_DEMO === "1") { retained.clear(); for (const row of snapshots) retained.set(row.symbol, row); return snapshots; }
    // US stock holdings too: after the bell their regular close, not an after-hours trade, is today's move.
    const closing = await collectSessionCloses(now, signal, undefined, acct.holdings.filter(h => !h.option && h.currency === "USD").map(h => h.symbol));
    return withLivePrices(async () => {
      const live = open ? await brokerPrices(all.filter(t => !t.crypto && !t.continuous && t.currency === "USD"), signal) : [];
      const found = new Set(live.filter(p => p.label === "Live").map(p => p.symbol));
      // The level watcher's own quotes; Coinbase prices crypto here.
      const watched = new Set<string>();
      for (const row of watcherRows(watcher(), symbol => { const t = targets.get(symbol); return t && !t.crypto ? t : undefined; }, now)) {
        if (Date.now() - Date.parse(row.at) <= WATCHER_COVERS_MS) watched.add(row.symbol);
        keep(row);
      }
      // Coinbase allows one request per ten seconds too: one crypto product per loop, in turn.
      const crypto = all.filter(t => t.crypto);
      if (crypto.length && !signal.aborted) { const row = await publicPrice(crypto[cryptoTurn++ % crypto.length]!, signal, 6000).catch(() => undefined); if (row) keep(row); }
      yahooRound(all.filter(t => !t.crypto && !(t.symbol==='^TNX'&&quoteSession(now)!=='regular') && (t.continuous ? continuousHours(now) : open) && !found.has(t.symbol) && !watched.has(t.symbol)), now);
      const result = new Map(snapshots.map(p => [p.symbol, p as SitePrice]));
      const chosen = new Map<string, SitePrice>();
      for (const price of [...observed.values(), ...live.filter(p => p.label !== "Live"), ...live.filter(p => p.label === "Live")]) {
        const had = chosen.get(price.symbol) ?? result.get(price.symbol);
        if (targets.has(price.symbol) && (!had || Date.parse(price.at) >= Date.parse(had.at))) chosen.set(price.symbol, { ...price, label: price.source === "IBKR" ? price.label : priceLabel(price.source, price.at, new Date().toISOString(), false, price.symbol) });
      }
      for (const price of chosen.values()) {
        const base = snapshots.find(p => p.symbol === price.symbol);
        const target=targets.get(price.symbol)!;
        const history = target.continuous ? realHistory(price.symbol)?.bars??[] : withCachedData(() => bars(price.symbol)), day = nyDay(price.at);
        const previous = history.findLast(b => b.date < day),before=previous?history.findLast(b=>b.date<previous.date):undefined;
        // chartPreviousClose can lag a daily history (including around contract
        // rolls). Do not date that older settlement as the newest shown close.
        const mismatch=!!(target.continuous&&positive(price.previousClose)&&previous&&Math.abs(price.previousClose/previous.close-1)>.0005);
        const matched=mismatch?history.findLast(b=>b.date<day&&Math.abs(price.previousClose!/b.close-1)<=.0005):previous;
        const stale=!target.continuous&&sessionBehind(price.previousClose,previous,before);
        result.set(price.symbol, { ...price, quoteDay:day, ...(mismatch?{basisMismatch:true}:{}),
          ...(previous?{previousCloseDate:matched?.date??'',closeChangePct:before?(previous.close/before.close-1)*100:undefined}:{}),
          ...(stale?{previousClose:previous!.close,changePct:(price.price/previous!.close-1)*100}:positive(price.previousClose)?{}:previous?{previousClose:previous.close,changePct:(price.price/previous.close-1)*100}:base&&price.label==='Snapshot'?{changePct:base.changePct}:{}) });
      }
      // A regular-session close stands for this evening even if a later Yahoo
      // extended-hours trade arrives. Its own day travels with its value.
      for (const price of closing) result.set(price.symbol, price);
      if (!signal.aborted) { retained.clear(); for (const [symbol, price] of result) retained.set(symbol, price); }
      return [...result.values()];
    });
  },10_000,()=>[...retained.values()]);
}

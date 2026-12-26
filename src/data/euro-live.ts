import { z } from "zod";
import { politeFetch, type PolitePolicy } from "./polite-http";
import { cachedDataOnly, requireProviderAccess } from "./access";
import { ibkrEuroQuote, waitForIBKRMarket, type IBKRResult } from "./ibkr-market";
import type { Quote } from "./marketdata";

// A live euro rate for quotes and market. The daily EURUSD=X row is a dated Yahoo close; when the IBKR gateway is up but
// not connected that close was the only euro figure, a day old. So: IBKR's live
// IDEALPRO rate first, then Kraken's public EUR/USD book, then a plain "no live euro rate", never yesterday's close.
//
// Kraken (keyless public Ticker) is a crypto venue whose euro book is thin: the last trade can sit away from the market,
// so the rate is the midpoint of the best bid and ask, with the spread shown. Its answer carries no clock, so the time is
// when the desk read it. Kraken's terms don't address keyless market data (see btc-premium.ts); this is one small
// request per tool call for the desk's own use, never stored or passed on.
export const KRAKEN_EURO_URL = "https://api.kraken.com/0/public/Ticker?pair=EURUSD";
/** A book wider than this is no rate: on a normal day Kraken's spread is a few hundredths of a percent. */
export const EURO_MAX_SPREAD_PCT = 0.5;
const KRAKEN_TIMEOUT_MS = 5000;
/** The spellings the desk reads as the euro in dollars. */
export const EURO_SYMBOL = /^(?:EURUSD|EUR\.USD|EURUSD=X|EUR\/USD)$/i;
export const NO_LIVE_EURO = "No live euro rate is available: IBKR gave none and Kraken's EUR/USD book was unreadable. The daily EURUSD=X close in market is a dated close, not today's rate.";

export type EuroLive = { rate: number; bid: number; ask: number; spread: number; spreadPct: number; source: string; updated: string; timeBasis: string };
export type EuroUnavailable = { unavailable: string };

const price = z.string().regex(/^\d+(?:\.\d+)?$/);
const book = z.object({ error: z.array(z.string()), result: z.object({
  ZEURZUSD: z.object({ a: z.array(z.string()).min(1), b: z.array(z.string()).min(1), c: z.array(z.string()).optional() }).passthrough(),
}).passthrough().optional() });

const round = (n: number, places: number) => Math.round(n * 10 ** places) / 10 ** places;
/** A usable book: positive bid and ask, not crossed and not wider than EURO_MAX_SPREAD_PCT. */
function fromBook(bid: number | undefined, ask: number | undefined, source: string, updated: string, timeBasis: string): EuroLive | EuroUnavailable {
  if (!(bid! > 0 && ask! > 0 && Number.isFinite(bid) && Number.isFinite(ask))) return { unavailable: `${source}: no bid and ask.` };
  if (bid! > ask!) return { unavailable: `${source}: crossed book (bid above ask).` };
  const mid = (bid! + ask!) / 2, spreadPct = (ask! - bid!) / mid * 100;
  if (spreadPct > EURO_MAX_SPREAD_PCT) return { unavailable: `${source}: spread ${round(spreadPct, 2)}% is too wide for a rate.` };
  return { rate: round(mid, 6), bid: bid!, ask: ask!, spread: round(ask! - bid!, 6), spreadPct: round(spreadPct, 4), source, updated, timeBasis };
}

export async function krakenEuro(options: { now?: () => number; httpPolicy?: PolitePolicy; timeoutMs?: number } = {}): Promise<EuroLive | EuroUnavailable> {
  const now = options.now ?? Date.now, timeoutMs = options.timeoutMs ?? KRAKEN_TIMEOUT_MS;
  if (cachedDataOnly()) return { unavailable: "Stored-only read: no live Kraken request is made." };
  try {
    requireProviderAccess("Kraken");
    const response = await politeFetch(KRAKEN_EURO_URL, { signal: AbortSignal.timeout(timeoutMs), headers: { Accept: "application/json" } },
      { ...options.httpPolicy, deadline: now() + timeoutMs });
    if (!response.ok) { await response.body?.cancel().catch(() => {}); return { unavailable: `Kraken HTTP ${response.status}.` }; }
    const parsed = book.safeParse(await response.json());
    const pair = parsed.success && !parsed.data.error.length ? parsed.data.result?.ZEURZUSD : undefined;
    if (!pair) return { unavailable: "Kraken: no EUR/USD book in the answer." };
    const ask = price.safeParse(pair.a[0]), bid = price.safeParse(pair.b[0]);
    return fromBook(bid.success ? Number(bid.data) : undefined, ask.success ? Number(ask.data) : undefined,
      "Kraken EUR/USD order book, midpoint of the best bid and ask", new Date(now()).toISOString(),
      "When the desk read it; Kraken's ticker carries no time of its own.");
  } catch (e) {
    const name = e instanceof Error ? e.name : "";
    return { unavailable: name === "TimeoutError" || name === "AbortError" ? "Kraken: no answer in time." : `Kraken: ${e instanceof Error ? e.message.replace(/\.$/, "") : "request failed"}.` };
  }
}

/** IBKR's rate from its bid and ask, under the same book checks as Kraken's. */
export function ibkrEuro(result: IBKRResult<Quote>): EuroLive | EuroUnavailable {
  if (!result.value) return { unavailable: result.unavailable ?? "IBKR gave no euro rate." };
  const q = result.value;
  return fromBook(q.bid, q.ask, "IBKR IDEALPRO EUR.USD, midpoint of the live bid and ask", q.updated ?? q.receivedAt ?? new Date().toISOString(),
    "Oldest receipt time of the bid and ask.");
}

export type EuroDeps = { ibkr?: () => Promise<IBKRResult<Quote>>; kraken?: () => Promise<EuroLive | EuroUnavailable> };
/** IBKR first, Kraken second; both failing gives the plain line with each source's reason. */
export async function euroNow(deps: EuroDeps = {}): Promise<EuroLive | (EuroUnavailable & { reasons: string[] })> {
  // A stored-only read would take IBKR's cached ticks at any age, so it gives no rate rather than an old one as live.
  if (cachedDataOnly() && !deps.ibkr) return { unavailable: NO_LIVE_EURO, reasons: ["Stored-only read: no live request is made."] };
  const ib = ibkrEuro(await (deps.ibkr ?? (() => waitForIBKRMarket(() => ibkrEuroQuote(), performance.now() + 20_000)))());
  if (!("unavailable" in ib)) return ib;
  const kraken = await (deps.kraken ?? krakenEuro)();
  if (!("unavailable" in kraken)) return kraken;
  return { unavailable: NO_LIVE_EURO, reasons: [ib.unavailable, kraken.unavailable] };
}

/** A quotes row in the stock rows' fields: the rate is last, with the spread beside it. It has no timing field,
 * which describes the US share session, and no last when neither source gives a live rate. */
export async function euroQuoteRow(symbol: string, deps: EuroDeps = {}) {
  const now = await euroNow(deps);
  if ("unavailable" in now) return { symbol, error: now.unavailable, reasons: now.reasons };
  return { symbol, last: now.rate, bid: now.bid, ask: now.ask, spread: now.spread, spreadPct: now.spreadPct, updated: now.updated,
    source: now.source, timeBasis: now.timeBasis };
}

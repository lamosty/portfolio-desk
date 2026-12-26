import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config";
import { withSessionClosePrices } from "../data/access";
import { get } from "../data/marketdata";
import { sessionClock, usRegularCloseMinute } from "../data/volume";
import { sessionInstant } from "../price-watch-model";
import type { SitePrice } from "./prices";

// The first page's US fund rows, plus the account's US stock holdings when the caller
// names them, so Today stops at the regular close in the evening. Indices, currencies and
// foreign venues retain their own dated observations; a fund's price never becomes an index level.
export const CLOSE_SYMBOLS = ["QQQ", "SPY", "IWM", "RSP", "SMH", "XLK", "HYG", "USO", "GLD", "VGK", "EWJ"];
// A holding's symbol names a file: only plain ticker shapes are read or claimed.
const TICKER = /^[A-Z][A-Z0-9.]{0,9}$/;
const closeSymbols = (holdings: readonly string[]) => [...new Set([...CLOSE_SYMBOLS, ...holdings.filter(s => TICKER.test(s))])];
function closeSession(now: string) {
  const clock = sessionClock(now), minute = usRegularCloseMinute(clock.date);
  return minute !== undefined && clock.minute >= minute ? { day: clock.date, at: sessionInstant(clock.date, minute) } : null;
}
const fileFor = (root: string, day: string, symbol: string) => join(root, "cache", "site-closes", day, `${symbol}.json`);
export function savedSessionCloses(now: string, root = config().dataDir, holdings: readonly string[] = []): SitePrice[] {
  const session = closeSession(now);
  if (!session) return [];
  return closeSymbols(holdings).flatMap(symbol => {
    try {
      const row = JSON.parse(readFileSync(fileFor(root, session.day, symbol), "utf8"))?.price as SitePrice | undefined;
      return row?.symbol === symbol && row.sessionClose === session.day && row.currency === "USD" && row.price > 0 && row.previousClose! > 0
        && Number.isFinite(Date.parse(row.at)) ? [row] : [];
    } catch { return []; }
  });
}
/** One budgeted regular-hours observation per fund after the close, shared on disk
 * across tabs and processes for the evening. Claim before HTTP: a failure cannot turn
 * a ten-second stream into repeated paid reads. No alarms, orders or delivery. */
export async function collectSessionCloses(now: string, signal: AbortSignal, root = config().dataDir, holdings: readonly string[] = []) {
  const session = closeSession(now);
  if (!session || signal.aborted) return [];
  const due: string[] = [];
  mkdirSync(join(root, "cache", "site-closes", session.day), { recursive: true, mode: 0o700 });
  for (const symbol of closeSymbols(holdings)) {
    const file = fileFor(root, session.day, symbol);
    if (existsSync(file)) continue;
    try {
      const fd = openSync(file, "wx", 0o600);
      try { writeFileSync(fd, JSON.stringify({ attemptedAt: now })); } finally { closeSync(fd); }
      due.push(symbol);
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  }
  if (due.length) try {
    const data = await withSessionClosePrices(() => get("/v1/stocks/prices/", { symbols: due.join(","), extended: "false", mode: "live" },
      { mode: false, forceFresh: true, ttlOpenMin: 0, ttlClosedMin: 0, credits: due.length, signal }));
    for (let i = 0; i < (data.symbol?.length ?? 0); i++) {
      const symbol = data.symbol![i] as string, value = data.mid?.[i], change = data.change?.[i], updated = data.updated?.[i];
      if (!due.includes(symbol) || typeof value !== "number" || value <= 0 || !Number.isFinite(value) || typeof change !== "number" || !Number.isFinite(change) || value - change <= 0 || typeof updated !== "number" || !Number.isFinite(updated)) continue;
      const at = new Date(updated * 1000).toISOString();
      // extended=false returns the last two regular-session closes, including
      // after hours (MarketData stocks/prices contract). Its updated clock can
      // be later than the closing bell: preserve that observation separately,
      // and date the closing value by the completed session, not that clock.
      if (sessionClock(at).date !== session.day || Date.parse(at) > Date.parse(now) + 5000) continue;
      const price: SitePrice = { symbol, currency: "USD", price: value, at: new Date(session.at).toISOString(), observedAt: at, source: "MarketData", label: "Snapshot", sessionClose: session.day,
        quoteDay: session.day, previousClose: value - change, changePct: change / (value - change) * 100 };
      writeFileSync(fileFor(root, session.day, symbol), JSON.stringify({ attemptedAt: now, price }), { mode: 0o600 });
    }
  } catch { /* Budget, provider or transport refusal leaves the dated daily bar visible. */ }
  return savedSessionCloses(now, root, holdings);
}

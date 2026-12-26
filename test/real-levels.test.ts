import { describe, expect, test } from "bun:test";
import { currencyCloses, realLevelsView, realLevelTargets, refreshRealLevels, settledBars } from "../src/data/real-levels";
import type { Bar } from "../src/data/bars";

// Wednesday 9 Dec 2026, 21:13 CET (15:13 New York): the last completed US session is Tuesday 8 Dec.
const EVENING = "2026-12-09T20:13:00Z";
// The same Wednesday after 17:00 New York: Wednesday's session is complete.
const AFTER_SETTLE = "2026-12-09T22:10:00Z";

const at = (date: string, hourUtc = 14) => Date.parse(`${date}T${String(hourUtc).padStart(2, "0")}:30:00Z`) / 1000;
const yahoo = (symbol: string, currency: string, days: [string, number][], timezone = "America/New_York") => ({
  meta: { symbol, currency, exchangeTimezoneName: timezone },
  timestamp: days.map(([date]) => at(date)),
  // Each day opens where the day before ended.
  indicators: { quote: [{ close: days.map(([, close]) => close), open: days.map(([, close], i) => days[i - 1]?.[1] ?? close) }] },
});

describe("real levels in the market read", () => {
  const rows = [
    { symbol: "^GSPC", source: "Yahoo", asOf: "2026-12-08", close: 6900 },
    { symbol: "BZ=F", source: "Yahoo", asOf: "2026-10-22", close: 113 },
    { symbol: "DX-Y.NYB", source: "Yahoo" },
  ];

  test("a row older than the last completed session is held back from the default read and listed with its date", () => {
    const view = realLevelsView(rows, "2026-12-08");
    expect(view.realLevels.map(r => r.symbol)).toEqual(["^GSPC"]);
    expect(view.staleLevels?.rows).toEqual([
      { symbol: "BZ=F", source: "Yahoo", lastCloseDate: "2026-10-22" },
      { symbol: "DX-Y.NYB", source: "Yahoo", lastCloseDate: null },
    ]);
    expect(JSON.stringify(view.staleLevels)).not.toContain("113");
  });

  test("the detailed read keeps every row and marks the old ones stale", () => {
    const view = realLevelsView(rows, "2026-12-08", true);
    expect(view.realLevels.map(r => [r.symbol, "stale" in r])).toEqual([["^GSPC", false], ["BZ=F", true], ["DX-Y.NYB", true]]);
    expect(view.staleLevels?.rows.length).toBe(2);
  });

  test("nothing is listed when every row reaches the session", () => {
    const view = realLevelsView([rows[0]!], "2026-12-08");
    expect(view.realLevels.length).toBe(1);
    expect("staleLevels" in view).toBe(false);
  });
});

describe("saved daily closes", () => {
  const target = { symbol: "^GSPC", currency: "USD" };
  const days: [string, number][] = [["2026-12-07", 6880], ["2026-12-08", 6900], ["2026-12-09", 6950]];

  test("a session still trading is left out", () => {
    expect(settledBars(yahoo("^GSPC", "USD", days), target, EVENING)?.map(b => b.date)).toEqual(["2026-12-07", "2026-12-08"]);
  });

  test("after 17:00 New York the day's close is kept", () => {
    expect(settledBars(yahoo("^GSPC", "USD", days), target, AFTER_SETTLE)?.map(b => b.close)).toEqual([6880, 6900, 6950]);
  });

  test("a repeated newest day keeps the later observation", () => {
    const repeated = yahoo("^GSPC", "USD", days.slice(0, 2));
    repeated.timestamp.push(at("2026-12-08", 20)); repeated.indicators.quote[0]!.close.push(6905);
    expect(settledBars(repeated, target, EVENING)?.map(b => [b.date, b.close])).toEqual([["2026-12-07", 6880], ["2026-12-08", 6905]]);
  });

  test("a one-currency rate answered under its dollar pair name is accepted", () => {
    const yen = { symbol: "JPY=X", currency: "JPY" };
    expect(settledBars(yahoo("USDJPY=X", "JPY", days, "Europe/London"), yen, EVENING)?.map(b => b.date)).toEqual(["2026-12-07", "2026-12-08"]);
    expect(settledBars(yahoo("EURJPY=X", "JPY", days, "Europe/London"), yen, EVENING)).toBeUndefined();
  });

  test("another symbol or currency is refused", () => {
    expect(settledBars(yahoo("^NDX", "USD", days), target, EVENING)).toBeUndefined();
    expect(settledBars(yahoo("^GSPC", "EUR", days), target, EVENING)).toBeUndefined();
  });

  test("every tape level except the FRED VIX and crypto is refreshed", () => {
    const symbols = realLevelTargets().map(t => t.symbol);
    for (const symbol of ["^GSPC", "^NDX", "BZ=F", "CL=F", "EURUSD=X", "DX-Y.NYB", "^TNX", "^N225", "ES=F"]) expect(symbols).toContain(symbol);
    for (const symbol of ["^VIX", "BTC-USD", "ETH-USD"]) expect(symbols).not.toContain(symbol);
  });
});

describe("currency closes", () => {
  // Yahoo's shape: London midnight stamps, finished bars flat at the rate the day began with, the last bar in progress.
  const pair = (bars: [string, number | null][], live: { at: string; price: number }) => ({
    meta: { symbol: "EURUSD=X", currency: "USD", exchangeTimezoneName: "Europe/London", regularMarketPrice: live.price, regularMarketTime: Date.parse(live.at) / 1000 },
    timestamp: bars.map(([date]) => Date.parse(`${date}T00:00:00Z`) / 1000),
    indicators: { quote: [{ open: bars.map(([, open]) => open), close: bars.map(([, open], i) => i === bars.length - 1 ? live.price : open) }] },
  });
  const closes = (result: unknown, now: string) => currencyCloses(result, now).map(b => [b.date, b.close, b.complete]);
  const week = pair([["2026-12-15", 1.0743], ["2026-12-16", 1.0760], ["2026-12-17", 1.0672]], { at: "2026-12-17T15:19:00Z", price: 1.0704 });

  test("a day closes where the next day opens, not at the rate its own bar holds", () => {
    expect(closes(week, "2026-12-17T15:20:00Z")).toEqual([["2026-12-15", 1.0760, true], ["2026-12-16", 1.0672, true], ["2026-12-17", 1.0704, false]]);
    expect(settledBars(week, { symbol: "EURUSD=X", currency: "USD" }, "2026-12-17T15:20:00Z")).toEqual([
      { date: "2026-12-15", close: 1.0760, complete: true, provenance: { source: "Yahoo", currency: "USD", calendar: "venue_unverified" } },
      { date: "2026-12-16", close: 1.0672, complete: true, provenance: { source: "Yahoo", currency: "USD", calendar: "venue_unverified" } },
    ]);
  });

  test("Friday closes at Monday's open, also across Christmas", () => {
    expect(closes(pair([["2026-12-11", 1.05], ["2026-12-14", 1.06]], { at: "2026-12-14T15:00:00Z", price: 1.07 }), "2026-12-14T15:00:00Z"))
      .toEqual([["2026-12-11", 1.06, true], ["2026-12-14", 1.07, false]]);
    expect(closes(pair([["2026-12-24", 1.05], ["2026-12-28", 1.06]], { at: "2026-12-28T15:00:00Z", price: 1.07 }), "2026-12-28T15:00:00Z")[0])
      .toEqual(["2026-12-24", 1.06, true]);
  });

  test("a day whose next bar is missing or empty is left out", () => {
    const live = { at: "2026-12-17T15:00:00Z", price: 1.07 }, now = "2026-12-17T15:00:00Z";
    expect(closes(pair([["2026-12-15", 1.05], ["2026-12-17", 1.06]], live), now)).toEqual([["2026-12-17", 1.07, false]]);
    expect(closes(pair([["2026-12-15", 1.05], ["2026-12-16", null], ["2026-12-17", 1.06]], live), now)).toEqual([["2026-12-16", 1.06, true], ["2026-12-17", 1.07, false]]);
  });

  test("the newest day takes the quote, final once the venue's day is over, and nothing from an older quote", () => {
    const friday = { at: "2026-12-18T21:59:00Z", price: 1.08 }, bars: [string, number][] = [["2026-12-17", 1.06], ["2026-12-18", 1.07]];
    expect(closes(pair(bars, friday), "2026-12-18T22:10:00Z").at(-1)).toEqual(["2026-12-18", 1.08, false]);
    expect(closes(pair(bars, friday), "2026-12-19T09:00:00Z").at(-1)).toEqual(["2026-12-18", 1.08, true]);
    expect(closes(pair(bars, { at: "2026-12-17T21:00:00Z", price: 1.05 }), "2026-12-18T09:00:00Z")).toEqual([["2026-12-17", 1.07, true]]);
  });
});

describe("the refresh job", () => {
  type Saved = { symbol: string; currency: string; fetchedDay: string; bars: Bar[] };
  const bar = (date: string, close: number): Bar => ({ date, close });

  test("asks only for histories behind the session, saves the new closes and reports failures without saving", async () => {
    const store = new Map<string, Saved>([
      ["^GSPC", { symbol: "^GSPC", currency: "USD", fetchedDay: "2026-11-09", bars: [bar("2026-11-09", 6700)] }],
      ["^NDX", { symbol: "^NDX", currency: "USD", fetchedDay: "2026-12-09", bars: [bar("2026-12-08", 25000)] }],
      ["BZ=F", { symbol: "BZ=F", currency: "USD", fetchedDay: "2026-10-22", bars: [bar("2026-10-22", 113)] }],
    ]);
    const asked: string[] = [];
    const result = await refreshRealLevels({
      now: () => EVENING,
      targets: [{ symbol: "^GSPC", currency: "USD" }, { symbol: "^NDX", currency: "USD" }, { symbol: "BZ=F", currency: "USD" }],
      read: symbol => store.get(symbol),
      save: (symbol, currency, bars, fetchedDay) => { store.set(symbol, { symbol, currency, bars, fetchedDay }); },
      fetchJson: async url => {
        asked.push(decodeURIComponent(url.split("/chart/")[1]!.split("?")[0]!));
        if (url.includes("BZ%3DF")) throw new Error("socket closed by https://example.invalid/secret");
        return { chart: { result: [yahoo("^GSPC", "USD", [["2026-12-04", 6850], ["2026-12-08", 6900], ["2026-12-09", 6950]])] } };
      },
    });
    expect(result.through).toBe("2026-12-08");
    expect(asked).toEqual(["^GSPC", "BZ=F"]);
    expect(result.results).toEqual([
      { symbol: "^GSPC", state: "refreshed", asOf: "2026-12-08" },
      { symbol: "^NDX", state: "current", asOf: "2026-12-08" },
      { symbol: "BZ=F", state: "failed", asOf: "2026-10-22", error: "Request failed." },
    ]);
    expect(store.get("^GSPC")?.bars.at(-1)).toMatchObject({ date: "2026-12-08", close: 6900 });
    expect(store.get("^GSPC")?.fetchedDay).toBe("2026-12-09");
    expect(store.get("BZ=F")?.bars.at(-1)?.date).toBe("2026-10-22");
  });
});

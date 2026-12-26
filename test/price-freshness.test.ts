import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { priceFreshness, freshnessFields } from "../src/data/freshness";
import { quotesOutput } from "../src/mcp-output";
import { liveCryptoFreshness, updatedFreshness } from "../src/tools/market";
import { fundamentalsWithFreshness } from "../src/tools/symbol";
import { currentPriceFreshness } from "../src/tools/bet-card";
import { discoveryFreshness } from "../src/tools/price-watch";

// Tuesday 2026-12-15, 10:00 New York (regular session); 17:00 New York is after the close.
const OPEN = "2026-12-15T15:00:00.000Z";
const AFTER_CLOSE = "2026-12-15T22:00:00.000Z";

afterEach(() => setSystemTime());

describe("priceFreshness", () => {
  test("exactly five minutes old is not late; a second more is", () => {
    expect(priceFreshness("2026-12-15T14:55:00.000Z", OPEN)).toEqual({ asOf: "2026-12-15T14:55:00.000Z", ageMinutes: 5, late: false });
    expect(priceFreshness("2026-12-15T14:54:59.000Z", OPEN)).toEqual({ asOf: "2026-12-15T14:54:59.000Z", ageMinutes: 5, late: true,
      lateLine: "late: price from 09:54 New York, 5 minutes old" });
  });

  test("a 23-minute-old price reads as the plain line", () => {
    expect(priceFreshness("2026-12-15T14:37:00.000Z", OPEN).lateLine).toBe("late: price from 09:37 New York, 23 minutes old");
  });

  test("a price from an earlier day names the day", () => {
    expect(priceFreshness("2026-12-14T20:59:00.000Z", OPEN).lateLine).toBe("late: price from Dec 14 15:59 New York, 1081 minutes old");
  });

  test("missing or invalid time during regular hours is late with time unknown", () => {
    for (const t of [undefined, null, "", "not a time"])
      expect(priceFreshness(t, OPEN)).toEqual({ asOf: null, ageMinutes: null, late: true, lateLine: "late: time unknown" });
  });

  test("outside regular hours nothing is marked late", () => {
    expect(priceFreshness("2026-12-15T21:00:00.000Z", AFTER_CLOSE)).toEqual({ asOf: "2026-12-15T21:00:00.000Z", ageMinutes: 60, late: false });
    expect(priceFreshness(undefined, AFTER_CLOSE)).toEqual({ asOf: null, ageMinutes: null, late: false });
    // Saturday at 10:00 New York.
    expect(priceFreshness("2026-12-18T21:00:00.000Z", "2026-12-19T15:00:00.000Z").late).toBe(false);
    // Christmas Day, a scheduled closure.
    expect(priceFreshness("2026-12-24T18:00:00.000Z", "2026-12-25T15:00:00.000Z").late).toBe(false);
  });

  test("a time slightly ahead of the clock is skew, not late", () => {
    expect(priceFreshness("2026-12-15T15:00:30.000Z", OPEN)).toEqual({ asOf: "2026-12-15T15:00:30.000Z", ageMinutes: 0, late: false });
  });

  test("freshnessFields carries late and its line only when late", () => {
    expect(freshnessFields("2026-12-15T14:58:00.000Z", OPEN)).toEqual({ asOf: "2026-12-15T14:58:00.000Z" });
    expect(freshnessFields("2026-12-15T14:40:00.000Z", OPEN)).toMatchObject({ late: true, lateLine: "late: price from 09:40 New York, 20 minutes old" });
  });
});

describe("tools carry the price time", () => {
  test("quotes: the default row has asOf, and late with its line", () => {
    setSystemTime(new Date(OPEN));
    const row = (symbol: string, updated: string) => ({ symbol, source: "marketdata", last: 10, updated,
      timing: { lastTrade: { at: updated, session: "regular" }, snapshotUpdatedAt: updated } });
    const out = quotesOutput({ quotes: [row("FICX", "2026-12-15T14:37:00.000Z"), row("FICY", "2026-12-15T14:59:00.000Z")],
      budget: { usedLast24h: 0, budget: 100, providerRemaining: 1000, inFlight: 0, reserveFloor: 10 } } as never);
    const [late, fresh] = out.quotes as Record<string, unknown>[];
    expect(late).toMatchObject({ symbol: "FICX", asOf: "2026-12-15T14:37:00.000Z", late: true, lateLine: "late: price from 09:37 New York, 23 minutes old", stale: true });
    expect(fresh).toMatchObject({ symbol: "FICY", asOf: "2026-12-15T14:59:00.000Z", stale: false });
    expect(fresh!.late).toBeUndefined();
  });

  test("quotes and market: coin and euro rows by their updated time", () => {
    expect(updatedFreshness({ symbol: "EURUSD", last: 1.1, updated: "2026-12-15T14:30:00.000Z" }, OPEN))
      .toMatchObject({ asOf: "2026-12-15T14:30:00.000Z", late: true, lateLine: "late: price from 09:30 New York, 30 minutes old" });
    expect(updatedFreshness({ unavailable: "no live rate" }, OPEN)).toEqual({ unavailable: "no live rate" });
  });

  test("market: crypto spot carries asOf and late", () => {
    const out = liveCryptoFreshness({ observedAt: OPEN, assets: [
      { symbol: "BTC", spot: { priceUsd: { value: 1, asOf: "2026-12-15T14:50:00.000Z" } } },
      { symbol: "ETH", spot: { unavailable: "provider down" } },
    ] }, OPEN);
    expect(out.assets[0]!.spot).toMatchObject({ asOf: "2026-12-15T14:50:00.000Z", late: true, lateLine: "late: price from 09:50 New York, 10 minutes old" });
    expect(out.assets[1]!.spot).toEqual({ unavailable: "provider down" });
  });

  test("symbol: the fundamentals price carries asOf and late", () => {
    const out = fundamentalsWithFreshness({ symbol: "FICX", valuation: { price: { value: 10, currency: "USD", asOf: "2026-12-15T14:59:00.000Z", source: "x" }, priceSales: { value: 2 } } }, OPEN);
    expect(out.valuation.price).toEqual({ value: 10, currency: "USD", asOf: "2026-12-15T14:59:00.000Z", source: "x" });
    const late = fundamentalsWithFreshness({ valuation: { price: { value: 10, asOf: "2026-12-15T14:00:00.000Z" } } }, OPEN);
    expect(late.valuation.price).toMatchObject({ late: true, lateLine: "late: price from 09:00 New York, 60 minutes old" });
    expect(fundamentalsWithFreshness({ unavailable: "no facts" }, OPEN)).toEqual({ unavailable: "no facts" });
  });

  test("bet_card: currentPriceAsOf from the evidence that chose the spot", () => {
    expect(currentPriceFreshness({ basis: "stock_last", updated: "2026-12-15T14:45:00.000Z", timing: { snapshotUpdatedAt: "2026-12-15T14:45:00.000Z" } }, OPEN))
      .toEqual({ currentPriceAsOf: "2026-12-15T14:45:00.000Z", late: true, lateLine: "late: price from 09:45 New York, 15 minutes old" });
    expect(currentPriceFreshness({ underlying: { at: "2026-12-15T14:58:00.000Z" } }, OPEN)).toEqual({ currentPriceAsOf: "2026-12-15T14:58:00.000Z" });
    expect(currentPriceFreshness({ basis: "option_chain_underlying" }, OPEN)).toEqual({ currentPriceAsOf: null, late: true, lateLine: "late: time unknown" });
  });

  test("price_watch: a snapshot discovery price carries asOf and late; an end-of-day one is left alone", () => {
    const snap = discoveryFreshness({ discovery: { price: 10, at: "2026-12-15T14:20:00.000Z", basis: "dated_snapshot_not_trigger" } }, OPEN);
    expect(snap.discovery).toMatchObject({ asOf: "2026-12-15T14:20:00.000Z", late: true, lateLine: "late: price from 09:20 New York, 40 minutes old" });
    const eod = { discovery: { price: 10, at: "2026-12-14", basis: "dated_eod_not_trigger" } };
    expect(discoveryFreshness(eod, OPEN)).toBe(eod);
  });
});

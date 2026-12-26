import { expect, test } from "bun:test";
import { withCachedData } from "../src/data/access";
import { VIX_INDEX, vixIndexQuote } from "../src/data/vix-index-quote";

const at = Date.parse("2030-03-13T21:15:00Z") / 1000;
const answer = (symbol: string, meta: object = {}) => ({ chart: { result: [{ meta: { symbol, regularMarketPrice: 25.4, regularMarketTime: at, regularMarketChangePercent: 3.2134, ...meta } }] } });

test("only the VIX index spellings take the index route; the VIX funds stay shares", () => {
  expect(["VIX", "^vix", "VIX9D", "^VIX3M"].every(s => VIX_INDEX.test(s))).toBe(true);
  expect(["VIXY", "UVXY", "VIX1D", "^VXN"].some(s => VIX_INDEX.test(s))).toBe(false);
});

test("a quote is Yahoo's index level with its own time and day change", async () => {
  const asked: string[] = [];
  const row = await vixIndexQuote("VIX3M", async (symbol, query) => { asked.push(`${symbol}?${query}`); return answer(symbol); });
  expect(asked).toEqual(["^VIX3M?range=1d&interval=1d"]);
  expect(row).toMatchObject({ symbol: "VIX3M", last: 25.4, changePct: 3.21, updated: "2030-03-13T21:15:00.000Z", source: "Yahoo chart, Cboe index ^VIX3M" });
});

test("a missing level, a missing time or another symbol is an error row with no price", async () => {
  for (const payload of [answer("^VIX", { regularMarketPrice: null }), answer("^VIX", { regularMarketTime: undefined }), answer("^VIX9D"), undefined])
    expect(await vixIndexQuote("^VIX", async () => payload)).toEqual({ symbol: "^VIX", error: "Yahoo gave no ^VIX index level." });
});

test("stored-only reads make no request", async () => {
  let asked = 0;
  expect(await withCachedData(() => vixIndexQuote("VIX", async s => { asked++; return answer(s); })))
    .toEqual({ symbol: "VIX", error: "Stored-only read: no live Yahoo request is made." });
  expect(asked).toBe(0);
});

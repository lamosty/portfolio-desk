import { useScoringConfig } from "./fixtures/scoring-settings";
import "./fixtures/scoring-config";
import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { collectBasketBars, type BasketBarRequest } from "../src/data/collect-bars";
import { tradesVsNothing, tradesVsNothingWithBackfill, untouchedReturn, type TradesInput, type UntouchedBasket } from "../src/trades-vs-nothing";
import type { DeskConfig } from "../src/config";
import { withCachedData } from "../src/data/access";
import type { Bar } from "../src/data/bars";

const from = "2026-09-25", through = "2026-09-29";
const dates = [from, "2026-09-28", through];
const bars = (close = 100): Bar[] => dates.map(date => ({ date, open: close, high: close, low: close, close }));
const request: BasketBarRequest = { symbol: "SYNTH", currency: "USD", from, through };
const pricing: NonNullable<DeskConfig["tradesVsNothing"]> = {
  proxies: [
    { symbol: "ZZZA", currency: "EUR", kind: "listing", substitute: "ZZZUS", substituteCurrency: "USD", label: "Fictional overseas listing converted from USD to EUR" },
    { symbol: "ZZZB", currency: "EUR", kind: "bitcoin", substitute: "BTC-EUR", label: "Fictional bitcoin tracker scaled to its 31 December mark" },
  ],
  pencePrefixedGbp: ["ZZZC"],
};
async function fixture(run: (dataDir: string, history: (symbol: string) => Bar[]) => Promise<void>) {
  const dataDir = mkdtempSync(join(tmpdir(), "desk-oss-b4b-bars-"));
  const history = (symbol: string): Bar[] => {
    const file = join(dataDir, "market-history", `${symbol.toLowerCase()}.json`);
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).series.TRADES : [];
  };
  try { await run(dataDir, history); } finally { rmSync(dataDir, { recursive: true, force: true }); }
}

test("basket backfill stores every requested daily close once without editing symbol config", async () => fixture(async (dataDir, history) => {
  let opens = 0, calls = 0, closes = 0;
  const broker = async () => { opens++; return { unavailable: undefined, close: () => { closes++; }, daily: async () => { calls++; return bars(); } }; };
  const first = await collectBasketBars([request], { dataDir, history, broker });
  expect(first.results[0]?.status).toBe("updated");
  expect(history("SYNTH").map(b => b.date)).toEqual(dates);
  await collectBasketBars([request], { dataDir, history, broker });
  expect({ opens, calls, closes }).toEqual({ opens: 1, calls: 1, closes: 1 });
  expect(existsSync(join(dataDir, "desk.config.json"))).toBe(false);
  expect(existsSync(join(dataDir, "themes.json"))).toBe(false);
}));

test("foreign listings and FX retain contract identity and never use the US paid fallback", async () => fixture(async (dataDir, history) => {
  const contracts: unknown[] = []; let paid = 0;
  const broker = async () => ({ unavailable: undefined, close() {}, daily: async (_s: string, _f: string, _t: string, c: unknown) => {
    contracts.push(c); return bars();
  } });
  const result = await collectBasketBars([{ ...request, symbol: "FOREIGN", currency: "EUR", conId: 123456, primaryExchange: "IBIS" },
    { ...request, symbol: "EURUSD", kind: "fx" }], { dataDir, history, broker,
    paid: async () => { paid++; return { bars: [], fetchedAt: "" }; }, credits: () => 1 });
  expect(result.results.map(x => x.status)).toEqual(["updated", "updated"]);
  expect(contracts[0]).toMatchObject({ conId: 123456, primaryExch: "IBIS", currency: "EUR" });
  expect(contracts[1]).toMatchObject({ secType: "CASH", symbol: "EUR", currency: "USD", exchange: "IDEALPRO" });
  expect(paid).toBe(0);
}));

test("failed price attempts are not retried on every scoreboard call and budget exhaustion stops paid reads", async () => fixture(async (dataDir, history) => {
  let attempts = 0, paid = 0;
  const broker = async () => { attempts++; throw new Error("synthetic disconnected broker"); };
  const deps = { dataDir, history, broker, paid: async () => { paid++; return { bars: [], fetchedAt: "" }; }, credits: () => 0 };
  expect((await collectBasketBars([request], deps)).results[0]?.status).toBe("unavailable");
  expect((await collectBasketBars([request], deps)).results[0]?.status).toBe("already_attempted");
  expect({ attempts, paid }).toEqual({ attempts: 1, paid: 0 });
}));

test("a bitcoin attempt made before its last UTC day closed gets one more try after the close", async () => fixture(async (dataDir, history) => {
  // 23:30 UTC on Sep 29 is after the US session settled (17:00 New York) but before bitcoin's Sep 29 close.
  let clock = Date.parse("2026-09-29T23:30:00Z"), calls = 0;
  const bitcoin = async () => { calls++; return bars(50).filter(b => b.date < through || clock >= Date.parse(`${through}T00:00:00Z`) + 864e5); };
  const deps = { dataDir, history, bitcoin, now: () => clock }, btc: BasketBarRequest = { symbol: "BTC-EUR", currency: "EUR", from, through, kind: "bitcoin" };
  expect((await collectBasketBars([btc], deps)).results[0]?.status).toBe("partial_history");
  clock = Date.parse("2026-09-29T23:50:00Z");
  expect((await collectBasketBars([btc], deps)).results[0]?.status).toBe("already_attempted");
  clock = Date.parse("2026-09-30T00:10:00Z");
  expect((await collectBasketBars([btc], deps)).results[0]?.status).toBe("updated");
  expect(history("BTC-EUR").at(-1)?.date).toBe(through);
  expect((await collectBasketBars([btc], deps)).results[0]?.status).not.toBe("updated");
  expect(calls).toBe(2);
}));

test.each(["USD", "EUR"])("bitcoin backfill fetches the BTC-%s product and retains its quote currency", async currency => fixture(async (dataDir, history) => {
  const urls: string[] = [];
  const fetch = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof globalThis.fetch>[0]) => {
    urls.push(String(input));
    return Response.json(dates.map(date => [Date.parse(`${date}T00:00:00Z`) / 1000, 50, 50, 50, 50, 1]));
  }, { preconnect() {} }));
  try {
    const symbol = `BTC-${currency}`;
    const result = await collectBasketBars([{ symbol, currency, from, through, kind: "bitcoin" }], { dataDir, history });
    expect(result.results).toEqual([{ symbol, status: "updated" }]);
    expect(urls).toHaveLength(1);
    expect(new URL(urls[0]!).pathname).toBe(`/products/${symbol}/candles`);
    expect(history(symbol).map(b => b.date)).toEqual(dates);
    for (const row of history(symbol)) expect(row.provenance).toMatchObject({ currency, source: "coinbase-daily-utc", session: "UTC daily close" });
  } finally { fetch.mockRestore(); }
}));

test.each(["BTC-USD", "XBT-EUR"])("unsupported bitcoin proxy %s stays unpriced without collecting or writing it", async substitute => fixture(async (dataDir, history) => {
  const route = { symbol: "ZZZB", currency: "EUR", kind: "bitcoin" as const, substitute, label: "Synthetic bitcoin proxy" };
  const baseline = "2025-12-31";
  const basket: UntouchedBasket = { currency: "EUR", cash: 80, nativeMarks: true, fx: { EUR: 1 },
    bitcoinAnchors: [{ symbol: "ZZZB", currency: "EUR", date: baseline, mark: 10 }],
    positions: [{ symbol: "ZZZB", currency: "EUR", secType: "STK", quantity: 2, mark: 10 }] };
  const result = untouchedReturn(basket, baseline, through,
    s => s === substitute ? [{ date: baseline, close: 50 }, { date: through, close: 70 }] : [], [], { proxies: [route] });
  expect(result.doingNothingPct).toBeUndefined();
  expect(result.unpricedSharePct).toBe(20);
  expect(result.unpricedItems[0]?.reason).toContain("holding's currency");
  expect(result.proxies).toEqual([]);

  const batches: BasketBarRequest[][] = [];
  await tradesVsNothingWithBackfill({ account: "SYNTHETIC", dataDir, points: [], statements: [], brokerPeriods: [], persist: false,
    now: "2026-10-03T12:00:00Z", history: () => [], pricing: { proxies: [route] }, summarize: () => ({ coverage: { gaps: [] } }),
    readings: [{ account: "SYNTHETIC", accounts: 1, fetchedAt: "2026-09-28T12:00:00Z", baseCurrency: "EUR", netLiquidation: 100,
      totalCash: 80, fx: { EUR: 1 }, fills: [], positions: [{ symbol: "ZZZB", currency: "EUR", secType: "STK", quantity: 2,
        marketPrice: 10, marketValue: 20, avgCost: 10, unrealizedPnl: 0 }] }] }, async requests => { batches.push(requests); });
  expect(batches).toHaveLength(1);
  expect(batches.flat().some(r => r.kind === "bitcoin" || r.symbol === substitute)).toBe(false);

  const fetch = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () => { throw new Error("must not fetch"); }, { preconnect() {} }));
  try {
    const collected = await collectBasketBars([{ symbol: substitute, currency: "EUR", from, through, kind: "bitcoin" }], { dataDir, history });
    expect(collected.results[0]?.status).toBe("unavailable");
    expect(fetch).not.toHaveBeenCalled();
    expect(history(substitute)).toEqual([]);
    expect(existsSync(join(dataDir, "logs/trades-basket-backfill.json"))).toBe(false);
  } finally { fetch.mockRestore(); }
}));

test("a disagreeing overlap preserves the exact retained file", async () => fixture(async (dataDir, history) => {
  mkdirSync(join(dataDir, "market-history"));
  const file = join(dataDir, "market-history/synth.json"), original = JSON.stringify({ series: { TRADES: [bars()[0]] } });
  writeFileSync(file, original);
  const result = await collectBasketBars([request], { dataDir, history, broker: async () => ({ unavailable: undefined, close() {}, daily: async () => bars(110) }) });
  expect(result.results[0]?.status).toBe("unavailable");
  expect(readFileSync(file, "utf8")).toBe(original);
}));

test("a concurrent canonical close and its earlier missing-prefix coverage survive an awaited fetch", async () => fixture(async (dataDir, history) => {
  mkdirSync(join(dataDir, "market-history"));
  const file = join(dataDir, "market-history/synth.json"), coverageFrom = "2026-01-02";
  writeFileSync(file, JSON.stringify({ series: { TRADES: [bars()[0]] }, meta: { coverageFrom, otherEvidence: "retain" } }));
  const newer = { ...bars()[0]!, date: "2026-09-30", close: 101 };
  const result = await collectBasketBars([request], { dataDir, history, broker: async () => ({ unavailable: undefined, close() {}, daily: async () => {
    await Promise.resolve();
    writeFileSync(file, JSON.stringify({ series: { TRADES: [bars()[0], newer] }, meta: { coverageFrom, otherEvidence: "retain" } }));
    return bars();
  } }) });
  expect(result.results[0]?.status).toBe("updated");
  const saved = JSON.parse(readFileSync(file, "utf8"));
  expect(saved.series.TRADES.at(-1)).toEqual(newer);
  expect(saved.meta.coverageFrom).toBe(coverageFrom);
  expect(saved.meta.otherEvidence).toBe("retain");
}));

test("Fictional London share pence are converted once, including older IBKR currency labels", () => {
  const b: UntouchedBasket = { currency: "EUR", cash: 80, nativeMarks: true, fx: { EUR: 1, GBP: 1 },
    positions: [{ symbol: "ZZZC", currency: "GBP", secType: "STK", quantity: 10, mark: 2 }] };
  for (const currency of ["GBP", "GBX"]) {
    const result = untouchedReturn(b, "2025-12-31", through, s => s === "ZZZC"
      ? [{ date: through, close: 250, provenance: { source: "ibkr-tws-historical-bars", currency } }]
      : s === "EURGBP" ? [{ date: through, close: 1 }] : [], [], pricing);
    expect(result.doingNothingPct).toBeCloseTo(5);
  }
});

test("unconfigured older GBP rows keep their quoted units", () => {
  const b: UntouchedBasket = { currency: "EUR", cash: 80, nativeMarks: true, fx: { EUR: 1, GBP: 1 },
    positions: [{ symbol: "ZZZC", currency: "GBP", secType: "STK", quantity: 10, mark: 2 }] };
  const result = untouchedReturn(b, from, through, s => s === "ZZZC"
    ? [{ date: through, close: 250, provenance: { source: "ibkr-tws-historical-bars", currency: "GBP" } }]
    : s === "EURGBP" ? [{ date: through, close: 1 }] : [], [], {});
  expect(result.doingNothingPct).toBeCloseTo(2480);
});

test("collector retains pence provenance only for configured GBP contracts", async () => fixture(async (dataDir, history) => {
  await collectBasketBars([{ ...request, symbol: "OLDGBP", currency: "GBP" }, { ...request, symbol: "OTHERGBP", currency: "GBP" }],
    { dataDir, history, pricing: { pencePrefixedGbp: ["OLDGBP"] },
      broker: async () => ({ unavailable: undefined, close() {}, daily: async () => bars(250) }) });
  expect(history("OLDGBP").at(-1)?.provenance?.currency).toBe("GBX");
  expect(history("OTHERGBP").at(-1)?.provenance?.currency).toBe("GBP");
}));

test("cache-only page reads never start a backfill or create files", async () => fixture(async (dataDir, history) => {
  let opened = false;
  const result = await withCachedData(() => collectBasketBars([request], { dataDir, history, broker: async () => { opened = true; throw new Error("must not open"); } }));
  expect(result.deferred).toBe(true);
  expect(opened).toBe(false);
  expect(existsSync(join(dataDir, "logs"))).toBe(false);
}));

test("approved proxies are used only for missing native closes and disclosed with their scaling", () => {
  const baseline = "2025-12-31", end = "2026-09-29";
  const b: UntouchedBasket = { currency: "EUR", cash: 80, fx: { EUR: 1 }, nativeMarks: true,
    bitcoinAnchors: [{ symbol: "ZZZB", currency: "EUR", date: baseline, mark: 10 }], positions: [{ symbol: "ZZZB", currency: "EUR", secType: "STK", quantity: 2, mark: 10 }] };
  const bitcoinHistory = (s: string): Bar[] => s === "BTC-EUR" ? [{ date: baseline, close: 50 }, { date: end, close: 70 }] : [];
  const bitcoin = untouchedReturn(b, baseline, end, bitcoinHistory, [], pricing);
  expect(bitcoin.doingNothingPct).toBeCloseTo(8);
  expect(bitcoin.unpricedSharePct).toBe(0);
  expect(bitcoin.proxies[0]).toMatchObject({ symbol: "ZZZB", substitute: "BTC-EUR" });
  expect(bitcoin.proxies[0]?.method).toContain("31 December");
  const unconfigured = untouchedReturn(b, baseline, end, bitcoinHistory, [], {});
  expect(unconfigured.doingNothingPct).toBeUndefined();
  expect(unconfigured.unpricedSharePct).toBe(20);
  expect(unconfigured.proxies).toEqual([]);
  const overseas = { ...b, cash: 20, positions: [{ symbol: "ZZZA", currency: "EUR", secType: "STK", quantity: 1, mark: 80 }] };
  const result = untouchedReturn(overseas, baseline, end, s => [{ date: end, close: s === "ZZZUS" ? 180 : s === "EURUSD" ? 2 : 0 }], [], pricing);
  expect(result.doingNothingPct).toBeCloseTo(10);
  expect(result.proxies[0]).toMatchObject({ symbol: "ZZZA", substitute: "ZZZUS" });
  const native = untouchedReturn(overseas, baseline, end, s => [{ date: end, close: s === "ZZZA" ? 90 : 0 }], [], pricing);
  expect(native.proxies).toEqual([]);
});

test("basket backfill follows configured proxy symbols and currencies only", async () => fixture(async dataDir => {
  const input: TradesInput = { account: "SYNTHETIC", points: [], statements: [], brokerPeriods: [],
    summarize: () => ({ coverage: { gaps: [] } }), now: "2026-10-03T12:00:00Z", dataDir, persist: false, history: () => [],
    readings: [{ account: "SYNTHETIC", accounts: 1, fetchedAt: "2026-09-28T12:00:00Z", baseCurrency: "EUR", netLiquidation: 100, totalCash: 20, fx: { EUR: 1 }, fills: [],
      positions: ["ZZZA", "ZZZB"].map(symbol => ({ symbol, currency: "EUR", secType: "STK", quantity: 1, marketPrice: 40, marketValue: 40, avgCost: 40, unrealizedPnl: 0 })) }] };
  const batches: BasketBarRequest[][] = [];
  await tradesVsNothingWithBackfill({ ...input, pricing }, async requests => { batches.push(requests); });
  expect(batches[1]).toEqual([
    { symbol: "ZZZUS", currency: "USD", from: "2026-09-25", through: "2026-10-02" },
    { symbol: "EURUSD", currency: "USD", from: "2026-09-25", through: "2026-10-02", kind: "fx" },
    { symbol: "BTC-EUR", currency: "EUR", from: "2025-12-31", through: "2026-10-02", kind: "bitcoin" },
  ]);
  batches.length = 0;
  await tradesVsNothingWithBackfill({ ...input, pricing: {} }, async requests => { batches.push(requests); });
  expect(batches).toHaveLength(1);
  expect(batches[0]?.map(r => r.symbol)).toEqual(["ZZZA", "ZZZB"]);
}));

test("configured bitcoin products each keep their own prior year-end anchor", async () => fixture(async dataDir => {
  const baseline = "2025-12-31", end = "2026-09-29";
  mkdirSync(join(dataDir, "flex/history"), { recursive: true });
  writeFileSync(join(dataDir, "flex/history/account-synthetic.xml"), `<FlexStatement accountId="SYNTHETIC" toDate="20251231"><AccountInformation currency="EUR"/>
    <CashReportCurrency currency="BASE_SUMMARY" endingCash="80"/>
    <OpenPosition levelOfDetail="SUMMARY" assetCategory="STK" symbol="COINA" currency="EUR" position="2" markPrice="10" positionValue="20" fxRateToBase="1"/>
    <OpenPosition levelOfDetail="SUMMARY" assetCategory="STK" symbol="COINB" currency="EUR" position="1" markPrice="100" positionValue="100" fxRateToBase="1"/></FlexStatement>`);
  const result = tradesVsNothing({ account: "SYNTHETIC", dataDir, points: [], statements: [], readings: [], persist: false,
    now: "2026-09-30T12:00:00Z", brokerPeriods: [{ from: "2026-01-01", through: end, currency: "EUR", twrPct: 0 }],
    summarize: () => ({ coverage: { gaps: [] } }),
    history: s => s === "BTC-EUR" ? [{ date: baseline, close: 50 }, { date: end, close: 70 }] : [],
    pricing: { proxies: ["COINA", "COINB"].map(symbol => ({ symbol, currency: "EUR", kind: "bitcoin", substitute: "BTC-EUR", label: "Synthetic bitcoin proxy" })) } });
  expect(result.year.doingNothingPct).toBeCloseTo(24);
  expect(result.year.unpricedSharePct).toBe(0);
  expect(result.year.proxies?.map(p => p.symbol)).toEqual(["COINA", "COINB"]);
}));

useScoringConfig();

import { expect, test } from "bun:test";
import { derivativeView, dvolView, futureContracts, spotChange } from "../src/data/crypto";

const spot = { value: 120, asOf: "2026-01-31T12:00:30.000Z", source: "https://spot.invalid/ticker" };

test("rolling crypto changes use close at the completed lookback minute, not partial/future buckets or array position", () => {
  const target = Date.parse("2026-01-30T12:00:00Z") / 1000;
  const candles = [[target, 5, 250, 80, 200], [target - 60, 5, 250, 80, 100], [target - 120, 5, 250, 80, 50]];
  expect(spotChange(spot, 1, candles, "https://spot.invalid/candles")).toEqual({ pct: 20, asOf: "2026-01-31T12:00:30.000Z", source: "https://spot.invalid/ticker", fromAsOf: "2026-01-30T12:00:00.000Z", fromPriceUsd: 100, baselineSource: "https://spot.invalid/candles" });
  expect(spotChange(spot, 7, [[target - 6 * 86400 - 60, 1, 300, 80, 150]], "history")).toMatchObject({ pct: -20, fromAsOf: "2026-01-24T12:00:00.000Z" });
  expect(spotChange(spot, 30, [[target - 29 * 86400 - 60, 1, 300, 80, 60]], "history")).toMatchObject({ pct: 100, fromAsOf: "2026-01-01T12:00:00.000Z" });
});

test("missing, stale or zero-price baselines cannot manufacture crypto performance", () => {
  const target = Date.parse("2026-01-30T12:00:00Z") / 1000;
  for (const data of [[], [[target - 120, 1, 200, 1, 100]], [[target - 60, 1, 200, 1, null]], [[target - 60, 1, 200, 1, 0]], [[target - 60, 1, 200, 1, ""]], {}]) {
    expect(spotChange(spot, 1, data, "history")).toMatchObject({ unavailable: true, source: "history" });
  }
});

const at = Date.parse("2026-01-01T00:00:00Z");
const ticker = { instrument_name: "BTC-PERPETUAL", state: "open", timestamp: at, index_price: 100, mark_price: 102, estimated_delivery_price: 80, funding_8h: -0.0001, current_funding: 0 };

test("perpetual funding retains sign and zero, converting fractions to percent once; basis uses same-quote index", () => {
  expect(derivativeView(ticker, "BTC-PERPETUAL", "deribit")).toEqual({ instrument: "BTC-PERPETUAL", markUsd: { value: 102, asOf: "2026-01-01T00:00:00.000Z", source: "deribit" }, indexUsd: { value: 100, asOf: "2026-01-01T00:00:00.000Z", source: "deribit" }, basisPct: { value: 2, asOf: "2026-01-01T00:00:00.000Z", source: "deribit" }, reported8hFundingPct: { value: -0.01, asOf: "2026-01-01T00:00:00.000Z", source: "deribit" }, currentFundingPct: { value: 0, asOf: "2026-01-01T00:00:00.000Z", source: "deribit" } });
  expect(derivativeView({ ...ticker, funding_8h: null }, "BTC-PERPETUAL", "deribit")).toMatchObject({ reported8hFundingPct: { unavailable: true } });
});

test("dated futures annualization uses actual expiry and quote time; expired, wrong or invalid quotes are absent", () => {
  const t = { ...ticker, instrument_name: "BTC-SYNTH" };
  expect(derivativeView(t, "BTC-SYNTH", "deribit", at + 36.5 * 864e5)).toMatchObject({ expiry: "2026-02-06T12:00:00.000Z", basisPct: { value: 2 }, simpleAnnualizedBasisPct: { value: 20 } });
  for (const invalid of [{ ...t, index_price: 0 }, { ...t, mark_price: "" }, { ...t, timestamp: null }, { ...t, state: "settlement" }, ticker]) {
    expect(derivativeView(invalid, "BTC-SYNTH", "deribit", at + 864e5)).toMatchObject({ unavailable: true });
  }
  expect(derivativeView(t, "BTC-SYNTH", "deribit", at)).toMatchObject({ unavailable: true });
});

test("contract selection excludes perpetual, expired, inactive, stablecoin and volatility futures", () => {
  const base = { kind: "future", base_currency: "BTC", quote_currency: "USD", settlement_currency: "BTC", instrument_type: "reversed", is_active: true, settlement_period: "week", expiration_timestamp: at + 864e5, instrument_name: "BTC-SYNTH" };
  const rows = [{ ...base, instrument_name: "later", expiration_timestamp: at + 2 * 864e5 }, base,
    { ...base, settlement_period: "perpetual" }, { ...base, expiration_timestamp: at }, { ...base, is_active: false },
    { ...base, quote_currency: "USDC" }, { ...base, settlement_currency: "USDC" }, { ...base, instrument_type: "linear" }, { ...base, base_currency: "ETH" }];
  expect(futureContracts(rows, "BTC", at)).toEqual([{ instrument: "BTC-SYNTH", expiry: at + 864e5 }, { instrument: "later", expiry: at + 2 * 864e5 }]);
});

test("BTC DVOL uses last completed close in percent, not open, high, partial close or another factor of 100", () => {
  expect(dvolView([[at, 40, 80, 10, 35.5], [at + 60_000, 40, 80, 10, 99]], at + 90_000, "dvol")).toEqual({ value: 35.5, asOf: "2026-01-01T00:01:00.000Z", source: "dvol" });
  expect(dvolView([[at, 40, 80, 10, null]], at + 90_000, "dvol")).toMatchObject({ unavailable: true });
  expect(dvolView([], at, "dvol")).toMatchObject({ unavailable: true });
});

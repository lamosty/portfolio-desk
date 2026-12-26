import "./fixtures/scoring-config";
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { collectPremium, parseCoinbaseCandles, parseOkxCandles, premiumDays, premiumLine, premiumRunDays, PREMIUM_SPEC, PREMIUM_WARN_DAYS, type Hour } from "../src/data/btc-premium";
import { mergeSeries, readSeries, seriesFile, DAY, HOUR } from "../src/data/btc-series";

const NOW = Date.parse("2026-12-03T10:00:00Z"), D0 = Date.parse("2026-12-01T00:00:00Z");
const root = () => mkdtempSync(join(tmpdir(), "btc-premium-"));
const hours = (from: number, n: number, close: (at: number) => number, volume = 2): Hour[] =>
  Array.from({ length: n }, (_, i) => ({ at: from + i * HOUR, close: close(from + i * HOUR), volume }));

test("the premium is the mean of hourly Coinbase over OKX times Tether, matched hour by hour", () => {
  const cb = hours(D0, 24, at => at < D0 + 12 * HOUR ? 100_500 : 99_900), usdt = hours(D0, 24, () => 1.0005), okx = hours(D0, 24, () => 100_000);
  const [row] = premiumDays(cb, usdt, okx, D0, D0 + DAY);
  const expected = ((100_500 / 100_050 - 1) + (99_900 / 100_050 - 1)) / 2 * 100;
  expect(row!.date).toBe("2026-12-01"); expect(row!.premiumPct as number).toBeCloseTo(expected, 4);
  expect(row!.hours).toBe(24); expect(row!.coinbaseVolumeBtc).toBe(48); expect(row!.coinbaseCloseUsd).toBe(99_900); expect(row!.usdtUsd).toBe(1.0005);
  // A negative premium is a discount; the Tether correction moves it.
  const [discount] = premiumDays(hours(D0, 24, () => 99_950), hours(D0, 24, () => 1), hours(D0, 24, () => 100_000), D0, D0 + DAY);
  expect(discount!.premiumPct).toBe(-0.05);
});

test("a day with fewer than twenty matched hours, or an unfinished day, is not stored", () => {
  const cb = hours(D0, 48, () => 100_000), usdt = hours(D0, 48, () => 1), okx = hours(D0, 48, () => 100_000).filter((_, i) => i < 19 || i >= 24);
  const rows = premiumDays(cb, usdt, okx, D0, D0 + 2 * DAY);
  expect(rows.map(r => r.date)).toEqual(["2026-12-02"]);
  expect(premiumDays(cb, usdt, hours(D0, 48, () => 100_000), D0, D0 + DAY + 12 * HOUR).map(r => r.date)).toEqual(["2026-12-01"]);
});

test("parsers keep whole-hour candles with real prices and only completed OKX candles", () => {
  const s = D0 / 1000;
  expect(parseCoinbaseCandles([[s, 1, 2, 1, 1.5, 3], [s + 1800, 1, 2, 1, 1.5, 3], [s, 1, 2, 1, 0, 3], "x"], "t")).toEqual([{ at: D0, close: 1.5, volume: 3 }]);
  expect(() => parseCoinbaseCandles({ message: "bad" }, "t")).toThrow();
  const okx = { code: "0", data: [[String(D0), "1", "2", "1", "1.5", "4", "", "", "1"], [String(D0 + HOUR), "1", "2", "1", "1.6", "4", "", "", "0"]] };
  expect(parseOkxCandles(okx)).toEqual([{ at: D0, close: 1.5, volume: 4 }]);
  expect(() => parseOkxCandles({ code: "50011", data: [] })).toThrow();
});

function exchange(calls: string[]) {
  return async (input: string) => {
    calls.push(input);
    const url = new URL(input), product = url.pathname.split("/")[2];
    if (url.hostname === "api.exchange.coinbase.com") {
      const start = Date.parse(url.searchParams.get("start")!), end = Date.parse(url.searchParams.get("end")!), rows = [];
      for (let at = end; at >= start; at -= HOUR) rows.push([at / 1000, 1, 1, 1, product === "USDT-USD" ? 1.001 : 100_200, 3]);
      return Response.json(rows);
    }
    if (url.hostname === "www.okx.com") {
      const after = Number(url.searchParams.get("after")), rows = [];
      for (let i = 1; i <= 100; i++) rows.push([String(after - i * HOUR), "1", "1", "1", "100000", "5", "", "", "1"]);
      return Response.json({ code: "0", msg: "", data: rows });
    }
    return new Response("not found", { status: 404 });
  };
}

test("collection reads complete UTC days, stores them privately and never removes a stored day", async () => {
  const dir = root(), calls: string[] = [];
  mergeSeries(dir, PREMIUM_SPEC, [{ date: "2026-01-02", premiumPct: 0.01 }], NOW);
  const result = await collectPremium({ root: dir, now: NOW, policy: { fetch: exchange(calls) } });
  expect(result.stored).toBe(7); expect(result.added).toBe(7); expect(result.lastDate).toBe("2026-12-02");
  const file = readSeries(dir, PREMIUM_SPEC.key)!;
  expect(file.rows[0]).toEqual({ date: "2026-01-02", premiumPct: 0.01 });
  expect(file.rows.at(-1)!.premiumPct as number).toBeCloseTo((100_200 / 100_100 - 1) * 100, 4);
  expect(statSync(seriesFile(dir, PREMIUM_SPEC.key)).mode & 0o777).toBe(0o600);
  expect(statSync(join(dir, "btc-flows")).mode & 0o777).toBe(0o700);
  expect(calls.every(c => c.startsWith("https://api.exchange.coinbase.com/products/") || c.startsWith("https://www.okx.com/api/v5/market/history-candles"))).toBe(true);
  const again = await collectPremium({ root: dir, now: NOW, policy: { fetch: exchange([]) } });
  expect(again.added).toBe(0); expect(again.changed).toBe(0);
});

test("an exchange error stores nothing and says so in the desk's own words", async () => {
  const dir = root();
  const failing = async () => new Response("server error", { status: 500 });
  await expect(collectPremium({ root: dir, now: NOW, policy: { fetch: failing } })).rejects.toThrow(/HTTP 500/);
  expect(readSeries(dir, PREMIUM_SPEC.key)).toBeNull();
});

test("the market line gives the latest day, the ten-day average, the volume and staleness", () => {
  const dir = root();
  expect(premiumLine(dir, NOW)).toBe("Coinbase premium: not collected yet.");
  const rows = Array.from({ length: 12 }, (_, i) => ({ date: new Date(D0 - (11 - i) * DAY).toISOString().slice(0, 10), premiumPct: i < 2 ? 1 : -0.02, coinbaseVolumeBtc: 10_000 }));
  mergeSeries(dir, PREMIUM_SPEC, rows, NOW);
  const line = premiumLine(dir, NOW);
  expect(line).toStartWith("Coinbase premium 2026-12-01: -0.020%, ten-day average -0.020%; Coinbase volume 10,000 BTC, ten-day average 10,000 BTC.");
  expect(premiumLine(dir, NOW + 5 * DAY)).toContain("(stale");
  mkdirSync(join(dir, "btc-flows"), { recursive: true });
  writeFileSync(seriesFile(dir, PREMIUM_SPEC.key), "{");
  expect(premiumLine(dir, NOW)).toBe("Coinbase premium: the stored series cannot be read.");
  expect(readFileSync(seriesFile(dir, PREMIUM_SPEC.key), "utf8")).toBe("{");
});

const run = (values: number[]) => values.map((premiumPct, i) => ({ date: new Date(D0 - (values.length - 1 - i) * DAY).toISOString().slice(0, 10), premiumPct }));

test("five days running below the warning line asks for a re-check, never a sell", () => {
  const dir = root();
  mergeSeries(dir, PREMIUM_SPEC, run([0.002, -0.006, -0.01, -0.02, -0.007, -0.0051]), NOW);
  expect(premiumRunDays(readSeries(dir, PREMIUM_SPEC.key)!.rows)).toBe(PREMIUM_WARN_DAYS);
  expect(premiumLine(dir, NOW)).toContain("Below -0.005% for 5 days running: 5 days or more asks for a same-day re-check of the bitcoin exposure, never a sell signal.");
});

test("a run broken on day four, or by a missing day, starts again", () => {
  const dir = root();
  mergeSeries(dir, PREMIUM_SPEC, run([-0.01, -0.01, -0.01, -0.005, -0.01]), NOW);
  expect(premiumRunDays(readSeries(dir, PREMIUM_SPEC.key)!.rows)).toBe(1);
  expect(premiumLine(dir, NOW)).toContain("Below -0.005% for 1 day running.");
  expect(premiumLine(dir, NOW)).not.toContain("re-check");
  const gap = run([-0.01, -0.01, -0.01, -0.01, -0.01]).filter((_, i) => i !== 2);
  expect(premiumRunDays(gap)).toBe(2);
  expect(premiumRunDays(run([-0.01, 0.001]))).toBe(0);
});

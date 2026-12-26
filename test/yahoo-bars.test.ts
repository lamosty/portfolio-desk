import { tmpdir } from "node:os";
import { join } from "node:path";
import "./fixtures/scoring-config";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { config } from "../src/config";
import { parseYahooBars, parseYahooSpark, yahooSymbolBatches, fetchYahooSpark, readYahooVolumeMonth, writeYahooVolumeMonth } from "../src/data/yahoo-bars";

// The full suite shares one process, so an earlier file's settings can still be loaded here.
const cfg = config(), previousSources = cfg.ownTermsSources;
beforeAll(() => { cfg.ownTermsSources = ["yahoo"]; });
afterAll(() => { cfg.ownTermsSources = previousSources; });

const NOW = Date.parse("2027-06-07T15:00:00Z"), scratch = join(tmpdir(), "desk-stress2");
mkdirSync(scratch, { recursive: true });
const chart = () => ({ chart: { result: [{ meta: { symbol: "FICX", chartPreviousClose: 100, dataGranularity: "5m" }, timestamp: [NOW / 1000],
  indicators: { quote: [{ open: [98], high: [100], low: [97], close: [99], volume: [123] }] } }] } });
const spark = () => ({ FICX: { symbol: "FICX", previousClose: 100, dataGranularity: 300, timestamp: [NOW / 1000], close: [99] } });
test("Yahoo chart parser preserves OHLCV and native bar time, skipping only empty bars", () => {
  const parsed = parseYahooBars(chart(), "FICX"); expect(parsed.bars[0]).toEqual({ at: NOW, end: NOW + 300_000, open: 98, high: 100, low: 97, close: 99, volume: 123 });
  const empty = chart(); Object.values(empty.chart.result[0]!.indicators.quote[0]!).forEach(values => { (values as (number | null)[])[0] = null; });
  expect(parseYahooBars(empty, "FICX").bars).toEqual([]);
  for (const body of [undefined, {}, { chart: { result: [] } }]) expect(() => parseYahooBars(body, "FICX")).toThrow();
  expect(() => parseYahooBars(chart(), "FICY")).toThrow();
  const malformed = chart(); malformed.chart.result[0]!.indicators.quote[0]!.low[0] = 101;
  expect(() => parseYahooBars(malformed, "FICX")).toThrow();
});
test("spark batches de-duplicate and cut at twenty; parser refuses mismatches and malformed answers", () => {
  const symbols = Array.from({ length: 41 }, (_, i) => "F" + String.fromCharCode(65 + Math.floor(i / 26)) + String.fromCharCode(65 + i % 26));
  expect(yahooSymbolBatches([...symbols, symbols[0]!]).map(b => b.length)).toEqual([20, 20, 1]);
  expect(parseYahooSpark(spark(), ["FICX"]).FICX!.points[0]!.close).toBe(99);
  expect(parseYahooSpark({ FICX: { ...spark().FICX, timestamp: [], close: null } }, ["FICX"]).FICX!.points).toEqual([]);
  for (const body of [undefined, {}, { ...spark(), FICY: spark().FICX }, { FICX: { ...spark().FICX, symbol: "FICY" } },
    { FICX: { ...spark().FICX, dataGranularity: 60 } }, { FICX: { ...spark().FICX, close: [] } }, { FICX: { ...spark().FICX, previousClose: 0 } }]) {
    expect(() => parseYahooSpark(body, ["FICX"])).toThrow();
  }
});
test("spark uses the polite gate and encoded symbols without a pre/post flag", async () => {
  const dir = mkdtempSync(scratch + "/spark-"), requests: URL[] = []; let clock = Date.now();
  const result = await fetchYahooSpark(["^VIX", "^VIX3M"], new AbortController().signal, {
    stateDir: dir, now: () => clock, sleep: async ms => { clock += ms; }, fetch: async (url: string | URL | Request) => {
      requests.push(new URL(String(url))); return Response.json(Object.fromEntries(["^VIX", "^VIX3M"].map(symbol => [symbol, { ...spark().FICX, symbol }])));
    } });
  expect(Object.keys(result!)).toEqual(["^VIX", "^VIX3M"]); expect(requests[0]!.searchParams.get("symbols")).toBe("^VIX,^VIX3M");
  expect(requests[0]!.searchParams.has("includePrePost")).toBe(false);
});
test("the month file round-trips public bars for later volume reads", () => {
  const root = mkdtempSync(scratch + "/volume-"), data = parseYahooBars(chart(), "FICX");
  writeYahooVolumeMonth(root, data); expect(readYahooVolumeMonth(root, "FICX")).toEqual(data); expect(readYahooVolumeMonth(root, "FICY")).toBeUndefined();
});

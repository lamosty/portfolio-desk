import "./fixtures/scoring-config";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { config } from "../src/config";
import { fetchYahooMinuteBars, parseYahooMinuteBars, type YahooBar } from "../src/data/yahoo-bars";
import { intradayVolumeView, type VolumeReaders } from "../src/tools/symbol";
import type { IntradayCandle } from "../src/data/marketdata";

// The full suite shares one process, so an earlier file's settings can still be loaded here.
const cfg = config(), previousSources = cfg.ownTermsSources;
beforeAll(() => { cfg.ownTermsSources = ["yahoo"]; });
afterAll(() => { cfg.ownTermsSources = previousSources; });

// Invented symbol and volumes. 15 Jun 2027 is a Tuesday; New York is on summer time (UTC-4).
const SYM = "FICX", TODAY = "2027-06-15";
const PRIOR = ["2027-06-01", "2027-06-02", "2027-06-03", "2027-06-04", "2027-06-07", "2027-06-08", "2027-06-09", "2027-06-10", "2027-06-11", "2027-06-14"];
const at = (date: string, nyMinute: number) => Date.parse(`${date}T00:00:00Z`) + (nyMinute + 240) * 60_000;
const bar = (date: string, nyMinute: number, volume: number): YahooBar => {
  const start = at(date, nyMinute);
  return { at: start, end: start + 60_000, open: 10, high: 11, low: 9, close: 10, volume };
};
const minutes = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);
const candles = (date: string, from: number, to: number, source: "ibkr" | "marketdata", volume = 1000): IntradayCandle[] =>
  minutes(from, to).map((m) => ({ time: new Date(at(date, m)).toISOString(), volume, source }));

/** Yahoo history at 1,000 shares a minute, today at 2,000; plus off-session bars that must not count. */
function yahooReader(calls: [number, number][], fail = false): VolumeReaders["yahooMinuteBars"] {
  return async (symbol, from, to) => {
    expect(symbol).toBe(SYM);
    calls.push([from, to]);
    if (fail) return undefined;
    const bars: YahooBar[] = [];
    for (const date of [...PRIOR, TODAY]) {
      const start = Date.parse(`${date}T00:00:00Z`);
      if (start < from || start >= to) continue;
      const end = date === TODAY ? 630 : 960;
      bars.push(bar(date, 540, 9e9), ...minutes(570, end).map((m) => bar(date, m, date === TODAY ? 2000 : 1000)), bar(date, 965, 9e9));
    }
    return { symbol, bars };
  };
}
function readers(current: IntradayCandle[], yahoo: VolumeReaders["yahooMinuteBars"], log: string[] = []): VolumeReaders {
  return {
    intradayCandles: async (_s, day) => { log.push(`candles ${day}`); return day === TODAY ? current : candles(day, 570, 960, current[0]?.source as "ibkr" | "marketdata"); },
    candleSessions: async () => { log.push("sessions"); return [...PRIOR, TODAY]; },
    yahooMinuteBars: yahoo,
  };
}

test("MarketData bars 21 minutes behind switch today and the baseline to Yahoo", async () => {
  const calls: [number, number][] = [], log: string[] = [];
  const now = new Date(at(TODAY, 630)).toISOString(); // 10:30 New York
  const r = await intradayVolumeView(SYM, 10, now, readers(candles(TODAY, 570, 609, "marketdata"), yahooReader(calls), log)) as any;
  expect(r.fallbackReason).toBe("IBKR down; MarketData minute bars 21 minutes behind");
  expect(r.sources).toEqual(["yahoo"]);
  expect(r.unavailable).toBeUndefined();
  expect(r.completedSessionMinutes).toBe(60);
  expect(r.relativeVolume).toBe(2);
  expect(r.baselineSessions.map((b: any) => b.date)).toEqual(PRIOR);
  expect(r.costEstimate.note).toContain("Yahoo costs no MarketData credits");
  // Only today's broker read, to decide; no MarketData baseline reads.
  expect(log).toEqual([`candles ${TODAY}`]);
});

test("ten sessions take two seven-day windows plus today's, and stay inside Yahoo's 30 days", async () => {
  const calls: [number, number][] = [];
  const now = new Date(at(TODAY, 630)).toISOString();
  await intradayVolumeView(SYM, 10, now, readers(candles(TODAY, 570, 609, "marketdata"), yahooReader(calls)));
  const day = Date.parse(`${TODAY}T00:00:00Z`);
  expect(calls[0]).toEqual([day, day + 864e5]);
  const history = calls.slice(1).sort((a, b) => a[0] - b[0]);
  expect(history).toHaveLength(2);
  for (const [from, to] of history) expect(to - from).toBeLessThanOrEqual(7 * 864e5);
  expect(history[0]![0]).toBe(Date.parse(`${PRIOR[0]}T00:00:00Z`));
  expect(history[0]![1]).toBe(history[1]![0]);
  expect(history[1]![1]).toBe(day);
});

test("fresh IBKR bars keep the broker path and never ask Yahoo", async () => {
  const calls: [number, number][] = [];
  const now = new Date(at(TODAY, 630) + 20_000).toISOString();
  const r = await intradayVolumeView(SYM, 10, now, readers(candles(TODAY, 570, 630, "ibkr"), yahooReader(calls))) as any;
  expect(calls).toEqual([]);
  expect(r.fallbackReason).toBeUndefined();
  expect(r.sources).toEqual(["ibkr"]);
  expect(r.relativeVolume).toBe(1);
});

test("IBKR bars more than five minutes old fall back too", async () => {
  const now = new Date(at(TODAY, 630)).toISOString();
  const r = await intradayVolumeView(SYM, 10, now, readers(candles(TODAY, 570, 620, "ibkr"), yahooReader([]))) as any;
  // The last bar starts at 10:19 and ends at 10:20; it is 10:30.
  expect(r.fallbackReason).toBe("IBKR minute bars 10 minutes behind");
  expect(r.sources).toEqual(["yahoo"]);
});

test("Yahoo failing too keeps the provider answer and adds the Yahoo error", async () => {
  const calls: [number, number][] = [];
  const now = new Date(at(TODAY, 630)).toISOString();
  const r = await intradayVolumeView(SYM, 10, now, readers(candles(TODAY, 570, 609, "marketdata"), yahooReader(calls, true))) as any;
  expect(calls).toHaveLength(1);
  expect(r.sources).toEqual(["marketdata"]);
  expect(r.completedSessionMinutes).toBe(39);
  expect(r.relativeVolume).toBe(1);
  expect(r.providerFailures).toEqual([{ date: TODAY, provider: "yahoo", error: expect.stringContaining("Yahoo one-minute bars for today unavailable") }]);
  expect(r.fallbackReason).toContain("the Yahoo fallback failed too");
  const thrown = await intradayVolumeView(SYM, 10, now, { ...readers([], yahooReader([], true)), intradayCandles: async () => { throw new Error("no provider"); } }) as any;
  expect(thrown.unavailable).toBe("no provider");
  expect(thrown.providerFailures[0].provider).toBe("yahoo");
});

test("outside the regular session the provider path stands", async () => {
  const calls: [number, number][] = [];
  const r = await intradayVolumeView(SYM, 10, new Date(at(TODAY, 480)).toISOString(), readers(candles(TODAY, 240, 400, "marketdata"), yahooReader(calls))) as any;
  expect(calls).toEqual([]);
  expect(r.sources).toEqual(["marketdata"]);
  expect(r.fallbackReason).toBeUndefined();
});

test("only regular-session Yahoo bars count; pre-market and after-hours bars are dropped", async () => {
  const now = new Date(at(TODAY, 630)).toISOString();
  const r = await intradayVolumeView(SYM, 10, now, readers(candles(TODAY, 570, 609, "marketdata"), yahooReader([]))) as any;
  // The 9e9-share bars at 09:00 and 16:05 would show here and in the baseline if they were kept.
  expect(r.premarket.observedVolume).toBe(0);
  expect(r.cumulativeVolume).toBe(120_000);
  expect(r.typicalCumulativeVolume).toBe(60_000);
});

const minuteChart = (timestamps: number[], volume: (number | null)[], marketTime: number) => ({ chart: { result: [{
  meta: { symbol: SYM, dataGranularity: "1m", regularMarketTime: marketTime },
  timestamp: timestamps, indicators: { quote: [{ open: timestamps.map(() => 10), high: timestamps.map(() => 11), low: timestamps.map(() => 9), close: timestamps.map(() => 10), volume }] } }] } });

test("the minute parser drops the minute in progress and Yahoo's last-trade point", () => {
  const t0 = at(TODAY, 600) / 1000;
  const parsed = parseYahooMinuteBars(minuteChart([t0, t0 + 60, t0 + 120, t0 + 145], [500, 600, null, 0], t0 + 145), SYM);
  expect(parsed.bars.map((b) => [b.at / 1000, b.volume])).toEqual([[t0, 500], [t0 + 60, 600]]);
  // A bar that had not ended by the last trade time is partial, even with a volume.
  expect(parseYahooMinuteBars(minuteChart([t0, t0 + 60], [500, 50], t0 + 90), SYM).bars).toHaveLength(1);
  expect(() => parseYahooMinuteBars({ chart: { result: [{ ...minuteChart([t0], [1], t0).chart.result[0], meta: { symbol: SYM, dataGranularity: "5m" } }] } }, SYM)).toThrow();
});

test("the minute fetcher asks for one-minute regular-session bars and refuses ranges Yahoo won't serve", async () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "desk-yahoo-1m-")), requests: URL[] = [];
  mkdirSync(dir, { recursive: true });
  let clock = Date.now();
  const from = clock - 7 * 864e5, to = clock - 60_000;
  const policy = { stateDir: dir, now: () => clock, sleep: async (ms: number) => { clock += ms; }, fetch: async (url: string | URL | Request) => {
    requests.push(new URL(String(url)));
    return Response.json(minuteChart([Math.floor(from / 60_000) * 60], [100], Math.floor(to / 1000)));
  } };
  const got = await fetchYahooMinuteBars(SYM, from, to, new AbortController().signal, policy);
  expect(got!.bars).toHaveLength(1);
  const q = requests[0]!.searchParams;
  expect([q.get("interval"), q.get("includePrePost"), q.get("period1"), q.get("period2")]).toEqual(["1m", "false", String(Math.floor(from / 1000)), String(Math.floor(to / 1000))]);
  await expect(fetchYahooMinuteBars(SYM, clock - 8 * 864e5, clock, new AbortController().signal, policy)).rejects.toThrow("at most seven days");
  await expect(fetchYahooMinuteBars(SYM, clock - 31 * 864e5, clock - 25 * 864e5, new AbortController().signal, policy)).rejects.toThrow("within the last 30");
  await expect(fetchYahooMinuteBars("not a symbol", from, to, new AbortController().signal, policy)).rejects.toThrow();
});

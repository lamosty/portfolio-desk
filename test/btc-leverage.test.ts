import "./fixtures/scoring-config";
import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { cmeLine, cmeWeeks, collectLeverage, deribitFundingDays, okxFundingDays, parseDeribitFunding, parseOkxFunding, parseOkxOpenInterest,
  perpetualLine, CME_SPEC, DERIBIT_SPEC, OKX_SWAP_SPEC } from "../src/data/btc-leverage";
import { btcFlowLines } from "../src/data/btc-flows";
import { PREMIUM_SPEC } from "../src/data/btc-premium";
import { mergeSeries, readSeries, seriesFile, DAY, HOUR } from "../src/data/btc-series";
import { runBtcFlowCollection } from "../scripts/collect-btc-flows";
import * as sec from "../src/data/sec";

const NOW = Date.parse("2026-12-03T10:00:00Z"), D0 = Date.parse("2026-12-01T00:00:00Z");
const root = () => mkdtempSync(join(tmpdir(), "btc-leverage-"));

test("OKX funding sums the settlements in (D, D+1] and states them per 8 hours, only for fully covered days", () => {
  const events = [0, 8, 16, 24, 32, 40, 48].map(h => ({ at: D0 + h * HOUR, rate: h === 24 ? 0.0003 : 0.0001 }));
  const rows = okxFundingDays(events, D0, D0 + 2 * DAY);
  expect(rows).toEqual([{ date: "2026-12-01", fundingPct8h: 0.01667, fundingEvents: 3 }, { date: "2026-12-02", fundingPct8h: 0.01, fundingEvents: 3 }]);
  // History that starts inside a day, or has not reached the next midnight, leaves that day out.
  expect(okxFundingDays(events.slice(1), D0, D0 + 2 * DAY).map(r => r.date)).toEqual(["2026-12-02"]);
  expect(okxFundingDays(events.slice(0, -1), D0, D0 + 2 * DAY).map(r => r.date)).toEqual(["2026-12-01"]);
  expect(parseOkxFunding({ code: "0", data: [{ fundingTime: String(D0), fundingRate: "-0.0002" }, { fundingTime: "x", fundingRate: "1" }] })).toEqual([{ at: D0, rate: -0.0002 }]);
});

test("Deribit funding is the mean 8-hour rate over at least twenty hourly records in the day", () => {
  const records = Array.from({ length: 24 }, (_, i) => ({ at: D0 + (i + 1) * HOUR, rate: i % 2 ? 0.0002 : 0 }));
  expect(deribitFundingDays(records, D0, D0 + DAY)).toEqual([{ date: "2026-12-01", fundingPct8h: 0.01, hours: 24 }]);
  expect(deribitFundingDays(records.slice(5), D0, D0 + DAY)).toEqual([]);
  expect(parseDeribitFunding({ result: [{ timestamp: D0, interest_8h: -0.00001 }, { timestamp: D0 }] })).toEqual([{ at: D0, rate: -0.00001 }]);
  expect(() => parseDeribitFunding({ error: { code: 1 } })).toThrow();
});

test("OKX open interest is stored on the snapshot's UTC date with its exact time, never from the future", () => {
  const at = D0 - 8 * HOUR, body = { code: "0", data: [[String(at), "900000", "90000.5", "9000000000"], [String(NOW + HOUR), "1", "1", "1"]] };
  expect(parseOkxOpenInterest(body, NOW)).toEqual([{ date: "2026-11-30", oiBtc: 90000.5, oiUsd: 9_000_000_000, oiAt: "2026-11-30T16:00:00.000Z" }]);
});

test("CME weeks need both contracts and count 5 and 0.1 bitcoin per contract", () => {
  const rows = cmeWeeks([
    { report_date_as_yyyy_mm_dd: "2026-12-01T00:00:00.000", cftc_contract_market_code: "133741", open_interest_all: "16000" },
    { report_date_as_yyyy_mm_dd: "2026-12-01T00:00:00.000", cftc_contract_market_code: "133742", open_interest_all: "20000" },
    { report_date_as_yyyy_mm_dd: "2026-11-24T00:00:00.000", cftc_contract_market_code: "133741", open_interest_all: "15000" },
    { report_date_as_yyyy_mm_dd: "2026-12-01T00:00:00.000", cftc_contract_market_code: "999999", open_interest_all: "1" },
  ]);
  expect(rows).toEqual([{ date: "2026-12-01", contracts: 16000, microContracts: 20000, oiBtc: 82_000 }]);
  expect(() => cmeWeeks({ error: true })).toThrow();
});

function venues(calls: string[], down = new Set<string>()) {
  return async (input: string) => {
    calls.push(input);
    const url = new URL(input);
    if (down.has(url.hostname)) return new Response("server error", { status: 503 });
    if (url.pathname.endsWith("/public/funding-rate-history")) {
      const after = Number(url.searchParams.get("after")), data = [];
      for (let at = Math.floor((after - 1) / (8 * HOUR)) * 8 * HOUR, i = 0; i < 100; i++, at -= 8 * HOUR) data.push({ fundingTime: String(at), fundingRate: "0.0001" });
      return Response.json({ code: "0", data });
    }
    if (url.pathname.endsWith("/open-interest-history")) {
      const begin = Number(url.searchParams.get("begin")), end = Number(url.searchParams.get("end")), data = [];
      for (let at = Math.floor(end / DAY) * DAY - 8 * HOUR; at >= begin; at -= DAY) data.push([String(at), "1000000", "100000", "9000000000"]);
      return Response.json({ code: "0", data });
    }
    if (url.hostname === "www.deribit.com") {
      const start = Number(url.searchParams.get("start_timestamp")), end = Number(url.searchParams.get("end_timestamp")), result = [];
      for (let at = start; at <= end; at += HOUR) result.push({ timestamp: at, interest_8h: 0.00005 });
      return Response.json({ result });
    }
    if (url.hostname === "api.exchange.coinbase.com") {
      const start = Date.parse(url.searchParams.get("start")!), end = Date.parse(url.searchParams.get("end")!), rows = [];
      for (let at = end; at >= start; at -= HOUR) rows.push([at / 1000, 1, 1, 1, url.pathname.includes("USDT-USD") ? 1 : 100_100, 3]);
      return Response.json(rows);
    }
    if (url.pathname.endsWith("/market/history-candles")) {
      const after = Number(url.searchParams.get("after")), data = [];
      for (let i = 1; i <= 100; i++) data.push([String(after - i * HOUR), "1", "1", "1", "100000", "5", "", "", "1"]);
      return Response.json({ code: "0", data });
    }
    if (url.hostname === "publicreporting.cftc.gov") return Response.json([
      { report_date_as_yyyy_mm_dd: "2026-11-24T00:00:00.000", cftc_contract_market_code: "133741", open_interest_all: "15000" },
      { report_date_as_yyyy_mm_dd: "2026-11-24T00:00:00.000", cftc_contract_market_code: "133742", open_interest_all: "20000" },
      { report_date_as_yyyy_mm_dd: "2026-12-01T00:00:00.000", cftc_contract_market_code: "133741", open_interest_all: "16000" },
      { report_date_as_yyyy_mm_dd: "2026-12-01T00:00:00.000", cftc_contract_market_code: "133742", open_interest_all: "20000" }]);
    return new Response("not found", { status: 404 });
  };
}

test("collection stores each venue privately and one venue failing leaves the others stored", async () => {
  const dir = root(), calls: string[] = [];
  const result = await collectLeverage({ root: dir, now: NOW, policy: { fetch: venues(calls, new Set(["www.deribit.com"])) } });
  expect(result.deribit).toEqual({ error: "Deribit funding: HTTP 503." });
  expect(result.okx).toMatchObject({ lastDate: "2026-12-02" }); expect(result.cme).toMatchObject({ stored: 2, lastDate: "2026-12-01" });
  const okx = readSeries(dir, OKX_SWAP_SPEC.key)!;
  expect(okx.rows.find(r => r.date === "2026-12-01")).toEqual({ date: "2026-12-01", fundingPct8h: 0.01, fundingEvents: 3, oiBtc: 100000, oiUsd: 9_000_000_000, oiAt: "2026-12-01T16:00:00.000Z" });
  expect(readSeries(dir, DERIBIT_SPEC.key)).toBeNull();
  expect(statSync(seriesFile(dir, CME_SPEC.key)).mode & 0o777).toBe(0o600);
  expect(new Set(calls.map(c => new URL(c).hostname))).toEqual(new Set(["www.okx.com", "www.deribit.com", "publicreporting.cftc.gov"]));
});

test("the market lines give the latest day, the ten-day average and the date, and the CME week in dollars", () => {
  const dir = root();
  expect(btcFlowLines(dir, NOW)).toEqual(["Coinbase premium: not collected yet.", "Bitcoin perpetual funding: not collected yet.", "CME bitcoin open interest: not collected yet.", "US spot bitcoin funds, from their SEC filings (quarterly): not collected yet."]);
  const days = Array.from({ length: 10 }, (_, i) => new Date(D0 - (9 - i) * DAY).toISOString().slice(0, 10));
  mergeSeries(dir, OKX_SWAP_SPEC, days.map(date => ({ date, fundingPct8h: 0.01, oiBtc: 100_000, oiUsd: 9_000_000_000 })), NOW);
  mergeSeries(dir, DERIBIT_SPEC, days.map((date, i) => ({ date, fundingPct8h: i === 9 ? -0.002 : 0 })), NOW);
  mergeSeries(dir, CME_SPEC, [{ date: "2026-11-24", oiBtc: 80_000 }, { date: "2026-12-01", oiBtc: 82_000 }], NOW);
  mergeSeries(dir, PREMIUM_SPEC, [{ date: "2026-12-01", premiumPct: 0.01, coinbaseCloseUsd: 100_000 }], NOW);
  expect(perpetualLine(dir, NOW)).toBe("Bitcoin perpetuals: OKX +0.0100% per 8 hours on 2026-12-01, ten-day average +0.0100%; "
    + "Deribit -0.0020% per 8 hours on 2026-12-01, ten-day average -0.0002%; OKX open interest 100,000 BTC ($9.00 billion) on 2026-12-01, "
    + "ten-day average 100,000 BTC. Positive funding means longs pay shorts.");
  expect(cmeLine(dir, NOW, () => 100_000)).toBe("CME bitcoin futures open interest, weekly report for 2026-12-01: 82,000 BTC ($8.20 billion), up 2.5% on the week.");
  expect(btcFlowLines(dir, NOW)[2]).toContain("($8.20 billion)");
  expect(perpetualLine(dir, NOW + 6 * DAY)).toContain("on 2026-12-01, stale");
});

test("the collect script writes a private status file, one closing sentence and exit 1 when a source failed", async () => {
  const dir = root();
  const secMock = spyOn(sec, "secFetch").mockImplementation(async (url: string) => Response.json({ cik: url.includes("1980994") ? 1980994 : 1852317, filings: { recent: { form: [], accessionNumber: [], filingDate: [], reportDate: [], primaryDocument: [] }, files: [] } }));
  let run;
  try { run = await runBtcFlowCollection([], { dataDir: dir, now: () => NOW, policy: { fetch: venues([], new Set(["publicreporting.cftc.gov"])) } }); }
  finally { secMock.mockRestore(); }
  expect(run.exitCode).toBe(1);
  expect(run.lines).toContain("fundFilings: 0 quarterly records read, 0 added, 0 changed, newest none.");
  expect(run.lines.at(-1)).toMatch(/^Bitcoin flow series: 4 of 5 sources read, failed: cme; \d+ records added, 0 changed\.$/);
  expect(statSync(join(dir, "logs", "collect-btc-flows-status.json")).mode & 0o777).toBe(0o600);
  await expect(runBtcFlowCollection(["--from", "2026-01-01"], { dataDir: dir })).rejects.toThrow("--from belongs to --backfill.");
  await expect(runBtcFlowCollection(["--backfill", "--from", "2026-02-30"], { dataDir: dir })).rejects.toThrow("--from needs a date");
});

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initialStressState, writeStressState, type StressSnapshot } from "../src/stress-watch";

// An invented account: four dollar stock holdings, a euro base, and saved readings at three closes
// (Wednesday 18, Thursday 19 and after Friday 20 November). No euro rate exists, so today's figure is missing.
const HOUR = 3_600_000;
const SATURDAY = "2026-11-21T15:00:00.000Z", FRIDAY_AFTER_CLOSE = "2026-11-20T22:00:00.000Z";
const closes: Record<string, [string, number][]> = {
  AAA: [["2026-11-18", 90], ["2026-11-19", 100], ["2026-11-20", 110]],
  BBB: [["2026-11-18", 50], ["2026-11-19", 50], ["2026-11-20", 48]],
  CCC: [["2026-11-18", 20], ["2026-11-19", 20.2], ["2026-11-20", 20.4]],
  DDD: [["2026-11-20", 30]],
};
type Setup = { readings?: boolean; observations?: Record<string, { price: number; previousClose: number; at: number }>; stress?: (dir: string, now: number) => void };

function bars(dir: string, symbol: string, dates: [string, number][]) {
  writeFileSync(join(dir, `market-history/${symbol.toLowerCase()}.json`), JSON.stringify({ series: { TRADES: dates.map(([date, close]) => ({ date, open: close, high: close, low: close, close, complete: true,
    provenance: { source: "synthetic", adjustment: "unadjusted price; dividends unadjusted", session: "regular", currency: "USD", fetchedAt: `${date}T22:00:00Z` } })) } }));
}
function reading(dir: string, fetchedAt: string) {
  const position = (symbol: string, quantity: number) => ({ symbol, secType: "STK", currency: "USD", quantity, marketPrice: 1, marketValue: quantity, avgCost: 1, unrealizedPnl: 0 });
  writeFileSync(join(dir, "account-readings", `${fetchedAt.replaceAll(":", "-")}.json`), JSON.stringify({
    account: "SYNTHETIC", fetchedAt, accounts: 1, baseCurrency: "EUR", netLiquidation: 1000, totalCash: 900, fx: { EUR: 1, USD: 0.9 },
    positions: [position("AAA", 10), position("BBB", 20)], fills: [] }));
}
// The fields with schema defaults (holders, crowd panic and the like) are left to the reader.
const snapshot = (readingAt: number, price: number) => ({ at: readingAt, readingAt, price, change15m: null, change1h: null, changeSinceStart: null, startedAt: null,
  switchPrice: null, switchPriceAt: null, openInterest30m: null, fundingHourlyPct: null, volumeMultiple: null, episodeLow: null, episodeHigh: null, armedUntil: null,
  armed: false, oldCoins: { lastHeight: null, lastSuccessAt: null }, exchangeFlow: { available: false, lastDate: null, day: null }, alsoSeen: [], text: "" }) as unknown as StressSnapshot;
const perpetual = (readingAgo: number, marks: [number, number][]) => (dir: string, now: number) => {
  const state = initialStressState(now);
  state.subjects.BTC!.snapshot = snapshot(now - readingAgo, 92000);
  state.marks.BTC = marks.map(([hoursAgo, price]) => ({ at: now - hoursAgo * HOUR, price }));
  writeStressState(dir, state);
};

async function opening(now: string, setup: Setup = {}, mode = "") {
  const dir = mkdtempSync(join(tmpdir(), "desk-account-opening-"));
  try {
    for (const sub of ["market-history", "cache/bars", "flex", "account-readings"]) mkdirSync(join(dir, sub), { recursive: true });
    writeFileSync(join(dir, "desk.config.json"), JSON.stringify({ timeZone: "Europe/Berlin", ownTermsSources: ["yahoo"], benchmark: "SPY", bookDir: join(dir, "book"), marketdata: { dailyBudget: 0 } }));
    for (const [symbol, rows] of Object.entries(closes)) bars(dir, symbol, rows);
    if (setup.readings !== false) for (const at of ["2026-11-18T21:00:00.000Z", "2026-11-19T21:00:00.000Z", "2026-11-20T21:30:00.000Z"]) reading(dir, at);
    if (setup.observations) writeFileSync(join(dir, "level-watch-state.json"), JSON.stringify({ version: 1, observations: Object.fromEntries(Object.entries(setup.observations)
      .map(([symbol, o]) => [symbol, { ...o, source: "yahoo", previousCloseDate: "2026-11-20" }])) }));
    setup.stress?.(dir, Date.parse(now));
    const child = Bun.spawn([process.execPath, "test/fixtures/account-opening-probe.ts", dir, now, mode], { cwd: join(import.meta.dir, ".."),
      env: { TMPDIR: process.env.TMPDIR!, PATH: process.env.PATH!, HOME: dir, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR ?? dir, DESK_HTTP_PACE_MS: "0" }, stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    if (code !== 0) throw new Error(stderr);
    return JSON.parse(stdout.trim().split("\n").at(-1)!) as { openWith: string; sources: any; kept: string[] };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const TODAY_UNAVAILABLE = "your account today unavailable (The euro–dollar rate is unavailable)";
const NO_BITCOIN = "bitcoin current move unavailable (no saved price)";

test("a weekend bitcoin observation gives the move, while a futures quote stamped at the same time is still dropped", async () => {
  const at = Date.parse(SATURDAY) - 60_000;
  const r = await opening(SATURDAY, { readings: false, observations: { "BTC-USD": { price: 102, previousClose: 100, at }, "ES=F": { price: 5000, previousClose: 4900, at } } });
  expect(r.kept).toEqual(["BTC-USD"]);
  expect(r.openWith).toContain("bitcoin +2.0%");
  expect(r.sources.bitcoin).toEqual({ source: "Yahoo", asOf: new Date(at).toISOString() });
}, 30_000);

test("without a current observation, a fresh saved perpetual price is set against the oldest mark 3.5 to 4.5 hours old", async () => {
  const now = Date.parse(SATURDAY);
  const r = await opening(SATURDAY, { readings: false, stress: perpetual(60_000, [[5, 50000], [4.4, 80000], [4, 90000], [3.4, 95000]]) });
  expect(r.openWith).toContain("bitcoin perpetual +15.0% over the last 4 hours");
  expect(r.sources.bitcoin).toEqual({ source: "Hyperliquid perpetual mark saved by the stress watch", asOf: new Date(now - 60_000).toISOString(), price: 92000,
    markAsOf: new Date(now - 4.4 * HOUR).toISOString(), markPrice: 80000 });
}, 30_000);

test("a fresh saved perpetual price without a mark in the band gives the price only", async () => {
  const r = await opening(SATURDAY, { readings: false, stress: perpetual(60_000, [[5, 50000], [3.4, 95000]]) });
  expect(r.openWith).toContain("bitcoin perpetual $92,000, no move available");
  expect(r.sources.bitcoin).toEqual({ source: "Hyperliquid perpetual mark saved by the stress watch", asOf: new Date(Date.parse(SATURDAY) - 60_000).toISOString(), price: 92000 });
}, 30_000);

test("a ten-minute-old perpetual reading, no saved state and a state that does not parse each keep today's bitcoin wording", async () => {
  for (const stress of [perpetual(10 * 60_000, [[4, 80000]]), undefined, (dir: string) => writeFileSync(join(dir, "stress-watch.json"), "{")]) {
    const r = await opening(SATURDAY, { readings: false, stress });
    expect(r.openWith).toContain(NO_BITCOIN);
    expect(r.sources.bitcoin).toBe("Fresh BTC-USD site observation unavailable");
  }
}, 60_000);

test("after the close, the line carries the finished session's figure and its two largest closes", async () => {
  const r = await opening(FRIDAY_AFTER_CLOSE);
  expect(r.openWith).toContain("your account +5.4% from holdings and trades in the 20 Nov session in euros (cash and deposits not counted), led at the close by AAA +10.0% and BBB −4.0%; Flex coverage for the close-to-close window is incomplete (read as of");
  expect(r.openWith).not.toContain("left out");
  expect(r.sources.account).toEqual({ asOf: FRIDAY_AFTER_CLOSE, session: "2026-11-20", basis: "Positions-and-fills attribution from regular closes, dated exchange rates and known commissions; cash returns and flows are not included.", priorClose: "2026-11-19",
    heldPositionsPct: 5.4, tradesPct: 0, reason: "The euro–dollar rate is unavailable." });
  expect(r.sources.holdings).toEqual([{ symbol: "AAA", session: "2026-11-20", priorClose: "2026-11-19" }, { symbol: "BBB", session: "2026-11-20", priorClose: "2026-11-19" }]);
}, 30_000);

test("on a Saturday the line carries Friday's session, and before the open the previous session", async () => {
  expect((await opening(SATURDAY)).openWith).toContain("your account +5.4% from holdings and trades in the 20 Nov session in euros (cash and deposits not counted), led at the close by AAA +10.0% and BBB −4.0%");
  expect((await opening("2026-11-20T12:00:00.000Z")).openWith).toContain("your account +9.0% from holdings and trades in the 19 Nov session in euros (cash and deposits not counted), led at the close by AAA +11.1% and CCC +1.0%");
}, 60_000);

test("inside the regular session, and when the fallback throws, the account wording is today's", async () => {
  // After the close the holdings' moves come from today's saved closes; DDD has no earlier close.
  for (const [now, mode, moves] of [["2026-11-20T16:00:00.000Z", "", "; current holding moves left out: AAA, BBB, CCC, DDD"],
    [FRIDAY_AFTER_CLOSE, "throws", ", led by AAA +10.0% and BBB −4.0%; current holding moves left out: DDD"]]) {
    const r = await opening(now!, {}, mode);
    expect(r.openWith).toContain(`${TODAY_UNAVAILABLE}${moves}`);
    expect(r.openWith).not.toContain("led at the close");
    expect(r.sources.account).toMatchObject({ basis: "Same euro-denominated todayReturn and holdingToday calculations as the first page" });
  }
}, 60_000);

test("a finished session without a figure keeps today's unavailable wording and still lists its two largest closes", async () => {
  const r = await opening(FRIDAY_AFTER_CLOSE, { readings: false });
  expect(r.openWith).toContain(`${TODAY_UNAVAILABLE}, led at the close by AAA +10.0% and BBB −4.0% (read as of`);
  expect(r.sources.account).toMatchObject({ basis: "Same euro-denominated todayReturn and holdingToday calculations as the first page" });
  expect(r.sources.holdings).toEqual([{ symbol: "AAA", session: "2026-11-20", priorClose: "2026-11-19" }, { symbol: "BBB", session: "2026-11-20", priorClose: "2026-11-19" }]);
}, 30_000);

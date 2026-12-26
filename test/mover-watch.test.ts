import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MOVER_HEADER, notifyMoverLead } from "../src/level-notify";
import {
  acquireMoverLock,
  BITCOIN_MOVE_PCT,
  capMoverLines,
  checkGrokUsageStop,
  EXTRA_HOLDING_MOVE_PCT,
  extraHoldingMovers,
  formatExtraMoversMessage,
  formatMoverMessage,
  GROK_LOOKBACK_HOURS,
  HOLDING_BIG_MOVE_PCT,
  HOLDING_PORTFOLIO_PCT,
  holdingLevelFires,
  holdingMoveLevel,
  ibkrToMoverQuote,
  INDEX_MOVE_PCT,
  MAX_EXTRA_GROK_MOVERS,
  mergePendingTriggers,
  MOVER_BODY_LIMIT,
  MOVER_MESSAGE_CAP,
  moverGrokPrompt,
  moverMarketLine,
  moverMarketMoves,
  moverNoticeLink,
  moverSessionGate,
  moverSymbolsFromBook,
  moverVolumeRatio,
  parseMoverGrokOutput,
  parseYahooBitcoinChart,
  readMoverState,
  runMoverWatch,
  SMH_MOVE_PCT,
  sparkToMoverQuote,
  type DeliveryResult,
  type MoverQuote,
  type MoverRunLog,
  type MoverSymbol,
  type MoverWatchOptions,
  type PendingTrigger,
} from "../src/mover-watch";
import { parseMoverArgs } from "../scripts/mover-watch";
import type { SavedAccountBook } from "../src/data/account-book";
import type { GrokRun } from "../src/data/grok-x";
import type { YahooBar, YahooBars } from "../src/data/yahoo-bars";
import { useFictionalCoplora } from "./fixtures/coplora-settings";

useFictionalCoplora();

const TZ = "Europe/Berlin";
// Tuesday 2026-12-15 11:00 NY = 16:00 UTC = 17:00 CET (regular US session, past 30-min warmup).
const T0 = Date.parse("2026-12-15T16:00:00Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const FIVE = 5 * MIN;

const dirs: string[] = [];
const savedEnv = { HOME: process.env.HOME, DESK_DATA_DIR: process.env.DESK_DATA_DIR };

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "desk-mover-watch-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  if (savedEnv.HOME === undefined) delete process.env.HOME; else process.env.HOME = savedEnv.HOME;
  if (savedEnv.DESK_DATA_DIR === undefined) delete process.env.DESK_DATA_DIR; else process.env.DESK_DATA_DIR = savedEnv.DESK_DATA_DIR;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const mode = (path: string) => statSync(path).mode & 0o777;

function makeBar(isoStart: string, volume: number, price = 100): YahooBar {
  const at = Date.parse(isoStart);
  return { at, end: at + FIVE, open: price, high: price, low: price, close: price, volume };
}

/** Builds 5-minute bars on a New York trading day (EST = UTC-5 in winter). */
function makeSessionBars(nyDate: string, startNyMinute: number, endNyMinuteExclusive: number, volPerBar: number, utcOffsetHours = 5): YahooBar[] {
  const bars: YahooBar[] = [];
  const midnightUtc = Date.parse(`${nyDate}T00:00:00Z`);
  for (let m = startNyMinute; m < endNyMinuteExclusive; m += 5) {
    const at = midnightUtc + (m + utcOffsetHours * 60) * MIN;
    bars.push({ at, end: at + FIVE, open: 100, high: 101, low: 99, close: 100, volume: volPerBar });
  }
  return bars;
}

function grokOk(causes: { symbol: string; line: string; links: string[] }[], extra: { tokens?: number; costUsd?: number; seconds?: number } = {}): GrokRun {
  return {
    exit: 0,
    timedOut: false,
    seconds: extra.seconds ?? 12.4,
    stderr: "",
    stdout: JSON.stringify({
      text: JSON.stringify({ causes }),
      usage: { total_tokens: extra.tokens ?? 32000 },
      total_cost_usd: extra.costUsd ?? 0.042,
    }),
  };
}

// Each fictional holding is 6% of the portfolio, so a 2.5% move is worth 0.15% of it: one alert level.
function baseSymbols(): MoverSymbol[] {
  return [
    { symbol: "FICA", name: "Fica", kind: "holding", weight: 0.06 },
    { symbol: "FICB", name: "Ficb", kind: "holding", weight: 0.06 },
    { symbol: "FICC", name: "Ficc", kind: "holding", weight: 0.06 },
    { symbol: "SPY", kind: "index" },
    { symbol: "QQQ", kind: "index" },
    { symbol: "SMH", kind: "smh" },
    { symbol: "BTC-USD", name: "Bitcoin", kind: "bitcoin" },
  ];
}

function flatQuotes(now: number, overrides: Record<string, Partial<MoverQuote>> = {}): Record<string, MoverQuote> {
  const base: Record<string, MoverQuote> = {
    FICA: { symbol: "FICA", price: 100, previousClose: 100, at: now, source: "ibkr" },
    FICB: { symbol: "FICB", price: 100, previousClose: 100, at: now, source: "ibkr" },
    FICC: { symbol: "FICC", price: 100, previousClose: 100, at: now, source: "ibkr" },
    SPY: { symbol: "SPY", price: 500, previousClose: 500, at: now, source: "ibkr" },
    QQQ: { symbol: "QQQ", price: 400, previousClose: 400, at: now, source: "ibkr" },
    SMH: { symbol: "SMH", price: 200, previousClose: 200, at: now, source: "ibkr" },
    "BTC-USD": { symbol: "BTC-USD", price: 50000, previousClose: 50000, at: now, source: "yahoo" },
  };
  for (const [sym, patch] of Object.entries(overrides)) {
    base[sym] = { ...(base[sym] ?? { symbol: sym, price: 100, previousClose: 100, at: now, source: "ibkr" }), ...patch };
  }
  return base;
}

function makeHarness(root: string, overrides: Partial<MoverWatchOptions> = {}) {
  const sent: string[] = [];
  const reports: boolean[] = [];
  let grokCalls = 0;
  let clock = T0;
  const usageFile = join(root, "no-usage.json");
  const opts = (patch: Partial<MoverWatchOptions> = {}): MoverWatchOptions => ({
    root,
    now: () => clock,
    signal: new AbortController().signal,
    timeZone: TZ,
    usageFile,
    symbols: baseSymbols,
    fetchQuotes: async () => flatQuotes(clock),
    fetchTodayBars: async () => undefined,
    fetchMonthBars: async () => undefined,
    grokAvailability: () => ({
      ok: true,
      bin: "/fictional/grok",
      settings: { model: "grok-4.7", reasoningEffort: "low", timeoutMs: 240_000, runMs: 900_000, handles: [], batchSize: 7 },
    }),
    runGrokCli: async () => {
      grokCalls++;
      return grokOk([]);
    },
    sendLead: async (text, _signal, report): Promise<DeliveryResult> => {
      sent.push(text);
      reports.push(report);
      return "accepted";
    },
    ...overrides,
    ...patch,
  });
  return {
    opts,
    sent,
    reports,
    get grokCalls() { return grokCalls; },
    setClock(ms: number) { clock = ms; },
    advance(ms: number) { clock += ms; },
  };
}

describe("session gate", () => {
  test("closes on weekends, NYSE holidays, before 09:30 NY, and after regular or half-day close", () => {
    // Saturday 2026-12-12 12:00 NY
    const sat = moverSessionGate(Date.parse("2026-12-12T17:00:00Z"));
    expect(sat.open).toBe(false);
    if (!sat.open) expect(sat.reason).toBe("weekend");

    // Sunday 2026-12-13 12:00 NY
    const sun = moverSessionGate(Date.parse("2026-12-13T17:00:00Z"));
    expect(sun.open).toBe(false);

    // Christmas 2026-12-25 11:00 NY (Friday holiday)
    const holiday = moverSessionGate(Date.parse("2026-12-25T16:00:00Z"));
    expect(holiday.open).toBe(false);
    if (!holiday.open) expect(holiday.reason).toBe("holiday");

    // Regular day 2026-12-15: 09:29 NY closed, 09:30 NY open, 15:59 NY open, 16:00 NY closed
    expect(moverSessionGate(Date.parse("2026-12-15T14:29:00Z")).open).toBe(false);
    expect(moverSessionGate(Date.parse("2026-12-15T14:30:00Z")).open).toBe(true);
    expect(moverSessionGate(Date.parse("2026-12-15T20:59:00Z")).open).toBe(true);
    expect(moverSessionGate(Date.parse("2026-12-15T21:00:00Z")).open).toBe(false);

    // Half day 2026-12-24 (Christmas Eve, close 13:00 NY = 18:00 UTC)
    const halfBefore = moverSessionGate(Date.parse("2026-12-24T17:55:00Z"));
    expect(halfBefore.open).toBe(true);
    const halfAtClose = moverSessionGate(Date.parse("2026-12-24T18:00:00Z"));
    expect(halfAtClose.open).toBe(false);
    if (!halfAtClose.open) expect(halfAtClose.reason).toBe("after half-day close");
    const halfAfter = moverSessionGate(Date.parse("2026-12-24T18:05:00Z"));
    expect(halfAfter.open).toBe(false);
  });

  test("closed session performs no fetches and creates no files", async () => {
    const root = tempDir();
    let fetched = 0;
    const res = await runMoverWatch({
      root,
      now: () => Date.parse("2026-12-25T16:00:00Z"),
      signal: new AbortController().signal,
      fetchQuotes: async () => { fetched++; return {}; },
    });
    expect(res.status).toBe("closed");
    expect(res.exitCode).toBe(0);
    expect(res.line).toContain("session closed");
    expect(fetched).toBe(0);
    expect(existsSync(join(root, "mover-watch"))).toBe(false);
  });
});

describe("price thresholds, reference updates and session reset", () => {
  test("exports named threshold constants and fires at or above each threshold, never just under", async () => {
    expect(HOLDING_PORTFOLIO_PCT).toBe(0.15);
    expect(HOLDING_BIG_MOVE_PCT).toBe(5);
    expect(INDEX_MOVE_PCT).toBe(0.8);
    expect(SMH_MOVE_PCT).toBe(1.5);
    expect(BITCOIN_MOVE_PCT).toBe(3.0);

    const cases: { sym: string; ref: number; under: number; over: number }[] = [
      { sym: "FICA", ref: 100, under: 97.51, over: 97.50 },
      { sym: "SPY", ref: 500, under: 503.99, over: 504.00 },
      { sym: "QQQ", ref: 400, under: 396.81, over: 396.80 },
      { sym: "SMH", ref: 200, under: 202.99, over: 203.00 },
      { sym: "BTC-USD", ref: 50000, under: 48505, over: 48500 },
    ];

    for (const c of cases) {
      const rootUnder = tempDir();
      const hUnder = makeHarness(rootUnder, {
        fetchQuotes: async () => flatQuotes(T0, { [c.sym]: { price: c.under, previousClose: c.ref } }),
      });
      const rUnder = await runMoverWatch(hUnder.opts());
      expect(rUnder.triggers).toEqual([]);
      expect(hUnder.sent).toHaveLength(0);

      const rootOver = tempDir();
      const hOver = makeHarness(rootOver, {
        fetchQuotes: async () => flatQuotes(T0, { [c.sym]: { price: c.over, previousClose: c.ref } }),
      });
      const rOver = await runMoverWatch(hOver.opts());
      expect(rOver.triggers?.map(t => t.symbol)).toEqual([c.sym]);
      expect(hOver.sent).toHaveLength(1);
    }
  });

  test("holding level is the larger of portfolio-share and big-move multiples, and fires only on a new level or a turn", async () => {
    // A 2.8% fall on 1.8% of the portfolio is worth 0.05%: below both rules.
    expect(holdingMoveLevel(-2.8, 0.018)).toBe(0);
    expect(holdingMoveLevel(3, 0.06)).toBe(1);
    expect(holdingMoveLevel(-7.5, 0.06)).toBe(-3);
    expect(holdingMoveLevel(-5, 0.001)).toBe(-1);
    expect(holdingMoveLevel(-10.2, 0.001)).toBe(-2);
    expect(holdingMoveLevel(6, undefined)).toBe(1);
    expect(holdingMoveLevel(4.9, undefined)).toBe(0);
    expect(holdingMoveLevel(Number.NaN, 0.06)).toBe(0);

    expect(holdingLevelFires(1, 0)).toBe(true);
    expect(holdingLevelFires(1, 1)).toBe(false);
    expect(holdingLevelFires(2, 1)).toBe(true);
    expect(holdingLevelFires(-1, 2)).toBe(true);
    expect(holdingLevelFires(-1, -1)).toBe(false);
    expect(holdingLevelFires(0, 1)).toBe(false);

    // A small holding (0.5% of the portfolio) needs the 5% move.
    const small = (): MoverSymbol[] => [{ symbol: "FICS", name: "Fics", kind: "holding", weight: 0.005 }, { symbol: "SPY", kind: "index" }];
    const rootQuiet = tempDir();
    const quiet = makeHarness(rootQuiet, { symbols: small, fetchQuotes: async () => flatQuotes(T0, { FICS: { price: 95.1, previousClose: 100 } }) });
    expect((await runMoverWatch(quiet.opts())).triggers).toEqual([]);
    const rootBig = tempDir();
    const big = makeHarness(rootBig, { symbols: small, fetchQuotes: async () => flatQuotes(T0, { FICS: { price: 95, previousClose: 100 } }) });
    expect((await runMoverWatch(big.opts())).triggers?.map(t => t.symbol)).toEqual(["FICS"]);
    expect(big.sent[0]).toContain("Fics (FICS) down 5.0% since previous close, at 17:00 CET; worth about 0.03% of the portfolio.");
  });

  test("holdings re-alert from the previous close by level, index references move after delivery, and both reset on a new session", async () => {
    const root = tempDir();
    const h = makeHarness(root);

    // Run 1 at T0: FICA drops 3% (level 1) and SPY rises 1% -> sends; SPY's reference becomes 505.
    let res = await runMoverWatch(h.opts({
      fetchQuotes: async () => flatQuotes(T0, { FICA: { price: 97, previousClose: 100 }, SPY: { price: 505, previousClose: 500 } }),
    }));
    expect(res.exitCode).toBe(0);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toContain("Fica (FICA) down 3.0% since previous close, at 17:00 CET; worth about 0.18% of the portfolio.");
    let state = readMoverState(root, "2026-12-15");
    expect(state.holdingLevels.FICA).toBe(-1);
    expect(state.references.FICA).toBeUndefined();
    expect(state.references.SPY).toEqual({ price: 505, at: T0, previousClose: 500 });
    expect(state.lastSentAt).toBe(T0);

    // Run 2 at T0 + 20m: FICA at -4.5% on the day is still level 1 -> no trigger.
    h.advance(20 * MIN);
    res = await runMoverWatch(h.opts({
      fetchQuotes: async () => flatQuotes(T0 + 20 * MIN, { FICA: { price: 95.5, previousClose: 100 }, SPY: { price: 505, previousClose: 500 } }),
    }));
    expect(res.triggers).toEqual([]);
    expect(h.sent).toHaveLength(1);

    // Run 3 at T0 + 25m: FICA at -5.5% on the day reaches level 2 -> triggers, measured from the previous close.
    h.advance(5 * MIN);
    const t3 = T0 + 25 * MIN;
    res = await runMoverWatch(h.opts({
      fetchQuotes: async () => flatQuotes(t3, { FICA: { price: 94.5, previousClose: 100 }, SPY: { price: 505, previousClose: 500 } }),
    }));
    expect(res.triggers?.map(t => t.symbol)).toEqual(["FICA"]);
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]).toContain("Fica (FICA) down 5.5% since previous close, at 17:25 CET; worth about 0.33% of the portfolio.");
    state = readMoverState(root, "2026-12-15");
    expect(state.holdingLevels.FICA).toBe(-2);
    expect(state.lastSentAt).toBe(t3);

    // Run 4 at T0 + 40m: FICA turns to +3% on the day -> a turn at level 1 alerts again.
    h.setClock(T0 + 40 * MIN);
    res = await runMoverWatch(h.opts({
      fetchQuotes: async () => flatQuotes(T0 + 40 * MIN, { FICA: { price: 103, previousClose: 100 }, SPY: { price: 505, previousClose: 500 } }),
    }));
    expect(res.triggers?.map(t => t.symbol)).toEqual(["FICA"]);
    expect(h.sent[2]).toContain("Fica (FICA) up 3.0% since previous close");
    expect(readMoverState(root, "2026-12-15").holdingLevels.FICA).toBe(1);

    // Run 5 at T0 + 60m: SPY rises past the reference its first alert set, the same way -> a repeat.
    h.setClock(T0 + 60 * MIN);
    res = await runMoverWatch(h.opts({
      fetchQuotes: async () => flatQuotes(T0 + 60 * MIN, { FICA: { price: 103, previousClose: 100 }, SPY: { price: 511, previousClose: 500 } }),
    }));
    expect(res.triggers?.map(t => t.symbol)).toEqual(["SPY"]);
    // A first alert and a turn go at once; a deeper level and a move past the last alert's reference go as batched reports.
    expect(h.reports).toEqual([false, true, false, true]);
    const lastSent = T0 + 60 * MIN;

    // Next session (Wednesday 2026-12-16 11:00 NY): references and holding levels reset, lastSentAt kept.
    const nextDay = Date.parse("2026-12-16T16:00:00Z");
    const reset = readMoverState(root, "2026-12-16");
    expect(reset.sessionDate).toBe("2026-12-16");
    expect(reset.references).toEqual({});
    expect(reset.holdingLevels).toEqual({});
    expect(reset.extraSearched).toEqual([]);
    expect(reset.pending).toEqual([]);
    expect(reset.lastSentAt).toBe(lastSent);

    h.setClock(nextDay);
    res = await runMoverWatch(h.opts({
      fetchQuotes: async () => flatQuotes(nextDay, { FICA: { price: 94.5, previousClose: 95 } }),
    }));
    expect(res.triggers).toEqual([]);
    const nextState = readMoverState(root, "2026-12-16");
    expect(nextState.references.SPY).toEqual({ price: 500, at: null, previousClose: 500 });
    expect(nextState.lastSentAt).toBe(lastSent);
  });

  test("a state file from before holding levels loads with its references and lastSentAt", () => {
    const root = tempDir();
    mkdirSync(join(root, "mover-watch"), { recursive: true });
    writeFileSync(join(root, "mover-watch", "state.json"), JSON.stringify({
      version: 1, sessionDate: "2026-12-15", references: { SPY: { price: 505, at: T0, previousClose: 500 } },
      lastVolumeStep: { FICA: 2 }, pending: [], lastSentAt: T0,
    }));
    const loaded = readMoverState(root, "2026-12-15");
    expect(loaded.references.SPY).toEqual({ price: 505, at: T0, previousClose: 500 });
    expect(loaded.holdingLevels).toEqual({});
    expect(loaded.extraSearched).toEqual([]);
    expect(loaded.lastSentAt).toBe(T0);
  });

  test("stale Yahoo quote (>10 min) is reported and never triggers", async () => {
    const root = tempDir();
    const h = makeHarness(root, {
      fetchQuotes: async () => flatQuotes(T0, {
        FICA: { price: 90, previousClose: 100, at: T0 - 11 * MIN, source: "yahoo", stale: true },
      }),
    });
    const res = await runMoverWatch(h.opts());
    expect(res.stale).toEqual(["FICA"]);
    expect(res.triggers).toEqual([]);
    expect(res.line).toContain("stale Yahoo: FICA");
    expect(h.sent).toHaveLength(0);
  });
});

describe("volume ratio and step rule", () => {
  test("computes same-time cumulative ratio, excludes partial last bar, handles <10 sessions and half days", () => {
    // Today: Tuesday 2026-12-15 at 11:03 NY (16:03 UTC).
    // Last completed 5m bar is 10:55..11:00 (minute 655); 11:00..11:05 (end 16:05Z > now) is partial and must be excluded.
    const now = Date.parse("2026-12-15T16:03:00Z");
    const todayBars = [
      ...makeSessionBars("2026-12-15", 540, 570, 99999), // premarket ignored
      ...makeSessionBars("2026-12-15", 570, 660, 200),   // 18 completed bars (09:30..10:55) = 3600
      makeBar("2026-12-15T16:00:00Z", 50000),            // partial bar 11:00..11:05 excluded
    ];
    // 10 prior full sessions, 100 per bar -> cumulative through 10:55 = 1800 -> ratio = 2.0
    const priorDates = [
      "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-07",
      "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11", "2026-12-14",
    ];
    const monthBars = priorDates.flatMap(d => makeSessionBars(d, 570, 960, 100));
    const full = moverVolumeRatio(todayBars, monthBars, now);
    expect(full).not.toBeNull();
    expect(full!.sessions).toBe(10);
    expect(full!.cutoffMinute).toBe(655);
    expect(full!.todayVolume).toBe(3600);
    expect(full!.averageVolume).toBe(1800);
    expect(full!.ratio).toBeCloseTo(2.0, 6);

    // Fewer than 10 sessions present (4 sessions) averages over the 4 available sessions.
    const fourMonth = priorDates.slice(-4).flatMap(d => makeSessionBars(d, 570, 960, 150));
    const partialHistory = moverVolumeRatio(todayBars, fourMonth, now);
    expect(partialHistory!.sessions).toBe(4);
    expect(partialHistory!.averageVolume).toBe(2700);
    expect(partialHistory!.ratio).toBeCloseTo(3600 / 2700, 6);

    // Zero prior sessions returns null.
    expect(moverVolumeRatio(todayBars, [], now)).toBeNull();

    // Half-day handling: 2026-11-27 closed at 13:00 NY (minute 780).
    // On 2026-12-02 at 14:03 NY (cutoff 835 >= 780), the half day 2026-11-27 is excluded from baseline.
    const afternoonNow = Date.parse("2026-12-02T19:03:00Z"); // 14:03 NY
    const afternoonToday = makeSessionBars("2026-12-02", 570, 840, 200); // 54 bars = 10800
    const mixedHistory = [
      ...makeSessionBars("2026-11-27", 570, 780, 9999), // half day (would skew baseline if included)
      ...makeSessionBars("2026-11-30", 570, 960, 100),  // full day: 54 bars = 5400
      ...makeSessionBars("2026-12-01", 570, 960, 100),  // full day: 54 bars = 5400
    ];
    const afterHalf = moverVolumeRatio(afternoonToday, mixedHistory, afternoonNow);
    expect(afterHalf!.sessions).toBe(2);
    expect(afterHalf!.averageVolume).toBe(5400);
    expect(afterHalf!.ratio).toBeCloseTo(2.0, 6);

    // Before 13:00 NY (11:03 NY, cutoff 655 < 780), the prior half day IS included.
    const morningNow = Date.parse("2026-12-02T16:03:00Z");
    const morningToday = makeSessionBars("2026-12-02", 570, 660, 200);
    const beforeHalf = moverVolumeRatio(morningToday, [
      ...makeSessionBars("2026-11-27", 570, 780, 100),
      ...makeSessionBars("2026-11-30", 570, 960, 100),
    ], morningNow);
    expect(beforeHalf!.sessions).toBe(2);
    expect(beforeHalf!.ratio).toBeCloseTo(2.0, 6);

    // Today itself is a half day (2026-12-24): works at 11:03 NY, returns null at 13:05 NY.
    const halfTodayMorning = Date.parse("2026-12-24T16:03:00Z");
    const halfDayTodayBars = makeSessionBars("2026-12-24", 570, 660, 300);
    const halfDayRatio = moverVolumeRatio(halfDayTodayBars, monthBars, halfTodayMorning);
    expect(halfDayRatio!.ratio).toBeCloseTo(3.0, 6);
    expect(moverVolumeRatio(halfDayTodayBars, monthBars, Date.parse("2026-12-24T18:05:00Z"))).toBeNull();
  });

  test("volume never fires an alert; a triggered holding's line carries its ratio after the first 30 minutes", async () => {
    const prior = ["2026-12-08", "2026-12-09", "2026-12-10"].flatMap(d => makeSessionBars(d, 570, 960, 100));
    const monthPayload = (symbol: string): YahooBars => ({ symbol, previousClose: 100, bars: prior });
    const todayReads: string[] = [];
    const volumeFetchers = {
      fetchMonthBars: async (sym: string) => monthPayload(sym),
      fetchTodayBars: async (sym: string) => {
        todayReads.push(sym);
        return { symbol: sym, previousClose: 100, bars: makeSessionBars("2026-12-15", 570, 720, sym === "FICA" ? 250 : 100) };
      },
    };

    // At 10:05 NY, 2.5 times the usual volume on a flat price sends nothing and reads no volume.
    const rootFlat = tempDir();
    const flat = makeHarness(rootFlat, volumeFetchers);
    flat.setClock(Date.parse("2026-12-15T15:05:00Z"));
    let res = await runMoverWatch(flat.opts());
    expect(res.triggers).toEqual([]);
    expect(flat.sent).toHaveLength(0);
    expect(todayReads).toEqual([]);

    // A 3% fall at 10:05 NY triggers on price; only that holding's volume is read and shown.
    const rootMove = tempDir();
    const move = makeHarness(rootMove, {
      ...volumeFetchers,
      fetchQuotes: async () => flatQuotes(Date.parse("2026-12-15T15:05:00Z"), { FICA: { price: 97, previousClose: 100 } }),
    });
    move.setClock(Date.parse("2026-12-15T15:05:00Z"));
    res = await runMoverWatch(move.opts());
    expect(res.triggers?.map(t => t.symbol)).toEqual(["FICA"]);
    expect(todayReads).toEqual(["FICA"]);
    expect(move.sent[0]).toContain("volume 2.5 times its 3-session average by this time");

    // In the first 30 minutes the same fall alerts without a volume read.
    const rootEarly = tempDir();
    const early = makeHarness(rootEarly, {
      ...volumeFetchers,
      fetchQuotes: async () => flatQuotes(Date.parse("2026-12-15T14:55:00Z"), { FICA: { price: 97, previousClose: 100 } }),
    });
    early.setClock(Date.parse("2026-12-15T14:55:00Z"));
    res = await runMoverWatch(early.opts());
    expect(res.triggers?.map(t => t.symbol)).toEqual(["FICA"]);
    expect(todayReads).toEqual(["FICA"]);
    expect(early.sent[0]).not.toContain("volume");
  });
});

describe("15-minute batching and delivery failure", () => {
  test("minute 0 sends, minute 5 waits, minute 10 replaces same symbol with newest, minute 15 sends both in one message", async () => {
    const root = tempDir();
    const h = makeHarness(root);

    // Minute 0: FICA triggers and sends immediately.
    await runMoverWatch(h.opts({
      fetchQuotes: async () => flatQuotes(T0, { FICA: { price: 97, previousClose: 100 } }),
    }));
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toContain("FICA");

    // Minute 5: FICB triggers -> waits in pending.
    h.setClock(T0 + 5 * MIN);
    const r5 = await runMoverWatch(h.opts({
      fetchQuotes: async () => flatQuotes(T0 + 5 * MIN, {
        FICA: { price: 97, previousClose: 100 },
        FICB: { price: 97, previousClose: 100 },
      }),
    }));
    expect(r5.triggers?.map(t => t.symbol)).toEqual(["FICB"]);
    expect(h.sent).toHaveLength(1);
    expect(readMoverState(root, "2026-12-15").pending).toHaveLength(1);

    // Minute 10: FICB moves further down to 94 -> replaces earlier FICB in pending with newest move.
    h.setClock(T0 + 10 * MIN);
    await runMoverWatch(h.opts({
      fetchQuotes: async () => flatQuotes(T0 + 10 * MIN, {
        FICA: { price: 97, previousClose: 100 },
        FICB: { price: 94, previousClose: 100 },
      }),
    }));
    expect(h.sent).toHaveLength(1);
    const pending10 = readMoverState(root, "2026-12-15").pending;
    expect(pending10).toHaveLength(1);
    expect(pending10[0]!.symbol).toBe("FICB");
    expect(pending10[0]!.price).toBe(94);
    expect(pending10[0]!.movePct).toBeCloseTo(-6.0, 5);

    // Minute 15: FICC triggers -> 15 minutes elapsed, both FICB (newest: 94) and FICC go in one message.
    h.setClock(T0 + 15 * MIN);
    const r15 = await runMoverWatch(h.opts({
      fetchQuotes: async () => flatQuotes(T0 + 15 * MIN, {
        FICA: { price: 97, previousClose: 100 },
        FICB: { price: 94, previousClose: 100 },
        FICC: { price: 103.5, previousClose: 100 },
      }),
    }));
    expect(r15.exitCode).toBe(0);
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]).toContain("Ficb (FICB) down 6.0%");
    expect(h.sent[1]).not.toContain("down 3.0%");
    expect(h.sent[1]).toContain("Ficc (FICC) up 3.5%");
    expect(readMoverState(root, "2026-12-15").pending).toEqual([]);

    // Merging the same symbol twice keeps the newest move and the largest volume ratio.
    const earlier: PendingTrigger = {
      symbol: "FICB", name: "Ficb", kind: "holding", price: 97, quoteAt: T0 + 5 * MIN, source: "ibkr",
      refPrice: 100, refAt: null, previousClose: 100, movePct: -3, dayMovePct: -3,
      volumeRatio: 2.8, volumeSessions: 10, reasons: ["price"],
    };
    const later: PendingTrigger = {
      ...earlier, price: 94, quoteAt: T0 + 10 * MIN, movePct: -6, dayMovePct: -6,
      volumeRatio: 2.2, volumeSessions: 10, reasons: ["price"],
    };
    const merged = mergePendingTriggers([earlier], [later]);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.price).toBe(94);
    expect(merged[0]!.movePct).toBe(-6);
    expect(merged[0]!.volumeRatio).toBe(2.8);
    expect(merged[0]!.reasons).toEqual(["price"]);
  });

  test("failed or uncertain delivery keeps the pending list and exits 1", async () => {
    for (const outcome of ["failed", "uncertain"] as const) {
      const root = tempDir();
      let delivery: DeliveryResult = outcome;
      const h = makeHarness(root, {
        sendLead: async () => delivery,
        fetchQuotes: async () => flatQuotes(T0, { FICA: { price: 96, previousClose: 100 } }),
      });

      const first = await runMoverWatch(h.opts());
      expect(first.exitCode).toBe(1);
      expect(first.status).toBe("send-failed");
      expect(first.delivery).toBe(outcome);
      const saved = readMoverState(root, "2026-12-15");
      expect(saved.pending.map(p => p.symbol)).toEqual(["FICA"]);
      expect(saved.lastSentAt).toBeNull();

      // Next run succeeds and clears pending (accepted_without_reply_link also counts as accepted).
      delivery = "accepted_without_reply_link";
      h.advance(5 * MIN);
      const second = await runMoverWatch(h.opts({
        fetchQuotes: async () => flatQuotes(T0 + 5 * MIN, { FICA: { price: 99, previousClose: 100 } }),
      }));
      expect(second.exitCode).toBe(0);
      expect(second.delivery).toBe("accepted_without_reply_link");
      expect(readMoverState(root, "2026-12-15").pending).toEqual([]);
      expect(readMoverState(root, "2026-12-15").lastSentAt).toBe(T0 + 5 * MIN);
    }
  });
});

describe("Grok usage stop, timeout, validation and run logs", () => {
  test("usage stop searches at 84.9, skips at 85, and searches again when readAt is >= 36 hours old", async () => {
    const root = tempDir();
    const usageFile = join(root, "latest.json");

    writeFileSync(usageFile, JSON.stringify({ weeklyPct: 84.9, readAt: new Date(T0 - HOUR).toISOString() }));
    expect(checkGrokUsageStop(usageFile, T0)).toEqual({ skip: false });

    writeFileSync(usageFile, JSON.stringify({ weeklyPct: 85, readAt: new Date(T0 - HOUR).toISOString() }));
    expect(checkGrokUsageStop(usageFile, T0)).toEqual({ skip: true, weeklyPct: 85 });

    // Stale readAt (36 hours old): search anyway.
    writeFileSync(usageFile, JSON.stringify({ weeklyPct: 95, readAt: new Date(T0 - 36 * HOUR).toISOString() }));
    expect(checkGrokUsageStop(usageFile, T0)).toEqual({ skip: false });

    // Missing file: search anyway.
    expect(checkGrokUsageStop(join(root, "absent.json"), T0)).toEqual({ skip: false });

    // The shared meter's own shape stamps the reading `at`.
    writeFileSync(usageFile, JSON.stringify({ at: new Date(T0 - HOUR).toISOString(), plan: "Plan", weeklyPct: 90, resetsAt: new Date(T0 + 48 * HOUR).toISOString() }));
    expect(checkGrokUsageStop(usageFile, T0)).toEqual({ skip: true, weeklyPct: 90 });
    writeFileSync(usageFile, JSON.stringify({ at: new Date(T0 - 36 * HOUR).toISOString(), plan: "Plan", weeklyPct: 90, resetsAt: new Date(T0 + 48 * HOUR).toISOString() }));
    expect(checkGrokUsageStop(usageFile, T0)).toEqual({ skip: false });

    // End-to-end: at 85% fresh, Grok does not run and message states the skip.
    writeFileSync(usageFile, JSON.stringify({ weeklyPct: 85, readAt: new Date(T0 - 2 * HOUR).toISOString() }));
    const h = makeHarness(root, {
      usageFile,
      fetchQuotes: async () => flatQuotes(T0, { SPY: { price: 495, previousClose: 500 } }),
    });
    const res = await runMoverWatch(h.opts());
    expect(res.exitCode).toBe(0);
    expect(h.grokCalls).toBe(0);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toContain("X search skipped: Grok week at 85%");
    expect(h.sent[0]).not.toContain("volume");
  });

  test("Grok timeout still sends the message with none found yet and logs the timeout", async () => {
    const root = tempDir();
    const h = makeHarness(root, {
      fetchQuotes: async () => flatQuotes(T0, { FICA: { price: 96, previousClose: 100 } }),
      runGrokCli: async () => ({ exit: null, stdout: "", stderr: "", timedOut: true, seconds: 240 }),
    });
    const res = await runMoverWatch(h.opts());
    expect(res.exitCode).toBe(0);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toContain("cause: none found yet (X search failed: timed out after 4 minutes)");

    const logFile = join(root, "mover-watch", "runs", "2026-12-15.jsonl");
    expect(mode(join(root, "mover-watch"))).toBe(0o700);
    expect(mode(join(root, "mover-watch", "runs"))).toBe(0o700);
    expect(mode(join(root, "mover-watch", "state.json"))).toBe(0o600);
    expect(mode(logFile)).toBe(0o600);
    const entry = JSON.parse(readFileSync(logFile, "utf8").trim()) as MoverRunLog;
    expect(entry.sent).toBe(true);
    expect(entry.grok).toMatchObject({ status: "failed", timedOut: true, seconds: 240, exit: null });
  });

  test("Grok output parser keeps valid asked symbols and drops unasked symbols and unparseable links", async () => {
    const stdout = grokOk([
      { symbol: "FICA", line: "Fact: raised quarterly guidance.", links: ["https://twitter.com/alpha_desk/status/1234567890?s=20"] },
      { symbol: "UNASKED", line: "Fact: unrelated move.", links: ["https://x.com/alpha_desk/status/999"] },
      { symbol: "FICB", line: "Opinion: analyst note.", links: ["https://news.example/not-x"] },
      { symbol: "FICC", line: "Fact: empty links.", links: [] },
    ], { tokens: 41000, costUsd: 0.055 }).stdout;

    const parsed = parseMoverGrokOutput(stdout, new Set(["FICA", "FICB", "FICC"]));
    expect(parsed.tokens).toBe(41000);
    expect(parsed.costUsd).toBe(0.055);
    expect(parsed.causes).toEqual([
      { symbol: "FICA", line: "Fact: raised quarterly guidance.", links: ["https://x.com/alpha_desk/status/1234567890"] },
    ]);

    const root = tempDir();
    const h = makeHarness(root, {
      fetchQuotes: async () => flatQuotes(T0, { FICA: { price: 103, previousClose: 100 } }),
      runGrokCli: async () => grokOk(
        [{ symbol: "FICA", line: "Fact: raised quarterly guidance.", links: ["https://x.com/alpha_desk/status/1234567890"] }],
        { tokens: 38500, costUsd: 0.048, seconds: 18.2 },
      ),
    });
    await runMoverWatch(h.opts());
    expect(h.sent[0]).toContain("Cause: Fact: raised quarterly guidance. https://x.com/alpha_desk/status/1234567890");
    const entry = JSON.parse(readFileSync(join(root, "mover-watch", "runs", "2026-12-15.jsonl"), "utf8").trim()) as MoverRunLog;
    expect(entry.grok).toMatchObject({ status: "ok", seconds: 18.2, exit: 0, tokens: 38500, costUsd: 0.048, causesFound: 1 });
  });

  test("market line gives benchmark day moves, and the prompt keeps opinions out of causes", () => {
    const watched: MoverSymbol[] = [
      { symbol: "FICA", kind: "holding" },
      { symbol: "SPY", kind: "index" },
      { symbol: "SMH", kind: "smh" },
      { symbol: "BTC-USD", name: "Bitcoin", kind: "bitcoin" },
    ];
    const market = moverMarketMoves(watched, {
      FICA: { symbol: "FICA", price: 96, at: T0, source: "ibkr", previousClose: 100 },
      SPY: { symbol: "SPY", price: 99.7, at: T0, source: "ibkr", previousClose: 100 },
      SMH: { symbol: "SMH", price: 101, at: T0, source: "yahoo", previousClose: 100, stale: true },
      "BTC-USD": { symbol: "BTC-USD", price: 49200, at: T0, source: "yahoo", previousClose: 50000 },
    });
    expect(market.map(m => m.label)).toEqual(["S&P 500 fund", "bitcoin"]);
    const line = "Market since previous close: S&P 500 fund −0.3%, bitcoin −1.6%.";
    expect(moverMarketLine(market)).toBe(line);
    expect(moverMarketLine([])).toBeUndefined();

    const trigger: PendingTrigger = {
      symbol: "FICA", kind: "holding", price: 96, quoteAt: T0, source: "ibkr", refPrice: 100, refAt: null,
      previousClose: 100, movePct: -4, dayMovePct: -4, volumeRatio: null, volumeSessions: null, reasons: ["price"],
    };
    const body = formatMoverMessage([trigger], { status: "ok", causes: [] }, TZ, MOVER_BODY_LIMIT, market);
    expect(body).toContain(line);
    expect(body).toContain("Cause: none found yet.");

    const prompt = moverGrokPrompt([trigger], T0, TZ, market);
    expect(GROK_LOOKBACK_HOURS).toBe(24);
    expect(prompt).toContain("Look back 24 hours");
    expect(prompt).toContain(new Date(T0 - 24 * HOUR).toISOString());
    expect(prompt).toContain(line);
    expect(prompt).toContain("A trader's own view is not a cause");
    expect(prompt).toContain('Start the line with "Fact:" only when the post cites or links a primary source');
    expect(prompt).not.toContain("fact or opinion marked");
    expect(prompt).not.toContain("official X:");

    const withAccounts = moverGrokPrompt([trigger], T0, TZ, market, {
      companyHandles: new Map([["FICA", "FicaOfficial"], ["FICD", "FicdOfficial"]]),
      extraMovers: [{ symbol: "FICD", name: "Ficd", dayMovePct: -3.8, quoteAt: T0 }],
    });
    expect(withAccounts).toContain("symbol: FICA, official X: @FicaOfficial");
    expect(withAccounts).toContain("symbol: FICD, official X: @FicdOfficial");
    expect(withAccounts).toContain("Additional holdings up or down 3%+ from previous close");
    expect(withAccounts).toContain("check that account's own posts too");

    // With no alert triggers, the prompt omits the empty Movers heading and reads cleanly.
    const extraOnlyPrompt = moverGrokPrompt([], T0, TZ, market, {
      companyHandles: new Map([["FICD", "FicdOfficial"]]),
      extraMovers: [{ symbol: "FICD", name: "Ficd", dayMovePct: -3.8, quoteAt: T0 }],
    });
    expect(extraOnlyPrompt).toContain("Holdings up or down 3%+ from previous close:");
    expect(extraOnlyPrompt).not.toContain("Movers:");
    expect(extraOnlyPrompt).not.toContain("Additional holdings");
    expect(extraOnlyPrompt).toContain("symbol: FICD, official X: @FicdOfficial");
    expect(extraOnlyPrompt).toContain(line);
    expect(extraOnlyPrompt).toContain("check that account's own posts too");
  });

  test("24h cause search includes company X handles and up to six extra 3%+ holdings in one Grok call, logged and appended to triage notice within the body limit", async () => {
    expect(EXTRA_HOLDING_MOVE_PCT).toBe(3);
    expect(MAX_EXTRA_GROK_MOVERS).toBe(6);

    const smallHoldings: MoverSymbol[] = [
      { symbol: "FICA", name: "Fica", kind: "holding", weight: 0.06 },
      // Eight small holdings (1% weight): 3.1%..4.5% moves stay below both 0.15% portfolio share and 5% big move.
      { symbol: "SML1", name: "Small One", kind: "holding", weight: 0.01 },
      { symbol: "SML2", name: "Small Two", kind: "holding", weight: 0.01 },
      { symbol: "SML3", name: "Small Three", kind: "holding", weight: 0.01 },
      { symbol: "SML4", name: "Small Four", kind: "holding", weight: 0.01 },
      { symbol: "SML5", name: "Small Five", kind: "holding", weight: 0.01 },
      { symbol: "SML6", name: "Small Six", kind: "holding", weight: 0.01 },
      { symbol: "SML7", name: "Small Seven", kind: "holding", weight: 0.01 },
      { symbol: "SML8", name: "Small Eight", kind: "holding", weight: 0.01 },
      { symbol: "SPY", kind: "index" },
    ];
    const quotes: Record<string, MoverQuote> = {
      FICA: { symbol: "FICA", price: 100, previousClose: 100, at: T0, source: "ibkr" },
      SML1: { symbol: "SML1", price: 95.5, previousClose: 100, at: T0, source: "ibkr" }, // -4.5%
      SML2: { symbol: "SML2", price: 104.2, previousClose: 100, at: T0, source: "ibkr" }, // +4.2%
      SML3: { symbol: "SML3", price: 96.1, previousClose: 100, at: T0, source: "ibkr" }, // -3.9%
      SML4: { symbol: "SML4", price: 103.7, previousClose: 100, at: T0, source: "ibkr" }, // +3.7%
      SML5: { symbol: "SML5", price: 96.5, previousClose: 100, at: T0, source: "ibkr" }, // -3.5%
      SML6: { symbol: "SML6", price: 103.3, previousClose: 100, at: T0, source: "ibkr" }, // +3.3%
      SML7: { symbol: "SML7", price: 96.9, previousClose: 100, at: T0, source: "ibkr" }, // -3.1% (7th: cut by cap 6)
      SML8: { symbol: "SML8", price: 97.2, previousClose: 100, at: T0, source: "ibkr" }, // -2.8% (< 3%)
      SPY: { symbol: "SPY", price: 500, previousClose: 500, at: T0, source: "ibkr" },
    };

    // Unit check: capped at 6 largest moves, excludes <3%, already-alerted holdings, and extraSearched holdings.
    const picked = extraHoldingMovers(smallHoldings, quotes, [], { SML2: 1 });
    expect(picked.map(e => e.symbol)).toEqual(["SML1", "SML3", "SML4", "SML5", "SML6", "SML7"]);
    const afterSearched = extraHoldingMovers(smallHoldings, quotes, [], { SML2: 1 }, ["SML1", "SML3"]);
    expect(afterSearched.map(e => e.symbol)).toEqual(["SML4", "SML5", "SML6", "SML7"]);

    // In a dry run with no alert trigger, 3%+ holdings are listed as "would search" without calling Grok or writing files.
    const dryRoot = tempDir();
    const dryH = makeHarness(dryRoot, { symbols: () => smallHoldings, fetchQuotes: async () => quotes });
    const dryRes = await runMoverWatch(dryH.opts({ dryRun: true }));
    expect(dryRes.status).toBe("dry-run");
    expect(dryRes.triggers).toEqual([]);
    expect(dryH.grokCalls).toBe(0);
    expect(dryH.sent).toHaveLength(0);
    expect(dryRes.line).toContain("would search: SML1 (−4.5%), SML2 (+4.2%), SML3 (−3.9%), SML4 (+3.7%), SML5 (−3.5%), SML6 (+3.3%)");
    expect(dryRes.line).not.toContain("SML7");
    expect(existsSync(join(dryRoot, "mover-watch"))).toBe(false);

    // When SPY triggers, one Grok call searches SPY + top 6 extra 3%+ holdings with their company X accounts.
    const root = tempDir();
    mkdirSync(join(root, "grok-x"), { recursive: true, mode: 0o700 });
    writeFileSync(join(root, "grok-x", "company-accounts.json"), JSON.stringify([
      { symbol: "SML1", handle: "SmallOneCorp", verifiedFrom: "https://smallone.example" },
      { symbol: "SML3", handle: "SmallThreeHQ", verifiedFrom: "https://smallthree.example" },
    ]), { mode: 0o600 });

    const seenPrompts: string[] = [];
    const h = makeHarness(root, {
      symbols: () => smallHoldings,
      fetchQuotes: async () => ({ ...quotes, SPY: { symbol: "SPY", price: 505, previousClose: 500, at: T0, source: "ibkr" } }),
      runGrokCli: async (_bin, args) => {
        const promptIdx = args.indexOf("--prompt-file");
        seenPrompts.push(readFileSync(args[promptIdx + 1]!, "utf8"));
        return grokOk([
          { symbol: "SPY", line: "Fact: CPI print came in 0.1% below consensus.", links: ["https://x.com/wire_one/status/11"] },
          { symbol: "SML1", line: "Fact: merger approval and closing date posted on company X.", links: ["https://x.com/SmallOneCorp/status/22"] },
        ]);
      },
    });
    const res = await runMoverWatch(h.opts());
    expect(res.exitCode).toBe(0);
    expect(seenPrompts).toHaveLength(1);
    expect(seenPrompts[0]).toContain("Look back 24 hours");
    expect(seenPrompts[0]).toContain("symbol: SML1, official X: @SmallOneCorp");
    expect(seenPrompts[0]).toContain("symbol: SML3, official X: @SmallThreeHQ");
    expect(seenPrompts[0]).toContain("symbol: SML6");
    expect(seenPrompts[0]).not.toContain("symbol: SML7");
    expect(seenPrompts[0]).not.toContain("symbol: SML8");

    // Triage message carries SPY trigger + cause first, then one "Also moved, no alert" line per extra 3%+ holding.
    expect(h.sent).toHaveLength(1);
    const body = h.sent[0]!;
    expect(body.length).toBeLessThanOrEqual(MOVER_BODY_LIMIT);
    expect(body).toContain("SPY up 1.0%");
    const causeLine = "Cause: Fact: CPI print came in 0.1% below consensus. https://x.com/wire_one/status/11";
    const sml1Line = "Also moved, no alert: Small One (SML1) down 4.5%: Fact: merger approval and closing date posted on company X. https://x.com/SmallOneCorp/status/22";
    const sml2Line = "Also moved, no alert: Small Two (SML2) up 4.2%: none found yet";
    const sml6Line = "Also moved, no alert: Small Six (SML6) up 3.3%: none found yet";
    expect(body).toContain(causeLine);
    expect(body).toContain(sml1Line);
    expect(body).toContain(sml2Line);
    expect(body).toContain("Also moved, no alert: Small Three (SML3) down 3.9%: none found yet");
    expect(body).toContain("Also moved, no alert: Small Four (SML4) up 3.7%: none found yet");
    expect(body).toContain("Also moved, no alert: Small Five (SML5) down 3.5%: none found yet");
    expect(body).toContain(sml6Line);
    expect(body.indexOf(causeLine)).toBeLessThan(body.indexOf(sml1Line));
    expect(body).not.toContain("SML7");
    expect(body).not.toContain("SML8");

    // Extra mover lines stay inside maxChars (trimmed after trigger causes when tight) and omit "(SYM)" when unnamed.
    const trigger: PendingTrigger = {
      symbol: "SPY", kind: "index", price: 505, quoteAt: T0, source: "ibkr", refPrice: 500, refAt: null,
      previousClose: 500, movePct: 1, dayMovePct: 1, volumeRatio: null, volumeSessions: null, reasons: ["price"],
    };
    const unnamed = formatMoverMessage([trigger], {
      status: "ok",
      causes: [{ symbol: "SPY", line: "Fact: CPI below consensus.", links: ["https://x.com/wire_one/status/11"] }],
      extraCauses: [
        { symbol: "FICD", dayMovePct: -3.4, cause: "none found yet" },
        { symbol: "FICE", name: "Fice Corp", dayMovePct: 4.1, cause: "Fact: new contract announced.", links: ["https://x.com/fice/status/33"] },
      ],
    }, TZ);
    expect(unnamed).toContain("Also moved, no alert: FICD down 3.4%: none found yet");
    expect(unnamed).toContain("Also moved, no alert: Fice Corp (FICE) up 4.1%: Fact: new contract announced. https://x.com/fice/status/33");
    const tight = formatMoverMessage([trigger], {
      status: "ok",
      causes: [{ symbol: "SPY", line: "Fact: CPI below consensus.", links: ["https://x.com/wire_one/status/11"] }],
      extraCauses: Array.from({ length: 6 }, (_, i) => ({
        symbol: `EX${i}`, name: `Extra Holding ${i}`, dayMovePct: -3.4 - i * 0.1,
        cause: `Fact: detailed corporate release number ${i} with long commentary.`, links: [`https://x.com/wire_one/status/${40 + i}`],
      })),
    }, TZ, 360);
    expect(tight.length).toBeLessThanOrEqual(360);
    expect(tight).toContain("Cause: Fact: CPI below consensus.");
    expect(tight).toMatch(/\(\d+ lines? cut to fit the 3500-character limit\.\)$/);

    // Run record holds causes (or "none found yet") for all 6 extra holdings, and state marks them searched.
    const entry = JSON.parse(readFileSync(join(root, "mover-watch", "runs", "2026-12-15.jsonl"), "utf8").trim()) as MoverRunLog;
    expect(entry.grok?.causesFound).toBe(1);
    expect(entry.grok?.extraCauses).toEqual([
      { symbol: "SML1", name: "Small One", dayMovePct: -4.5, cause: "Fact: merger approval and closing date posted on company X.", links: ["https://x.com/SmallOneCorp/status/22"] },
      { symbol: "SML2", name: "Small Two", dayMovePct: 4.2, cause: "none found yet" },
      { symbol: "SML3", name: "Small Three", dayMovePct: -3.9, cause: "none found yet" },
      { symbol: "SML4", name: "Small Four", dayMovePct: 3.7, cause: "none found yet" },
      { symbol: "SML5", name: "Small Five", dayMovePct: -3.5, cause: "none found yet" },
      { symbol: "SML6", name: "Small Six", dayMovePct: 3.3, cause: "none found yet" },
    ]);
    expect(readMoverState(root, "2026-12-15").extraSearched).toEqual(["SML1", "SML2", "SML3", "SML4", "SML5", "SML6"]);
  });

  test("no-alert 3%+ holdings search once and send, overflow runs next, repeat run skips, new session resets", async () => {
    const smallHoldings: MoverSymbol[] = [
      { symbol: "SML1", name: "Small One", kind: "holding", weight: 0.01 },
      { symbol: "SML2", name: "Small Two", kind: "holding", weight: 0.01 },
      { symbol: "SML3", name: "Small Three", kind: "holding", weight: 0.01 },
      { symbol: "SML4", name: "Small Four", kind: "holding", weight: 0.01 },
      { symbol: "SML5", name: "Small Five", kind: "holding", weight: 0.01 },
      { symbol: "SML6", name: "Small Six", kind: "holding", weight: 0.01 },
      { symbol: "SML7", name: "Small Seven", kind: "holding", weight: 0.01 },
      { symbol: "SML8", name: "Small Eight", kind: "holding", weight: 0.01 },
      { symbol: "SPY", kind: "index" },
    ];
    const quotesAt = (at: number): Record<string, MoverQuote> => ({
      SML1: { symbol: "SML1", price: 95.5, previousClose: 100, at, source: "ibkr" },
      SML2: { symbol: "SML2", price: 104.2, previousClose: 100, at, source: "ibkr" },
      SML3: { symbol: "SML3", price: 96.1, previousClose: 100, at, source: "ibkr" },
      SML4: { symbol: "SML4", price: 103.7, previousClose: 100, at, source: "ibkr" },
      SML5: { symbol: "SML5", price: 96.5, previousClose: 100, at, source: "ibkr" },
      SML6: { symbol: "SML6", price: 103.3, previousClose: 100, at, source: "ibkr" },
      SML7: { symbol: "SML7", price: 96.9, previousClose: 100, at, source: "ibkr" },
      SML8: { symbol: "SML8", price: 97.2, previousClose: 100, at, source: "ibkr" },
      SPY: { symbol: "SPY", price: 500, previousClose: 500, at, source: "ibkr" },
    });

    const root = tempDir();
    mkdirSync(join(root, "grok-x"), { recursive: true, mode: 0o700 });
    writeFileSync(join(root, "grok-x", "company-accounts.json"), JSON.stringify([
      { symbol: "SML1", handle: "SmallOneCorp", verifiedFrom: "https://smallone.example" },
    ]), { mode: 0o600 });

    const seenPrompts: string[] = [];
    let currentClock = T0;
    const h = makeHarness(root, {
      symbols: () => smallHoldings,
      fetchQuotes: async () => quotesAt(currentClock),
      runGrokCli: async (_bin, args) => {
        const promptIdx = args.indexOf("--prompt-file");
        const prompt = readFileSync(args[promptIdx + 1]!, "utf8");
        seenPrompts.push(prompt);
        if (prompt.includes("symbol: SML1")) {
          return grokOk([
            { symbol: "SML1", line: "Fact: merger approval posted by company.", links: ["https://x.com/SmallOneCorp/status/22"] },
          ]);
        }
        return grokOk([
          { symbol: "SML7", line: "Reported: analyst downgrade cited on wire.", links: ["https://x.com/wire_one/status/77"] },
        ]);
      },
    });

    // Run 1: searches top 6 (SML1..SML6) with no alert, sends once, marks those 6 in extraSearched.
    const r1 = await runMoverWatch(h.opts());
    expect(r1.exitCode).toBe(0);
    expect(r1.status).toBe("ok");
    expect(r1.triggers).toEqual([]);
    expect(seenPrompts).toHaveLength(1);
    expect(seenPrompts[0]).toContain("Holdings up or down 3%+ from previous close:");
    expect(seenPrompts[0]).not.toContain("Movers:");
    expect(seenPrompts[0]).toContain("symbol: SML1, official X: @SmallOneCorp");
    expect(seenPrompts[0]).toContain("symbol: SML6");
    expect(seenPrompts[0]).not.toContain("symbol: SML7");
    expect(seenPrompts[0]).not.toContain("symbol: SML8");
    expect(h.sent).toHaveLength(1);
    const body1 = h.sent[0]!;
    expect(body1.startsWith("Moved 3% or more, no alert:\n")).toBe(true);
    expect(body1).toContain("Small One (SML1) down 4.5%: Fact: merger approval posted by company. https://x.com/SmallOneCorp/status/22");
    expect(body1).toContain("Small Two (SML2) up 4.2%: none found yet");
    expect(body1).toContain("Small Six (SML6) up 3.3%: none found yet");
    expect(body1).not.toContain("SML7");
    expect(`${MOVER_HEADER}\n\n${body1}`.length).toBeLessThanOrEqual(MOVER_MESSAGE_CAP);
    expect(readMoverState(root, "2026-12-15").extraSearched).toEqual(["SML1", "SML2", "SML3", "SML4", "SML5", "SML6"]);
    expect(readMoverState(root, "2026-12-15").lastSentAt).toBeNull();

    // Run 2 (same session, 5m later): picks up the 7th holding (SML7) left over by the cap.
    currentClock = T0 + 5 * MIN;
    h.setClock(currentClock);
    const r2 = await runMoverWatch(h.opts());
    expect(r2.exitCode).toBe(0);
    expect(seenPrompts).toHaveLength(2);
    expect(seenPrompts[1]).toContain("symbol: SML7");
    expect(seenPrompts[1]).not.toContain("symbol: SML1");
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]).toContain("Moved 3% or more, no alert:");
    expect(h.sent[1]).toContain("Small Seven (SML7) down 3.1%: Reported: analyst downgrade cited on wire. https://x.com/wire_one/status/77");
    expect(readMoverState(root, "2026-12-15").extraSearched).toEqual(["SML1", "SML2", "SML3", "SML4", "SML5", "SML6", "SML7"]);

    // Run 3 (same session, 10m later): all 3%+ holdings already searched -> no Grok call and no send.
    currentClock = T0 + 10 * MIN;
    h.setClock(currentClock);
    const r3 = await runMoverWatch(h.opts());
    expect(r3.exitCode).toBe(0);
    expect(seenPrompts).toHaveLength(2);
    expect(h.sent).toHaveLength(2);

    // Run 4 (next session, Wednesday 2026-12-16): extraSearched resets and searches again.
    currentClock = Date.parse("2026-12-16T16:00:00Z");
    h.setClock(currentClock);
    const r4 = await runMoverWatch(h.opts());
    expect(r4.exitCode).toBe(0);
    expect(seenPrompts).toHaveLength(3);
    expect(seenPrompts[2]).toContain("symbol: SML1");
    expect(h.sent).toHaveLength(3);
    expect(readMoverState(root, "2026-12-16").extraSearched).toEqual(["SML1", "SML2", "SML3", "SML4", "SML5", "SML6"]);

    // Body cap holds on tight limits for the standalone extra-movers message too.
    const tightExtra = formatExtraMoversMessage(
      Array.from({ length: 6 }, (_, i) => ({
        symbol: `EX${i}`, name: `Extra Holding ${i}`, dayMovePct: -3.5 - i * 0.1,
        cause: `Fact: detailed corporate release number ${i} with long commentary.`, links: [`https://x.com/wire_one/status/${40 + i}`],
      })),
      260,
    );
    expect(tightExtra.length).toBeLessThanOrEqual(260);
    expect(tightExtra.startsWith("Moved 3% or more, no alert:\n")).toBe(true);
    expect(tightExtra).toMatch(/\(\d+ lines? cut to fit the 3500-character limit\.\)$/);
  });

  test("no-alert 3%+ search skips at 85% weekly use, logs outcome, and marks nothing until it succeeds", async () => {
    const root = tempDir();
    const usageFile = join(root, "latest.json");
    const small: MoverSymbol[] = [
      { symbol: "SML1", name: "Small One", kind: "holding", weight: 0.01 },
      { symbol: "SPY", kind: "index" },
    ];
    const quotes: Record<string, MoverQuote> = {
      SML1: { symbol: "SML1", price: 96, previousClose: 100, at: T0, source: "ibkr" },
      SPY: { symbol: "SPY", price: 500, previousClose: 500, at: T0, source: "ibkr" },
    };

    writeFileSync(usageFile, JSON.stringify({ weeklyPct: 85, at: new Date(T0 - HOUR).toISOString() }));
    const h = makeHarness(root, {
      usageFile,
      symbols: () => small,
      fetchQuotes: async () => quotes,
    });
    const skipped = await runMoverWatch(h.opts());
    expect(skipped.exitCode).toBe(0);
    expect(h.grokCalls).toBe(0);
    expect(h.sent).toHaveLength(0);
    expect(readMoverState(root, "2026-12-15").extraSearched).toEqual([]);
    const logLines = readFileSync(join(root, "mover-watch", "runs", "2026-12-15.jsonl"), "utf8").trim().split("\n");
    const skipLog = JSON.parse(logLines[0]!) as MoverRunLog;
    expect(skipLog.sent).toBe(false);
    expect(skipLog.grok).toMatchObject({ status: "skipped_usage", weeklyPct: 85 });

    // Once usage drops below 85%, the next run searches, sends and marks SML1.
    writeFileSync(usageFile, JSON.stringify({ weeklyPct: 80, at: new Date(T0).toISOString() }));
    h.advance(5 * MIN);
    const ok = await runMoverWatch(h.opts());
    expect(ok.exitCode).toBe(0);
    expect(h.grokCalls).toBe(1);
    expect(h.sent).toHaveLength(1);
    expect(readMoverState(root, "2026-12-15").extraSearched).toEqual(["SML1"]);
  });

  test("failed search, unavailable Grok, or failed/uncertain send on no-alert 3%+ holdings marks nothing", async () => {
    const small: MoverSymbol[] = [
      { symbol: "SML1", name: "Small One", kind: "holding", weight: 0.01 },
      { symbol: "SPY", kind: "index" },
    ];
    const quotes: Record<string, MoverQuote> = {
      SML1: { symbol: "SML1", price: 96, previousClose: 100, at: T0, source: "ibkr" },
      SPY: { symbol: "SPY", price: 500, previousClose: 500, at: T0, source: "ibkr" },
    };

    const root = tempDir();
    let modeRun: "timeout" | "unavailable" | "ok" = "timeout";
    let deliveryOutcome: DeliveryResult = "failed";
    const h = makeHarness(root, {
      symbols: () => small,
      fetchQuotes: async () => quotes,
      grokAvailability: () => modeRun === "unavailable"
        ? { ok: false, line: "Grok X: not signed in to Grok; nothing to do." }
        : { ok: true, bin: "/fictional/grok", settings: { model: "grok-4.7", reasoningEffort: "low", timeoutMs: 240_000, runMs: 900_000, handles: [], batchSize: 7 } },
      runGrokCli: async () => modeRun === "timeout"
        ? { exit: null, stdout: "", stderr: "", timedOut: true, seconds: 240 }
        : grokOk([{ symbol: "SML1", line: "Fact: contract win posted.", links: ["https://x.com/wire_one/status/55"] }]),
      sendLead: async () => deliveryOutcome,
    });

    // 1. Timed-out search: no send, nothing marked, logged as failed.
    const rTimeout = await runMoverWatch(h.opts());
    expect(rTimeout.exitCode).toBe(0);
    expect(rTimeout.grok?.status).toBe("failed");
    expect(readMoverState(root, "2026-12-15").extraSearched).toEqual([]);

    // 2. Unavailable Grok: no send, nothing marked, logged as unavailable.
    modeRun = "unavailable";
    h.advance(5 * MIN);
    const rUnavail = await runMoverWatch(h.opts());
    expect(rUnavail.exitCode).toBe(0);
    expect(rUnavail.grok?.status).toBe("unavailable");
    expect(readMoverState(root, "2026-12-15").extraSearched).toEqual([]);

    // 3. Search succeeds, send fails -> exits 1, nothing marked.
    modeRun = "ok";
    deliveryOutcome = "failed";
    h.advance(5 * MIN);
    const rSendFail = await runMoverWatch(h.opts());
    expect(rSendFail.exitCode).toBe(1);
    expect(rSendFail.status).toBe("send-failed");
    expect(rSendFail.delivery).toBe("failed");
    expect(readMoverState(root, "2026-12-15").extraSearched).toEqual([]);

    // 4. Search succeeds, send uncertain -> exits 1, nothing marked.
    deliveryOutcome = "uncertain";
    h.advance(5 * MIN);
    const rSendUncertain = await runMoverWatch(h.opts());
    expect(rSendUncertain.exitCode).toBe(1);
    expect(rSendUncertain.status).toBe("send-failed");
    expect(rSendUncertain.delivery).toBe("uncertain");
    expect(readMoverState(root, "2026-12-15").extraSearched).toEqual([]);

    // 5. Accepted delivery finally marks SML1.
    deliveryOutcome = "accepted_without_reply_link";
    h.advance(5 * MIN);
    const rOk = await runMoverWatch(h.opts());
    expect(rOk.exitCode).toBe(0);
    expect(rOk.status).toBe("ok");
    expect(readMoverState(root, "2026-12-15").extraSearched).toEqual(["SML1"]);

    const logs = readFileSync(join(root, "mover-watch", "runs", "2026-12-15.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l) as MoverRunLog);
    expect(logs.map(l => l.grok?.status)).toEqual(["failed", "unavailable", "ok", "ok", "ok"]);
    expect(logs.map(l => l.sent)).toEqual([false, false, false, false, true]);
  });

  test("alert run marks extra movers only when Grok returns ok and delivery is accepted, then skips them later", async () => {
    const small: MoverSymbol[] = [
      { symbol: "SML1", name: "Small One", kind: "holding", weight: 0.01 },
      { symbol: "SPY", kind: "index" },
    ];
    const root = tempDir();
    let grokShouldFail = true;
    let deliveryOutcome: DeliveryResult = "accepted";
    let grokCalls = 0;
    const h = makeHarness(root, {
      symbols: () => small,
      fetchQuotes: async () => ({
        SML1: { symbol: "SML1", price: 96, previousClose: 100, at: T0, source: "ibkr" },
        SPY: { symbol: "SPY", price: 505, previousClose: 500, at: T0, source: "ibkr" },
      }),
      runGrokCli: async () => {
        grokCalls++;
        if (grokShouldFail) return { exit: 1, stdout: "", stderr: "error", timedOut: false, seconds: 1 };
        return grokOk([
          { symbol: "SPY", line: "Fact: CPI print below consensus.", links: ["https://x.com/wire_one/status/11"] },
          { symbol: "SML1", line: "Fact: merger release posted.", links: ["https://x.com/wire_one/status/22"] },
        ]);
      },
      sendLead: async () => deliveryOutcome,
    });

    // Alert sends, but Grok failed -> SML1 is NOT marked in extraSearched.
    const rFailGrok = await runMoverWatch(h.opts());
    expect(rFailGrok.exitCode).toBe(0);
    expect(grokCalls).toBe(1);
    expect(readMoverState(root, "2026-12-15").extraSearched).toEqual([]);

    // Next alert (SPY moves another +1% after 15m): Grok returns ok, send fails -> SML1 still NOT marked.
    grokShouldFail = false;
    deliveryOutcome = "failed";
    h.advance(15 * MIN);
    const rFailSend = await runMoverWatch(h.opts({
      fetchQuotes: async () => ({
        SML1: { symbol: "SML1", price: 96, previousClose: 100, at: T0 + 15 * MIN, source: "ibkr" },
        SPY: { symbol: "SPY", price: 510.1, previousClose: 500, at: T0 + 15 * MIN, source: "ibkr" },
      }),
    }));
    expect(rFailSend.exitCode).toBe(1);
    expect(grokCalls).toBe(2);
    expect(readMoverState(root, "2026-12-15").extraSearched).toEqual([]);

    // Retry accepted with Grok ok -> SML1 IS marked in extraSearched.
    deliveryOutcome = "accepted";
    h.advance(5 * MIN);
    const rAccepted = await runMoverWatch(h.opts({
      fetchQuotes: async () => ({
        SML1: { symbol: "SML1", price: 96, previousClose: 100, at: T0 + 20 * MIN, source: "ibkr" },
        SPY: { symbol: "SPY", price: 510.1, previousClose: 500, at: T0 + 20 * MIN, source: "ibkr" },
      }),
    }));
    expect(rAccepted.exitCode).toBe(0);
    expect(grokCalls).toBe(3);
    expect(readMoverState(root, "2026-12-15").extraSearched).toEqual(["SML1"]);

    // Subsequent no-alert run same session does not re-search SML1.
    h.advance(5 * MIN);
    const rQuiet = await runMoverWatch(h.opts({
      fetchQuotes: async () => ({
        SML1: { symbol: "SML1", price: 96, previousClose: 100, at: T0 + 25 * MIN, source: "ibkr" },
        SPY: { symbol: "SPY", price: 510.1, previousClose: 500, at: T0 + 25 * MIN, source: "ibkr" },
      }),
    }));
    expect(rQuiet.exitCode).toBe(0);
    expect(grokCalls).toBe(3);
  });

  test("unavailable Grok (missing binary or signed out) still sends with none found yet, and missing volume is reported", async () => {
    const root = tempDir();
    const h = makeHarness(root, {
      fetchQuotes: async () => flatQuotes(T0, { FICA: { price: 96, previousClose: 100 } }),
      fetchTodayBars: async () => undefined,
      fetchMonthBars: async () => undefined,
      grokAvailability: () => ({ ok: false, line: "Grok X: not signed in to Grok (no sign-in file); nothing to do." }),
    });
    const res = await runMoverWatch(h.opts());
    expect(res.exitCode).toBe(0);
    expect(res.volumeSkipped).toEqual(["FICA"]);
    expect(res.line).toContain("volume skipped: FICA");
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toContain("cause: none found yet (X search failed: not signed in to Grok)");
  });
});

describe("3500-character cap and notifyMoverLead", () => {
  test("cuts trailing lines to fit within 3500 characters including MOVER_HEADER and states how many were cut", async () => {
    const triggers: PendingTrigger[] = Array.from({ length: 30 }, (_, i) => ({
      symbol: `F${String(i).padStart(2, "0")}`,
      name: `Fictional Company Number ${i} Industries`,
      kind: "holding",
      price: 96,
      quoteAt: T0,
      source: "ibkr",
      refPrice: 100,
      refAt: T0 - 20 * MIN,
      previousClose: 102,
      movePct: -4.0,
      dayMovePct: -5.9,
      volumeRatio: 2.6,
      volumeSessions: 10,
      reasons: ["price"],
    }));
    const body = formatMoverMessage(triggers, { status: "ok", causes: [] }, TZ);
    expect(body.length).toBeLessThanOrEqual(MOVER_BODY_LIMIT);
    expect(`${MOVER_HEADER}\n\n${body}`.length).toBeLessThanOrEqual(MOVER_MESSAGE_CAP);
    expect(body).toMatch(/\(\d+ lines? cut to fit the 3500-character limit\.\)$/);

    // Direct cap test on custom short limit
    const capped = capMoverLines([
      "First synthetic mover line for testing cap.",
      "Second synthetic mover line for testing cap.",
      "Third synthetic mover line for testing cap.",
    ], 100);
    expect(capped.length).toBeLessThanOrEqual(100);
    expect(capped).toContain("cut to fit");

    // notifyMoverLead sends with MOVER_HEADER and rejects >3500 chars
    const link = "https://board.example.org/hosts/example-host/claude/11111111-1111-1111-1111-111111111111";
    const sentArgs: Record<string, unknown>[] = [];
    const ok = await notifyMoverLead(link, body, new AbortController().signal, async (_name, args) => {
      sentArgs.push(args);
      return { ok: true };
    });
    expect(ok).toBe("accepted");
    expect(sentArgs[0]!.text).toBe(`${MOVER_HEADER}\n\n${body}`);

    const tooLong = await notifyMoverLead(link, "x".repeat(MOVER_BODY_LIMIT + 1), new AbortController().signal, async () => {
      throw new Error("should not call");
    });
    expect(tooLong).toBe("failed");
  });
});

describe("flags, lock, symbols and quote adapters", () => {
  test("dry-run writes nothing and skips Grok; --force sends through normal path ignoring 15-minute gap", async () => {
    const root = tempDir();
    const h = makeHarness(root);

    // Dry run with --force prints message with both markers, writes nothing, runs no Grok.
    const dryForce = await runMoverWatch(h.opts({ dryRun: true, forceSymbol: "SPY" }));
    expect(dryForce.status).toBe("dry-run");
    expect(dryForce.exitCode).toBe(0);
    expect(dryForce.message).toContain("Test trigger, not a real move");
    expect(dryForce.message).toContain("cause search skipped (dry run)");
    expect(h.grokCalls).toBe(0);
    expect(h.sent).toHaveLength(0);
    expect(existsSync(join(root, "mover-watch"))).toBe(false);

    // Real send at T0 sets lastSentAt = T0.
    await runMoverWatch(h.opts({
      fetchQuotes: async () => flatQuotes(T0, { FICA: { price: 96, previousClose: 100 } }),
    }));
    expect(h.sent).toHaveLength(1);
    expect(h.grokCalls).toBe(1);

    // 5 minutes later, --force SPY ignores the 15-minute gap and runs Grok as usual.
    h.setClock(T0 + 5 * MIN);
    const forced = await runMoverWatch(h.opts({ forceSymbol: "SPY" }));
    expect(forced.exitCode).toBe(0);
    expect(h.sent).toHaveLength(2);
    expect(h.grokCalls).toBe(2);
    expect(h.sent[1]).toContain("SPY");
    expect(h.sent[1]).toContain("Test trigger, not a real move");

    // CLI arg parser validation
    expect(parseMoverArgs(["--dry-run", "--force", "spy"])).toEqual({ dryRun: true, forceSymbol: "SPY" });
    expect("error" in parseMoverArgs(["--force"])).toBe(true);
    expect("error" in parseMoverArgs(["--unknown"])).toBe(true);
  });

  test("lock skips when held by a live pid and takes over a stale dead-pid lock", async () => {
    const root = tempDir();
    mkdirSync(join(root, "mover-watch"), { recursive: true, mode: 0o700 });
    writeFileSync(join(root, "mover-watch", "lock"), `${process.pid}\n`, { mode: 0o600 });
    const h = makeHarness(root);
    const blocked = await runMoverWatch(h.opts());
    expect(blocked.status).toBe("locked");
    expect(blocked.exitCode).toBe(0);
    expect(blocked.line).toContain("another run is going");

    // Dead pid lock is taken over cleanly.
    writeFileSync(join(root, "mover-watch", "lock"), "999999999\n", { mode: 0o600 });
    const release = acquireMoverLock(root);
    expect(release).toBeFunction();
    release!();
    expect(existsSync(join(root, "mover-watch", "lock"))).toBe(false);
  });

  test("symbol extraction keeps USD STK holdings only and quote adapters handle IBKR midpoint and Yahoo BTC-USD", () => {
    const book: SavedAccountBook = {
      kind: "statement",
      stamp: "2026-12-14",
      account: {
        fetchedAt: "2026-12-14",
        accounts: 1,
        baseCurrency: "EUR",
        netLiquidation: 100000,
        totalCash: 10000,
        fx: { USD: 0.9 },
        fills: [],
        positions: [
          { symbol: "FICX", secType: "STK", currency: "USD", quantity: 10, marketPrice: 100, marketValue: 1000, avgCost: 90, unrealizedPnl: 100 },
          { symbol: "ZZQ", secType: "STK", currency: "USD", quantity: 5, marketPrice: 50, marketValue: 250, avgCost: 40, unrealizedPnl: 50 },
          { symbol: "FICX261218C00100000", secType: "OPT", currency: "USD", quantity: 1, marketPrice: 5, marketValue: 500, avgCost: 4, unrealizedPnl: 100 },
          { symbol: "EURF", secType: "STK", currency: "EUR", quantity: 10, marketPrice: 50, marketValue: 500, avgCost: 50, unrealizedPnl: 0 },
          { symbol: "ZERO", secType: "STK", currency: "USD", quantity: 0, marketPrice: 10, marketValue: 0, avgCost: 10, unrealizedPnl: 0 },
          { symbol: "OLD.ESC", secType: "STK", currency: "USD", quantity: 5, marketPrice: 0, marketValue: 0, avgCost: 0, unrealizedPnl: 0 },
          // 20 dollars is 18 euros, under 0.05% of the account: a delisted leftover is not watched.
          { symbol: "DEADQ", secType: "STK", currency: "USD", quantity: 1000, marketPrice: 0.02, marketValue: 20, avgCost: 3, unrealizedPnl: -2980 },
          // A holding without a value is still watched.
          { symbol: "NOVAL", secType: "STK", currency: "USD", quantity: 3, marketPrice: NaN, marketValue: NaN, avgCost: 10, unrealizedPnl: NaN },
        ],
      },
    };
    const symbols = moverSymbolsFromBook(book, new Map([["FICX", "FICTEX CORP"]]));
    expect(symbols).toEqual([
      { symbol: "FICX", name: "Fictex", kind: "holding", weight: (1000 * 0.9) / 100000 },
      { symbol: "NOVAL", kind: "holding" },
      { symbol: "ZZQ", kind: "holding", weight: (250 * 0.9) / 100000 },
      { symbol: "SPY", kind: "index" },
      { symbol: "QQQ", kind: "index" },
      { symbol: "SMH", kind: "smh" },
      { symbol: "BTC-USD", name: "Bitcoin", kind: "bitcoin" },
    ]);

    // IBKR last vs midpoint fallback
    const fromLast = ibkrToMoverQuote("FICA", { symbol: "FICA", last: 103, bid: 102.9, ask: 103.1, changePct: 3, lastTradeAt: new Date(T0).toISOString() }, T0, "2026-12-15");
    expect(fromLast?.price).toBe(103);
    expect(fromLast?.previousClose).toBeCloseTo(100, 4);

    const fromMid = ibkrToMoverQuote("FICA", { symbol: "FICA", bid: 101.8, ask: 102.2, updated: new Date(T0).toISOString() }, T0, "2026-12-15", 100);
    expect(fromMid?.price).toBe(102);
    expect(fromMid?.previousClose).toBe(100);

    // Yahoo spark staleness (>10 min)
    const freshSpark = sparkToMoverQuote("FICA", { symbol: "FICA", previousClose: 100, points: [{ at: T0 - 5 * MIN, end: T0, close: 101 }] }, T0);
    expect(freshSpark?.stale).toBeUndefined();
    const staleSpark = sparkToMoverQuote("FICA", { symbol: "FICA", previousClose: 100, points: [{ at: T0 - 11 * MIN, end: T0 - 6 * MIN, close: 101 }] }, T0);
    expect(staleSpark?.stale).toBe(true);

    // Yahoo BTC-USD chart parsing
    const btcFresh = parseYahooBitcoinChart({
      chart: { result: [{ meta: { symbol: "BTC-USD", chartPreviousClose: 50000, regularMarketPrice: 48400, regularMarketTime: T0 / 1000 }, timestamp: [], indicators: { quote: [{ close: [] }] } }] },
    }, T0);
    expect(btcFresh).toEqual({ symbol: "BTC-USD", price: 48400, at: T0, source: "yahoo", previousClose: 50000 });
  });
});

describe("notice route", () => {
  const lead = "https://board.example.org/hosts/example-host/claude/11111111-1111-1111-1111-111111111111";
  const triage = "https://board.example.org/hosts/example-host/claude/22222222-2222-2222-2222-222222222222";

  test("sends to the watch triage seat when one is set, and to the lead only without a usable triage link", () => {
    expect(moverNoticeLink({ lead, watchTriage: triage })).toBe(triage);
    expect(moverNoticeLink({ lead })).toBe(lead);
    expect(moverNoticeLink({ lead, watchTriage: "not a link" })).toBe(lead);
  });

  test("a run with no send override delivers to the link it is given, with the triage-worded header", async () => {
    const sentArgs: Record<string, unknown>[] = [];
    const ok = await notifyMoverLead(moverNoticeLink({ lead, watchTriage: triage }), "Fictional (FICA) down 6.0%.", new AbortController().signal, async (_name, args) => {
      sentArgs.push(args);
      return { ok: true };
    });
    expect(ok).toBe("accepted");
    expect(JSON.stringify(sentArgs[0])).toContain("22222222-2222-2222-2222-222222222222");
    expect(JSON.stringify(sentArgs[0])).not.toContain("11111111-1111-1111-1111-111111111111");
    expect(sentArgs[0]!.report).toBeUndefined();
    await notifyMoverLead(moverNoticeLink({ lead, watchTriage: triage }), "Fictional (FICA) down 11.0%.", new AbortController().signal, async (_name, args) => {
      sentArgs.push(args);
      return { ok: true };
    }, true);
    expect(sentArgs[1]!.report).toBe(true);
    expect(MOVER_HEADER).toContain("Decide whether the lead should hear this");
    expect(MOVER_HEADER).not.toContain("answer the owner in this lead conversation");
  });
});

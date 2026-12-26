import { useScoringConfig } from "./fixtures/scoring-settings";
import "./fixtures/scoring-config";
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Bar } from "../src/data/bars";
import { grade, refusalSummary, summarize, type Graded } from "../src/grade";
import { effortSummary, readSessionCounts, reversals, sessionsFile } from "../src/effort";
import type { FindCheckNote } from "../src/agreement-types";
import type { Idea } from "../src/store";

useScoringConfig();
const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

const idea = (over: Partial<Idea>): Idea => ({ id: `${over.symbol}-${over.createdAt}`, createdAt: "2026-11-02T18:00:00Z", source: "interactive", origin: "desk",
  symbol: "FICX", action: "dont_buy", direction: "long", horizonDays: 30, thesis: "Fictex synthetic call.", ...over });
const series = (closes: Record<string, number>): Bar[] => Object.entries(closes).map(([date, close]) => ({ date, close, open: close, high: close, low: close, volume: 1 }));
const days = ["2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05", "2026-11-06"];
const ramp = (from: number, to: number, extra: Record<string, number> = {}) =>
  series({ ...extra, ...Object.fromEntries(days.map((d, k) => [d, from + (to - from) * k / (days.length - 1)])) });
const index = series({ "2026-09-21": 100, "2026-11-02": 100, "2026-11-03": 102, "2026-11-04": 104, "2026-11-05": 106, "2026-11-06": 110 });
const stocks: Record<string, Bar[]> = {
  QQQ: index, SPY: index,
  FICX: ramp(100, 105), FICY: ramp(100, 120), FICU: ramp(100, 100), FICV: ramp(100, 100), FICT: ramp(100, 200),
  FICZ: series({ "2026-11-02": 100, "2026-11-03": 95, "2026-11-04": 90, "2026-11-05": 120, "2026-11-06": 150 }),
  FICW: ramp(100, 100, { "2026-09-21": 100 }),
};
const getBars = (symbol: string) => stocks[symbol] ?? [];
const confirmedBuyWhen = idea({ symbol: "FICV", action: "buy", entryCondition: "Fictex results beat", entryNotBefore: "2026-11-03", entryConditionConfirmed: true, entryConditionConfirmedAt: "2026-11-03T22:00:00Z" });

test("a plain no is right when the Nasdaq 100 fund beat the name, first per name and window, with waits scored apart", () => {
  const first = idea({ symbol: "FICX" });
  const ideas = [
    first, // index +10, name +5: right by 5
    idea({ symbol: "FICX", createdAt: "2026-11-03T18:00:00Z" }), // a later refusal of the same name is not graded again
    idea({ symbol: "FICY", action: "buy", deskView: "skip" }), // name +20: wrong by 10
    idea({ symbol: "FICW", createdAt: "2026-09-21T18:00:00Z", horizonDays: 90 }), // outside 30 days, inside 90
    idea({ symbol: "FICT", origin: "owner", action: "buy", deskView: "skip" }), // the desk's no to the owner's idea, name +100: wrong by 90
    idea({ symbol: "FICV", origin: "x:@fictional", deskView: "skip" }), // a poster's idea is not the desk's answer to the owner
    idea({ symbol: "FICU", id: "amendment", amends: first.id }), // an amendment is not a new decision
    idea({ symbol: "FICZ", action: "wait", horizonDays: 2 }), // a wait, graded to its passed horizon: index +4, name -10
    idea({ symbol: "FICU", action: "buy", entryCondition: "Fictex results beat", entryNotBefore: "2026-11-03" }), // never confirmed, so a wait
  ];
  const r = refusalSummary(ideas, ideas.map(i => grade(i, getBars)), "2026-11-06", getBars);
  expect(r.all).toEqual({ count: 4, right: 2, hitRatePct: 50, medianExcessPct: -2.5 });
  expect(r["90d"]).toEqual(r.all);
  expect(r["30d"]).toEqual({ count: 3, right: 1, hitRatePct: 33.3, medianExcessPct: -10 });
  expect(r.buyWhen.all).toEqual({ count: 2, right: 2, hitRatePct: 100, medianExcessPct: 12 });
  expect(r.buyWhen["30d"]).toEqual(r.buyWhen.all);
});

test("a buy-when whose condition was met and entered stops counting as a wait, and never counts as a no", () => {
  const graded = grade(confirmedBuyWhen, getBars), none = { count: 0, right: 0, hitRatePct: null, medianExcessPct: null };
  expect(graded.entryGate?.status).toBe("entered");
  const waiting = refusalSummary([confirmedBuyWhen], [], "2026-11-06", getBars);
  expect(waiting.buyWhen.all.count).toBe(1);
  expect(waiting.all).toEqual(none);
  const bought = refusalSummary([confirmedBuyWhen], [graded], "2026-11-06", getBars);
  expect(bought.buyWhen.all).toEqual(none);
  expect(bought.all).toEqual(none);
});

test("writer and reviewer are split into 30 and 90 day call-date windows", () => {
  const findNote: FindCheckNote = file => ({ createdAt: "2026-09-01T00:00:00Z", symbols: ["FICX"], model: file === "check.md" ? "Fictional writer" : "Fictional reviewer" });
  const row = (id: string, createdAt: string, pct: number): Graded => ({ ...idea({ id, createdAt, action: "buy", check: "check.md", review: "review.md", verdict: "agree" }),
    origin: "desk", kind: "stock", sessions: 30, nowPct: pct, nowVsBenchPct: pct, observationEndDate: "2026-11-30", plan: { horizonDate: "2026-11-28" }, checkpoints: {}, pendingEntry: undefined });
  const rows = [row("recent", "2026-11-20T15:00:00Z", 3), row("older", "2026-09-25T15:00:00Z", -2)];
  const voices = summarize(rows, rows, findNote, "2026-11-30", () => []).voices;
  expect(voices.byPeriod["30d"]).toEqual({ writer: { right: 1, n: 1, hitRatePct: 100, sameModelAsWriter: 1 }, reviewer: { right: 1, n: 1, hitRatePct: 100, sameModelAsWriter: 0 } });
  expect(voices.byPeriod["90d"].writer).toEqual({ right: 1, n: 2, hitRatePct: 50, sameModelAsWriter: 2 });
  expect(voices.byPeriod["90d"].reviewer).toMatchObject({ right: 1, n: 2, hitRatePct: 50 });
  expect(voices.writer).toMatchObject({ right: 1, n: 2 });
});

const effortIdeas = [
  idea({ symbol: "FICX", action: "buy", sizePctNav: 2, createdAt: "2026-11-25T10:00:00Z" }),
  idea({ symbol: "FICX", action: "dont_buy", createdAt: "2026-11-27T10:00:00Z" }), // 48 hours later, call changed: a reversal
  idea({ symbol: "FICY", action: "buy", createdAt: "2026-11-20T10:00:00Z" }),
  idea({ symbol: "FICY", action: "dont_buy", createdAt: "2026-11-24T10:00:00Z" }), // 96 hours later: not a reversal
  idea({ symbol: "FICZ", origin: "persona:fictional", action: "buy", sizePctNav: 2, createdAt: "2026-11-26T08:00:00Z" }),
  idea({ symbol: "FICZ", action: "buy", sizePctNav: 3, createdAt: "2026-11-26T20:00:00Z" }), // size up 50%: a reversal
  idea({ symbol: "FICR", action: "buy", sizePctNav: 2, createdAt: "2026-11-26T08:00:00Z" }),
  idea({ symbol: "FICR", action: "buy", sizePctNav: 2.4, createdAt: "2026-11-26T20:00:00Z" }), // size up 20%: not a reversal
  idea({ symbol: "FICQ", origin: "x:@fictional", action: "buy", createdAt: "2026-11-26T08:00:00Z" }),
  idea({ symbol: "FICQ", origin: "x:@otherfiction", action: "buy", deskView: "skip", createdAt: "2026-11-26T09:00:00Z" }), // different posters: left out
];
const notes = [{ createdAt: "2026-11-28T09:00:00Z", bookImpact: "needs-you" as const }, { createdAt: "2026-11-10T09:00:00Z", bookImpact: "needs-you" as const },
  { createdAt: "2026-11-29T09:00:00Z", bookImpact: "plan" as const }];
const now = new Date("2026-11-30T12:00:00Z");

test("reversals count desk calls within 72 hours that changed the call or its size by more than 25%", () => {
  expect(reversals(effortIdeas).map(r => r.symbol)).toEqual(["FICZ", "FICX"]);
});

test("the effort line counts sessions from sessions.json and says so when they were not counted", () => {
  const dataDir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "desk-effort-")); dirs.push(dataDir);
  expect(readSessionCounts(dataDir)).toBeUndefined();
  expect(effortSummary(effortIdeas, notes, undefined, now).last7.line).toBe("Last 7 days: sessions not counted yet, 1 decision asked of the owner, 2 reversals.");
  mkdirSync(join(dataDir, "state"));
  const write = (countedAt: string) => writeFileSync(sessionsFile(dataDir), JSON.stringify({ countedAt, since: "2026-10-16",
    days: { "2026-10-20": { other: 9 }, "2026-11-01": { build: 4 }, "2026-11-25": { "check writer": 3, reviewer: 2 } } }));
  write("2026-11-30T05:00:00Z");
  const effort = effortSummary(effortIdeas, notes, readSessionCounts(dataDir), now);
  expect(effort.last7).toMatchObject({ from: "2026-11-24", sessions: 5, decisionsAsked: 1, reversals: 2, line: "Last 7 days: 5 sessions, 1 decision asked of the owner, 2 reversals." });
  expect(effort.last30.line).toBe("Last 30 days: 9 sessions, 2 decisions asked of the owner, 2 reversals.");
  write("2026-11-20T09:00:00Z");
  expect(effortSummary(effortIdeas, notes, readSessionCounts(dataDir), now).last7.line).toBe("Last 7 days: sessions not counted (last counted Nov 20), 1 decision asked of the owner, 2 reversals.");
});

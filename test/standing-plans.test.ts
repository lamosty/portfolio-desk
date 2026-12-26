import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { standingPlanScores, standingPlanRow, standingPlanStatus } from "../src/calc/standing-plans";
import { standingPlanLedger, type StandingPlan, type PlanEvidence } from "../src/standing-plans";
import type { FlexTrade } from "../src/data/flex";
import type { LiveSnapshot } from "../src/data/ibkr";
import { emptyAgreementsStore, initAgreements } from "../src/agreements";

const series = Array.from({ length: 50 }, (_, i) => ({ date: new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10), close: 10 }));
const plan: StandingPlan = { name: "Synthetic plan", confirmedOn: "2026-01-01", firstWeek: "2026-02-16", instruments: [{ symbol: "DEMOCOIN", currency: "EUR" }, { symbol: "DEMOUSD", currency: "USD" }], scoreSymbol: "DEMOCOIN", averageBars: 2, rankBars: 30, weekStartDay: 1, timeZone: "Europe/Berlin", weeklyBaseAmount: 75, currency: "EUR", goalValue: 12345, table: [{ min: 0, max: 100.0000001, multiplier: 1 }], doneBand: [96, 104] };
const trade = (patch: Partial<FlexTrade> = {}): FlexTrade => ({ date: "2026-02-17", symbol: "DEMOCOIN", underlying: "DEMOCOIN", side: "BUY", quantity: 5, price: 15, currency: "EUR", assetClass: "STK", description: "Synthetic", realizedBase: 0, ...patch });
const evidence = (trades: FlexTrade[] = [], coveredUntil = "2026-02-18"): PlanEvidence => ({ now: "2026-02-18T12:00:00Z", historyBaseCurrency: "EUR", history: { account: undefined, firstTradeDate: undefined, coveredFrom: "2026-01-01", coveredUntil, asOf: "2026-02-18T12:00:00Z", trades, closedLots: [] }, readings: [] });
const week = (e: PlanEvidence) => standingPlanLedger(plan, series, e)[0]!;
const reading = (at: string, quantity = 4, fills: LiveSnapshot["fills"] = []): LiveSnapshot => ({ account: "synthetic-account", fetchedAt: at, accounts: 1, baseCurrency: "EUR", netLiquidation: 23456, totalCash: 100, fx: { USD: 0.8 }, positions: [{ symbol: "DEMOCOIN", secType: "STK", currency: "EUR", quantity, marketPrice: 15, marketValue: quantity * 15, avgCost: 15, unrealizedPnl: 0 }], fills });

test("midpoint rank uses literal tie and extreme results, warmup, rolling window and complete observed bars", () => {
  expect(standingPlanScores(series.slice(0, 30), 2, 30)).toEqual([]);
  expect(standingPlanScores(series.slice(0, 31), 2, 30).at(-1)).toEqual({ date: "2026-01-31", score: 50, readings: 30 });
  const high = [...series.slice(0, 31), { date: "2026-02-01", close: 20 }];
  expect(standingPlanScores(high, 2, 30).at(-1)!.score).toBeCloseTo(98.33333333333333, 10);
  expect(standingPlanScores([...high, { date: "2026-02-02", close: 1, complete: false }], 2, 30)).toEqual(standingPlanScores(high, 2, 30));
  expect(standingPlanScores(series.filter((_, i) => i !== 20), 2, 30).at(-1)).toEqual({ date: "2026-02-19", score: 50, readings: 30 });
  expect(() => standingPlanScores([...series, series[0]!], 2, 30)).toThrow("Invalid standing plan price series.");
});

test("boundaries belong to the next row, with 100 in the sale-review row", () => {
  const table = [{ min: 0, max: 50, multiplier: 4 }, { min: 50, max: 90, multiplier: 0 }, { min: 90, max: 100.0000001, instruction: "review a sale" as const }];
  expect([0, 49.9, 50, 89.9].map(s => standingPlanRow(s, table)?.multiplier)).toEqual([4, 4, 0, 0]);
  expect(standingPlanRow(90, table)?.instruction).toBe("review a sale"); expect(standingPlanRow(100, table)?.instruction).toBe("review a sale");
});

test("complete zero activity is not bought; stale zero activity is unknown, seen purchases count", () => {
  expect(week(evidence()).status).toBe("not bought");
  expect(standingPlanStatus(null, 0, true, [96, 104])).toBe("not bought");
  expect(week(evidence([], "2026-02-17")).status).toBe("unknown");
  // A statement that has not reached today cannot undo a purchase already seen.
  expect(week(evidence([trade()], "2026-02-17")).status).toBe("bought");
  expect(week(evidence([trade()], "2026-02-17")).evidence.statusFromSeenExecutions).toBe(true);
  expect(week(evidence([trade()])).status).toBe("bought");
  expect(week(evidence([trade({ quantity: 1 })])).status).toBe("partly bought");
  expect(standingPlanStatus(75, 72, true, [96, 104])).toBe("bought");
});

test("dollar purchase uses broker FX, missing FX is unavailable, sales and unit roundtrips stay explicit", () => {
  const t = trade({ symbol: "DEMOUSD", currency: "USD", quantity: 5, price: 20, fxRateToBase: 0.8 });
  const w = week(evidence([t])); expect(w.bought).toBe(80); expect(w.status).toBe("bought");
  expect(w.evidence.rateSources).toEqual(["Broker execution-day exchange rate in the trade record."]);
  expect(week(evidence([{ ...t, fxRateToBase: undefined }])).status).toBe("unknown");
  const reversed = week(evidence([trade(), trade({ side: "SELL", price: 14 })]));
  expect([reversed.bought, reversed.sold, reversed.net, reversed.status]).toEqual([75, 70, 5, "not bought"]);
  expect(reversed.units[0]).toEqual({ symbol: "DEMOCOIN", currency: "EUR", bought: 5, sold: 5, net: 0 });
  expect(reversed.activityNote).toBe("Bought and sold again; no net units added to the plan.");
  expect(week(evidence([trade({ side: "SELL" })])).net).toBe(-75);
});

test("saved current-day fills bridge covered history, deduplicate, and state dated FX", () => {
  const fill = { execId: "synthetic-execution", time: "20260218 05:00:00 US/Eastern", symbol: "DEMOUSD", underlying: "DEMOUSD", secType: "STK", side: "BUY", quantity: 5, price: 20, currency: "USD" };
  const e = evidence([], "2026-02-17");
  e.readings = [reading("2026-02-18T11:00:00Z", 4, [fill]), reading("2026-02-18T12:00:00Z", 4, [fill])];
  const w = week(e); expect(w.bought).toBe(80); expect(w.status).toBe("bought"); expect(w.executions).toHaveLength(1);
  expect(w.evidence.rateSources[0]).toContain("Saved account exchange rate");
  e.history!.trades = [trade({ date: "2026-02-18", symbol: "DEMOUSD", currency: "USD", quantity: 5, price: 20, fxRateToBase: 0.8 })]; e.history!.coveredUntil = "2026-02-18";
  expect(week(e).bought).toBe(80);
});

test("undatable matching fills cannot certify empty coverage, while dated and empty evidence stay usable", () => {
  const fill = { execId: "synthetic-undated", time: "20260218 05:00:00", symbol: "DEMOCOIN", underlying: "DEMOCOIN", secType: "STK", side: "BUY", quantity: 5, price: 15, currency: "EUR" };
  const e = evidence([], "2026-02-17");
  e.readings = [reading("2026-02-18T12:00:00Z", 4, [fill])];
  const unknown = week(e);
  expect(unknown.status).toBe("unknown"); expect(unknown.evidence.complete).toBe(false);
  expect(unknown.evidence.missingDays).toEqual(["2026-02-18"]);
  expect(unknown.evidence.note).toContain("no established trading date");
  e.readings = [reading("2026-02-18T12:00:00Z", 4, [{ ...fill, time: "20260218 05:00:00 Unknown/Zone" }])];
  expect(week(e).status).toBe("unknown");
  e.readings = [reading("2026-02-18T12:00:00Z", 4, [{ ...fill, symbol: "UNRELATED" }])];
  expect(week(e).status).toBe("not bought");
  e.readings = [reading("2026-02-18T12:00:00Z", 4, [])];
  expect(week(e).status).toBe("not bought");
  e.readings = [reading("2026-02-18T11:00:00Z", 4, [fill]), reading("2026-02-18T12:00:00Z", 4, [{ ...fill, time: "20260218 05:00:00 US/Eastern" }])];
  const dated = week(e); expect(dated.status).toBe("bought"); expect(dated.bought).toBe(75);
  e.readings = [reading("2026-02-18T12:00:00Z", 4, [fill])];
  e.history!.trades = [trade({ date: "2026-02-17", execId: fill.execId })];
  expect(week(e).status).toBe("bought");
  e.history!.coveredUntil = "2026-02-18"; e.history!.trades = [];
  expect(week(e).status).toBe("not bought");
});

test("holdings fallback reports net estimate without treating unchanged units as proof of no trades", () => {
  const e = evidence([], "2026-02-15"); e.readings = [reading("2026-02-15T20:00:00Z"), reading("2026-02-18T12:00:00Z", 6)];
  const w = week(e); expect(w.status).toBe("unknown"); expect(w.holdingChange!.changes[0]!.estimatedNetValue).toBe(30);
  expect(w.evidence.missingDays).toEqual(["2026-02-16", "2026-02-17"]);
});

async function surface(contents?: string, bars = true, detail = false, agreements: "valid" | "missing" | "corrupt" = "valid") {
  const dir = mkdtempSync(join(tmpdir(), "desk-standing-"));
  try {
    if (agreements === "valid") initAgreements(dir, emptyAgreementsStore(), { actor: "test", source: "invented fixture" });
    if (agreements === "corrupt") writeFileSync(join(dir, "agreements.json"), "{invalid");
    if (contents !== undefined) writeFileSync(join(dir, "standing-plans.json"), contents);
    if (bars) { mkdirSync(join(dir, "market-history")); writeFileSync(join(dir, "market-history/democoin.json"), JSON.stringify({ series: { TRADES: series } })); }
    const proc = Bun.spawn([process.execPath, "-e", `import {withCachedData} from "./src/data/access"; import {whatsNew} from "./src/tools"; const w=await withCachedData(()=>whatsNew({peek:true,detail:${detail}})); console.log(JSON.stringify({plans:w.standingPlans,notes:w.setupNotes}));`], {
      cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH!, HOME: process.env.HOME!, DESK_DATA_DIR: dir, OML_DIR: join(dir, "absent") }, stdout: "pipe", stderr: "pipe" });
    const output = await new Response(proc.stdout).text(); const error = await new Response(proc.stderr).text();
    expect(await proc.exited, error).toBe(0); return JSON.parse(output);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
test("missing and unreadable agreements suppress plan amounts and report unavailable pauses", async () => {
  for (const state of ["missing", "corrupt"] as const) {
    const result = await surface(JSON.stringify([plan]), true, true, state);
    expect(result.plans).toHaveLength(1);
    expect(result.plans[0].pauseUnverified).toBe(true);
    expect(result.plans[0].thisWeek.status).toBe("unverified");
    expect(result.plans[0].thisWeek.scheduled).toBeNull();
    expect(result.plans[0].thisWeek.scheduledPctPortfolio).toBeNull();
    expect(result.plans[0].thisWeek.pageScheduledPctPortfolio).toBeNull();
    expect(result.notes).toContain("Standing plans: the agreements store is unavailable; plan pauses could not be verified and no amount is scheduled.");
  }
}, 30000);
test("whats_new tolerates absent and malformed files, never echoing private malformed content", async () => {
  expect((await surface()).plans).toEqual([]);
  const bad = await surface('{"private-value":"do-not-echo"}'); expect(bad.plans).toEqual([]);
  expect(bad.notes.some((s: string) => s.startsWith("Standing plans setup:"))).toBe(true);
  expect(JSON.stringify(bad)).not.toContain("do-not-echo");
}, 30000);
test("public example validates; absent account and bars are explicit instead of guessed", async () => {
  const w = await surface(readFileSync(join(import.meta.dir, "../config/standing-plans.example.json"), "utf8"), false, true);
  expect(w.plans).toHaveLength(1); expect(w.plans[0].currentScore).toBeNull(); expect(w.plans[0].thisWeek.status).toBe("unknown");
  expect(w.plans[0].goalProgress.value).toBeNull(); expect(w.plans[0].totals.difference).toBeNull();
  expect(w.plans[0].planId).toMatch(/^legacy-[a-f0-9]{64}$/);
  expect(w.plans[0].weeklyBasePctPortfolio).toBeNull();
  expect(w.plans[0].indicativeSteps.rows).toHaveLength(w.plans[0].table.length);
  expect(w.plans[0].thisWeek.purchaseFacts.canConfirmGrossBuyAbsence).toBe(false);
}, 30000);

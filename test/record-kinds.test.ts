import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../src/config";
import { grade, horizonBand, recordByKind, recordKind, type Graded } from "../src/grade";
import type { Idea } from "../src/store";
import type { Bar } from "../src/data/bars";

let root: string, previous: string, benchmark: string, serial = 0;
beforeEach(() => {
  previous = config().dataDir; benchmark = config().benchmark;
  root = mkdtempSync(join(tmpdir(), "desk-record-kinds-"));
  config().dataDir = root; config().benchmark = "SPY";
});
afterEach(() => {
  config().dataDir = previous; config().benchmark = benchmark;
  if (!root.startsWith(join(tmpdir(), "desk-record-kinds-"))) throw new Error("Unexpected fixture directory");
  rmSync(root, { recursive: true });
});
const idea = (extra: Partial<Idea> = {}): Idea => ({ id: `record-${serial++}`, createdAt: "2027-01-04T15:00:00Z", symbol: "FICX",
  action: "buy", direction: "long", origin: "desk", source: "interactive", horizonDays: 30, thesis: "Synthetic case.", ...extra });
const observed = (i: Idea, extra: Partial<Graded> = {}): Graded => ({ id: i.id, symbol: i.symbol, action: i.action, direction: i.direction,
  origin: i.origin ?? "desk", createdAt: i.createdAt, source: i.source, kind: "stock", sessions: 40, checkpoints: {},
  observationDate: "2027-01-04", plan: { horizonDate: "2027-02-03", horizon: { date: "2027-02-03", pct: 5, vsBenchPct: -3 } }, nowPct: 9, nowVsBenchPct: -7, ...extra });
// The fund gains 2% between the synthetic entry and horizon closes. The recorded vsBenchPct disagrees on purpose: it must never be read.
const fund = (symbol: string): Bar[] => symbol === "QQQ" ? [{ date: "2027-01-04", close: 100 }, { date: "2027-02-01", close: 102 }, { date: "2027-02-03", close: 102 }] : [];
const summary = (ideas: Idea[], grades = ideas.map(i => observed(i))) => recordByKind(ideas, grades, "2029-01-01", fund);
// Different companies (and days), with the calls split over two months so that neither supplies more than half.
const spread = (n: number, extra: Partial<Idea> = {}) => Array.from({ length: n }, (_, k) => idea({ symbol: `FIC${k}`,
  createdAt: `2027-0${1 + k % 2}-${String(1 + Math.floor(k / 2)).padStart(2, "0")}T15:00:00Z`, ...extra }));
const planFixture = (symbol: string) => ({ name: "Synthetic plan", confirmedOn: "2027-01-01", firstWeek: "2027-01-04", weekStartDay: 1,
  instruments: [{ symbol, currency: "USD" }], scoreSymbol: "QQQ", averageBars: 20, rankBars: 30,
  weeklyBaseAmount: 100, currency: "USD", timeZone: "UTC", doneBand: [90, 110], table: [{ min: 0, max: 100.0000001, multiplier: 1 }] });

test("classifies each decision kind and gives funds priority over ordinary calls", () => {
  expect(recordKind(idea(), undefined, new Set())).toBe("buy_add");
  expect(recordKind(idea({ action: "trim" }), undefined, new Set())).toBe("sell_trim");
  expect(recordKind(idea({ origin: "owner", action: "sell", deskView: "wait" }), undefined, new Set())).toBe("keep");
  expect(recordKind(idea({ action: "hold" }), undefined, new Set())).toBe("keep");
  expect(recordKind(idea({ origin: "owner", deskView: "skip" }), undefined, new Set())).toBe("dont_buy");
  expect(recordKind(idea({ symbol: "SPY", action: "long_put", direction: "short" }), undefined, new Set(["SPY"]))).toBe("hedge");
  expect(recordKind(idea({ symbol: "QQQ" }), undefined, new Set(["QQQ"]))).toBe("deploy");
  expect(recordKind(idea({ stageFraction: .5 }), undefined, new Set())).toBe("deploy");
  expect(recordKind(idea({ symbol: "SQQQ" }), undefined, new Set())).toBe("hedge");
  expect(recordKind(idea({ symbol: "VIX", action: "long_call" }), undefined, new Set())).toBe("hedge");
  expect(recordKind(idea({ symbol: "XLK", action: "short", direction: "short", origin: "owner" }), undefined, new Set())).toBe("hedge");
  for (const origin of ["x:@synthetic", "youtube:synthetic"]) expect(recordKind(idea({ origin, stageFraction: .5 }), undefined, new Set())).toBeUndefined();
  expect(recordKind(idea({ action: "withdrawn" }), undefined, new Set())).toBeUndefined();
  expect(recordKind(idea({ origin: "owner", action: "hold" }), undefined, new Set())).toBeUndefined();
  expect(recordKind(idea({ symbol: "SPY", action: "sell", direction: "short" }), undefined, new Set(["SPY"]))).toBe("deploy");
  expect(recordKind(idea({ symbol: "IWM", action: "trim" }))).toBe("deploy");
});

test("standing-plan instruments are read at run time, without a public symbol list", () => {
  const plan = planFixture("FICY");
  writeFileSync(join(root, "standing-plans.json"), JSON.stringify([plan]));
  expect(recordKind(idea({ symbol: "FICY" }))).toBe("deploy");
  writeFileSync(join(root, "standing-plans.json"), JSON.stringify([{ ...plan, instruments: [{ symbol: "FICZ", currency: "USD" }] }]));
  expect(recordKind(idea({ symbol: "FICY" }))).toBe("buy_add");
  expect(recordKind(idea({ symbol: "FICZ" }))).toBe("deploy");
});

test("splits calendar-day bands and uses horizon maturity or 20 observed sessions", () => {
  expect([undefined, 0, 45, 46, 365, 366].map(horizonBand)).toEqual(["none", "none", "weeks", "months", "months", "years"]);
  const ideas = [45, 46, 365, 366, 0, 0, 30].map(horizonDays => idea({ horizonDays }));
  const grades = ideas.map((i, n) => observed(i, n === 4 ? { plan: { horizon: { date: "2027-02-01", pct: 5, vsBenchPct: -3 } }, sessions: 20 } : n === 5 ? { plan: {}, sessions: 19 }
    : n === 6 ? { plan: { horizonDate: "2027-02-03" }, observationEndDate: "2027-02-02", sessions: 100 } : {}));
  const rows = summary(ideas, grades).buy_add;
  expect(rows.all).toMatchObject({ matured: 5, right: 5, open: 2 });
  expect(rows.weeks).toMatchObject({ matured: 1, open: 1 });
  expect(rows.months.matured).toBe(2); expect(rows.years.matured).toBe(1);
  expect(rows.none).toMatchObject({ matured: 1, open: 1 });
  expect(rows.weeks.avgExcessPct).toBe(3);
  // Later bars do not replace the missing recorded horizon close.
  const missing = idea();
  expect(summary([missing], [observed(missing, { plan: { horizonDate: "2027-02-03" }, observationEndDate: "2027-03-01" })]).buy_add.all)
    .toMatchObject({ matured: 0, right: 0, open: 1 });
});

test("each failed lean condition is ordered, zero loses, and a measured edge earns a lean", () => {
  const run = (xs: number[], ideas = spread(xs.length)) =>
    summary(ideas, ideas.map((i, n) => observed(i, { plan: { horizonDate: "2027-02-03", horizon: { date: "2027-02-03", pct: xs[n]! + 2, vsBenchPct: -xs[n]! } } }))).buy_add;
  expect(run(Array(19).fill(5)).weeks.reason).toBe("too few different companies");
  expect(run([...Array(10).fill(5), ...Array(10).fill(-1)]).weeks.reason).toBe("right about half the time");
  expect(run([...Array(16).fill(.1), ...Array(4).fill(-10)]).weeks.reason).toBe("behind the index on average");
  const earned = run(Array(20).fill(3));
  expect(earned.weeks).toMatchObject({ matured: 20, names: 20, right: 20, hitRatePct: 100, avgExcessPct: 3, medianExcessPct: 3, coinFlip: false });
  expect(earned.months.coinFlip).toBe(true);
  expect(earned.weeks.line).toBe("Buy and add calls, weeks: 20 graded, right 100% of the time, 3.0 points ahead of the Nasdaq 100 fund on average. Lean earned.");
  expect(run(Array(20).fill(0)).weeks.right).toBe(0);
  expect(run([1, 2, 8, 20]).weeks.medianExcessPct).toBe(5);
  // Forty winning calls on nineteen companies are still nineteen companies.
  const repeats = run(Array(40).fill(3), spread(40).map((i, k) => ({ ...i, symbol: `FIC${k % 19}` }))).weeks;
  expect(repeats).toMatchObject({ matured: 40, names: 19, coinFlip: true, reason: "too few different companies" });
  expect(repeats.line).toContain("40 graded on 19 companies, right 100%");
});

test("the hit-rate bound counts companies, so repeat calls add no certainty", () => {
  const run = (calls: number) => {
    const ideas = spread(calls).map((i, k) => ({ ...i, symbol: `FIC${k % 20}` }));
    return summary(ideas, ideas.map((i, k) => observed(i, { plan: { horizonDate: "2027-02-03", horizon: { date: "2027-02-03", pct: k % 10 < 6 ? 12 : 1, vsBenchPct: 0 } } }))).buy_add.weeks;
  };
  // Sixty percent right of twenty companies is near half; eighty calls on the same twenty change nothing.
  for (const calls of [20, 40]) expect(run(calls)).toMatchObject({ matured: calls, names: 20, hitRatePct: 60, reason: "right about half the time" });
});

test("a month that supplies more than half of the calls earns no lean, by the New York call date", () => {
  const run = (january: number, at = "2027-01-04T15:00:00Z") => summary(Array.from({ length: 24 }, (_, k) => idea({ symbol: `FIC${k}`,
    createdAt: k < january ? at : "2027-02-10T15:00:00Z" }))).buy_add.weeks;
  expect(run(12)).toMatchObject({ matured: 24, names: 24, right: 24, coinFlip: false });
  expect(run(13)).toMatchObject({ matured: 24, names: 24, right: 24, coinFlip: true, reason: "most calls from one month" });
  expect(run(13).line).toEndWith("Coin flip: 13 of the 24 were made in one month.");
  // Two in the morning UTC on the first of February is still January in New York.
  expect(run(13, "2027-02-01T02:00:00Z").reason).toBe("most calls from one month");
});

test("independent calls and settled option returns share the voice exclusions", () => {
  const a = idea(), amendment = idea({ amends: a.id }), withdrawn = idea({ action: "withdrawn" }), pending = idea({ action: "long_call" }),
    activated = idea({ amends: pending.id, action: "long_call" }), model = idea({ action: "long_call" });
  const ideas = [a, amendment, withdrawn, pending, activated, model];
  const option = { kind: "option" as const, option: { expiry: "2027-02-19", status: "settled" as const, returnOnRiskPct: 40 } };
  const rows = summary(ideas, [observed(a), observed(amendment, { amends: a.id }), observed(withdrawn),
    observed(pending, { kind: "option", pendingEntry: { condition: "traded", conditionDate: "2027-01-05", fillBy: "2027-01-15", pricedAmendment: activated.id, note: "Synthetic entry." } }),
    observed(activated, { ...option, amends: pending.id }), observed(model, { ...option, option: { ...option.option, modelPriced: true } })]).buy_add.all;
  expect(rows).toMatchObject({ matured: 2, right: 2, open: 0, avgExcessPct: 3, medianExcessPct: 3, benchmarkCount: 1, optionOnly: 1 });
  expect(rows.line).toContain("1 option call counted for right or wrong only.");
  const open = summary([pending], [observed(pending, { kind: "option", option: { expiry: "2027-02-19", status: "open" } })]);
  expect(open.buy_add.all).toMatchObject({ matured: 0, open: 1 });
});

test("option gains cannot turn a negative index average into an earned edge", () => {
  const shares = idea(), options = spread(20, { action: "long_call" });
  const row = summary([shares, ...options.slice(0, 19)], [observed(shares, { plan: { horizonDate: "2027-02-03", horizon: { date: "2027-02-03", pct: -3, vsBenchPct: 5 } } }),
    ...options.slice(0, 19).map(i => observed(i, { kind: "option", option: { expiry: "2027-02-19", status: "settled", returnOnRiskPct: 500 } }))]).buy_add.all;
  expect(row).toMatchObject({ matured: 20, right: 19, avgExcessPct: -5, medianExcessPct: -5, coinFlip: true, reason: "behind the index on average", optionOnly: 19 });
  const only = summary(options, options.map(i => observed(i, { kind: "option", option: { expiry: "2027-02-19", status: "settled", returnOnRiskPct: 500 } }))).buy_add.all;
  expect(only).toMatchObject({ matured: 20, right: 20, avgExcessPct: null, medianExcessPct: null, benchmarkCount: 0, coinFlip: true, reason: "no measured index comparison" });
  expect(only.line).not.toContain("behind the index");
  const fundOptions = options.map(i => ({ ...i, symbol: "SPY" }));
  const timing = summary(fundOptions, fundOptions.map(i => observed(i, { kind: "option", option: { expiry: "2027-02-19", status: "settled", returnOnRiskPct: 500 } }))).deploy.all;
  expect(timing).toMatchObject({ matured: 20, right: 20, coinFlip: true, reason: "no measured timing return" });
  expect(timing.line).not.toContain("lost on average");
});

const dates = Array.from({ length: 65 }, (_, n) => new Date(Date.UTC(2027, 0, 4 + n)).toISOString().slice(0, 10))
  .filter(date => ![0, 6].includes(new Date(date).getUTCDay()));
const history = (index = "SPY") => (symbol: string): Bar[] => dates.map((date, n) => ({ date, close: 100 + n * (symbol === index ? 1 : 2) }));

test("keep observes holding the name, while market timing uses fund return on each side", () => {
  const keep = idea({ origin: "owner", action: "sell", deskView: "skip" }), go = idea({ symbol: "SPY" }), wait = idea({ symbol: "QQQ", action: "wait", deskView: "wait" }), sale = idea({ symbol: "SPY", action: "sell", direction: "short" });
  // Both funds rise at half the pace of the names.
  const get = (symbol: string) => history(symbol === "QQQ" ? "QQQ" : "SPY")(symbol), ideas = [keep, go, wait, sale], rows = recordByKind(ideas, ideas.map(i => grade(i, get)), "2027-03-10", get);
  expect(rows.keep.all).toMatchObject({ matured: 1, right: 1 });
  expect(rows.deploy.all).toMatchObject({ matured: 3, right: 1, avgExcessPct: null, benchmarkCount: 0 });
  expect(rows.deploy.all.line).toStartWith("Market timing (putting cash in or taking it out)");
  expect(recordByKind([go], [grade(go, get)], "2027-03-10", get).deploy.all.avgTimingPct).toBeGreaterThan(0);
  expect(recordByKind([wait], [grade(wait, get)], "2027-03-10", get).deploy.all.avgTimingPct).toBeLessThan(0);
  expect(recordByKind([sale], [grade(sale, get)], "2027-03-10", get).deploy.all.avgTimingPct).toBeLessThan(0);
  const legacy = idea({ horizonDays: 0 }), recorded = grade(legacy, get, undefined, { recordHorizon: true });
  expect(recorded.plan?.horizon?.date).not.toBe(recorded.observationEndDate);
  expect(recordByKind([legacy], [recorded], "2027-03-10", get).buy_add.none.matured).toBe(1);
});

test("market timing earns a lean from signed timing returns, with a timing loss reason", () => {
  const run = (xs: number[]) => {
    const ideas = spread(xs.length, { symbol: "SPY", action: "sell", direction: "short" });
    const grades = ideas.map(i => observed(i));
    return recordByKind(ideas, grades, "2029-01-01", fund, i => observed(i, {
      plan: { horizonDate: "2027-02-03", horizon: { date: "2027-02-03", pct: -xs[ideas.findIndex(x => x.id === i.id)]!, vsBenchPct: 0 } },
    })).deploy.weeks;
  };
  const earned = run(Array(20).fill(3));
  expect(earned).toMatchObject({ matured: 20, right: 20, avgTimingPct: 3, benchmarkCount: 0, avgExcessPct: null, coinFlip: false });
  expect(earned.line).toContain("3.0% in favour of the market timing call on average. Lean earned.");
  const lost = run([...Array(16).fill(.1), ...Array(4).fill(-10)]);
  expect(lost).toMatchObject({ matured: 20, right: 16, coinFlip: true, reason: "timing calls lost on average" });
  expect(lost.line).not.toContain("behind the index");
  // Every call on one fund: the days are the sample, and one day's calls are one sample.
  const sameDay = Array.from({ length: 20 }, () => idea({ symbol: "SPY", action: "sell", direction: "short" }));
  expect(recordByKind(sameDay, sameDay.map(i => observed(i)), "2029-01-01", fund, i => observed(i, { plan: { horizonDate: "2027-02-03", horizon: { date: "2027-02-03", pct: -3, vsBenchPct: 0 } } })).deploy.weeks)
    .toMatchObject({ matured: 20, names: 1, reason: "too few different days" });
});

test("shares and sales are measured against the Nasdaq 100 fund, not the configured benchmark", () => {
  const buy = idea(), sale = idea({ action: "sell", direction: "short" });
  const rows = summary([buy, sale], [observed(buy), observed(sale, { plan: { horizonDate: "2027-02-03", horizon: { date: "2027-02-03", pct: 5, vsBenchPct: -3 } } })]);
  expect(rows.buy_add.all.avgExcessPct).toBe(3); // up 5 against the fund's 2
  expect(rows.sell_trim.all.avgExcessPct).toBe(7); // the name fell 5 while the fund rose 2
  expect(recordByKind([buy], [observed(buy)], "2029-01-01", () => []).buy_add.all).toMatchObject({ matured: 0, open: 0 });
});

test("a no is measured against the Nasdaq 100 fund whatever the benchmark, and waits for maturity", () => {
  // The configured benchmark stays SPY and rises as fast as the name; only QQQ lags it.
  const i = idea({ origin: "owner", deskView: "skip" }), get = history("QQQ"), g = grade(i, get);
  const no = recordByKind([i], [g], "2027-03-10", get).dont_buy.all;
  expect(no).toMatchObject({ matured: 1, right: 0 });
  expect(no.avgExcessPct).toBeLessThan(0);
  expect(no.line).toContain("behind the Nasdaq 100 fund on average");
  expect(recordByKind([i], [g], "2027-01-20", get).dont_buy.all).toMatchObject({ matured: 0, open: 1 });
  expect(recordKind(i, { ...g, fill: "filled" })).toBe("buy_add");
  expect(recordKind(i, { ...g, entryGate: { status: "entered", fillBy: "2027-01-20", priceObservations: [] } })).toBe("buy_add");
  const equal = (symbol: string) => history()("SPY");
  expect(recordByKind([i], [g], "2027-03-10", equal).dont_buy.all).toMatchObject({ matured: 1, right: 0, avgExcessPct: 0 });
});

test("desk-family refusals share never-entered routing and entered conditionals follow direction", () => {
  for (const origin of ["desk", undefined, "persona:synthetic", "owner"]) for (const action of ["skip", "dont-buy", "wait", "buy-when"]) {
    const i = idea({ origin, action });
    expect(recordKind(i)).toBe(action === "wait" || action === "buy-when" ? "buy_when" : "dont_buy");
    expect(recordKind(i, observed(i, { fill: "filled" }))).toBe("buy_add");
  }
  for (const origin of ["desk", undefined, "persona:synthetic", "owner"]) {
    const i = idea({ origin, action: "sell", direction: "short", deskView: "wait", entryMin: 110 });
    expect(recordKind(i, observed(i, { fill: "filled" }))).toBe("sell_trim");
  }
  const get = history(), i = idea({ action: "buy-when" }), rows = recordByKind([i], [grade(i, get)], "2027-03-10", get);
  expect(rows.buy_when.all).toMatchObject({ matured: 1, right: 0 });
  expect(rows.buy_when.all.line).toStartWith("Buy only when calls that never bought, all horizons: 1 graded");
  expect(rows.dont_buy.all).toMatchObject({ matured: 0, open: 0 });
});

test("a repeated no on a name counts once until the first has run its course, per horizon band", () => {
  const get = history(), no = (day: string, horizonDays: number, extra: Partial<Idea> = {}) => idea({ action: "dont_buy", createdAt: `2027-${day}T15:00:00Z`, horizonDays, ...extra });
  const count = (ideas: Idea[]) => { const { all, weeks, months } = recordByKind(ideas, ideas.map(i => grade(i, get)), "2027-03-10", get).dont_buy; return [all, weeks, months].map(r => r.matured + r.open); };
  expect(count([no("01-04", 14), no("01-11", 14)])).toEqual([1, 1, 0]);
  expect(count([no("01-11", 14), no("01-04", 14)])).toEqual([1, 1, 0]); // log order doesn't matter
  expect(count([no("01-04", 14), no("01-19", 14)])).toEqual([2, 2, 0]); // a new no after the first ended
  expect(count([no("01-04", 14), no("01-11", 90)])).toEqual([2, 1, 1]); // another horizon is another question
  expect(count([no("01-04", 14), no("01-11", 14, { symbol: "FICY" })])).toEqual([2, 2, 0]);
  expect(count([no("01-04", 14), no("01-11", 14, { action: "wait" })])).toEqual([1, 1, 0]); // a wait is another kind
});

test("category reads suppress observation and bar-cache writes in cached-data mode", async () => {
  mkdirSync(join(root, "notes"));
  mkdirSync(join(root, "market-history"));
  for (const symbol of ["FICX", "SPY", "QQQ"]) writeFileSync(join(root, "market-history", `${symbol.toLowerCase()}.json`), JSON.stringify({ series: { TRADES: history()(symbol) } }));
  writeFileSync(join(root, "ideas.jsonl"), JSON.stringify(idea()) + "\n");
  const { savedRecordByKind } = await import("../src/tools/scoreboard");
  const { readdirSync } = await import("node:fs");
  const before = readdirSync(root).sort();
  const first = savedRecordByKind();
  expect(first.buy_add.all.matured).toBe(0);
  expect(savedRecordByKind()).toBe(first);
  const file = join(root, "ideas.jsonl");
  utimesSync(file, new Date(), new Date(Date.now() + 2000));
  const changedTime = savedRecordByKind();
  expect(changedTime).not.toBe(first);
  writeFileSync(file, JSON.stringify(idea({ action: "trim" })) + "\n" + JSON.stringify(idea()) + "\n");
  let latest = savedRecordByKind();
  expect(latest).not.toBe(changedTime);
  const source = join(root, "market-history", "ficx.json");
  utimesSync(source, new Date(), new Date(Date.now() + 3000));
  const priceChange = savedRecordByKind();
  expect(priceChange).not.toBe(latest);
  latest = priceChange;
  mkdirSync(join(root, "grades"));
  const retained = join(root, "grades", "synthetic-unused.json");
  writeFileSync(retained, JSON.stringify({ version: 2, stock: [], benchmark: [] }));
  const newEvidence = savedRecordByKind();
  expect(newEvidence).not.toBe(latest);
  utimesSync(retained, new Date(), new Date(Date.now() + 4000));
  expect(savedRecordByKind()).not.toBe(newEvidence);
  const beforePlan = savedRecordByKind();
  writeFileSync(join(root, "standing-plans.json"), "[]");
  expect(savedRecordByKind()).not.toBe(beforePlan);
  const afterPlan = savedRecordByKind();
  utimesSync(join(root, "standing-plans.json"), new Date(), new Date(Date.now() + 5000));
  expect(savedRecordByKind()).not.toBe(afterPlan);
  expect(readdirSync(root).sort()).toEqual([...before, "grades", "standing-plans.json"].sort());
});

test("same-day saved horizon and standing-plan updates reach the next record read", async () => {
  mkdirSync(join(root, "market-history"));
  const i = idea({ createdAt: "2026-01-04T15:00:00Z" });
  const stock = history()("FICX").map(b => ({ ...b, date: b.date.replace("2027", "2026") }));
  const benchmark = history()("SPY").map(b => ({ ...b, date: b.date.replace("2027", "2026") }));
  const source = join(root, "market-history", "ficx.json");
  writeFileSync(source, JSON.stringify({ series: { TRADES: stock } }));
  for (const file of ["spy.json", "qqq.json"]) writeFileSync(join(root, "market-history", file), JSON.stringify({ series: { TRADES: benchmark } }));
  writeFileSync(join(root, "ideas.jsonl"), JSON.stringify(i) + "\n");
  const { savedRecordByKind } = await import("../src/tools/scoreboard");
  const first = savedRecordByKind();
  expect(first.buy_add.all.matured).toBe(1);
  writeFileSync(source, JSON.stringify({ series: { TRADES: stock.filter(b => b.date !== "2026-02-03") } }));
  expect(savedRecordByKind().buy_add.all).toMatchObject({ matured: 0, open: 1 });
  mkdirSync(join(root, "grades"));
  writeFileSync(join(root, "grades", `${i.id}.json`), JSON.stringify({ version: 2, stock, benchmark }));
  expect(savedRecordByKind().buy_add.all.matured).toBe(1);
  writeFileSync(join(root, "standing-plans.json"), JSON.stringify([planFixture("FICX")]));
  expect(savedRecordByKind().deploy.all.matured).toBe(1);
  expect(savedRecordByKind().buy_add.all.matured).toBe(0);
  writeFileSync(join(root, "standing-plans.json"), JSON.stringify([planFixture("FICY")]));
  expect(savedRecordByKind().buy_add.all.matured).toBe(1);
  expect(savedRecordByKind().deploy.all.matured).toBe(0);
});

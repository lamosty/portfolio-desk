import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Bar } from "../src/data/bars";
import { expectedHistorySessions } from "../src/data/volume";
import { DEFAULT_LEADERS_THRESHOLDS, LEADERS_DISCLAIMER, leadersEngine, leadersThresholds, markLeadersFlags, readLeadersSessions, readLeadersView, saveLeadersSession,
  type LeadersInput, type LeadersRow, type LeadersSession, type LeadersThresholds } from "../src/leaders";
import { leadersMoveLegs, runLeadersWatch } from "../scripts/leaders-watch";

const now = "2026-12-02T03:00:00Z";
const fixtureDates = (from: string) => {
  const observed: string[] = [];
  for (let t = Date.parse(from); t <= Date.parse("2026-12-01"); t += 864e5) if (![0, 6].includes(new Date(t).getUTCDay())) observed.push(new Date(t).toISOString().slice(0, 10));
  return expectedHistorySessions(observed, "2026-12-01", from);
};
const dates = fixtureDates("2025-01-02");
const bars = (fn = (i: number) => 100 + i / 10, ds = dates): Bar[] => ds.map((date, i) => ({ date, close: fn(i), volume: i % 2 ? 200 : 100,
  complete: true, provenance: { source: "fixture", currency: "USD", session: "regular", adjustment: "split-adjusted" } }));
const stocks = (symbols: string[]) => symbols.map(symbol => ({ symbol, held: false, watchlist: false, universe: true }));
const fixture = (): LeadersInput => ({ now, histories: new Map([["QQQ", bars(() => 100)], ["SPY", bars(() => 100)],
  ["FICX", bars(i => 100 + i / 3)], ["FICY", bars(i => 100 + i / 10)], ["FICZ", bars(i => 200 - i / 10)]]),
  groups: [{ key: "one", name: "One", members: ["FICX", "FICY"] }, { key: "two", name: "Two", members: ["FICY", "FICZ"] }],
  stocks: stocks(["FICX", "FICY", "FICZ"]), assets: [] });
const latest = (input = fixture(), threshold: LeadersThresholds = DEFAULT_LEADERS_THRESHOLDS) => leadersEngine(input, threshold).at(dates.at(-1)!, false)!;
const row = (session: LeadersSession, key: string, kind = "stock") => session.rows.find(r => r.kind === kind && r.key === key)!;
const has = (r: LeadersRow, flag: string) => r.flags.some(f => f.flag === flag);
const scratch = () => mkdtempSync(join(tmpdir(), "desk-leaders-test-"));
const observation = (date: string, rows: LeadersRow[] = []): LeadersSession => ({ version: 1, asOf: date, observedAt: now, membershipBasis: "fictional fixture", rows });
const flagRow = (key = "FICX", held = true, percentile = 50): LeadersRow => ({ key, symbol: key, name: key, kind: "stock", held, watchlist: false, universe: true,
  metrics: { percentile60d: percentile }, flags: [{ flag: "leader", direction: "buy", isNew: true, since: dates.at(-5)! }] });

test("plain returns, benchmark excess and all-theme distinct-member median have an independent reference", () => {
  const input = fixture(), s = latest(input), m = row(s, "FICY").metrics;
  const ret = (symbol: string, n: number) => { const bs = input.histories.get(symbol)!; return (bs.at(-1)!.close / bs.at(-n - 1)!.close - 1) * 100; };
  const median = ["FICX", "FICY", "FICZ"].map(s => ret(s, 60)).sort((a, b) => a - b)[1]!;
  expect(m.return20d).toBeCloseTo(ret("FICY", 20), 3);
  expect(m.excessQqq60d).toBeCloseTo(ret("FICY", 60), 3);
  expect(m.groupExcess60d).toBeCloseTo(ret("FICY", 60) - median, 3);
  expect(m.groupNames).toEqual(["One", "Two"]);
  expect(row(s, "FICX").metrics.percentile60d).toBe(100);
  expect(row(s, "FICY").metrics.percentile60d).toBe(50);
  expect(row(s, "FICZ").metrics.percentile60d).toBe(0);
  expect(has(row(s, "FICX"), "leader")).toBe(true);
  expect(has(row(s, "FICZ"), "laggard")).toBe(true);
  expect(has(row(s, "one", "group"), "top3")).toBe(true);
});

test("historical output is identical with future prices removed, including weekly measures", () => {
  const full = fixture(), date = dates.at(-25)!, short = { ...full, histories: new Map([...full.histories].map(([key, bs]) => [key, bs.filter(b => b.date <= date)])) };
  expect(leadersEngine(full).at(date, false)).toEqual(leadersEngine(short).at(date, false));
  const engine = leadersEngine(full), filtered = engine.at(date, false, new Set(["stock:FICX", "group:one"]))!;
  expect(filtered.rows).toEqual(engine.at(date, false)!.rows.filter(r => r.key === "FICX" || r.key === "one"));
});

test("missing closes, incomplete sessions, duplicate dates and currency or basis changes do not fabricate windows", () => {
  const transforms: ((bs: Bar[]) => Bar[])[] = [
    bs => bs.filter((_, i) => i !== bs.length - 10),
    bs => bs.map((b, i) => i === bs.length - 10 ? { ...b, complete: false } : b),
    bs => [...bs, bs.at(-10)!],
    bs => bs.map(b => ({ ...b, provenance: { ...b.provenance!, currency: "EUR" } })),
    bs => bs.map((b, i) => ({ ...b, provenance: { ...b.provenance!, adjustment: i < bs.length - 10 ? "split-adjusted" : "raw" } })),
  ];
  for (const transform of transforms) {
    const input = fixture(); input.histories.set("FICX", transform(input.histories.get("FICX")!));
    const r = row(latest(input), "FICX"); expect(r.metrics.return20d).toBeUndefined(); expect(r.metrics.percentile60d).toBeUndefined();
    expect(has(r, "leader")).toBe(false); expect(has(r, "accumulation")).toBe(false);
  }
  const input = fixture(); input.histories.set("FICX", input.histories.get("FICX")!.slice(0, -1));
  expect(row(latest(input), "FICX").flags).toEqual([]);
  expect(row(latest(input), "FICX").unavailable).toBeDefined();
});

test("volume uses actual up and down days, and replay window variants use the requested window", () => {
  const input = fixture(); input.histories.set("FICX", bars(i => 100 + (i % 2 ? 2 : 0)));
  const r = row(latest(input), "FICX");
  expect(r.metrics.volumeRatio50).toBe(2); expect(has(r, "accumulation")).toBe(true); expect(has(r, "distribution")).toBe(false);
  input.histories.set("FICX", input.histories.get("FICX")!.map((b, i) => ({ ...b, volume: i % 2 ? 100 : 200 })));
  expect(row(latest(input), "FICX").metrics.volumeRatio50).toBe(.5);
  expect(has(row(latest(input), "FICX"), "distribution")).toBe(true);
  const variant = leadersThresholds({ accumulationWindow: 20, accumulationRatio: 2.01, steadyMarks: 3, riserSessions: 10, rsLookback: 126 });
  const v = row(latest(input, variant), "FICX"); expect(has(v, "accumulation")).toBe(false); expect(v.metrics.percentileWeeklyMarks).toHaveLength(3);
  expect(() => leadersThresholds({ steadyMarks: 1 })).toThrow(); expect(() => leadersThresholds({ unknown: 20 })).toThrow(); expect(() => leadersThresholds({ riserSessions: 1.5 })).toThrow();
});

test("200-day crossing needs twenty prior opposite closes and fires only on the crossing", () => {
  const input = fixture(), n = dates.length;
  input.histories.set("FICX", bars(i => i === n - 1 ? 300 : 300 - i / 3));
  expect(has(row(latest(input), "FICX"), "trend-regain")).toBe(true);
  input.histories.set("FICX", bars(i => i >= n - 2 ? 300 : 300 - i / 3));
  expect(has(row(latest(input), "FICX"), "trend-regain")).toBe(false);
  input.histories.set("FICX", bars(i => i === n - 1 ? 50 : 100 + i / 3));
  expect(has(row(latest(input), "FICX"), "trend-break")).toBe(true);
});

test("tuned relative-strength high removes the stock gap while the mirrored low stays fixed", () => {
  const input = fixture(), n = dates.length, step = (i: number) => Math.max(0, i - (n - 100));
  input.histories.set("FICX", bars(i => 200 - step(i) / 2));
  input.histories.set("QQQ", bars(i => 200 - step(i)));
  let r = row(latest(input), "FICX"); expect(has(r, "rs-high")).toBe(true); expect(r.metrics.rsHighWindow).toBe(126);
  expect(r.metrics.priceDrawdown252Pct).toBeCloseTo(-24.75, 3);
  expect(has(row(latest(input, leadersThresholds({ rsPriceGapPct: 25 })), "FICX"), "rs-high")).toBe(true);
  input.histories.set("FICX", bars(i => 200 + step(i) / 2)); input.histories.set("QQQ", bars(i => 200 + step(i)));
  r = row(latest(input), "FICX"); expect(has(r, "rs-low")).toBe(true); expect(r.metrics.rsLowWindow).toBe(252);
  expect(has(row(latest(input, leadersThresholds({ rsPriceGapPct: 25 })), "FICX"), "rs-low")).toBe(false);
});

test("126-session stock and theme highs can precede a 252-session high; fund groups keep the fixed rule", () => {
  const input = fixture(), n = dates.length;
  const setPrices = (fn: (i: number) => number) => { for (const symbol of ["FICX", "FICY", "FICF"]) input.histories.set(symbol, bars(fn)); };
  setPrices(i => i < n - 150 ? 200 : 100 + (i - (n - 150)) / 3);
  input.groups = [{ key: "theme", name: "Theme with a fund proxy", members: ["FICY"], etf: "FICF" },
    { key: "fund", name: "Fund group", members: ["FICF"], basis: "fund" }];
  let s = latest(input);
  for (const r of [row(s, "FICX"), row(s, "theme", "group")]) {
    expect(has(r, "rs-high")).toBe(true); expect(r.metrics.rsHighWindow).toBe(126);
  }
  expect(has(row(s, "fund", "group"), "rs-high")).toBe(false);
  s = latest(input, leadersThresholds({ rsHighLookback: 252, rsHighPriceGapPct: 5 }));
  expect(has(row(s, "FICX"), "rs-high")).toBe(false); expect(has(row(s, "theme", "group"), "rs-high")).toBe(false);

  // At an absolute price high the tuned rule still fires, while the fixed fund
  // rule requires the same five-percent gap as before.
  setPrices(i => 100 + i / 10); s = latest(input);
  expect(has(row(s, "FICX"), "rs-high")).toBe(true); expect(has(row(s, "theme", "group"), "rs-high")).toBe(true);
  expect(has(row(s, "fund", "group"), "rs-high")).toBe(false);

  const step = (i: number) => Math.max(0, i - (n - 100));
  setPrices(i => 200 - step(i) / 2); input.histories.set("QQQ", bars(i => 200 - step(i)));
  const fund = row(latest(input), "fund", "group");
  expect(has(fund, "rs-high")).toBe(true); expect(fund.metrics.rsHighWindow).toBe(252);
});

test("tuned highs require complete price history and reject gaps inside the 126-session line", () => {
  const input = fixture(); input.groups = [];
  input.histories.set("FICX", bars().slice(-251));
  expect(has(row(latest(input), "FICX"), "rs-high")).toBe(false);
  input.histories.set("FICX", bars());
  input.histories.set("QQQ", bars(() => 100).filter((_, i) => i !== dates.length - 100));
  expect(has(row(latest(input), "FICX"), "rs-high")).toBe(false);
  expect(() => leadersThresholds({ rsHighLookback: 1.5 })).toThrow();
});

test("riser and quiet climb use independent rank marks, and flat marks fail the strict climb", () => {
  const input = fixture(), n = dates.length, peers = [1, 10, 20, 30, 40, 50, 60, 70, 80, 90];
  input.histories = new Map([["QQQ", bars(() => 100)], ["SPY", bars(() => 100)], ...peers.map((p, k): [string, Bar[]] => [`FICP${k}`, bars(i => 100 * Math.exp(Math.log(1 + p / 100) * i / 60))])]);
  input.histories.set("FICM", bars(i => 100 + 100 * Math.max(0, (i - (n - 21)) / 20) ** 3));
  input.stocks = stocks([...peers.map((_, k) => `FICP${k}`), "FICM"]); input.groups = [];
  const r = row(latest(input), "FICM");
  expect(has(r, "riser")).toBe(true); expect(has(r, "steady-riser")).toBe(true);
  expect(r.metrics.percentileWeeklyMarks).toHaveLength(5);
  expect(has(row(latest(input, leadersThresholds({ riserPoints5: 101, steadyStockPoints: 101 })), "FICM"), "riser")).toBe(false);
  const flat = row(latest(), "FICX"); expect(has(flat, "steady-riser")).toBe(false);
});

test("bitcoin Sunday weekly crossing survives the Monday-only US capture", () => {
  const input = fixture(); input.now = "2026-03-03T03:00:00Z";
  const ds: string[] = []; for (let t = Date.parse("2025-06-01"); t <= Date.parse("2026-03-02"); t += 864e5) ds.push(new Date(t).toISOString().slice(0, 10));
  input.assets = [{ key: "bitcoin", symbol: "FICBTC", name: "Fictional coin", instrument: "fixture", calendar: "daily", bars: bars(i => ds[i]! >= "2026-03-01" ? 400 : 300 - i / 2, ds) }];
  const s = leadersEngine(input).at("2026-03-02", false)!, coin = row(s, "bitcoin", "cross-asset");
  expect(has(coin, "trend-regain")).toBe(true); expect(coin.metrics.trendTriggerDate).toBe("2026-03-01");
  expect(coin.metrics.weeklyClose).toBe(400); expect(coin.metrics.above20w).toBe(true);
  input.assets[0]!.bars = input.assets[0]!.bars.filter(b => b.date !== "2026-03-02");
  expect(row(leadersEngine(input).at("2026-03-02", false)!, "bitcoin", "cross-asset").flags).toEqual([]);
});

test("extreme requires three real years and exposes the eligible span and count", () => {
  const input = fixture(); input.histories.set("QQQ", bars(i => i < dates.length - 20 ? 100 : 100 + i));
  expect(has(row(latest(input), "QQQ", "index"), "extreme")).toBe(false);
  const ds = fixtureDates("2022-01-03"), n = ds.length;
  input.histories = new Map([["QQQ", bars(i => i < n - 20 ? 100 + Math.sin(i) : 150 + i, ds)], ["SPY", bars(() => 100, ds)]]);
  const q = row(latest(input), "QQQ", "index"); expect(has(q, "extreme")).toBe(true);
  expect(q.metrics.returnHistoryFrom! < "2023-12-01").toBe(true); expect(q.metrics.historyPercentileSessions).toBeGreaterThan(750);
});

test("new occurrences use five stored sessions and keep the original since through short gaps", () => {
  const ds = dates.slice(-7), first = observation(ds[0]!, [{ ...flagRow(), flags: [{ flag: "leader", direction: "buy", isNew: true, since: ds[0]! }] }]);
  const prior = [first, ...ds.slice(1, 5).map(d => observation(d))];
  const again = markLeadersFlags(observation(ds[5]!, [flagRow()]), prior).rows[0]!.flags[0]!;
  expect(again.isNew).toBe(false); expect(again.since).toBe(ds[0]!);
  const renewed = markLeadersFlags(observation(ds[6]!, [flagRow()]), [...prior, observation(ds[5]!)]).rows[0]!.flags[0]!;
  expect(renewed.isNew).toBe(true); expect(renewed.since).toBe(ds[6]!);
});

test("storage is owner-only and first-write-wins; symlink destinations are refused", () => {
  const dir = scratch(), s = observation(dates.at(-1)!, [flagRow()]);
  expect(saveLeadersSession(dir, s).status).toBe("saved");
  expect(saveLeadersSession(dir, { ...s, rows: [] }).status).toBe("already-observed");
  expect(readLeadersSessions(dir, s.asOf)[0]!.rows).toHaveLength(1);
  expect(lstatSync(join(dir, "leaders")).mode & 0o777).toBe(0o700);
  expect(lstatSync(join(dir, "leaders", `${s.asOf}.json`)).mode & 0o777).toBe(0o600);
  const other = scratch(); symlinkSync(join(dir, "leaders"), join(other, "leaders"));
  expect(() => saveLeadersSession(other, s)).toThrow();
});

test("reader retains five sessions, derives expiry, limits universe flags and passes B's state verbatim", () => {
  const dir = scratch(), ds = dates.slice(-6), kept = flagRow();
  for (const [i, d] of ds.entries()) saveLeadersSession(dir, observation(d, i ? [kept] : []));
  let view = readLeadersView(dir, now); expect(view.sessions).toEqual(ds.slice(-5)); expect(view.disclaimer).toBe(LEADERS_DISCLAIMER);
  expect(view.flags[0]!.whyRead.status).toBe("not-read");
  const stored = { status: "done", notePaths: ["fiction.md"], verdict: { reason: "none" }, watchStatus: "watching", check: { status: "done", verdict: "agree", ideaIds: [17] }, row: { name: "kept verbatim" } };
  writeFileSync(join(dir, "leaders", "why-read-state.json"), JSON.stringify({ version: 1, items: { [view.flags[0]!.id]: stored } }), { mode: 0o600 });
  expect(JSON.stringify(readLeadersView(dir, now).flags[0]!.whyRead)).toBe(JSON.stringify(stored));
  const capDir = scratch(); saveLeadersSession(capDir, observation(ds.at(-1)!, Array.from({ length: 15 }, (_, i) => flagRow(`FIC${i}`, false, i))));
  view = readLeadersView(capDir, now); expect(view.flags).toHaveLength(10); expect(view.flags[0]!.metrics.percentile60d).toBe(14);
});

test("job drafts read the same leaders sessions and flags through a linked folder", () => {
  const live = scratch(), draft = scratch();
  for (const date of dates.slice(-2)) saveLeadersSession(live, observation(date, [flagRow()]));
  const view = readLeadersView(live, now);
  const state = { status: "done" as const, notePaths: ["fictional-review.md"] };
  writeFileSync(join(live, "leaders", "why-read-state.json"), JSON.stringify({ version: 1, items: { [view.flags[0]!.id]: state } }), { mode: 0o600 });
  symlinkSync(join(live, "leaders"), join(draft, "leaders"));
  expect(readLeadersSessions(draft, dates.at(-1)!)).toEqual(readLeadersSessions(live, dates.at(-1)!));
  expect(readLeadersView(draft, now)).toEqual(readLeadersView(live, now));
  expect(readLeadersView(draft, now).flags[0]!.whyRead).toEqual(state);
});

test("job not-ready writes nothing, normal reruns keep first observation and stdout summaries have no symbols", () => {
  const input = fixture(), dataDir = scratch(); input.histories.set("SPY", input.histories.get("SPY")!.slice(0, -1));
  expect(runLeadersWatch([], { input, dataDir })).toEqual({ status: "not-ready", asOf: dates.at(-1)! });
  expect(existsSync(join(dataDir, "leaders"))).toBe(false);
  input.histories.set("SPY", bars(() => 100));
  const saved = runLeadersWatch([], { input, dataDir }); expect(saved.status).toBe("saved"); expect(JSON.stringify(saved)).not.toContain("FICX");
  input.histories.clear(); expect(runLeadersWatch([], { input, dataDir }).status).toBe("already-observed");
});

test("replay writes proof only, accepts variant file, and rejects live threshold overrides", () => {
  const dataDir = scratch(), proofDir = scratch(), input = fixture(), thresholds = join(proofDir, "thresholds.json");
  writeFileSync(thresholds, JSON.stringify({ riserSessions: 10, steadyMarks: 3, accumulationWindow: 20, rsLookback: 126 }));
  const result = runLeadersWatch(["--replay", dates.at(-4)!, "--thresholds", thresholds], { input, dataDir, proofDir });
  expect(result.status).toBe("replayed"); expect(result.sessions).toBe(4); expect(existsSync(join(dataDir, "leaders"))).toBe(false);
  expect(readFileSync(join(proofDir, "replay.md"), "utf8")).toContain("study variant");
  expect(() => runLeadersWatch(["--thresholds", thresholds], { input, dataDir, proofDir })).toThrow();
});

test("replay measures only the study cases a file names, and needs an output folder", () => {
  const dataDir = scratch(), out = scratch(), input = fixture(), cases = join(out, "cases.json");
  expect(() => runLeadersWatch(["--replay", dates.at(-4)!], { input, dataDir })).toThrow("--out");
  expect(runLeadersWatch(["--replay", dates.at(-4)!, "--out", out], { input, dataDir }).status).toBe("replayed");
  expect(readFileSync(join(out, "replay.md"), "utf8")).toContain("No study cases were given");
  writeFileSync(cases, JSON.stringify({ context: "Fictional study: the FICX news session is invented.", cases: [
    { title: "Fictional One", id: "group:ONE", news: dates.at(-3)!, stock: false, direction: "buy" },
    { title: "Fictional X", id: "stock:FICX", news: dates.at(-3)!, stock: true, direction: "buy", cutoff: true }] }));
  expect(runLeadersWatch(["--replay", dates.at(-4)!, "--out", out, "--cases", cases], { input, dataDir }).status).toBe("replayed");
  const report = readFileSync(join(out, "replay.md"), "utf8");
  expect(report).toContain("Fictional study: the FICX news session is invented.");
  expect(report).toContain("## Fictional One"); expect(report).toContain("## Fictional X");
  expect(report).toContain(`Flag cutoff: ${dates.at(-3)!}`);
  writeFileSync(cases, JSON.stringify({ cases: [{ title: "Bad", id: "FICX", news: "2026-13-01", stock: true, direction: "up" }] }));
  expect(() => runLeadersWatch(["--replay", dates.at(-4)!, "--out", out, "--cases", cases], { input, dataDir })).toThrow("Study cases file is invalid");
  expect(() => runLeadersWatch(["--cases", cases], { input, dataDir })).toThrow();
});

test("seed on fictional data takes five ready past sessions even when the latest benchmark is late", () => {
  const input = fixture(), dataDir = scratch(); input.histories.set("SPY", input.histories.get("SPY")!.slice(0, -1));
  const result = runLeadersWatch(["--seed"], { input, dataDir }); expect(result.status).toBe("seeded");
  expect(readLeadersSessions(dataDir, dates.at(-1)!).map(s => s.asOf)).toEqual(dates.slice(-6, -1));
});

test("zigzag confirms turning extrema and labels the final leg at the latest close", () => {
  const points = [100, 90, 110, 150, 140, 115, 100, 125, 120].map((close, i) => ({ close, date: `2026-01-${String(i + 1).padStart(2, "0")}`, sessionIndex: i * 5 }));
  const legs = leadersMoveLegs(points, 20, true, new Map(points.map(p => [p.date, 100])));
  expect(legs.map(l => [l.start.close, l.end.close, l.direction, l.open])).toEqual([[90, 150, "buy", false], [150, 100, "sell", false], [100, 120, "buy", true]]);
  expect(legs[0]!.big).toBe(false); // Two marks span ten sessions, below the fixed fifteen-session floor.
});

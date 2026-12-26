import { expect, test } from "bun:test";
import { BREADTH_WINDOWS, computeThemeStrength, STRENGTH_PARTS } from "../src/calc/theme-strength";
import type { Bar } from "../src/data/bars";
import type { ThemeMembership } from "../src/data/theme-strength-membership";
import { expectedHistorySessions } from "../src/data/volume";
import { requireCurrentThemeSnapshot } from "../src/data/theme-strength-observations";

const now = "2026-12-02T02:00:00.000Z";
const dates = expectedHistorySessions([], "2026-12-01", "2026-01-01");
const bar = (date: string, close: number): Bar => ({ date, close, complete: true, provenance: { source: "fixture", currency: "USD", session: "regular", adjustment: "split-adjusted" } });
const bars = (n = 210, fn = (i: number) => 100 + i) => dates.slice(-n).map((d, i) => bar(d, fn(i)));
const basket = (key: string, symbols: string[]): ThemeMembership => ({ key, label: key, membershipType: "fixed", scopeNote: null, sources: [], unavailableReason: null, warnings: [], members: symbols.map(s => ({ id: s, symbol: s, label: s })) });
const run = (histories: Map<string, Bar[]>, baskets = [basket("all", [...histories.keys()])]) => computeThemeStrength({ baskets, histories, calendarBars: bars(), now });
const rounded = (x: number) => Math.round(x * 100) / 100;

test("five equal parts match an independent complete-cohort reference, including leg inputs and basket summaries", () => {
  const hs = new Map([
    ["AAA", bars(210, i => 100 + i / 3 + Math.sin(i / 7) * 10)],
    ["BBB", bars(210, i => 200 - i / 4 + Math.cos(i / 13) * 15)],
    ["CCC", bars(210, i => 75 + i / 8 + Math.sin(i / 19) * 20)],
    ["DDD", bars(210, i => 40 + Math.cos(i / 17) * 5)],
    ["GAP", bars(61)],
  ]);
  const metrics = [...hs].filter(([, xs]) => xs.length >= 200).map(([symbol, xs]) => {
    const c = xs.map(b => b.close), last = c.at(-1)!;
    const avg = (n: number) => c.slice(-n).reduce((a, v) => a + v, 0) / n;
    return { symbol, values: [20, 60, 120].map(n => rounded((last / c[c.length - n - 1]! - 1) * 100)).concat([50, 200].map(n => rounded((last / avg(n) - 1) * 100))) };
  });
  const expected = metrics.map(m => ({ symbol: m.symbol, score: rounded(m.values.reduce((sum, v, k) => {
    const less = metrics.filter(x => x.values[k]! < v).length, equal = metrics.filter(x => x.values[k] === v).length;
    return sum + (less + (equal - 1) / 2) / (metrics.length - 1) * 100;
  }, 0) / 5) })).sort((a, b) => b.score - a.score || a.symbol.localeCompare(b.symbol));
  const result = run(hs);
  expect(result.rankings.filter(r => r.score !== null).map(({ symbol, score }) => ({ symbol, score }))).toEqual(expected);
  for (const m of metrics) expect(STRENGTH_PARTS.map(p => result.rankings.find(r => r.symbol === m.symbol)!.metrics[p])).toEqual(m.values);
  expect(result.comparisonCohort).toEqual(["AAA", "BBB", "CCC", "DDD"]);
  expect(Object.values(result.rankings.find(r => r.symbol === "GAP")!.percentiles)).toEqual([null, null, null, null, null]);
  const scores = expected.map(r => r.score).sort((a, b) => a - b);
  expect(result.baskets[0]!.avgScore).toBe(rounded(scores.reduce((a, n) => a + n, 0) / 4));
  expect(result.baskets[0]!.medianScore).toBe(rounded((scores[1]! + scores[2]!) / 2));
  expect(result.baskets[0]!.leaders).toEqual(expected.slice(0, 3).map(r => r.symbol));
  expect(result.baskets[0]!.laggards).toEqual(expected.slice(-3).reverse().map(r => r.symbol));
});

test("tied percentiles average their positions, singleton is 50 and final ranks are deterministic", () => {
  const r = run(new Map([["ZZZ", bars()], ["AAA", bars()], ["BBB", bars(210, () => 100)]]));
  expect(r.rankings.map(x => [x.symbol, x.score, x.rank])).toEqual([["AAA", 75, 1], ["ZZZ", 75, 2], ["BBB", 0, 3]]);
  expect(run(new Map([["AAA", bars()]])).rankings[0]!.score).toBe(50);
  const tiedBaskets = run(new Map([["AAA", bars()]]), [basket("z", ["AAA"]), basket("a", ["AAA"])]);
  expect(tiedBaskets.baskets.map(x => [x.key, x.rank])).toEqual([["a", 1], ["z", 2]]);
});

test("all five breadth windows have independent eligible denominators and full membership counts", () => {
  const hs = new Map([11, 21, 51, 101, 201].map((n, i) => [String.fromCharCode(65 + i).repeat(3), bars(n)]));
  const b = basket("all", [...hs.keys()]); b.members.push({ id: "foreign", symbol: null, label: "Foreign fixture", reason: "Unsupported foreign venue." });
  const r = run(hs, [b]).baskets[0]!;
  for (const [i, n] of BREADTH_WINDOWS.entries()) expect(r.breadth[n]).toEqual({ above: 5 - i, eligible: 5 - i, total: 6, pct: 100 });
  expect(r.rows.length).toBe(6);
  expect(r.rows.at(-1)!.missing.close).toBe("Unsupported foreign venue.");
  expect(r.rankedMemberCount).toBe(1);
  const flat = run(new Map([["AAA", bars(210, () => 100)]]));
  expect(flat.baskets[0]!.breadth[200]).toEqual({ above: 0, eligible: 1, total: 1, pct: 0 });
});

test("an absent session cannot be intersected away or replaced by an older observation", () => {
  const xs = bars(), gapDate = xs.at(-15)!.date, hs = new Map([["AAA", xs.filter(b => b.date !== gapDate)], ["BBB", bars()]]);
  const r = run(hs), gap = r.rankings.find(x => x.symbol === "AAA")!;
  expect(gap.score).toBeNull(); expect(gap.metrics.return20dPct).toBeNull();
  expect(r.baskets[0]!.breadth[10].eligible).toBe(2);
  for (const n of [20, 50, 100, 200] as const) expect(r.baskets[0]!.breadth[n].eligible).toBe(1);
  expect(gap.missing.sma200).toContain("all 200 expected sessions");
});

test("unverified foreign calendars, currency, partial closes, unknown or mixed bases and duplicates stay unscored", () => {
  const transforms: ((b: Bar, i: number) => Bar)[] = [
    b => ({ ...b, provenance: { ...b.provenance!, calendar: "venue_unverified" } }),
    b => ({ ...b, provenance: { ...b.provenance!, currency: "EUR" } }),
    b => ({ ...b, provenance: { ...b.provenance!, adjustment: "unknown" } }),
    (b, i) => i === 100 ? { ...b, complete: false } : b,
    (b, i) => ({ ...b, provenance: { ...b.provenance!, adjustment: i < 100 ? "old-basis" : "new-basis" } }),
  ];
  for (const transform of transforms) {
    const r = run(new Map([["BAD", bars().map(transform)], ["GOOD", bars()]]));
    expect(r.rankings.find(x => x.symbol === "BAD")!.score).toBeNull();
    expect(r.comparisonCohort).toEqual(["GOOD"]);
  }
  const xs = bars(); xs.push(xs.at(-20)!);
  expect(run(new Map([["AAA", xs], ["BBB", bars()]])).rankings.find(x => x.symbol === "AAA")!.metrics.return20dPct).toBeNull();
});

test("the latest 80% session aligns the whole view; one new close cannot advance it", () => {
  const hs = new Map(["AAA", "BBB", "CCC", "DDD", "EEE"].map((s, i) => [s, i === 0 ? bars() : bars().slice(0, -1)]));
  const r = run(hs);
  expect(r.asOfDate).toBe(dates.at(-2)!);
  expect(r.coverage.selectedCoveragePct).toBe(100);
  expect(r.baskets[0]!.observedMemberCount).toBe(5);
  // A missing member stays in the denominator, even when it has no usable history.
  hs.set("FFF", []); expect(run(hs).coverage.selectedCoveragePct).toBe(83.33);
});

test("calendar gaps are generated independently of benchmark gaps, sparse fallback is explicit, empty slots survive", () => {
  const hs = new Map([["AAA", bars()], ["BBB", []], ["CCC", []]]), b = basket("empty", []);
  const r = computeThemeStrength({ baskets: [basket("all", [...hs.keys()]), b], histories: hs, calendarBars: bars().filter(x => x.date !== dates.at(-10)), now });
  expect(r.sessions).toContain(dates.at(-10)!);
  expect(r.coverage.selectedCoveragePct).toBe(33.33); expect(r.warnings.join(" ")).toContain("98%");
  expect(r.baskets.find(x => x.key === "empty")!.breadth[200]).toEqual({ above: 0, eligible: 0, total: 0, pct: null });
  const noData = run(new Map([["AAA", []]]));
  expect(noData.asOfDate).toBeNull(); expect(noData.rankings).toHaveLength(1); expect(noData.rankings[0]!.score).toBeNull();
});

test("the selected session is settled and uses neither future nor intraday incomplete observations", () => {
  const xs = bars(); xs.push(bar("2026-12-02", 9999));
  const r = computeThemeStrength({ baskets: [basket("all", ["AAA"])], histories: new Map([["AAA", xs]]), calendarBars: xs, now: "2026-12-02T16:00:00Z" });
  expect(r.asOfDate).toBe("2026-12-01"); expect(r.rankings[0]!.close).not.toBe(9999);
});

test("partial coverage selects the newest date within 98% of the recent best and rejects a half-arrived session", () => {
  const names = Array.from({ length: 150 }, (_, n) => `FICT${n}`), last = dates.at(-1)!, prior = dates.at(-2)!;
  const hs = new Map(names.map((s, n) => [s, n < 100 ? bars() : []]));
  hs.set(names[99]!, bars().filter(b => b.date < last)); // 99 is within 98% of 100.
  let r = run(hs); expect(r.asOfDate).toBe(last); expect(r.coverage.missingSymbols).toContain(names[99]!);
  expect(r.coverage.selectedCoveragePct).toBe(66); expect(() => requireCurrentThemeSnapshot(r)).not.toThrow();
  for (let n = 50; n < 100; n++) hs.set(names[n]!, bars().filter(b => b.date < last));
  r = run(hs); expect(r.asOfDate).toBe(prior); expect(r.warnings.join(" ")).toContain("Partial coverage");
  expect(() => requireCurrentThemeSnapshot(r)).toThrow("behind the settled session");
});

test("a higher-coverage date outside the last 20 sessions cannot pin the partial fallback", () => {
  const names = Array.from({ length: 150 }, (_, n) => `FICT${n}`), hs = new Map(names.map((s, n) => [s, n < 90 ? bars() : n < 100 ? bars().slice(0, -21) : []]));
  const r = run(hs); expect(r.asOfDate).toBe(dates.at(-1)!); expect(r.coverage.observedSymbols).toBe(90);
  expect(() => requireCurrentThemeSnapshot({ asOfDate: null, settledThrough: r.settledThrough })).toThrow();
});

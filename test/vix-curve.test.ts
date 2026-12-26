import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { curveNow, curveRule, curveState, inversionStarts, VIX_CURVE_LABEL, type CurveDay } from "../src/calc/vix-curve";
import { datedVixCurve, parseYahooDaily, vixCurveFrom, type vixCurveWatchView } from "../src/data/vix-curve";
import { runVixCurveWatch, type VixCurveWatchOptions } from "../scripts/vix-curve-watch";

const date = (i: number) => new Date(Date.parse("2030-01-01T00:00:00Z") + i * 864e5).toISOString().slice(0, 10);
const curve = (ratios: number[]): CurveDay[] => ratios.map((r, i) => ({ date: date(i), vix: 20 * r, vix3m: 20 }));

test("the ratio sets the state: above 1 inverted, from 0.97 to 1 flat, below that normal", () => {
  expect([0.969, 0.97, 1, 1.0001].map(curveState)).toEqual(["normal", "flat", "flat", "inverted"]);
});

test("the latest state carries its start, its length and the calm closes before it", () => {
  const flat = curveNow(curve([0.9, 0.98, 0.99]))!;
  expect([flat.state, flat.since, flat.sessions, flat.flip]).toEqual(["flat", date(1), 2, false]);
  // Flat closes count as calm: a flip through a flat stretch still fires.
  const flip = curveNow(curve([0.9, 0.9, 0.9, 0.9, 0.9, 0.98, 1.05]))!;
  expect([flip.state, flip.since, flip.sessions, flip.calmBefore, flip.flip]).toEqual(["inverted", date(6), 1, 6, true]);
  const short = curveNow(curve([0.9, 0.9, 0.9, 1.05, 0.9, 0.9, 1.02]))!;
  expect([short.calmBefore, short.flip]).toEqual([2, false]);
  const still = curveNow(curve([0.9, 0.9, 0.9, 0.9, 0.9, 1.05, 1.1]))!;
  expect([still.sessions, still.calmBefore, still.flip]).toEqual([2, 0, false]);
});

test("the rule trades at the close after the signal, not at the signal's own close", () => {
  const days = curve([0.9, 1.1, 0.9, 0.9, 0.9]), fund = new Map([100, 110, 121, 100, 110].map((p, i) => [date(i), p]));
  const r = curveRule(days, fund, date(0))!;
  // Inverted at day 1, sold at the day 2 close (121), back in at the day 3 close (100): the drop is skipped, the rise kept.
  expect([r.rule.worstFallPct, r.hold.worstFallPct, r.outPct]).toEqual([0, -17, 25]);
  expect(r.rule.perYearPct).toBeGreaterThan(r.hold.perYearPct);
});

test("inversion starts are spaced at least 20 sessions apart, measured from the next close, and unfinished windows stay pending", () => {
  const ratios = Array.from({ length: 60 }, (_, i) => i === 10 || i === 15 || i >= 40 ? 1.1 : 0.9);
  const days = curve(ratios), fund = new Map(days.map((d, i) => [d.date, 100 + i]));
  const s = inversionStarts(days, fund);
  expect(s.starts.map(x => x.date)).toEqual([date(10), date(40)]);
  // From the day 11 close (111) to the day 31 close (131); the signal's own close would give 18.18.
  expect([s.count, s.pending, s.medianPct, s.downShare, s.worseThan5Pct]).toEqual([1, 1, 18.02, 0, 0]);
});

test("Yahoo daily closes use the venue's dates, skip gaps and stop at the last settled session", () => {
  const stamps = Array.from({ length: 261 }, (_, i) => Date.parse(`${date(i + 4)}T14:30:00Z`) / 1000);
  const closes = stamps.map((_, i) => i === 3 ? null : 15 + i / 100);
  const payload = { chart: { result: [{ meta: { symbol: "^VIX", exchangeTimezoneName: "America/Chicago" }, timestamp: stamps, indicators: { quote: [{ close: closes }] } }] } };
  const now = `${date(262)}T22:00:00Z`, rows = parseYahooDaily(payload, "^VIX", false, now);
  expect(rows.length).toBe(258);
  expect(rows[0]).toEqual({ date: date(4), close: 15 });
  expect(rows.at(-1)!.date).toBe(date(262));
  expect(() => parseYahooDaily(payload, "^VIX3M", false, now)).toThrow("invalid");
});

test("an index's empty newest bar takes the chart header's level when its time falls on a settled session", () => {
  const stamps = Array.from({ length: 259 }, (_, i) => Date.parse(`${date(i + 4)}T14:30:00Z`) / 1000);
  const closes = stamps.map((_, i) => i === 258 ? null : 15 + i / 100);
  const payload = (at: string) => ({ chart: { result: [{ meta: { symbol: "^VIX", exchangeTimezoneName: "America/Chicago", regularMarketPrice: 25.4, regularMarketTime: Date.parse(at) / 1000 },
    timestamp: stamps, indicators: { quote: [{ close: closes }], adjclose: [{ adjclose: closes }] } }] } });
  const now = `${date(262)}T22:00:00Z`;
  expect(parseYahooDaily(payload(`${date(262)}T21:15:00Z`), "^VIX", false, now).at(-1)).toEqual({ date: date(262), close: 25.4 });
  // A fund keeps its adjusted bars only, and a level timed after the settled session is not a close.
  expect(parseYahooDaily(payload(`${date(262)}T21:15:00Z`), "^VIX", true, now).at(-1)!.date).toBe(date(261));
  expect(parseYahooDaily(payload(`${date(263)}T15:00:00Z`), "^VIX", false, now).at(-1)!.date).toBe(date(261));
});

test("a saved curve that stops before the last settled session says it is out of date", () => {
  const days = curve(Array.from({ length: 300 }, () => 0.9)), spy = new Map(days.map((d, i) => [d.date, 100 + i]));
  const data = { fetchedAt: "2030-12-01T00:00:00.000Z", days, spy, qqq: spy }, last = days.at(-1)!.date;
  const current = datedVixCurve(data, false, `${last}T22:00:00Z`) as any;
  expect(["stale" in current, current.line]).toEqual([false, (vixCurveFrom(data) as any).line]);
  const later = new Date(Date.parse(last) + 7 * 864e5).toISOString().slice(0, 10);
  const old = datedVixCurve(data, false, `${later}T22:00:00Z`) as any;
  expect(old.stale).toBe(true);
  expect(old.line).toStartWith(`Out of date: the saved closes stop at ${last}, and US sessions through `);
  expect(old.line).toEndWith((vixCurveFrom(data) as any).line);
});

test("the market view gives the state and one measured line, with the record in detail", () => {
  const ratios = Array.from({ length: 300 }, (_, i) => i === 299 ? 0.99 : i % 50 === 49 ? 1.08 : 0.9);
  const days = curve(ratios), spy = new Map(days.map((d, i) => [d.date, 100 + i])), qqq = new Map(days.map((d, i) => [d.date, 100 + 2 * i]));
  const data = { fetchedAt: "2030-12-01T00:00:00.000Z", days, spy, qqq };
  const compact = vixCurveFrom(data) as any;
  expect([compact.state, compact.label, "rules" in compact]).toEqual(["flat", VIX_CURVE_LABEL, false]);
  expect(compact.line).toStartWith("VIX curve flat at the ");
  expect(compact.line).toContain("against");
  const detail = vixCurveFrom(data, true) as any;
  expect(detail.rules.map((r: any) => r.name)).toEqual(["S&P 500 fund", "Nasdaq 100 fund"]);
  expect(detail.starts.count).toBe(5);
});

const flipView = (day: string, flip = true): ReturnType<typeof vixCurveWatchView> => ({ line: `VIX curve inverted at the ${day} close.`, date: day, vix: 25, vix3m: 24,
  ratio: 1.042, state: "inverted", since: day, sessions: 1, calmBefore: 7, flip });

test("the watch tells the lead once per flip, never replays, and reports a failing source once", async () => {
  const root = mkdtempSync(join(tmpdir(), "vix-curve-watch-"));
  try {
    const sent: string[] = [], problems: string[] = [];
    let view = flipView("2030-03-13"), refreshFails = false, answer: "accepted" | "uncertain" = "accepted";
    const o: VixCurveWatchOptions = { root, now: "2030-03-13T22:15:00.000Z", signal: AbortSignal.timeout(5_000),
      refresh: async () => { if (refreshFails) throw new Error("Yahoo ^VIX daily history was not read."); }, view: () => view,
      send: async text => { sent.push(text); return answer; }, failure: async text => { problems.push(text); return "accepted"; } };
    const first = await runVixCurveWatch(o), second = await runVixCurveWatch(o);
    expect([first.delivery, second.delivery, sent.length]).toEqual(["accepted", "none", 1]);
    expect(sent[0]).toBe("VIX curve inverted at the 2030-03-13 close. It closed at or below the three-month VIX for the 7 sessions before.");
    view = flipView("2030-03-14", false); await runVixCurveWatch(o);
    expect(sent.length).toBe(1);
    refreshFails = true; await runVixCurveWatch(o); await runVixCurveWatch(o);
    expect(problems.length).toBe(1);
    refreshFails = false; view = flipView("2030-03-20"); answer = "uncertain";
    const unsure = await runVixCurveWatch(o); await runVixCurveWatch(o);
    expect([unsure.delivery, sent.length, problems.length]).toEqual(["uncertain", 2, 2]);
    const state = JSON.parse(readFileSync(join(root, "vix-curve-watch-state.json"), "utf8"));
    expect(state.told).toEqual({ "2030-03-13": "accepted", "2030-03-20": "uncertain" });
    expect(existsSync(join(root, "vix-curve-watch-status.json"))).toBe(true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("opting out of the only VIX source reports a skip and preserves the last attempt", async () => {
  const root = mkdtempSync(join(tmpdir(), "vix-curve-skip-"));
  const state = () => readFileSync(join(root, "vix-curve-watch-state.json"), "utf8");
  const status = () => readFileSync(join(root, "vix-curve-watch-status.json"), "utf8");
  let reads = 0, views = 0, sends = 0, failures = 0;
  const o: VixCurveWatchOptions = { root, now: "2030-03-13T22:15:00.000Z", signal: new AbortController().signal,
    refresh: async () => { reads++; }, view: () => { views++; return flipView("2030-03-13"); },
    send: async () => { sends++; return "uncertain"; }, failure: async () => { failures++; return "accepted"; } };
  const run = (yahooEnabled: boolean) => runVixCurveWatch({ ...o, yahooEnabled });
  expect(await run(false)).toHaveProperty("skipped");
  expect(existsSync(join(root, "vix-curve-watch-state.json"))).toBe(false);
  expect([reads, views, sends, failures]).toEqual([0, 0, 0, 0]);
  expect((await run(true)).delivery).toBe("uncertain");
  const before = [state(), status()];
  o.now = "2030-03-14T22:15:00.000Z";
  const skipped = await run(false);
  expect(skipped).toMatchObject({ at: o.now, delivery: "none", errors: [] });
  expect(skipped).not.toHaveProperty("flip");
  expect([state(), status()]).toEqual(before);
  expect([reads, views, sends, failures]).toEqual([1, 1, 1, 1]);
  await run(true);
  expect([reads, views, sends, failures]).toEqual([2, 2, 1, 1]);
});

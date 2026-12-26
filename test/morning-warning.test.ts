import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fedRiseOdds, morningWarning, type WtiFutureCloses } from "../src/morning-warning";
import { AS_OF, effectiveRates, warningFixture, futureFixture } from "./fixtures/morning-warning-probe";

function evaluate(id: string, values: [string, number][]) {
  const fixture = warningFixture();
  fixture.get(id)!.obs = id === "DFF" ? effectiveRates(values).obs : values.map(([date, value]) => ({ date, value }));
  return morningWarning(fixture, AS_OF).rows.find((r) => r.id === id)!;
}
const latest = (id: string, value: number) => evaluate(id, [["2026-10-16", value]]);

test("all six dated rows retain units, sources and raw values; exactly three known reds lead", () => {
  const result = morningWarning(warningFixture(), AS_OF);
  expect(result.rows.map((r) => r.state)).toEqual(["red", "red", "red", "calm", "calm", "calm"]);
  expect(result).toMatchObject({ asOf: AS_OF, complete: true, switchOn: true, knownRedCount: 3, placement: "lead" });
  expect(result.renderedBlock.startsWith("3 red: switch ON.\n\n**2022 switch**")).toBe(true);
  expect(result.rows.map((r) => [r.value, r.units, r.date])).toEqual([
    [4.8, "%", AS_OF], [105, "USD/barrel", "2026-10-16"], [5.6, "%", "2026-10-16"],
    [4, "percentage points", "2026-10-16"], [300_000, "claims", "2026-10-10"], [0.49, "percentage points", "2026-09-01"],
  ]);
  for (const r of result.rows) expect(r.source).toBe(`https://fred.stlouisfed.org/series/${r.id}`);
  expect(result.rows[1]!.evidence).toHaveLength(5);
  expect(morningWarning(warningFixture(), AS_OF)).toEqual(result);
});

test("Fed counts adjacent qualifying steps in the 90-day window, including binary decimals", () => {
  const row = evaluate("DFF", [["2026-07-19", 4.4], ["2026-07-20", 4.6], ["2026-08-01", 4.8],
    ["2026-08-02", 4.7], ["2026-09-01", 4.8], [AS_OF, 5]]);
  expect(row).toMatchObject({ state: "red", windowStart: "2026-07-20", value: 5, date: AS_OF, redThrough: "2027-01-14" });
  expect(row.qualifyingRises?.map((r) => r.date)).toEqual(["2026-07-20", "2026-08-01", AS_OF]);
  expect(row.displayValue).toBe("5%; rise on 2026-10-17 (4.8% to 5%), red through 2027-01-14");
});

test("a single Fed rise 89 days before as-of is red, including its last red day", () => {
  const row = evaluate("DFF", [["2026-07-19", 4.4], ["2026-07-20", 4.6], [AS_OF, 4.6]]);
  expect(row).toMatchObject({ state: "red", redThrough: AS_OF, windowStart: "2026-07-20" });
  expect(row.qualifyingRises).toEqual([{ date: "2026-07-20", from: 4.4, to: 4.6 }]);
});

test("a Fed rise 90 days before as-of is calm; old rises expire as the date moves", () => {
  const fixture = warningFixture();
  expect(evaluate("DFF", [["2026-07-18", 4.4], ["2026-07-19", 4.6], [AS_OF, 4.6]])).toMatchObject({ state: "calm", qualifyingRises: [], displayValue: "4.6%; no rise in 90 days" });
  fixture.set("DFF", effectiveRates([["2026-07-19", 4.4], ["2026-07-20", 4.6], [AS_OF, 4.6]]));
  expect(morningWarning(fixture, AS_OF).rows[0]!.state).toBe("red");
  expect(morningWarning(fixture, "2026-10-18").rows[0]!.qualifyingRises).toEqual([]);
  expect(morningWarning(fixture, "2026-10-18").rows[0]!.state).toBe("calm");
  expect(evaluate("DFF", [["2026-07-19", 4], ["2026-10-16", 4.199999]]).state).toBe("calm");
});

test("Fed needs the pre-window baseline; WTI needs five readings even when latest is below threshold", () => {
  expect(evaluate("DFF", [["2026-07-20", 4.4], [AS_OF, 4.6]]).state).toBe("unavailable");
  expect(evaluate("DFF", [["2026-07-19", 4.4]]).state).toBe("unavailable");
  for (const value of [99, 101]) expect(evaluate("DCOILWTICO", [["2026-10-16", value]])).toMatchObject({ state: "unavailable", value, date: "2026-10-16" });
});

test("Fed gaps cannot hide rises or turn a multi-day change into one step; retain latest evidence", () => {
  const cases = [
    [{ date: "2026-07-19", value: 4.4 }, { date: AS_OF, value: 4.4 }],
    [{ date: "2026-07-19", value: 4.4 }, { date: AS_OF, value: 4.8 }],
    warningFixture().get("DFF")!.obs.filter((o) => o.date !== "2026-07-19" && o.date !== "2026-07-20"),
    warningFixture().get("DFF")!.obs.filter((o) => o.date !== "2026-08-14"),
  ];
  for (const obs of cases) {
    const fixture = warningFixture();
    fixture.get("DFF")!.obs = obs;
    expect(morningWarning(fixture, AS_OF).rows[0]).toMatchObject({ state: "unavailable", date: AS_OF, value: obs.at(-1)!.value });
    expect(morningWarning(fixture, AS_OF).rows[0]!.qualifyingRises).toBeUndefined();
  }
  const baselineGap = warningFixture();
  baselineGap.get("DFF")!.obs[0]!.date = "2026-07-18";
  expect(morningWarning(baselineGap, AS_OF).rows[0]).toMatchObject({ state: "unavailable", date: AS_OF, value: 4.8 });
  const publishedThroughYesterday = warningFixture();
  publishedThroughYesterday.get("DFF")!.obs.pop();
  expect(morningWarning(publishedThroughYesterday, AS_OF).rows[0]).toMatchObject({ state: "red", date: "2026-10-16" });
});

test("WTI requires five strictly-above readings, using the last five daily observations across weekends", () => {
  const values: [string, number][] = [["2026-10-08", 50], ["2026-10-09", 101], ["2026-10-12", 102], ["2026-10-13", 103], ["2026-10-14", 104], ["2026-10-15", 105]];
  expect(evaluate("DCOILWTICO", values).state).toBe("red");
  values[2]![1] = 100;
  expect(evaluate("DCOILWTICO", values)).toMatchObject({ state: "watching", aboveLineRun: { count: 3, since: "2026-10-13" } });
  values[5]![1] = 100;
  expect(evaluate("DCOILWTICO", values)).toMatchObject({ state: "calm", aboveLineRun: { count: 0, since: null } });
  values[5]![1] = 100.000001;
  expect(evaluate("DCOILWTICO", values).state).toBe("watching");
});

test("five official readings above 100 stay red when the future broke its run", () => {
  const fixture = warningFixture(), future = futureFixture();
  const before = JSON.stringify([Array.from(fixture), future]);
  const oil = morningWarning(fixture, AS_OF, future).rows[1]!;
  expect(oil).toMatchObject({ state: "red", value: 105, date: "2026-10-16", label: "WTI spot oil",
    source: "https://fred.stlouisfed.org/series/DCOILWTICO", evidence: fixture.get("DCOILWTICO")!.obs,
    aboveLineRun: { count: 5, since: "2026-10-12" },
    frontMonthFuture: { value: 99.9, date: "2026-10-16", aboveLineOfLastFive: 4, stale: false, source: "front-month future" } });
  expect(oil.displayValue).toBe("105 USD/barrel (official spot, 2026-10-16, 0 weekdays behind); 5 straight published readings above 100 since 2026-10-12; front-month future 99.9 on 2026-10-16, 4 of its last 5 settles above 100");
  expect(JSON.stringify([Array.from(fixture), future])).toBe(before);
});

test("five future settles above 100 with official spot under 100 is watching, never red", () => {
  const fixture = warningFixture(), future = futureFixture();
  fixture.get("DCOILWTICO")!.obs.at(-1)!.value = 99;
  future.obs.forEach(o => o.value = 101);
  expect(morningWarning(fixture, AS_OF, future).rows[1]).toMatchObject({ state: "watching", value: 99,
    aboveLineRun: { count: 0, since: null }, frontMonthFuture: { aboveLineOfLastFive: 5 } });
  future.obs.at(-1)!.value = 100;
  expect(morningWarning(fixture, AS_OF, future).rows[1]!.state).toBe("calm");
});

test("official oil run counts all latest published readings and dates its beginning", () => {
  const fixture = warningFixture();
  fixture.get("DCOILWTICO")!.obs = [5, 6, 7, 8, 9, 12, 13, 14, 15, 16].map((day, i) => ({ date: `2026-10-${String(day).padStart(2, "0")}`, value: i ? 101 : 100 }));
  const oil = morningWarning(fixture, AS_OF).rows[1]!;
  expect(oil.aboveLineRun).toEqual({ count: 9, since: "2026-10-06" });
  expect(oil.evidence).toHaveLength(5);
  expect(oil.displayValue).toContain("9 straight published readings above 100 since 2026-10-06");
});

test("official spot tolerates up to seven weekdays of publication lag; eight is unavailable even with a future", () => {
  for (const [asOf, lag] of [["2026-10-21", 3], ["2026-10-27", 7]] as const) {
    const oil = morningWarning(warningFixture(), asOf).rows[1]!;
    expect(oil.state).toBe("red");
    expect(oil.displayValue).toContain(`${lag} weekdays behind`);
  }
  const future = futureFixture();
  future.obs = [20, 21, 22, 23, 26].map(day => ({ date: `2026-10-${day}`, value: 101 }));
  const result = morningWarning(warningFixture(), "2026-10-28", future);
  expect(result.rows[1]).toMatchObject({ state: "unavailable", value: 105, date: "2026-10-16",
    unavailable: "Official spot ends 2026-10-16, 8 weekdays behind (maximum 7)",
    frontMonthFuture: { value: 101, date: "2026-10-26", aboveLineOfLastFive: 5, stale: false } });
  expect(result.rows[1]!.displayValue).toContain("front-month future 101 on 2026-10-26");
  expect(result.switchLine).toContain("INCOMPLETE");
});

test("stale futures are unavailable alongside eligible official spot and cannot change its state", () => {
  const fixture = warningFixture(), future = futureFixture();
  fixture.get("DCOILWTICO")!.obs.at(-1)!.value = 99;
  future.obs.forEach(o => o.value = 101);
  expect(morningWarning(fixture, "2026-10-20", future).rows[1]).toMatchObject({ state: "watching", frontMonthFuture: { stale: false, value: 101 } });
  const oil = morningWarning(fixture, "2026-10-21", future).rows[1]!;
  expect(oil).toMatchObject({ state: "calm", frontMonthFuture: { stale: true, value: null, date: null } });
  expect(oil.displayValue).toContain("front-month future unavailable");
});

test("malformed, unfinished, short or older futures cannot replace official WTI", () => {
  const changes: ((f: WtiFutureCloses) => void)[] = [
    f => { f.obs.pop(); },
    f => { f.obs.reverse(); },
    f => { f.obs[1]!.date = f.obs[0]!.date; },
    f => { f.obs[0]!.date = "2026-02-30"; },
    f => { f.obs.at(-1)!.date = AS_OF; },
    f => { f.obs.at(-1)!.date = "2026-10-18"; },
    f => { f.obs.forEach(o => o.date = o.date.replace("10-", "09-")); },
    ...[NaN, Infinity, 0, -1, "101", null].map(value => (f: WtiFutureCloses) => { f.obs[0]!.value = value as number; }),
  ];
  for (const change of changes) {
    const future = futureFixture(); change(future);
    expect(morningWarning(warningFixture(), AS_OF, future).rows[1]).toMatchObject({ state: "red", value: 105,
      frontMonthFuture: { value: null, date: null, aboveLineOfLastFive: null } });
  }
  const noSpot = warningFixture(); noSpot.delete("DCOILWTICO");
  expect(morningWarning(noSpot, AS_OF, futureFixture()).rows[1]).toMatchObject({ state: "unavailable", value: null, date: null, frontMonthFuture: { value: 99.9 } });
  const shortSpot = warningFixture(); shortSpot.get("DCOILWTICO")!.obs.pop();
  expect(morningWarning(shortSpot, AS_OF, futureFixture()).rows[1]!.state).toBe("unavailable");
});

test("10-year, high-yield and claims thresholds are strict; Sahm is inclusive, before rounding", () => {
  for (const [id, threshold] of [["DGS10", 5.5], ["BAMLH0A0HYM2", 4], ["IC4WSA", 300_000]] as const) {
    expect(latest(id, threshold - 0.000001).state).toBe("calm");
    expect(latest(id, threshold).state).toBe("calm");
    expect(latest(id, threshold + 0.000001).state).toBe("red");
  }
  expect(latest("SAHMREALTIME", 0.499999).state).toBe("calm");
  expect(latest("SAHMREALTIME", 0.5).state).toBe("red");
  expect(latest("SAHMREALTIME", 0.500001).state).toBe("red");
});

test("each series rejects incompatible units and frequency without converting scales", () => {
  for (const id of warningFixture().keys()) {
    const fixture = warningFixture();
    fixture.get(id)!.units = "Thousands of Persons";
    expect(morningWarning(fixture, AS_OF).rows.find((r) => r.id === id)).toMatchObject({ state: "unavailable", value: null, date: null });
    fixture.get(id)!.units = warningFixture().get(id)!.units;
    fixture.get(id)!.frequency = "Annual";
    expect(morningWarning(fixture, AS_OF).rows.find((r) => r.id === id)!.state).toBe("unavailable");
  }
});

test("missing, malformed, nonfinite, unordered, duplicate and future data never become calm", () => {
  const changes = [
    (d: ReturnType<typeof warningFixture>) => d.delete("DGS10"),
    (d: ReturnType<typeof warningFixture>) => { d.get("DGS10")!.obs = []; },
    (d: ReturnType<typeof warningFixture>) => { d.get("DGS10")!.id = "OTHER"; },
    ...[NaN, Infinity, "5.6", null].map((value) => (d: ReturnType<typeof warningFixture>) => { d.get("DGS10")!.obs[0]!.value = value as number; }),
    ...["2026-02-30", "2026-13-01", "not-a-date", "2026-10-18"].map((date) => (d: ReturnType<typeof warningFixture>) => { d.get("DGS10")!.obs[0]!.date = date; }),
    (d: ReturnType<typeof warningFixture>) => { d.get("DGS10")!.obs.push({ date: "2026-10-16", value: 5.7 }); },
    (d: ReturnType<typeof warningFixture>) => { d.get("DGS10")!.obs.unshift({ date: AS_OF, value: 5.7 }); },
  ];
  for (const change of changes) {
    const fixture = warningFixture();
    change(fixture);
    const result = morningWarning(fixture, AS_OF);
    expect(result.rows[2]).toMatchObject({ state: "unavailable", value: null, date: null });
    expect(result).toMatchObject({ complete: false, knownRedCount: 2, unavailableCount: 1, switchOn: false, possibleSwitchOn: true });
    expect(result.switchLine).toBe("2 red, 1 unavailable: table INCOMPLETE; could be switch on, check the unavailable rows.");
  }
  for (const date of ["", "2026-02-30", "2026-10-17T00:00:00Z"]) expect(() => morningWarning(warningFixture(), date)).toThrow("as-of date");
});

test("all switch boundaries and incomplete branches retain honest count and correct placement", () => {
  const fixture = warningFixture();
  fixture.get("DGS10")!.obs[0]!.value = 5.5;
  const two = morningWarning(fixture, AS_OF);
  expect(two).toMatchObject({ switchOn: false, knownRedCount: 2, complete: true, placement: "below_table" });
  expect(two.renderedBlock.endsWith("2 red: switch OFF (three red needed).")).toBe(true);
  fixture.delete("IC4WSA");
  expect(morningWarning(fixture, AS_OF).switchLine).toContain("could be switch on, check the unavailable rows");
  fixture.get("DGS10")!.obs[0]!.value = 5.6;
  expect(morningWarning(fixture, AS_OF)).toMatchObject({ switchOn: true, complete: false, knownRedCount: 3, placement: "lead", switchLine: "3 red, 1 unavailable: switch ON. Table INCOMPLETE." });
  fixture.get("BAMLH0A0HYM2")!.obs[0]!.value = 4.1;
  expect(morningWarning(fixture, AS_OF).knownRedCount).toBe(4);
  const empty = morningWarning(new Map(), AS_OF);
  expect(empty).toMatchObject({ knownRedCount: 0, unavailableCount: 6, switchOn: false, possibleSwitchOn: true });
  expect(empty.renderedBlock).toContain("0 red, 6 unavailable: table INCOMPLETE; could be switch on");
  fixture.set("IC4WSA", warningFixture().get("IC4WSA")!);
  for (const id of ["DFF", "DCOILWTICO", "DGS10", "BAMLH0A0HYM2"]) for (const o of fixture.get(id)!.obs) o.value = 1;
  fixture.delete("IC4WSA");
  const oneUnknown = morningWarning(fixture, AS_OF);
  expect(oneUnknown).toMatchObject({ knownRedCount: 0, unavailableCount: 1, possibleSwitchOn: false, switchLine: "0 red, 1 unavailable: table INCOMPLETE; switch status unconfirmed." });
});

test("dated observations remain visible without invented stale-age rules; inputs are not mutated", () => {
  const fixture = warningFixture();
  fixture.get("SAHMREALTIME")!.obs = [{ date: "2020-01-01", value: 0.5 }];
  const before = JSON.stringify([...fixture]);
  expect(morningWarning(fixture, AS_OF).rows[5]).toMatchObject({ date: "2020-01-01", state: "red" });
  expect(JSON.stringify([...fixture])).toBe(before);
});

test("canonical Morning brief requests extras and limits its table exception, consequences and placement", () => {
  const brief = readFileSync(join(import.meta.dir, "../jobs/morning.md"), "utf8");
  for (const text of ['extra: ["IC4WSA", "SAHMREALTIME"]', "No tables except the six-row warning", "about 400-word", "put the returned block first", "existing confirmed rules in the owner's agreements", "to that same switch line", "Switch consequences unavailable", "never authorizes orders"]) expect(brief).toContain(text);
  expect(brief).not.toContain("four red");
  expect(brief).toContain("90 calendar days");
  expect(brief).toContain("five latest published official spot readings");
  expect(brief).toContain("tested since 1997");
  expect(brief).not.toContain("180 days");
  expect(brief).not.toContain("check before buying");
  expect(brief).toContain("The switch is a sell rule only");
  expect(brief).toContain("not a seventh row");
});

test("Fed rise odds sit last in the block and leave the rows, the count, the switch and its placement alone", () => {
  const path = { asOf: "2026-10-16", meetings: [
    { date: "2026-10-28", expectedChangeBps: 20.09 }, { date: "2026-12-09", expectedChangeBps: 4.9 }, { date: "2027-01-27", expectedChangeBps: 25 }] };
  const line = "Market odds of a Fed rise: 80% at the Oct 28 meeting, 20% at the Dec 9 meeting (futures closes of Oct 16). Context only, not counted as a red.";
  const on = warningFixture(), off = warningFixture();
  off.get("DGS10")!.obs[0]!.value = 5.5;
  for (const fixture of [on, off]) {
    const { renderedBlock, ...plain } = morningWarning(fixture, AS_OF);
    const { renderedBlock: withOdds, fedRiseOdds: odds, ...rest } = morningWarning(fixture, AS_OF, undefined, path);
    expect(rest).toEqual(plain);
    expect(rest.rows).toHaveLength(6);
    expect(withOdds).toBe(`${renderedBlock}\n\n${line}`);
    expect(odds).toEqual({ asOf: "2026-10-16", line, meetings: [{ date: "2026-10-28", risePct: 80 }, { date: "2026-12-09", risePct: 20 }] });
  }
});

test("Fed rise odds: a priced cut is 0%, more than a quarter point is 100%, and missing prices read unavailable, never 0%", () => {
  const odds = (...changes: number[]) => fedRiseOdds({ asOf: "2026-10-16", meetings: changes.map((expectedChangeBps, i) => ({ date: `2026-1${i}-28`, expectedChangeBps })) }).meetings.map(m => m.risePct);
  expect(odds(-12.5, 31)).toEqual([0, 100]);
  expect(odds(0, 25)).toEqual([0, 100]);
  const gap = fedRiseOdds({ asOf: "2026-10-16", meetings: [{ date: "2026-10-28", expectedChangeBps: 10 }, { date: "2026-12-09", missing: true, reason: "A meeting contract is unavailable" }] });
  expect(gap.meetings[1]).toEqual({ date: "2026-12-09", risePct: null, unavailable: "A meeting contract is unavailable" });
  expect(gap.line).toStartWith("Market odds of a Fed rise: 40% at the Oct 28 meeting, unavailable at the Dec 9 meeting (futures closes of Oct 16).");
  expect(fedRiseOdds({ asOf: "2026-10-16", meetings: [{ date: "2026-10-28", expectedChangeBps: 10 }] }).line).toContain("40% at the Oct 28 meeting, unavailable for the one after");
  expect(fedRiseOdds({ meetings: [] }).line).toBe("Market odds of a Fed rise: unavailable. Context only, not counted as a red.");
});

test("stored-only macro reads ignore legacy series and perform no acquisition", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-morning-warning-"));
  try {
    const result = Bun.spawnSync({ cmd: [process.execPath, "test/fixtures/morning-warning-probe.ts", dir], cwd: join(import.meta.dir, ".."), env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH! } });
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    const data = JSON.parse(result.stdout.toString());
    expect(data).toMatchObject({ fetchCalls: 0, cacheUnchanged: true, globalLiquidityPresent: true, releaseCalendarPresent: true });
    expect(data.netLiquidity).toBeUndefined();
    expect(data.warning).toEqual(morningWarning(new Map(), AS_OF, undefined, data.fedPath));
    // No futures are saved here: the odds read unavailable, and the switch is judged as without them.
    expect(data.warning.fedRiseOdds.meetings).toHaveLength(2);
    expect(data.warning.fedRiseOdds.meetings.every((m: { risePct: number | null; unavailable?: string }) => m.risePct === null && !!m.unavailable)).toBe(true);
    expect(data.warning.switchLine).toBe(morningWarning(new Map(), AS_OF).switchLine);
    expect(data.rows).toHaveLength(16);
    expect(data.refiningMargin?.value).toBeFalsy();
    expect(data.extra.map((r: { id: string }) => r.id)).toEqual(["IC4WSA", "SAHMREALTIME", "DGS10"]);
    expect(data.extra.every((r: { missing: boolean }) => r.missing)).toBe(true);
    expect(data.withoutExtra).toMatchObject({ knownRedCount: 0, unavailableCount: 6, complete: false, switchOn: false });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("cached futures do not replace unavailable spot data on the site or in macro", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-morning-future-"));
  try {
    const result = Bun.spawnSync({ cmd: [process.execPath, "test/fixtures/morning-warning-probe.ts", dir, "future"], cwd: join(import.meta.dir, ".."),
      env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH! } });
    expect(result.stderr.toString()).toBe(""); expect(result.exitCode).toBe(0);
    const data = JSON.parse(result.stdout.toString());
    expect(data.warning).toEqual(morningWarning(new Map(), AS_OF, futureFixture(), data.fedPath));
    expect(data).toMatchObject({ fetchCalls: 0, cacheUnchanged: true,
      switch2022: { reds: 0, unavailable: 6, of: 6, on: false, dataThrough: null } });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("WTI reader excludes unfinished bars, reuses the New York day's cache and falls back softly", () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-wti-reader-"));
  try {
    const result = Bun.spawnSync({ cmd: [process.execPath, "test/fixtures/morning-warning-probe.ts", dir, "reader"], cwd: join(import.meta.dir, ".."),
      env: { TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR!, PATH: process.env.PATH! } });
    expect(result.stderr.toString()).toBe(""); expect(result.exitCode).toBe(0);
    const data = JSON.parse(result.stdout.toString());
    expect(data).toMatchObject({ missing: null, missingOnFailure: null, calls: 3, callsBeforeCached: 3,
      oldInPage: { obs: [{ date: "2026-10-15", value: 103 }], fetchedDay: "2026-10-16" } });
    expect(data.oldOnFailure).toEqual(data.oldInPage);
    expect(data.fresh).toEqual(futureFixture());
    expect(data.reused).toEqual(data.fresh);
    expect(data.reusedAfterUtcMidnight).toEqual(data.fresh);
    expect(data.stored.bars.map((b: { date: string }) => b.date)).toEqual(futureFixture().obs.map(o => o.date));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

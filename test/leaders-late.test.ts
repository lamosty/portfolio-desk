import { expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Bar } from "../src/data/bars";
import { expectedHistorySessions } from "../src/data/volume";
import { leadersBitcoinBars, readLeadersSessions, readLeadersView, saveLeadersBitcoinDaily, saveLeadersLateRow, saveLeadersSession,
  type LeadersInput, type LeadersRow, type LeadersSession } from "../src/leaders";
import { runLeadersWatch } from "../scripts/leaders-watch";
import { runLeadersLate } from "../scripts/leaders-late";

// Invented prices and dates only, as in test/leaders.test.ts.
const watchNow = "2026-12-01T23:05:00Z", lateNow = "2026-12-02T05:20:00Z";
const fixtureDates = (from: string) => {
  const observed: string[] = [];
  for (let t = Date.parse(from); t <= Date.parse("2026-12-01"); t += 864e5) if (![0, 6].includes(new Date(t).getUTCDay())) observed.push(new Date(t).toISOString().slice(0, 10));
  return expectedHistorySessions(observed, "2026-12-01", from);
};
const dates = fixtureDates("2025-01-02"), session = dates.at(-1)!, before = dates.at(-2)!;
const bars = (fn = (i: number) => 100 + i / 10, ds = dates): Bar[] => ds.map((date, i) => ({ date, close: fn(i), volume: i % 2 ? 200 : 100,
  complete: true, provenance: { source: "fixture", currency: "USD", session: "regular", adjustment: "split-adjusted" } }));
const stocks = (symbols: string[]) => symbols.map(symbol => ({ symbol, held: false, watchlist: false, universe: true }));
const scratch = () => mkdtempSync(join(tmpdir(), "desk-leaders-late-test-"));
const coin = (through: string, fn = (i: number, _date: string) => 300 + i / 2, from = "2025-01-01") => {
  const out: { date: string; close: number }[] = [];
  for (let t = Date.parse(from), i = 0; t <= Date.parse(through); t += 864e5, i++) { const date = new Date(t).toISOString().slice(0, 10); out.push({ date, close: fn(i, date) }); }
  return out;
};
const crossRow = (key: string, available: boolean): LeadersRow => ({ key, kind: "cross-asset", name: key, symbol: `FIC${key.toUpperCase()}`, held: false, watchlist: false, universe: false,
  metrics: available ? { close: 5 } : {}, flags: [], ...(available ? {} : { unavailable: "No settled close for this session; no flag inferred from stale prices." }) });
const store = (dir: string, date: string, bitcoin: boolean, oil: boolean) => saveLeadersSession(dir,
  { version: 1, asOf: date, observedAt: watchNow, membershipBasis: "fictional fixture", rows: [crossRow("bitcoin", bitcoin), crossRow("oil", oil)] });
const cross = (s: LeadersSession | undefined, key: string) => s?.rows.find(r => r.kind === "cross-asset" && r.key === key);
const sessionOf = (dir: string, date: string) => readLeadersSessions(dir, date).find(s => s.asOf === date);
const writeBand = (dir: string, rows = coin("2026-11-29")) => {
  mkdirSync(join(dir, "btc-band-rule"), { recursive: true });
  writeFileSync(join(dir, "btc-band-rule", "daily.json"), JSON.stringify({ source: "fixture", fetchedAt: "2026-11-30T06:00:00Z", rows }));
};

/** The desk's inputs as loadLeadersInput would build them: bitcoin from the stored files,
 * oil from what the cache holds (the injected oil fetch moves it to the session). */
function harness(dir: string, closes?: (i: number, date: string) => number, coinFrom?: string) {
  const state = { oilThrough: before }, calls = { bitcoin: [] as string[], oil: 0 };
  const input = (now: string): LeadersInput => ({ now, histories: new Map([["QQQ", bars(() => 100)], ["SPY", bars(() => 100)], ["FICX", bars(i => 100 + i / 3)]]),
    groups: [], stocks: stocks(["FICX"]), assets: [
      { key: "bitcoin", symbol: "FICBTC", name: "Fictional coin", instrument: "fixture", calendar: "daily", bars: leadersBitcoinBars(dir) },
      { key: "oil", symbol: "FICOIL", name: "Fictional oil", instrument: "fixture", bars: bars(i => 70 + i / 20, dates.filter(d => d <= state.oilThrough)) }] });
  const run = (bitcoin?: (through: string) => Promise<{ date: string; close: number }[]>) => runLeadersLate([], { now: lateNow, dataDir: dir, input,
    bitcoin: bitcoin ?? (async through => { calls.bitcoin.push(through); return coin(through, closes, coinFrom); }),
    oil: async () => { calls.oil++; state.oilThrough = session; } });
  return { state, calls, input, run };
}

test("a watch before the closes exist stores both rows blank; the morning run fills them beside the session", async () => {
  const dir = scratch(); writeBand(dir);
  const h = harness(dir), band = readFileSync(join(dir, "btc-band-rule", "daily.json"));
  expect(runLeadersWatch([], { input: h.input(watchNow), dataDir: dir }).status).toBe("saved");
  const file = join(dir, "leaders", `${session}.json`), stored = readFileSync(file);
  // Today's fault: both cross-asset rows of the stored session are blank.
  for (const key of ["bitcoin", "oil"]) expect(cross(sessionOf(dir, session), key)?.unavailable).toBeDefined();

  const result = await h.run();
  expect(result).toEqual({ status: "filled", written: [`${session}:bitcoin`, `${session}:oil`], missing: [] });
  expect(h.calls).toEqual({ bitcoin: [session], oil: 1 });
  for (const key of ["bitcoin", "oil"]) {
    const row = cross(sessionOf(dir, session), key)!;
    expect(row.unavailable).toBeUndefined(); expect(row.metrics.close).toBeGreaterThan(0); expect(row.metrics.return20d).toBeDefined();
    expect(lstatSync(join(dir, "leaders", `${session}.late-${key}.json`)).mode & 0o777).toBe(0o600);
  }
  const view = readLeadersView(dir, lateNow);
  expect(view.asOf).toBe(session);
  expect(view.crossAssets.map(r => [r.key, r.unavailable === undefined])).toEqual([["bitcoin", true], ["oil", true]]);
  expect(cross(sessionOf(dir, session), "bitcoin")!.metrics.close).toBe(coin(session).at(-1)!.close);
  expect(lstatSync(join(dir, "leaders", "bitcoin-daily.json")).mode & 0o777).toBe(0o600);
  expect(readFileSync(file)).toEqual(stored);
  expect(readFileSync(join(dir, "btc-band-rule", "daily.json"))).toEqual(band);
});

test("first write wins per row: a second run or other closes change nothing, and two runs at once are safe", async () => {
  const dir = scratch(); writeBand(dir); store(dir, session, false, false);
  const band = readFileSync(join(dir, "btc-band-rule", "daily.json"));
  await harness(dir).run();
  const lateFile = join(dir, "leaders", `${session}.late-bitcoin.json`), first = readFileSync(lateFile);
  const again = harness(dir, i => 900 + i);
  expect(await again.run()).toEqual({ status: "nothing-to-do" });
  expect(again.calls).toEqual({ bitcoin: [], oil: 0 });
  const other = { ...cross(sessionOf(dir, session), "bitcoin")!, metrics: { close: 1 } };
  expect(saveLeadersLateRow(dir, session, lateNow, other)).toBe("already-observed");
  expect(readFileSync(lateFile)).toEqual(first);
  expect(readFileSync(join(dir, "btc-band-rule", "daily.json"))).toEqual(band);

  const both = scratch(); writeBand(both); store(both, session, false, false);
  const results = await Promise.all([harness(both).run(), harness(both, i => 900 + i).run()]);
  expect(results.flatMap(r => "written" in r ? r.written : []).sort()).toEqual([`${session}:bitcoin`, `${session}:oil`]);
  expect([coin(session).at(-1)!.close, coin(session, i => 900 + i).at(-1)!.close]).toContain(cross(sessionOf(both, session), "bitcoin")!.metrics.close!);
});

test("a late file that fails a check is skipped and never makes the reader throw", () => {
  const good = (key = "bitcoin", asOf = session) => ({ version: 1, asOf, observedAt: lateNow, row: crossRow(key, true) });
  const cases: [string, (path: string) => void][] = [
    ["wrong session date", path => writeFileSync(path, JSON.stringify(good("bitcoin", before)), { mode: 0o600 })],
    ["key not matching the name", path => writeFileSync(path, JSON.stringify(good("oil")), { mode: 0o600 })],
    ["group-readable", path => { writeFileSync(path, JSON.stringify(good()), { mode: 0o600 }); chmodSync(path, 0o640); }],
    ["symbolic link", path => { const real = join(scratch(), "real.json"); writeFileSync(real, JSON.stringify(good()), { mode: 0o600 }); symlinkSync(real, path); }],
    ["bad JSON", path => writeFileSync(path, "{", { mode: 0o600 })],
    ["JSON null", path => writeFileSync(path, "null", { mode: 0o600 })],
    ["row still unavailable", path => writeFileSync(path, JSON.stringify({ ...good(), row: crossRow("bitcoin", false) }), { mode: 0o600 })],
    ["other version", path => writeFileSync(path, JSON.stringify({ ...good(), version: 2 }), { mode: 0o600 })],
  ];
  for (const [name, write] of cases) {
    const dir = scratch(); store(dir, session, false, false);
    write(join(dir, "leaders", `${session}.late-bitcoin.json`));
    expect([name, cross(sessionOf(dir, session), "bitcoin")?.unavailable]).toEqual([name, expect.any(String)]);
    expect(() => readLeadersView(dir, lateNow)).not.toThrow();
  }
  // The same file with every check passing is laid over the blank row.
  const dir = scratch(); store(dir, session, false, false);
  writeFileSync(join(dir, "leaders", `${session}.late-bitcoin.json`), JSON.stringify(good()), { mode: 0o600 });
  expect(cross(sessionOf(dir, session), "bitcoin")).toEqual(crossRow("bitcoin", true));
  expect(cross(sessionOf(dir, session), "oil")?.unavailable).toBeDefined();
});

test("bitcoin's source without the day leaves bitcoin blank with its reason, and oil is still filled", async () => {
  const dir = scratch(); writeBand(dir); store(dir, session, false, false);
  const result = await harness(dir).run(async () => { throw new Error("Bitcoin daily closes: the required UTC close is unavailable."); });
  expect(result).toEqual({ status: "partly-filled", written: [`${session}:oil`],
    missing: [{ date: session, key: "bitcoin", reason: "Bitcoin daily closes: the required UTC close is unavailable." }] });
  expect(existsSync(join(dir, "leaders", "bitcoin-daily.json"))).toBe(false);
  expect(existsSync(join(dir, "leaders", `${session}.late-bitcoin.json`))).toBe(false);
  expect(cross(sessionOf(dir, session), "bitcoin")?.unavailable).toBeDefined();
  expect(cross(sessionOf(dir, session), "oil")?.unavailable).toBeUndefined();
});

test("no stored session, rows already present or only one row blank: requests only what a blank row needs", async () => {
  const empty = harness(scratch());
  expect(await empty.run()).toEqual({ status: "nothing-to-do" }); expect(empty.calls).toEqual({ bitcoin: [], oil: 0 });
  const full = scratch(); store(full, session, true, true);
  const h = harness(full); expect(await h.run()).toEqual({ status: "nothing-to-do" }); expect(h.calls).toEqual({ bitcoin: [], oil: 0 });
  const olderOnly = scratch(); store(olderOnly, before, true, true);
  const o = harness(olderOnly); expect(await o.run()).toEqual({ status: "nothing-to-do" }); expect(o.calls).toEqual({ bitcoin: [], oil: 0 });
  const oilOnly = scratch(); writeBand(oilOnly); store(oilOnly, session, true, false);
  const p = harness(oilOnly);
  expect(await p.run()).toEqual({ status: "filled", written: [`${session}:oil`], missing: [] });
  expect(p.calls).toEqual({ bitcoin: [], oil: 1 });
});

test("an older session's blank row is filled too, in date order before the newer one", async () => {
  const dir = scratch(); writeBand(dir); store(dir, before, false, true); store(dir, session, false, false);
  const h = harness(dir), result = await h.run();
  expect(result).toEqual({ status: "filled", written: [`${before}:bitcoin`, `${session}:bitcoin`, `${session}:oil`], missing: [] });
  expect(h.calls.bitcoin).toEqual([session]);
  expect(cross(sessionOf(dir, before), "bitcoin")!.metrics.close).toBe(coin(before).at(-1)!.close);
  expect(cross(sessionOf(dir, before), "oil")).toEqual(crossRow("oil", true));
});

test("a flag on one session's late row is not new again on the next session's late row", async () => {
  const dir = scratch(); store(dir, before, false, true); store(dir, session, false, true);
  // Four quiet years, then a steep three-week climb: both sessions sit in the top tail.
  const h = harness(dir, (i, date) => date < "2026-11-06" ? 100 + 2 * Math.sin(i) : 100 * 1.03 ** ((Date.parse(date) - Date.parse("2026-11-05")) / 864e5), "2022-06-01");
  expect((await h.run()).written).toEqual([`${before}:bitcoin`, `${session}:bitcoin`]);
  const flag = (date: string) => cross(sessionOf(dir, date), "bitcoin")!.flags.find(f => f.flag === "extreme");
  expect(flag(before)).toEqual({ flag: "extreme", direction: "buy", isNew: true, since: before });
  expect(flag(session)).toEqual({ flag: "extreme", direction: "buy", isNew: false, since: before });
});

test("the leaders list takes whichever bitcoin file ends later", () => {
  const dir = scratch(); expect(leadersBitcoinBars(dir)).toEqual([]);
  writeBand(dir, coin("2026-11-29"));
  saveLeadersBitcoinDaily(dir, { source: "fixture", fetchedAt: lateNow, rows: coin("2026-12-01", i => 500 + i) });
  expect(leadersBitcoinBars(dir).at(-1)).toEqual({ date: "2026-12-01", close: coin("2026-12-01", i => 500 + i).at(-1)!.close });
  writeBand(dir, coin("2026-12-06"));
  expect(leadersBitcoinBars(dir).at(-1)).toEqual(coin("2026-12-06").at(-1)!);
  // An invalid late-run file is a real fault and stays visible, as the band file's always was.
  writeFileSync(join(dir, "leaders", "bitcoin-daily.json"), "{", { mode: 0o600 });
  expect(() => leadersBitcoinBars(dir)).toThrow("bitcoin daily history is invalid");
});

test("a job draft made before the late run sees the late rows through its linked folder", async () => {
  const live = scratch(), draft = scratch(); writeBand(live); store(live, session, false, false);
  symlinkSync(join(live, "leaders"), join(draft, "leaders"));
  await harness(live).run();
  expect(readLeadersSessions(draft, session)).toEqual(readLeadersSessions(live, session));
  expect(cross(sessionOf(draft, session), "bitcoin")?.unavailable).toBeUndefined();
  expect(readLeadersView(draft, lateNow)).toEqual(readLeadersView(live, lateNow));
  expect(leadersBitcoinBars(draft)).toEqual(leadersBitcoinBars(live));
});

import { expect, test } from "bun:test";
import { checkLongHistoryRoom, firstFullDailyMonth, spliceCandles } from "../src/data/long-bars";
import { toMonthly, toWeekly, type Candle } from "../src/calc/chart-range";
import { join } from "node:path";

const c = (date: string, close: number): Candle => ({ date, close, open: close, high: close + 1, low: close - 1, partial: false });
test("weekly splice keeps provider history before the first daily week and saved daily values thereafter", () => {
  const saved = [c("2025-01-08", 100), c("2025-01-17", 110), c("2025-01-24", 120)];
  const provider = [c("2024-12-27", 90), c("2025-01-10", 101), c("2025-01-17", 110.5), c("2025-01-24", 120.5)];
  const result = spliceCandles(saved, provider);
  expect(result.candles.map(c => c.close)).toEqual([90, 100, 110, 120]); expect(result.extended).toBe(true); expect(result.overlap).toBe(2); expect(result.medianGapPct).toBeLessThan(1);
  expect(provider[1]!.close).toBe(101);
});
test("overlap median above one percent refuses the splice; absent overlap also refuses", () => {
  const saved = [c("2025-01-03", 10), c("2025-01-10", 10), c("2025-01-17", 10)];
  const provider = [c("2024-12-27", 5), c("2025-01-10", 20), c("2025-01-17", 20)];
  expect(spliceCandles(saved, provider)).toMatchObject({ candles: saved, medianGapPct: 50, extended: false });
  expect(spliceCandles(saved, [])).toMatchObject({ candles: saved, medianGapPct: null, extended: false });
});
test("monthly splice replaces the first incomplete daily month and uses exact daily from the first full month", () => {
  const bars = [c("2025-01-15", 10), c("2025-01-31", 11), c("2025-02-03", 12), c("2025-02-28", 13)];
  const cutoff = firstFullDailyMonth(bars); expect(cutoff).toBe("2025-02");
  expect(firstFullDailyMonth([c("2025-02-03", 12)])).toBe("2025-02");
  const result = spliceCandles(toMonthly(bars, "2025-03-01"), [c("2024-12-31", 8), c("2025-01-31", 11), c("2025-02-28", 13)], true, cutoff);
  expect(result.candles.map(c => c.close)).toEqual([8, 11, 13]); expect(result.overlap).toBe(1);
  const limited = spliceCandles(toMonthly(bars, "2025-03-01"), [c("2025-02-28", 13)], true, cutoff);
  expect(limited.candles.map(c => c.close)).toEqual([11, 13]);
  expect(toWeekly(bars)).toHaveLength(4);
});
test("preflight names cap, desk and provider shortfalls without requesting data", () => {
  const budget = { budget: 100, usedLast24h: 0, inFlight: 0, providerRemaining: 100, reserveFloor: 10 };
  expect(() => checkLongHistoryRoom(9, 8, 0, budget)).toThrow("run credit cap has 8; shortfall 1");
  expect(() => checkLongHistoryRoom(9, 20, 0, { ...budget, budget: 8 })).toThrow("desk daily budget has 8; shortfall 1");
  expect(() => checkLongHistoryRoom(9, 20, 0, { ...budget, providerRemaining: 18 })).toThrow("provider paid room above reserve has 8; shortfall 1");
  expect(() => checkLongHistoryRoom(9, 20, 0, budget)).not.toThrow();
});
async function probe(mode: string) {
  const child = Bun.spawn([process.execPath, "test/fixtures/long-bars-probe.ts", mode], { cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH!, HOME: process.env.HOME!, TMPDIR: process.env.TMPDIR!, DESK_HTTP_PACE_MS: process.env.DESK_HTTP_PACE_MS!, DESK_HTTP_STATE_DIR: process.env.DESK_HTTP_STATE_DIR! } });
  const [out, err, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (exit) throw new Error(err); return JSON.parse(out);
}
test("collection is off by default and small cap or daily room refuses before any call", async () => {
  const off = await probe("off"); expect(off.result.off).toBe(true); expect(off.result.rows).toHaveLength(1); expect(off.result.rows[0]).toMatchObject({ symbol: "AAA", status: "refused", creditsUsed: 0 }); expect(off.calls).toHaveLength(0);
  for (const mode of ["cap", "budget"]) { const r = await probe(mode); expect(r.result.rows[0]).toMatchObject({ status: "refused", creditsUsed: 0 }); expect(r.result.rows[0].reason).toContain("shortfall"); expect(r.calls).toHaveLength(0); }
});
test("weekly and monthly requests use the shared reservation and attribution, save privately and skip existing symbols", async () => {
  const r = await probe("success");
  expect(r.calls).toHaveLength(2); expect(r.calls.map((c: any) => c.resolution)).toEqual(["W", "M"]);
  expect(r.calls.every((c: any) => c.splits === "true" && c.dividends === "false")).toBe(true);
  expect(r.result).toMatchObject({ creditsUsed: 2, monthlyCredits: 1 });
  expect(r.mode).toBe(0o600); expect(r.dirMode).toBe(0o700); expect(r.skipped.rows[0].skipped).toBe(true);
  expect(r.attribution.every((a: any) => a.source === "runner" && a.job === "long-bars" && a.runId)).toBe(true);
  expect(r.history.weeklySplice.extended).toBe(true); expect(r.history.monthlySplice.extended).toBe(true);
  expect(r.history.monthly.some((c: any) => c.approximated)).toBe(false);
  expect(r.read.rows).toHaveLength(1); expect(r.read.creditsUsed).toBe(0);
  expect(r.chart.floorMap.weekly.historyStart).toBe(r.history.weekly[0].date);
  expect(r.chart.floorMap.monthly).toBeDefined(); expect(r.read.rows[0].symbol).toBe("AAA");
  expect(r.read.rows[0].dailyClose).toEqual({ date: "2025-03-14", close: 20 });
  expect(r.chart.floorMap.weekly.dailyClose).toEqual(r.read.rows[0].dailyClose);
  expect(r.read.rows[0].rangeZones.every((z: any) => z.dailyDistancePct === 0 && ["floor", "ceiling"].includes(z.role))).toBe(true);
  expect(r.universeWithoutReading).toMatchObject({ symbols: [], note: "No saved account snapshot is available; using Favorites only." });
  expect(r.universeWithReading.symbols).toEqual(["AAA"]);
});
test("only empty or failed monthly requests fall back to flagged weekly approximation", async () => {
  for (const mode of ["monthly-empty", "monthly-fail"]) {
    const r = await probe(mode); expect(r.saved.monthlyUnavailable).toBe(true); expect(r.calls).toHaveLength(2);
    expect(r.history.monthly.some((c: any) => c.approximated)).toBe(true); expect(r.history.monthly.at(-1).approximated).toBeUndefined();
  }
});
test("a daily adjustment mismatch stops collection before requests", async () => {
  const r = await probe("provenance"); expect(r.result.rows[0]).toMatchObject({ status: "refused", creditsUsed: 0 }); expect(r.result.rows[0].reason).toContain("provenance"); expect(r.calls).toHaveLength(0);
});

test("bad provider candles are counted, gaps store nothing, and the next symbol still completes", async () => {
  for (const mode of ["bad-weekly", "bad-monthly"]) {
    const r = await probe(mode), bad = r.result.rows[0], good = r.result.rows[1];
    expect(r.error).toBeUndefined(); expect(r.saved).toBeNull(); expect(r.followingSaved).toBe(true);
    expect(bad).toMatchObject({ symbol: "AAA", status: "failed", droppedCandles: { weekly: mode === "bad-weekly" ? 1 : 0, monthly: mode === "bad-monthly" ? 1 : 0 }, creditsUsed: mode === "bad-weekly" ? 1 : 2 });
    expect(bad.reason).toContain("uncovered periods"); expect(bad.reason).toContain("nothing stored");
    expect(good).toMatchObject({ symbol: "BBB", status: "stored", creditsUsed: 2, droppedCandles: { weekly: 0, monthly: 0 } });
    expect(r.result.creditsUsed).toBe(mode === "bad-weekly" ? 3 : 4);
    expect(r.emitted).toEqual(r.result.rows); expect(r.emitted).toHaveLength(2);
  }
});
test("a nonpositive edge candle is dropped without inventing an internal history gap", async () => {
  const r = await probe("bad-edge"), row = r.result.rows[0];
  expect(row).toMatchObject({ symbol: "AAA", status: "stored", creditsUsed: 2, droppedCandles: { weekly: 1, monthly: 0 } });
  expect(r.saved.weekly.every((c: any) => c.low > 0)).toBe(true);
  expect(r.saved.weekly[0].date).toBe("2010-01-15"); expect(r.followingSaved).toBe(true);
  expect(r.emitted).toEqual(r.result.rows); expect(r.result.creditsUsed).toBe(4);
});

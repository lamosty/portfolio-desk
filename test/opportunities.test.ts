import { expect, test } from "bun:test";
import * as options from "../src/calc/options";

const contract = (optionSymbol: string, side: "call" | "put", strike: number, v: number | undefined, oi: number | undefined, updated = "2026-09-30T15:00:00.000Z") => ({ optionSymbol, side, strike, expiration: "2026-10-16", volume: v, openInterest: oi, updated });

test("options activity deduplicates by contract and aligns one quote minute before summing", () => {
  const s = options.summarizeOptionActivity([
    contract("A", "call", 100, 10, 20), contract("A", "call", 100, 10, 20),
    contract("B", "put", 95, 30, 0), contract("C", "call", 110, 500, 50, "2026-09-30T14:59:00.000Z"),
    { ...contract("D", "put", 90, 1000, 100), updated: undefined },
  ]);
  expect(s.total).toEqual({ contracts: 2, volume: 40, openInterest: 20, knownVolume: 40, knownOpenInterest: 20, volumeToOpenInterest: 2 });
  expect(s.coverage).toEqual({ receivedContracts: 5, duplicatesRemoved: 1, uniqueContracts: 4, alignedContracts: 2, excludedOtherMinutes: 1, missingQuoteTime: 1 });
  expect(s.callShareOfVolumePct).toBe(25);
  expect(s.puts.volumeToOpenInterest).toBeNull();
  expect(s.byExpiry[0]!.shareOfVolumePct).toBe(100);
  expect(s.byStrike[0]!.key).toBe("2026-10-16 95");
  expect(s.largestVolumeContracts[0]!.optionSymbol).toBe("B");
});

test("missing option OI cannot look like complete coverage or an infinite activity ratio", () => {
  const s = options.summarizeOptionActivity([contract("A", "call", 100, 10, undefined)]);
  expect(s.total.openInterest).toBeNull();
  expect(s.total.volumeToOpenInterest).toBeNull();
  expect(s.total.knownVolume).toBe(10);
});

test("observed option changes use common contracts and expose changed coverage", () => {
  const s = options.compareOptionActivity([contract("A", "call", 100, 30, 25), contract("C", "put", 90, 400, 900)], [contract("A", "call", 100, 10, 20, "2026-09-29T15:00:00.000Z"), contract("B", "call", 105, 900, 100, "2026-09-29T15:00:00.000Z")]);
  expect(s).toMatchObject({ commonContracts: 1, addedContracts: 1, droppedContracts: 1, observedOpenInterestChange: 5, volumeVsPreviousRatio: 3, volumeComparedContracts: 1 });
  const mismatch = options.compareOptionActivity([contract("A", "call", 100, 30, 25)], [contract("A", "call", 100, 10, 20, "2026-09-29T16:00:00.000Z")]);
  expect(mismatch.volumeVsPreviousRatio).toBeNull();
  expect(mismatch.observedOpenInterestChange).toBe(5);
});

const candles = (date: string, openUtc: number, count: number, v: number) => Array.from({ length: count }, (_, i) => ({ time: new Date(Date.parse(`${date}T${String(openUtc).padStart(2, "0")}:30:00Z`) + i * 60_000).toISOString(), volume: v }));

test("minute-relative volume compares a morning prefix, excludes the partial bar and keeps premarket distinct", async () => {
  const volume = await import("../src/data/volume");
  const s = volume.relativeSessionVolume([{ time: "2026-09-30T12:00:00Z", volume: 10000 }, ...candles("2026-09-30", 13, 11, 20)], [{ date: "2026-09-29", candles: candles("2026-09-29", 13, 390, 10) }], "2026-09-30T13:40:30Z");
  expect(s).toMatchObject({ cumulativeVolume: 200, typicalCumulativeVolume: 100, relativeVolume: 2, completedSessionMinutes: 10, asOf: "2026-09-30T13:40:00.000Z", premarket: { observedVolume: 10000, observedMinutes: 1 } });
  expect(s.baselineSessions).toEqual([{ date: "2026-09-29", volume: 100 }]);
});

test("session-minute alignment follows US DST in spring and autumn", async () => {
  const volume = await import("../src/data/volume");
  const spring = volume.relativeSessionVolume(candles("2026-03-09", 13, 10, 20), [{ date: "2026-03-06", candles: candles("2026-03-06", 14, 390, 10) }], "2026-03-09T13:40:00Z");
  expect(spring.relativeVolume).toBe(2);
  expect(spring.completedSessionMinutes).toBe(10);
  const autumn = volume.relativeSessionVolume(candles("2026-11-02", 14, 10, 20), [{ date: "2026-10-30", candles: candles("2026-10-30", 13, 390, 10) }], "2026-11-02T14:40:00Z");
  expect(autumn.relativeVolume).toBe(2);
  expect(autumn.session).toBe("2026-11-02");
});

test("early closes and missing sessions do not shrink the denominator; repeated dates count once", async () => {
  const volume = await import("../src/data/volume");
  const full = { date: "2026-11-25", candles: candles("2026-11-25", 14, 390, 10) };
  const s = volume.relativeSessionVolume(candles("2026-11-30", 14, 270, 20), [full, full, { date: "2026-11-27", candles: candles("2026-11-27", 14, 210, 10) }, { date: "2026-11-24", candles: [] }], "2026-11-30T19:00:00Z");
  expect(s.relativeVolume).toBe(2);
  expect(s.typicalCumulativeVolume).toBe(2700);
  expect(s.baselineSessions).toEqual([{ date: "2026-11-25", volume: 2700 }]);
  expect(s.excludedSessions.map((s) => s.date)).toEqual(["2026-11-27", "2026-11-24"]);
});

test("an early-close baseline remains usable before its close; premarket does not become regular-session RVOL", async () => {
  const volume = await import("../src/data/volume");
  const early = { date: "2026-11-27", candles: candles("2026-11-27", 14, 210, 10) };
  const morning = volume.relativeSessionVolume(candles("2026-11-30", 14, 10, 20), [early], "2026-11-30T14:40:00Z");
  expect(morning.relativeVolume).toBe(2);
  expect(morning.excludedSessions).toEqual([]);
  const premarket = volume.relativeSessionVolume([{ time: "2026-11-30T13:00:00Z", volume: 500 }], [early], "2026-11-30T14:00:00Z");
  expect(premarket).toMatchObject({ phase: "premarket", relativeVolume: null, cumulativeVolume: null, completedSessionMinutes: 0, premarket: { observedVolume: 500 } });
});

test("a missing current minute leaves relative volume unavailable, not underestimated", async () => {
  const volume = await import("../src/data/volume");
  const current = candles("2026-09-30", 13, 10, 20).filter((_, i) => i !== 4);
  const s = volume.relativeSessionVolume(current, [{ date: "2026-09-29", candles: candles("2026-09-29", 13, 390, 10) }], "2026-09-30T13:40:00Z");
  expect(s.cumulativeVolume).toBeNull();
  expect(s.relativeVolume).toBeNull();
});

const closes = [{ date: "2026-09-24", close: 100 }, { date: "2026-09-25", close: 110 }, { date: "2026-09-28", close: 99 }];
const report = { reportDate: "2026-09-25", fiscal: "2026Q3", reportedEPS: 1.2, estimatedEPS: 1 };

test("earnings reactions map pre-open and post-close releases to their subsequent sessions", async () => {
  const reports = await import("../src/data/earnings");
  expect(reports.earningsReaction({ ...report, reportTime: "before market open" }, closes, closes)).toMatchObject({ from: "2026-09-24", through: "2026-09-25", changePct: 10 });
  expect(reports.earningsReaction({ ...report, reportTime: "after close" }, closes, closes)).toMatchObject({ from: "2026-09-25", through: "2026-09-28", changePct: -10 });
});

test("missing actuals, unknown timing and missing reaction bars cannot manufacture an earnings reaction", async () => {
  const reports = await import("../src/data/earnings");
  expect(reports.earningsReaction({ ...report, reportedEPS: undefined }, closes, closes)).toEqual({ unavailable: "Actual EPS not reported; no release reaction assigned." });
  expect(reports.earningsReaction(report, closes, closes)).toEqual({ unavailable: "Report timing is unknown or during market hours; release reaction cannot be isolated with daily closes." });
  expect(reports.earningsReaction({ ...report, reportTime: "before market open" }, [closes[0]!, closes[2]!], closes)).toEqual({ unavailable: "The exact before/after session close is missing; a later close is not substituted." });
});

import { expect, test } from "bun:test";
import { latestSettlement, parseShortInterest, shortInterestView } from "../src/data/finra";
// Authored fictional FINRA-shaped data; no provider response was captured.
import response from "./fixtures/finra-authored-query.json";
import partitions from "./fixtures/finra-authored-partitions.json";
const date = "2026-10-14", source = "https://api.finra.org/data/group/otcMarket/name/consolidatedShortInterest";
const row = response[0]!;

test("latest FINRA cycle comes from authored published partitions, not a guessed month-end settlement", () => {
  expect(latestSettlement(partitions)).toBe(date);
  for (const dates of [[], ["2026-02-30"], ["2999-01-01"]]) expect(() => latestSettlement({ partitionFields: ["settlementDate"], availablePartitions: dates.map((d) => ({ partitions: [d] })) })).toThrow("Invalid FINRA published settlement partitions");
});

test("authored FINRA query accepts numeric fields and null flags", () => {
  expect(parseShortInterest(response, date, ["ZZQX"])).toEqual([{ symbol: "ZZQX", name: "Fictional Lantern Optics, Inc.", market: "NNM", shortShares: 3200, averageDailyVolume: 1600, daysToCover: 2, reportedDaysToCover: 2, priorCycleRevised: false, stockSplit: false }]);
  expect(parseShortInterest([{ ...row, revisionFlag: "R", stockSplitFlag: "S" }], date, ["ZZQX"])[0]).toMatchObject({ priorCycleRevised: true, stockSplit: true });
});

test("DTC floor is disclosed; zero or null volume does not turn the sentinel into a signal", () => {
  const rows = [
    { ...row, currentShortPositionQuantity: 50, averageDailyVolumeQuantity: 100, daysToCoverQuantity: 1 },
    { ...row, averageDailyVolumeQuantity: 0, daysToCoverQuantity: 999.99 },
    { ...row, averageDailyVolumeQuantity: null, daysToCoverQuantity: null },
    { ...row, currentShortPositionQuantity: 0, daysToCoverQuantity: 1 },
  ].map(r => parseShortInterest([r], date, ["ZZQX"])[0]!);
  expect(rows.map(r => [r.shortShares, r.averageDailyVolume, r.daysToCover, r.reportedDaysToCover])).toEqual([[50, 100, 1, 1], [3200, 0, undefined, 999.99], [3200, undefined, undefined, undefined], [0, 1600, 1, 1]]);
  expect(rows[0]!.daysToCoverNote).toContain("less than one");
  expect(rows[1]!.daysToCoverNote).toContain("no usable reported ratio");
});

test("FINRA rejects wrong dates/symbols, malformed fields and duplicate rows, including identical duplicates", () => {
  const bad = [null, {}, "<html>Unavailable</html>", [row, row], [row, { ...row, currentShortPositionQuantity: 20 }],
    ...[{ settlementDate: "2026-09-30" }, { symbolCode: "ZZQX.L" }, { currentShortPositionQuantity: -1 },
      { currentShortPositionQuantity: "123" }, { currentShortPositionQuantity: 0.5 }, { currentShortPositionQuantity: 1e20 },
      { averageDailyVolumeQuantity: "100" }, { averageDailyVolumeQuantity: -1 }, { averageDailyVolumeQuantity: 0.5 },
      { daysToCoverQuantity: -1 }, { daysToCoverQuantity: "2" }, { daysToCoverQuantity: NaN },
      { revisionFlag: "Y" }, { stockSplitFlag: "Y" }, { issueName: "" }, { marketClassCode: null }].map(change => [{ ...row, ...change }])];
  for (const field of Object.keys(row)) {
    if (!["symbolCode", "issueName", "marketClassCode", "currentShortPositionQuantity", "averageDailyVolumeQuantity", "daysToCoverQuantity", "settlementDate", "revisionFlag", "stockSplitFlag"].includes(field)) continue;
    const r: Record<string, unknown> = { ...row }; delete r[field]; bad.push([r] as any);
  }
  for (const data of bad) expect(() => parseShortInterest(data, date, ["ZZQX"])).toThrow();
});

test("only a complete empty exact-symbol query establishes absent coverage; views never sum duplicates", () => {
  expect(parseShortInterest([], date, ["ABSENT"])).toEqual([]);
  const a = parseShortInterest(response, date, ["ZZQX"])[0]!;
  expect(shortInterestView([a], ["zzqx", "ZZQX", "ZZQX.L", "ABSENT"], date).map(x => [x.symbol, x.status])).toEqual([["ZZQX", "reported"], ["ZZQX.L", "not_covered"], ["ABSENT", "not_covered"]]);
  expect(shortInterestView([a], ["ZZQX"], date)[0]).toMatchObject({ settlementDate: date, source });
  for (const other of [a, { ...a, shortShares: 300 }]) expect(shortInterestView([a, other], ["ZZQX"], date)[0]).toMatchObject({ status: "unavailable" });
});

test("batch responses allow one row per requested symbol and reject duplicates and full pages", () => {
  const symbols = ["ZZQX", "FICX", "FICY"];
  const lite = { ...row, symbolCode: "FICX" };
  expect(parseShortInterest([row, lite], date, symbols).map(r => r.symbol)).toEqual(["ZZQX", "FICX"]);
  expect(() => parseShortInterest([row, row], date, symbols)).toThrow("Duplicate FINRA");
  expect(() => parseShortInterest([row, { ...row, symbolCode: "OTHER" }], date, symbols)).toThrow();
  expect(() => parseShortInterest([row, lite, { ...row, symbolCode: "FICY" }, { ...row, symbolCode: "OTHER" }], date, symbols)).toThrow("filled its page");
});

import { expect, test } from "bun:test";
import { fredFreshness, fredReleaseTime, type Series } from "../src/data/fred";

const now = Date.parse("2026-12-10T18:00:00Z");
const series = (id: string, date: string, savedAt = "2026-12-10T14:00:00Z"): Series => ({ id, title: "Invented series", units: "Index", frequency: "Daily", savedAt, obs: [{ date, value: 123 }] });

test("a response fetched before today's CPI release is stale after release, retaining its retrieval time", () => {
  const s = series("CPIAUCSL", "2026-10-01", "2026-12-10T12:00:00Z");
  expect(fredFreshness(s, [{ release_id: 10, date: "2026-12-10" }], now)).toEqual({ savedAt: s.savedAt,
    stale: "CPI released at 08:30 New York time on 2026-12-10, not in this read yet" });
  expect(s.obs[0]!.value).toBe(123);
});

test("a daily observation past its lag is stale; one within it is current even over a weekend", () => {
  expect(fredFreshness(series("DGS10", "2026-12-05"), [], now).stale).toContain("5 days old");
  expect(fredFreshness(series("VIXCLS", "2026-12-06"), [], now)).toEqual({ savedAt: "2026-12-10T14:00:00Z" });
});

test("the broad dollar's weekly publication allows a longer observation lag", () => {
  expect(fredFreshness(series("DTWEXBGS", "2026-12-02"), [], now)).toEqual({ savedAt: "2026-12-10T14:00:00Z" });
});

test("a release that has not happened yet does not mark its copy stale", () => {
  expect(fredFreshness(series("CPIAUCSL", "2026-11-01", "2026-12-10T12:00:00Z"), [{ release_id: 10, date: "2026-12-10" }], Date.parse("2026-12-10T13:29:59Z"))).not.toHaveProperty("stale");
  expect(fredFreshness(series("CPIAUCSL", "2026-11-01"), [{ release_id: 10, date: "2026-12-10" }], now)).not.toHaveProperty("stale");
});

test("release times follow New York daylight saving, with JOLTS at ten", () => {
  expect(new Date(fredReleaseTime("2026-07-10", "08:30")).toISOString()).toBe("2026-07-10T12:30:00.000Z");
  expect(new Date(fredReleaseTime("2026-12-10", "10:00")).toISOString()).toBe("2026-12-10T15:00:00.000Z");
});

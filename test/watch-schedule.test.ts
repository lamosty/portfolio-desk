import { expect, test } from "bun:test";
import { scheduledRuns, zonedInstant } from "../src/web/watch-schedule";

const iso = (ms: number | null) => ms === null ? null : new Date(ms).toISOString();

test("a wall clock in a zone resolves across the summer-time change", () => {
  expect(iso(zonedInstant("2026-10-22", 7 * 60, "Europe/Berlin"))).toBe("2026-10-22T05:00:00.000Z");
  expect(iso(zonedInstant("2026-10-26", 7 * 60, "Europe/Berlin"))).toBe("2026-10-26T06:00:00.000Z");
  expect(iso(zonedInstant("2026-10-22", 4 * 60, "America/New_York"))).toBe("2026-10-22T08:00:00.000Z");
});

test("an interval runs from its start in steps until its end, on its days only", () => {
  const every5 = { kind: "interval" as const, timeZone: "Europe/Berlin", days: [1, 2, 3, 4, 5, 6, 7], start: "07:00", end: "23:01", everyMinutes: 5 };
  // Thursday 22 October 20:17 in Berlin (18:17 UTC).
  expect(scheduledRuns(every5, Date.parse("2026-10-22T18:17:00Z"))).toEqual({ previous: Date.parse("2026-10-22T18:15:00Z"), next: Date.parse("2026-10-22T18:20:00Z") });
  // After 23:00 the next run is 07:00 the next morning.
  expect(iso(scheduledRuns(every5, Date.parse("2026-10-22T21:30:00Z")).next)).toBe("2026-10-23T05:00:00.000Z");
  const weekdays = { ...every5, days: [1, 2, 3, 4, 5] };
  // Friday evening's last run, then Monday morning.
  const saturday = Date.parse("2026-10-24T10:00:00Z");
  expect(iso(scheduledRuns(weekdays, saturday).previous)).toBe("2026-10-23T21:00:00.000Z");
  expect(iso(scheduledRuns(weekdays, saturday).next)).toBe("2026-10-26T06:00:00.000Z");
});

test("weekly times and several timings combine; no timing has no runs", () => {
  const wednesday = { kind: "weekly" as const, timeZone: "Europe/Berlin", days: [3], time: "09:00" };
  expect(iso(scheduledRuns(wednesday, Date.parse("2026-10-22T18:00:00Z")).previous)).toBe("2026-10-21T07:00:00.000Z");
  expect(iso(scheduledRuns(wednesday, Date.parse("2026-10-22T18:00:00Z")).next)).toBe("2026-10-28T08:00:00.000Z");
  const sunday = { kind: "weekly" as const, timeZone: "Europe/Berlin", days: [7], time: "17:00" };
  const daily = { ...sunday, days: [1, 2, 3, 4, 5, 6, 7], time: "04:40" };
  expect(iso(scheduledRuns([daily, sunday], Date.parse("2026-10-25T15:30:00Z")).next)).toBe("2026-10-25T16:00:00.000Z");
  expect(scheduledRuns(null, Date.now())).toEqual({ previous: null, next: null });
});

import { expect, test } from "bun:test";
import { sessionClock } from "../src/data/volume";

const ny = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
function uncached(time: string) {
  const parts = Object.fromEntries(ny.formatToParts(new Date(time)).map(p => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minute: Number(parts.hour) * 60 + Number(parts.minute) };
}

test("cached session clocks match the formatter throughout US and European DST transition days", () => {
  // New York switches on March 8 / November 1; Berlin on March 29 / October 25.
  // Include both sides of UTC midnight as well as the repeated/skipped local hour.
  for (const day of ["2026-03-08", "2026-03-29", "2026-10-25", "2026-11-01"]) {
    const start = Date.parse(`${day}T00:00:00Z`);
    for (let minute = -360; minute < 1800; minute++) {
      const time = new Date(start + minute * 60_000 + 12345).toISOString();
      const expected = uncached(time);
      expect(sessionClock(time)).toEqual(expected);
      expect(sessionClock(time)).toEqual(expected);
    }
  }
});

test("session clocks preserve offset-bearing inputs, invalid-date errors and independent result objects", () => {
  for (const time of ["2026-11-01T01:30:00-04:00", "2026-11-01T01:30:00-05:00", "2026-03-08T01:59:59-05:00", "2026-03-08T03:00:00-04:00", "2026-10-25"]) {
    const first = sessionClock(time);
    first.date = "changed"; first.minute = -1;
    expect(sessionClock(time)).toEqual(uncached(time));
  }
  expect(() => sessionClock("invalid")).toThrow(RangeError);
});

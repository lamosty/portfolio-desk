import { expect, test } from "bun:test";
import { dayAt, timeAt } from "../src/web/first-page";

test("reused page formatters preserve dates and times across zones and DST transitions", () => {
  for (const zone of ["Europe/Berlin", "America/New_York", "UTC", "Asia/Kolkata"]) {
    const day = new Intl.DateTimeFormat("sv-SE", { timeZone: zone });
    const time = new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    for (const date of ["2026-03-08", "2026-03-29", "2026-10-25", "2026-11-01"]) for (let m = -120; m < 1560; m += 15) {
      const at = Date.parse(`${date}T00:00:00Z`) + m * 60000;
      for (let repeat = 0; repeat < 2; repeat++) {
        expect(dayAt(at, zone)).toBe(day.format(at));
        expect(dayAt(new Date(at), zone)).toBe(day.format(at));
        expect(dayAt(new Date(at).toISOString(), zone)).toBe(day.format(at));
        expect(timeAt(at, zone)).toBe(time.format(at));
        expect(timeAt(new Date(at).toISOString(), zone)).toBe(time.format(at));
      }
    }
  }
  expect(() => dayAt("invalid")).toThrow(RangeError);
  expect(() => timeAt("invalid")).toThrow(RangeError);
  expect(() => dayAt(Date.now(), "invalid")).toThrow(RangeError);
});

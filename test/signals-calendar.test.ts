import { describe, expect, test } from "bun:test";
import { releaseCalendarView } from "../src/data/fred";

const from = "2026-09-30", through = "2026-10-14";

describe("FRED calendar facts", () => {
  test("exact dates give correct weekdays, including both window boundaries", () => {
    const r = releaseCalendarView([{ release_id: 54, date: from }, { release_id: 50, date: "2026-10-02" }, { release_id: 10, date: through }], from, through);
    expect(r.events.map((e) => [e.release, e.date, e.weekday])).toEqual([
      ["PCE / Personal Income and Outlays", "2026-09-30", "Wednesday"],
      ["Jobs report / Employment Situation", "2026-10-02", "Friday"],
      ["CPI", "2026-10-14", "Wednesday"],
    ]);
  });
  test("weekday labels are independent of the process timezone across DST", () => {
    const old = process.env.TZ;
    try {
      process.env.TZ = "America/Los_Angeles";
      const r = releaseCalendarView([{ release_id: 50, date: "2026-11-01" }, { release_id: 10, date: "2026-11-02" }], "2026-11-01", "2026-11-14");
      expect(r.events.map((e) => e.weekday)).toEqual(["Sunday", "Monday"]);
    } finally { if (old === undefined) delete process.env.TZ; else process.env.TZ = old; }
  });
  test("window filtering, ordering and duplicate dates preserve separate same-day releases", () => {
    const r = releaseCalendarView([{ release_id: 10, date: "2026-10-15" }, { release_id: 54, date: from }, { release_id: 54, date: from }, { release_id: 53, date: from }, { release_id: 50, date: "2026-09-29" }, { release_id: 999, date: from }], from, through);
    expect(r.events.map((e) => [e.releaseId, e.date])).toEqual([[50, "2026-09-29"], [53, from], [54, from]]);
  });
  test("last observations are associated only with the corresponding release and dated separately", () => {
    const last = [{ id: "CPIAUCSL", date: "2026-08-01", units: "% year over year", yoyPct: 3.1 }, { id: "PAYEMS", date: "2026-08-01", units: "thousands of jobs", change: 120 }, { id: "UNRATE", date: "2026-08-01", units: "Percent", value: 4.2 }, { id: "PCEPILFE", date: "2026-08-01", units: "% year over year", yoyPct: 2.8 }, { id: "GDP", date: "2026-12-01", value: 999 }, { id: "JTSJOL", missing: true }];
    const r = releaseCalendarView([{ release_id: 50, date: "2026-10-02" }, { release_id: 10, date: "2026-10-14" }, { release_id: 53, date: from }, { release_id: 192, date: from }], from, through, last);
    expect(r.events.find((e) => e.releaseId === 10)!.lastValues).toEqual([{ id: "CPIAUCSL", date: "2026-08-01", units: "% year over year", yoyPct: 3.1 }]);
    expect(r.events.find((e) => e.releaseId === 50)!.lastValues).toEqual([{ id: "PAYEMS", date: "2026-08-01", units: "thousands of jobs", change: 120 }, { id: "UNRATE", date: "2026-08-01", units: "Percent", value: 4.2 }]);
    expect(r.events.find((e) => e.releaseId === 53)!.lastValues).toEqual([]);
    expect(r.events.find((e) => e.releaseId === 192)!.lastValues).toEqual([]);
  });
  test("all six major releases map by primary release ID, with direct source links", () => {
    const r = releaseCalendarView([10, 54, 50, 53, 192, 9].map((release_id) => ({ release_id, date: from })), from, through);
    expect(r.events.map((e) => e.release)).toEqual(["Retail sales", "CPI", "Jobs report / Employment Situation", "GDP", "PCE / Personal Income and Outlays", "JOLTS"]);
    expect(r.events[0]!.source).toBe("https://fred.stlouisfed.org/releases/calendar?rid=9&vs=2026-09-23&ve=2026-10-14");
  });
  test("daily FOMC target-rate updates and missing forecasts do not become scheduled meetings", () => {
    const r = releaseCalendarView([{ release_id: 101, date: "2026-10-02" }, { release_id: 101, date: "2026-10-03" }], from, through);
    expect(r.events).toEqual([]);
    expect(r.fomc.meetingCalendarAvailable).toBe(false);
    expect(r.fomc.source).toBe("https://fred.stlouisfed.org/release?rid=101");
    expect(releaseCalendarView([], from, through).events).toEqual([]);
  });
});

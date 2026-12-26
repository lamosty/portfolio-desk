import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FOMC_CALENDAR_SOURCE, FOMC_MEETINGS, fomcCalendar } from "../src/data/fomc-calendar";
import { sentimentEvents } from "../src/data/sentiment-events";
import { compactSentimentEvents } from "../src/data/sentiment-view";

test("Fed published 2026–2027 schedule retains all meeting ranges and confirmed decision dates", () => {
  const result = fomcCalendar("2026-01-01", "2027-12-08");
  expect(result.events.map(e => e.date)).toEqual([
    "2026-01-28", "2026-03-18", "2026-04-29", "2026-06-17",
    "2026-07-29", "2026-09-16", "2026-10-28", "2026-12-09",
    "2027-01-27", "2027-03-17", "2027-04-28", "2027-06-09",
    "2027-07-28", "2027-09-15", "2027-10-27", "2027-12-08",
  ]);
  expect(result.missing).toEqual([]);
  for (const [i, event] of result.events.entries()) {
    expect(event).toMatchObject({ dateStatus: "confirmed", source: FOMC_CALENDAR_SOURCE, meetingStart: FOMC_MEETINGS[i]![0] });
    expect(event.release).toContain(FOMC_MEETINGS[i]!.join("–"));
  }
  expect(result.coverage.note).toContain("tentative until the preceding meeting");
});

test("Fed events filter inclusively on decision day and cross the year boundary", () => {
  expect(fomcCalendar("2026-12-09", "2026-12-09").events).toHaveLength(1);
  expect(fomcCalendar("2026-12-08", "2026-12-08").events).toEqual([]);
  expect(fomcCalendar("2026-12-01", "2027-01-31").events.map(e => e.date)).toEqual(["2026-12-09", "2027-01-27"]);
  expect(fomcCalendar("2026-10-30", "2026-11-29").missing).toEqual([]);
});

test("coverage gaps are explicit before the calendar and as its final meeting leaves the window", () => {
  expect(fomcCalendar("2025-12-31", "2026-01-30").missing[0]?.type).toContain("begins 2026-01-01");
  const crossing = fomcCalendar("2027-12-01", "2027-12-31");
  expect(crossing.events).toHaveLength(1);
  expect(crossing.missing[0]?.type).toBe("Fed calendar exhausted after 2027-12-08; update required");
  const ended = fomcCalendar("2028-01-01", "2028-01-31");
  expect(ended.events).toEqual([]); expect(ended.coverage.exhausted).toBe(true);
  expect(ended.missing).toHaveLength(1);
});

test("stored-only events include Fed dates without a saved FRED calendar and retain exhaustion in compact output", () => {
  const root = mkdtempSync(join(tmpdir(), "desk-fed-calendar-"));
  try {
    const brief = compactSentimentEvents(sentimentEvents(root, root, "2026-11-15T12:00:00Z", () => []));
    expect(brief.rows).toContainEqual({ date: "2026-12-09", what: "FOMC meeting 2026-12-08–2026-12-09 (decision)", status: "confirmed", source: FOMC_CALENDAR_SOURCE });
    const ended = compactSentimentEvents(sentimentEvents(root, root, "2028-01-01T12:00:00Z", () => []));
    expect(ended.missing).toContain("Fed calendar exhausted after 2027-12-08; update required");
    expect(ended.fomc.exhausted).toBe(true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

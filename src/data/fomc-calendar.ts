// Federal Reserve published schedule, checked 2026-10-30 (page updated 2026-10-28).
// https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm
// Confirmed below means published schedule, not a guarantee the meeting cannot move:
// the Fed calls each date tentative until confirmed at the preceding meeting.
export const FOMC_CALENDAR_SOURCE = "https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm";
export const FOMC_MEETINGS = [
  ["2026-01-27", "2026-01-28"], ["2026-03-17", "2026-03-18"],
  ["2026-04-28", "2026-04-29"], ["2026-06-16", "2026-06-17"],
  ["2026-07-28", "2026-07-29"], ["2026-09-15", "2026-09-16"],
  ["2026-10-27", "2026-10-28"], ["2026-12-08", "2026-12-09"],
  ["2027-01-26", "2027-01-27"], ["2027-03-16", "2027-03-17"],
  ["2027-04-27", "2027-04-28"], ["2027-06-08", "2027-06-09"],
  ["2027-07-27", "2027-07-28"], ["2027-09-14", "2027-09-15"],
  ["2027-10-26", "2027-10-27"], ["2027-12-07", "2027-12-08"],
] as const;
export function fomcCalendar(from: string, through: string) {
  const first = "2026-01-01", last = FOMC_MEETINGS.at(-1)![1];
  const missing: { type: string; reason: string }[] = [];
  if (from < first) missing.push({ type: "Fed calendar begins 2026-01-01", reason: "Earlier meetings are outside the code-defined calendar." });
  if (through > last) missing.push({ type: `Fed calendar exhausted after ${last}; update required`, reason: "The requested window extends beyond the last saved scheduled meeting; later meetings are unknown, not absent." });
  return { events: FOMC_MEETINGS.filter(([, decision]) => decision >= from && decision <= through).map(([start, decision]) => ({
    date: decision, release: `FOMC meeting ${start}–${decision} (decision)`, dateStatus: "confirmed" as const,
    source: FOMC_CALENDAR_SOURCE, type: "macro", dateSource: "Federal Reserve published schedule", meetingStart: start,
  })), missing, coverage: { from: first, through: last, exhausted: from > last,
    note: "Confirmed = Fed-published schedule; dates remain tentative until the preceding meeting. Unscheduled meetings are not covered." } };
}

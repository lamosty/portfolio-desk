import { expect, test } from "bun:test";
import { reportDates, reportMoves, reportHistoryValue, type ReportDate } from "../src/calc/report-moves";

const event = (acceptedAt: string, date: string, timing: ReportDate["timing"]): ReportDate => ({ acceptedAt, date, timing, accession: "synthetic" });
test("SEC Item 2.02 only; NY clock, DST, and earliest issuer/day duplicate retains ambiguity", () => {
  const rows = reportDates([{ filings: { recent: {
    form: ["8-K", "8-K", "8-K", "8-K", "8-K", "10-Q", "8-K"], items: ["2.02,9.01", "2.02", "2.02", "2.02", "2.02", "2.02", "9.01"],
    acceptanceDateTime: ["2026-07-01T13:29:59Z", "2026-07-02T13:30:00Z", "2026-07-02T20:00:00Z", "2026-11-03T21:00:00Z", "2026-11-04T14:29:00", "2026-11-05T21:00:00Z", "2026-11-06T21:00:00Z"],
    accessionNumber: ["a", "b", "c", "d", "e", "f", "g"],
  } } }]);
  expect(rows.map(r => [r.date, r.timing, r.accession])).toEqual([["2026-07-01", "before_open", "a"], ["2026-07-02", "ambiguous", "b"], ["2026-11-03", "after_close", "d"]]);
});

test("common timing maps to exact closes, weekends bridge sessions, intraday is excluded", () => {
  const dates = ["2026-09-03", "2026-09-04", "2026-09-08", "2026-09-09", "2026-09-10"];
  const bars = dates.map((date, i) => ({ date, close: 100 * 1.1 ** i }));
  const reports = [event("2026-09-04T12:00:00Z", dates[1]!, "before_open"), event("2026-09-08T20:00:00Z", dates[2]!, "after_close"), event("2026-09-06T15:00:00Z", "2026-09-06", "ambiguous"), event("2026-09-09T17:00:00Z", dates[3]!, "ambiguous")];
  const h = reportMoves(reports, bars, dates, "2026-09-11");
  expect(h.n).toBe(3); expect(h.ambiguous).toBe(1);
  expect(h.reactions.map(r => [r.from, r.through])).toEqual([["2026-09-03", "2026-09-04"], ["2026-09-04", "2026-09-08"], ["2026-09-08", "2026-09-09"]]);
  expect(h.meanAbsPct).toBeCloseTo(10); expect(h.up.reached[1]).toMatchObject({ count: 3, ratePct: 100 });
});

test("as-of excludes reports and closes on/after its date; missing closes never become longer windows", () => {
  const dates = ["2026-09-01", "2026-09-02", "2026-09-03", "2026-09-04"];
  const reports = [event("2026-09-01T21:00:00Z", dates[0]!, "after_close"), event("2026-09-03T21:00:00Z", dates[2]!, "after_close")];
  const bars = dates.map((date, i) => ({ date, close: i === 3 ? 10000 : 100 + 10 * i }));
  const h = reportMoves(reports, bars, dates, "2026-09-04");
  expect(h.n).toBe(1); expect(h.meanAbsPct).toBeCloseTo(10); expect(h.unavailable).toBe(1);
  expect(reportMoves(reports, bars.filter(b => b.date !== dates[1]), dates, "2026-09-04").n).toBe(0);
  expect(reportMoves(reports, bars.map(b => ({ ...b, complete: false })), dates, "2026-09-04").n).toBe(0);
});

test("signed threshold frequencies and fixed history value include losses, with minimum eight reports", () => {
  const moves = [.30, -.30, .20, -.20, .10, -.10, .05, -.05];
  expect(reportHistoryValue(moves, 100, 110, "call")).toBeCloseTo(3.75);
  expect(reportHistoryValue(moves, 100, 90, "put")).toBeCloseTo(3.75);
  expect(reportHistoryValue(moves.slice(1), 100, 110, "call")).toBeNull();
  const dates = moves.flatMap((_, i) => [`2025-${String(i + 1).padStart(2, "0")}-01`, `2025-${String(i + 1).padStart(2, "0")}-02`]);
  const bars = moves.flatMap((m, i) => [{ date: dates[i * 2]!, close: 100 }, { date: dates[i * 2 + 1]!, close: 100 * (1 + m) }]);
  const reports = moves.map((_, i) => event(`${dates[i * 2]}T21:00:00Z`, dates[i * 2]!, "after_close"));
  const h = reportMoves(reports, bars, dates, "2026-01-01");
  expect(h.n).toBe(8); expect(h.up.reached.map(r => r.count)).toEqual([4, 3, 2, 2, 1]);
  expect(h.down.reached.map(r => r.count)).toEqual([4, 3, 2, 2, 1]);
  expect(h.medianAbsPct).toBeCloseTo(15); expect(h.p75AbsPct).toBeCloseTo(22.5);
});

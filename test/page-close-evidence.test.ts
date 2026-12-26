import { expect, test } from "bun:test";
import { pageCloseEvidence, expectedPageWindow } from "../src/calc/page-close-evidence";
import type { SavedPageHistory } from "../src/data/bars";
const display = { name: "Invented Company", kind: "company" as const, currency: "USD", venue: "NYSE" };
const native = { symbol: "SYNTH", secType: "STK", currency: "USD", conId: 42, primaryExchange: "NYSE" };
const through = "2027-04-08", now = "2027-04-09T06:00:00Z";
const history = (): SavedPageHistory => ({ file: "/synthetic/source", symbol: "SYNTH", scopeMatches: true, currency: null, contract: null,
  rows: expectedPageWindow(through, 280)!.map((date, i) => ({ date, close: 100 + i, open: 100 + i, high: 101 + i, low: 99 + i,
    rawComplete: true, rawPartial: null, rawVolumeComplete: null, provenance: { source: "synthetic", fetchedAt: "2027-04-08T22:00:00Z",
      adjustment: "split-adjusted price; dividends unadjusted", currency: "USD", session: "regular", calendar: null } })) });
test("exact headed predecessor, independent holiday calendar and full exact metric windows", () => {
  const h = history(), e = pageCloseEvidence(h, display, native, now);
  expect(e.completed).toBe(through); expect(e.move(through)).toBeCloseTo((379 / 378 - 1) * 100, 10);
  expect(e.mean(through, 50)).toBeCloseTo((330 + 379) / 2, 10); expect(e.high(through, 252)).toBe(379);
  expect(expectedPageWindow("2027-04-05", 2)).toEqual(["2027-04-02", "2027-04-05"]);
  expect(expectedPageWindow("2027-03-29", 2)).toEqual(["2027-03-25", "2027-03-29"]);
  h.rows.splice(-2, 1); const missing = pageCloseEvidence(h, display, native, now);
  expect(missing.move(through)).toBeNull(); expect(missing.mean(through, 50)).toBeNull(); expect(missing.high(through, 252)).toBeNull();
});
test("legacy inferred completion, partial/duplicate/future/early clocks and basis mismatch never qualify", () => {
  for (const change of ["absent", "partial", "duplicate", "future", "early", "basis", "currency", "venue"] as const) {
    const h = history(), row = h.rows.at(-1)!;
    if (change === "absent") row.rawComplete = null;
    if (change === "partial") row.rawPartial = true;
    if (change === "duplicate") h.rows.push({ ...row });
    if (change === "future") row.provenance.fetchedAt = "2027-04-10T22:00:00Z";
    if (change === "early") row.provenance.fetchedAt = "2027-04-08T19:00:00Z";
    if (change === "basis") row.provenance.adjustment = "unknown";
    if (change === "currency") row.provenance.currency = "EUR";
    if (change === "venue") row.provenance.calendar = "venue_unverified";
    expect(pageCloseEvidence(h, display, native, now).move(through)).toBeNull();
  }
  const h = history(); h.rows.at(-2)!.provenance.adjustment = "unadjusted price; dividends unadjusted";
  expect(pageCloseEvidence(h, display, native, now).move(through)).toBeNull();
});
test("config/USD cannot prove primary venue; incompatible native identity and out-of-range calendar stay unknown", () => {
  expect(pageCloseEvidence(history(), display, undefined, now).completed).toBeNull();
  expect(pageCloseEvidence(history(), display, { ...native, primaryExchange: "SMART" }, now).completed).toBeNull();
  expect(pageCloseEvidence(history(), display, { ...native, currency: "EUR" }, now).completed).toBeNull();
  const h = history(); h.contract = { ...native, conId: 43, primaryExch: "NYSE" };
  expect(pageCloseEvidence(h, display, native, now).completed).toBeNull();
  expect(expectedPageWindow("2025-12-31", 2)).toBeNull();
  expect(expectedPageWindow("2029-01-02", 2)).toBeNull();
});

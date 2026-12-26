import { useTimeZone } from "./fixtures/time-zone";
useTimeZone("Europe/Berlin");
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readXCollectorStatus, saveXCollectorStatus, xCollectorNeedsPerson, xCollectorView } from "../src/data/x-feed-status";
import { xReadAcknowledgementFailure } from "../src/data/x-feed-read";
import { JournalBusyError } from "../src/idea-journal";
import { XSnapshotChangedError } from "../src/data/x-feed-store";
const at = Date.parse("2026-11-12T09:20:00Z");
test("collector stops preserve the last completion and name the missing hours", () => {
  const root = mkdtempSync(join(tmpdir(), "desk-x-status-"));
  try {
    saveXCollectorStatus(root, { status: "complete", collected: 3, requests: 1 }, at);
    saveXCollectorStatus(root, { status: "partial", stopReason: "pricing_unverified", collected: 0, requests: 0 }, at + 60000);
    expect(readXCollectorStatus(root)).toMatchObject({ ranAt: "2026-11-12T09:21:00.000Z", lastCompletedAt: "2026-11-12T09:20:00.000Z", collected: 0, stopReason: "pricing_unverified" });
    expect(xCollectorView(root, [], at + 60000).warning).toContain("since 12 Nov 2026, 10:20 Berlin time");
    expect(statSync(join(root, "x-feed/private/collector-status.json")).mode & 0o777).toBe(0o600);
    saveXCollectorStatus(root, { status: "cadence", collected: 0, requests: 0 }, at + 2 * 3600000);
    expect(xCollectorView(root, [], at + 2 * 3600000).warning).toBeUndefined();
    expect(xCollectorView(root, [], at + 2 * 3600000 + 1).warning).toContain("over two hours");
    for (const result of [{ status: "unavailable" }, { status: "partial", stopReason: "pricing_unverified" }, { status: "partial", stopReason: "provider_request_rejected" }] as const) expect(xCollectorNeedsPerson(result)).toBe(true);
    expect(xCollectorNeedsPerson({ status: "partial", stopReason: "payment_or_credit" })).toBe(true);
    expect(xCollectorNeedsPerson({ status: "bounded" })).toBe(false);
    saveXCollectorStatus(root, { status: "bounded", collected: 2, requests: 2 }, at + 3 * 3600000);
    expect(readXCollectorStatus(root)?.lastCompletedAt).toBe(new Date(at + 3 * 3600000).toISOString());
    saveXCollectorStatus(root, { status: "budget", collected: 0, requests: 0 }, at + 6 * 3600000);
    expect(xCollectorView(root, [], at + 6 * 3600000).warning).toContain("paused at its monthly spending limit");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("legacy and unreadable status stay visibly incomplete without leaking file contents", () => {
  const root = mkdtempSync(join(tmpdir(), "desk-x-status-"));
  try {
    const records = [{ event: { type: "response", timeline: { backfill: true }, settled: { at } } }] as any;
    expect(xCollectorView(root, records, at + 3 * 3600000).warning).toContain("since 12 Nov 2026, 10:20 Berlin time");
    expect(readXCollectorStatus(root)).toBeNull();
    const withHistory = [...records, { event: { type: "reserve", reservation: { id: "history", archive: {} } } }, { event: { type: "response", reservationId: "history", timeline: { backfill: true }, settled: { at: at + 2 * 3600000 } } }] as any;
    expect(xCollectorView(root, withHistory, at + 3 * 3600000).warning).toContain("10:20 Berlin time");
    saveXCollectorStatus(root, { status: "unavailable", requests: 0, collected: 0 }, at);
    writeFileSync(join(root, "x-feed/private/collector-status.json"), "synthetic-private-content");
    expect(xCollectorView(root, records, at).warning).toContain("status is unavailable");
    expect(JSON.stringify(xCollectorView(root, records, at))).not.toContain("synthetic-private-content");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("acknowledgement failures return only safe typed reasons", () => {
  const signal = new AbortController().signal;
  expect(xReadAcknowledgementFailure(new JournalBusyError(), signal)).toContain("busy for 15 seconds");
  expect(xReadAcknowledgementFailure(new XSnapshotChangedError(), signal)).toContain("changed");
  expect(xReadAcknowledgementFailure(Object.assign(Error("/private synthetic-secret post text"), { code: "ENOSPC" }), signal)).toContain("no space");
  expect(xReadAcknowledgementFailure(Error("/private synthetic-secret post text"), signal)).not.toContain("synthetic");
  const c = new AbortController(); c.abort(); expect(xReadAcknowledgementFailure(Error("private"), c.signal)).toContain("cancelled");
});

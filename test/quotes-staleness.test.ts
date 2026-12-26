import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function probe(input: object) {
  const root = mkdtempSync(join(tmpdir(), "desk-quotes-staleness-"));
  const child = Bun.spawn([process.execPath, "run", join(import.meta.dir, "fixtures/quotes-staleness-probe.ts"), JSON.stringify(input)], {
    cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe",
    env: { PATH: process.env.PATH!, HOME: root, TMPDIR: root, DESK_DATA_DIR: root,
      OML_DIR: join(root, "absent"), DESK_ENV_FILE: join(root, "absent.env"), DESK_DEMO: "1",
      MARKETDATA_API_TOKEN: "synthetic-test-token", DESK_HTTP_STATE_DIR: join(root, "http"), DESK_HTTP_PACE_MS: "0" },
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code) throw new Error(err);
  return JSON.parse(out);
}
const row = (updated: string, source = "marketdata") => ({ symbol: "FICX", source, updated, last: 101, bid: 100, ask: 102, changePct: -2 });
const minuteAge = (now: string, updated: string) => Math.floor((Date.parse(now) - Date.parse(updated)) / 60_000);

test("the first post-close stock read refetches an intraday cache; other endpoints keep their cache", async () => {
  const r = await probe({ mode: "cache", reads: ["2026-12-10T20:58:00Z", "2026-12-10T21:01:00Z"] });
  expect(r.rows.map((q: any) => q.last)).toEqual([101, 103]);
  expect(r.rows[1].updated).toBe("2026-12-10T21:01:00.000Z");
  expect(r.other).toEqual([102, 102]);
  expect(r.calls).toBe(3);
});

test("the refreshed post-close quote is reused under the six-hour closed cache time", async () => {
  const r = await probe({ mode: "cache", reads: ["2026-12-10T20:58:00Z", "2026-12-10T21:01:00Z", "2026-12-10T21:10:00Z"] });
  expect(r.rows.map((q: any) => q.last)).toEqual([101, 103, 103]);
  expect(r.rows[2].updated).toBe("2026-12-10T21:01:00.000Z");
  expect(r.calls).toBe(3);
});

test("snapshot age is visible for both sources; exactly five minutes is fresh and one second more is stale", async () => {
  const rows = ["marketdata", "ibkr"].flatMap(source => [row("2026-12-10T17:55:00Z", source), row("2026-12-10T17:54:59Z", source)]);
  const r = await probe({ mode: "output", now: "2026-12-10T18:00:00Z", rows });
  for (const i of [0, 2]) {
    expect(r.output.quotes[i]).toMatchObject({ source: rows[i]!.source, snapshotUpdatedAt: "2026-12-10T17:55:00Z", snapshotAgeMinutes: 5, stale: false });
    expect(r.output.quotes[i + 1]).toMatchObject({ snapshotAgeMinutes: 5, stale: true, staleReason: "Snapshot is more than 5 minutes old.", last: 101, changePct: -2 });
    expect(r.output.quotes[i]).not.toHaveProperty("staleReason");
    expect(r.output.quotes[i]).toMatchObject({ lastTradeAt: null, session: "unknown" });
  }
  expect(r.output.note).toContain("A stale row must not be quoted as the current price.");
  expect(r.requests).toEqual([]);
});

test("a pre-close snapshot is stale the next morning and carries only that session's stored close", async () => {
  const updated = "2026-12-10T20:59:00Z", now = "2026-12-11T12:00:00Z";
  const r = await probe({ mode: "output", now, rows: [row(updated)], bars: [{ date: "2026-12-10", close: 99 }] });
  expect(r.output.quotes[0]).toMatchObject({ last: 101, changePct: -2, snapshotUpdatedAt: updated, snapshotAgeMinutes: minuteAge(now, updated),
    stale: true, staleReason: "Snapshot predates the last regular close.", sessionClose: { date: "2026-12-10", price: 99 } });
  expect(r.requests).toEqual([]);
});

test("early closes invalidate the intraday cache and use the closed cache time from 13:00 New York", async () => {
  const r = await probe({ mode: "cache", reads: ["2026-11-27T17:58:00Z", "2026-11-27T18:01:00Z", "2026-11-27T18:10:00Z"] });
  expect(r.rows.map((q: any) => q.last)).toEqual([101, 103, 103]);
  // The other endpoint still uses its existing padded market-hours clock.
  expect(r.other).toEqual([102, 102, 104]);
  expect(r.calls).toBe(4);
});

test("after an early close snapshot age cannot hide a missed shortened session close", async () => {
  const r = await probe({ mode: "output", now: "2026-11-27T18:01:00Z", rows: [row("2026-11-27T17:59:00Z"), row("2026-11-27T18:00:00Z")],
    bars: [{ date: "2026-11-27", close: 99 }] });
  expect(r.output.quotes[0]).toMatchObject({ snapshotAgeMinutes: 2, stale: true, sessionClose: { date: "2026-11-27", price: 99 } });
  expect(r.output.quotes[1]).toMatchObject({ snapshotAgeMinutes: 1, stale: false });
});

test("a weekend read of Friday's post-close snapshot is not marked stale", async () => {
  const now = "2026-12-12T14:00:00Z", updated = "2026-12-11T21:01:00Z";
  const r = await probe({ mode: "output", now, rows: [row(updated)] });
  expect(r.output.quotes[0]).toMatchObject({ snapshotUpdatedAt: updated, snapshotAgeMinutes: minuteAge(now, updated), stale: false });
  expect(r.output.quotes[0]).not.toHaveProperty("staleReason");
  expect(r.requests).toEqual([]);
});

test("a holiday read uses the prior early close rather than an invented holiday session", async () => {
  const r = await probe({ mode: "output", now: "2026-12-25T18:00:00Z", rows: [row("2026-12-24T17:59:00Z"), row("2026-12-24T18:01:00Z")],
    bars: [{ date: "2026-12-24", close: 99 }] });
  expect(r.output.quotes[0]).toMatchObject({ stale: true, sessionClose: { date: "2026-12-24", price: 99 } });
  expect(r.output.quotes[1]).toMatchObject({ stale: false });
});

test("the regular close boundary is inclusive and the stale row keeps its original evidence", async () => {
  const now = "2026-12-10T21:00:00Z";
  const r = await probe({ mode: "output", now, rows: [row("2026-12-10T20:59:59Z"), row(now)],
    passthrough: [{ symbol: "BTC-USD", last: 120, updated: now }, { symbol: "EURUSD", last: 1.2, updated: now }, { symbol: "FICY", error: "Unavailable." }] });
  expect(r.output.quotes[0]).toMatchObject({ stale: true, snapshotAgeMinutes: 0, last: 101 });
  expect(r.output.quotes[1]).toMatchObject({ stale: false, snapshotAgeMinutes: 0 });
  expect(r.output.quotes.slice(2)).toEqual([{ symbol: "BTC-USD", last: 120, updated: now }, { symbol: "EURUSD", last: 1.2, updated: now }, { symbol: "FICY", error: "Unavailable." }]);
  expect(r.detailSame).toBe(true);
  expect(r.unchanged).toBe(true);
});

test("an older or incomplete daily bar never stands in for the missed session close", async () => {
  const r = await probe({ mode: "output", now: "2026-12-10T21:40:00Z", rows: [row("2026-12-10T20:59:00Z")],
    bars: [{ date: "2026-12-09", close: 98 }, { date: "2026-12-10", close: 99, complete: false }] });
  expect(r.output.quotes[0]).toMatchObject({ stale: true });
  expect(r.output.quotes[0]).not.toHaveProperty("sessionClose");
  expect(r.requests).toEqual([]);
});

test("the quotes tool's stale fallback carries the stored close and the current perpetual price", async () => {
  const r = await probe({ mode: "tool", now: "2026-12-10T21:40:00Z", providerSnapshot: "2026-12-10T20:00:00Z", bars: [{ date: "2026-12-10", close: 99 }] });
  expect(r.output.quotes[0]).toMatchObject({ source: "marketdata", last: 101, changePct: -2, snapshotUpdatedAt: "2026-12-10T20:00:00.000Z", snapshotAgeMinutes: 100,
    stale: true, sessionClose: { date: "2026-12-10", price: 99 }, perpetual: { coin: "xyz:FICX", price: 104, at: "2026-12-10T21:40:00.000Z" } });
  expect(r.calls).toBe(1);
  expect(r.requests.filter((p: string) => p.startsWith("api.marketdata.app"))).toEqual(["api.marketdata.app/v1/stocks/quotes/FICX/"]);
  expect(r.detailSame).toBe(true);
  expect(r.unchanged).toBe(true);
});

test("stored-only reads refuse a cache that missed the close without making a provider request", async () => {
  const r = await probe({ mode: "cache", reads: ["2026-12-10T20:58:00Z", "2026-12-10T21:01:00Z"], storedLast: true });
  expect(r.rows[1].error).toContain("no cached coverage");
  expect(r.calls).toBe(2);
});

test("missing and future snapshot times stay uncertified instead of acquiring a fresh age", async () => {
  const r = await probe({ mode: "output", now: "2026-12-10T18:00:00Z", rows: [{ symbol: "FICX", last: 101, source: "marketdata" }, row("2026-12-10T18:01:00Z")] });
  expect(r.output.quotes[0]).toMatchObject({ snapshotUpdatedAt: null, snapshotAgeMinutes: null, stale: true, staleReason: "Snapshot time unavailable." });
  expect(r.output.quotes[1]).toMatchObject({ snapshotAgeMinutes: null, stale: true, staleReason: "Snapshot time is in the future." });
});

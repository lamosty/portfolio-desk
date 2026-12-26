import { useTimeZone } from "./fixtures/time-zone";
useTimeZone("Europe/Berlin");
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withCachedData } from "../src/data/access";
import { composeWatchers, readWatchSources, type WatchContext, type WatchSources } from "../src/web/watchers";
// @ts-expect-error No-build browser renderer; renderFirstPage is pure and server-safe.
const { renderFirstPage } = await import("../web/js/first.js");
// @ts-expect-error No-build browser module.
const { watchingView } = await import("../web/js/site-view.js");

// Thursday 22 October 2026, 20:30 in Berlin.
const now = Date.parse("2026-10-22T18:30:00Z");
const tz = "Europe/Berlin", every = (everyMinutes: number, start = "00:00", end = "24:00", days = [1, 2, 3, 4, 5, 6, 7]) => ({ kind: "interval" as const, timeZone: tz, days, start, end, everyMinutes });
const daily = (time: string, days = [1, 2, 3, 4, 5, 6, 7]) => ({ kind: "weekly" as const, timeZone: tz, days, time });
const schedule: NonNullable<WatchSources["schedule"]> = [
  { key: "price-lines", label: "Your price lines and alarms", cadence: "every 5 minutes", timing: every(5, "07:00", "23:01") },
  { key: "x-read", label: "X read", cadence: "weekdays every 4 hours from 06:15", timing: every(240, "06:15", "22:16", [1, 2, 3, 4, 5]) },
  { key: "broker", label: "Broker connection", cadence: "every 15 minutes", timing: every(15) },
  { key: "black-swan", label: "Black-swan watch", cadence: "every 10 minutes", status: "testing", timing: every(10) },
  { key: "switch-2022", label: "The bear-market switch", cadence: "daily at 07:00", timing: daily("07:00") },
  { key: "account", label: "Account refresh", cadence: "every 5 minutes", timing: every(5) },
  { key: "btc-weekly-buy", label: "Weekly bitcoin buy", cadence: "once a week, by you", timing: null },
];
const sources = (over: Partial<WatchSources> = {}): WatchSources => ({
  schedule,
  blackSwan: { at: "2026-10-22T18:30:00Z", unavailable: ["stablecoin prices"], hits: [{ at: "2026-10-22T17:50:00Z", verdict: "noise" }] },
  bandStatus: null, xFeed: null, builders: null,
  broker: [{ at: "2026-10-22T16:00:00Z", status: "connected" }, { at: "2026-10-22T17:00:00Z", status: "gateway down" }, { at: "2026-10-22T18:30:00Z", status: "gateway down" }],
  switch2022: { reds: 1, unavailable: 0, of: 6, on: false, dataThrough: "2026-10-21" },
  notes: [{ job: "xread", at: "2026-10-22T08:23:00Z", title: "X read 2026-10-22 10:24", file: "2026-10-22-x-read.md" }],
  ...over,
});
const context = (over: Partial<WatchContext> = {}): WatchContext => ({
  levelStatus: { asOf: "2026-10-22T18:30:00Z", errors: [], coverage: [] }, levelState: { notices: [{ day: "2026-10-22", symbol: "FICZ", text: "Ficz Labs crossed 18" }] },
  refresh: null, check: null, bitcoin: { status: "bought", purchaseAsOf: "2026-10-20T09:00:00Z" }, readingAt: null, temperature: null, ...over,
});
const byKey = (rows: { key: string }[]) => Object.fromEntries(rows.map(r => [r.key, r])) as Record<string, ReturnType<typeof composeWatchers>["rows"][number]>;

test("an incomplete table cannot turn the switch off and three reds still turn it on", () => {
  for (let reds = 0; reds <= 6; reds++) for (let unavailable = 0; unavailable <= 6 - reds; unavailable++) {
    const verdict = reds >= 3 ? "switch on" : unavailable > 0 ? "incomplete, switch unconfirmed" : "switch off";
    const switch2022 = { reds, unavailable, of: 6, on: reds >= 3, dataThrough: null };
    expect(byKey(composeWatchers(sources({ switch2022 }), context(), now).rows)["switch-2022"]).toMatchObject({
      result: `${reds} of 6 red, ${verdict}`,
    });
  }
});

test("each watcher is on time, late, failed, unreadable or in testing by its own evidence", () => {
  const w = composeWatchers(sources(), context(), now), r = byKey(w.rows);
  expect(w.available).toBe(true);
  expect(r["price-lines"]).toMatchObject({ state: "ok", lastText: "checked 20:30", nextText: "next 20:35", lastShort: "20:30", nextShort: "20:35", result: "fired today" });
  // Due at 18:15 with a 30-minute grace; the newest X read was written at 10:23.
  expect(r["x-read"]).toMatchObject({ state: "late", reason: "Due 18:15; last written 10:23.", nextText: "next 22:15" });
  expect(r["x-read"]!.history[0]).toMatchObject({ text: "X read 2026-10-22 10:24", href: "/desk?note=2026-10-22-x-read.md" });
  expect(r.broker).toMatchObject({ state: "failed", result: "not connected", reason: "Not connected since 19:00." });
  // A trial stays marked as testing whatever its sources say; its alerts went to the lead only.
  expect(r["black-swan"]).toMatchObject({ state: "testing", result: "last alert 19:50, judged noise", reason: "Not reading stablecoin prices." });
  expect(r["black-swan"]!.history[0]!.text).toBe("Alert to the lead, judged noise; nothing sent to you.");
  // Published data lags; the switch is dated by its newest reading, never judged late by the clock.
  expect(r["switch-2022"]).toMatchObject({ state: "ok", lastText: "data to 21 Oct", lastShort: "21 Oct", result: "1 of 6 red, switch off" });
  expect(r.account).toMatchObject({ state: "unknown", result: "can't tell", lastShort: null, reason: "No check recorded where this page can read it." });
  expect(r["btc-weekly-buy"]).toMatchObject({ state: "ok", nextShort: null, nextText: "once a week, by you", result: "bought this week" });
  expect(w.summary).toBe("3 on time · 2 need a look · 1 can't tell · 1 in testing");
});

test("a check a few minutes past its run is not yet late, and one problem reads in the singular", () => {
  const w = composeWatchers(sources({ broker: [{ at: "2026-10-22T18:00:00Z", status: "connected" }], notes: [{ job: "xread", at: "2026-10-22T16:20:00Z", title: "X read", file: "x.md" }] }),
    context({ levelStatus: { asOf: "2026-10-22T18:22:00Z" } }), now);
  const r = byKey(w.rows);
  // With a 10-minute grace the 20:20 run is the newest that must have reported; 20:22 is in time.
  expect(r["price-lines"]!.state).toBe("ok");
  // With a 30-minute grace the 20:00 run is the newest that must have reported, and it did.
  expect(r.broker!.state).toBe("ok");
  expect(r["x-read"]!.state).toBe("ok");
  expect(w.summary).toBe("5 on time · 1 can't tell · 1 in testing");
  expect(composeWatchers(sources({ broker: [{ at: "2026-10-22T17:00:00Z", status: "connected" }] }), context(), now).summary).toContain("2 need a look");
  expect(composeWatchers(sources({ broker: [{ at: "2026-10-22T18:30:00Z", status: "connected" }] }), context(), now).summary).toContain("1 needs a look");
});

test("without the schedule file the box says it cannot read the watchers", () => {
  expect(composeWatchers(sources({ schedule: null }), context(), now)).toEqual({ rows: [], summary: "The watchers' schedule can't be read.", available: false });
  expect(composeWatchers(null, context(), now).available).toBe(false);
});

test("the reader keeps only what the page shows: never the lead's conversation link", async () => {
  const dir = mkdtempSync(join(tmpdir(), "oml-watchers-"));
  try {
    mkdirSync(join(dir, "black-swan"));
    writeFileSync(join(dir, "watchers-schedule.json"), JSON.stringify({ watchers: [{ key: "black-swan", label: "Black-swan watch", cadence: "every 10 minutes", status: "testing", timing: every(10) }, { label: "no key" }] }));
    writeFileSync(join(dir, "black-swan/status.json"), JSON.stringify({ at: "2026-10-22T18:30:00Z", sources: { qqq: { status: "unavailable" }, aws: { status: "ok" }, "new-feed": { status: "unavailable" } } }));
    writeFileSync(join(dir, "black-swan/state.json"), JSON.stringify({ hits: { spread: { at: Date.parse("2026-10-22T17:50:00Z"), conversation: "https://board.example/hosts/example/claude/abc", lastVerdict: JSON.stringify({ verdict: "noise" }) } } }));
    const s = await withCachedData(() => readWatchSources(dir, now, []));
    expect(s.schedule).toHaveLength(1);
    expect(s.blackSwan).toEqual({ at: "2026-10-22T18:30:00.000Z", unavailable: ["the Nasdaq 100 fund's price", "new feed"], hits: [{ at: "2026-10-22T17:50:00.000Z", verdict: "noise" }] });
    expect(JSON.stringify(s)).not.toContain("board.example");
    expect(s.broker).toEqual([]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the first page lists problems first with their reasons, and the watchers page shows history", () => {
  const watching = composeWatchers(sources(), context(), now);
  const page = String(renderFirstPage({ at: "2026-10-22T18:30:00Z", date: "2026-10-22", watching }, { now }));
  expect(page).not.toMatch(/undefined|NaN|\[object Object\]|>null</);
  expect(page).toContain("Watching for you");
  expect(page).toMatch(/3 on time · 2 need a look · 1 can(&#0?39;|')t tell · 1 in testing/);
  const order = ["watch:x-read", "watch:broker", "watch:account", "watch:black-swan", "watch:price-lines"].map(id => page.indexOf(`data-row-id="${id}"`));
  expect(order.every((at, i) => at > 0 && (i === 0 || at > order[i - 1]!))).toBe(true);
  expect(page).toContain("Due 18:15; last written 10:23.");
  expect(page).toContain("20:30 → 20:35");
  expect(page).toContain('href="/watching"');
  const sheet = String(watchingView(watching));
  expect(sheet).not.toMatch(/undefined|NaN|\[object Object\]/);
  for (const words of ["Needs a look", "In testing", "Ficz Labs crossed 18", "weekdays every 4 hours from 06:15", "/desk?note=2026-10-22-x-read.md"]) expect(sheet).toContain(words);
  expect(String(watchingView({ rows: [], summary: "The watchers' schedule can't be read.", available: false }))).toContain("schedule can");
});

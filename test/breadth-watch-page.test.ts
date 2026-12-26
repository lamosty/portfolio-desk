import { useTimeZone } from "./fixtures/time-zone";
useTimeZone("Europe/Berlin");
import { expect, test } from "bun:test";
import { composeWatchers, type WatchContext, type WatchSources } from "../src/web/watchers";
import type { BreadthEpisode, BreadthWatchStatus } from "../src/breadth-watch";
// @ts-expect-error No-build renderer is safe to render on the server.
const { renderFirstPage } = await import("../web/js/first.js");
// @ts-expect-error No-build browser module.
const { watchingView } = await import("../web/js/site-view.js");

const now = Date.parse("2026-10-23T05:00:00Z");
const checkedAt = new Date(now).toISOString();
const schedule: WatchSources["schedule"] = [{ key: "price-lines", label: "Your price lines and alarms", cadence: "every 5 minutes", timing: { kind: "interval", timeZone: "Europe/Berlin", days: [1, 2, 3, 4, 5, 6, 7], start: "07:00", end: "23:01", everyMinutes: 5 } }];
const context: WatchContext = { levelStatus: { asOf: checkedAt, coverage: [] }, levelState: { notices: [] }, refresh: null, check: null, bitcoin: null, readingAt: null, temperature: null };
function sources(status: BreadthWatchStatus | null, episodes: BreadthEpisode[] = []): WatchSources {
  return { schedule, breadth: { status, episodes }, blackSwan: null, bandStatus: null, xFeed: null, broker: [], builders: null, switch2022: null, notes: [] };
}
const status: BreadthWatchStatus = { checkedAt, day: "2026-10-22", reading: 40, coverage: { covered: 100, members: 100, fraction: 1 }, status: "watching" };

test("the first page washout row gives the dated reading, both lines, status and next check without changing price rows", () => {
  const before = composeWatchers({ ...sources(status), breadth: undefined }, context, now);
  const watching = composeWatchers(sources(status), context, now);
  expect(watching.rows.find(r => r.key === "price-lines")).toEqual(before.rows[0]);
  const row = watching.rows.find(r => r.key === "breadth-washout")!;
  expect(row).toMatchObject({ label: "Stocks above their 50-day average", state: "ok", result: "40% at the October 22 close, 10 points above the 30% washout line; early note at 33%, alert at 30%; watching", nextShort: "07:05", nextText: "next 07:05" });
  const page = String(renderFirstPage({ at: checkedAt, date: "2026-10-23", watching }, { now }));
  expect(page).toContain('data-row-id="watch:breadth-washout"');
  for (const text of [row.label, row.result, "07:00 → 07:05"]) expect(page).toContain(text);
  expect(page).not.toMatch(/undefined|NaN|\[object Object\]/);
});

test("washout history shows each episode's deliveries and rearming on the watchers page", () => {
  const episodes: BreadthEpisode[] = [{ started: "2026-10-20", rearmed: "2026-10-22", attempts: [
    { kind: "early", channel: "lead", at: "2026-10-21T05:00:00Z", day: "2026-10-20", reading: 29, text: "29% at the October 20 close; washout alert at 30%.", outcome: "accepted" },
    { kind: "alert", channel: "telegram", at: "2026-10-21T05:00:01Z", day: "2026-10-20", reading: 29, text: "29% at the October 20 close: check the washout plan.", outcome: "uncertain" },
  ] }];
  const watching = composeWatchers(sources(status, episodes), context, now);
  const html = String(watchingView(watching));
  for (const text of ["Closed above 36%", "Lead note: sent", "Owner alert: uncertain",
    "October 20 close"]) expect(html).toContain(text);
});

test("insufficient data or unreadable state is visibly unknown rather than a healthy watch", () => {
  for (const reading of [null, { ...status, reading: null, status: "not known" as const, coverage: { covered: 49, members: 100, fraction: .49 } }, { ...status, checkedAt: "", reading: null, status: "not known" as const, error: "State cannot be read." }]) {
    const watching = composeWatchers(sources(reading), context, now);
    const row = watching.rows.find(r => r.key === "breadth-washout")!;
    expect(row.state).toBe("unknown"); expect(row.result).toContain("not known"); expect(row.nextShort).toBe("07:05");
    expect(String(watchingView(watching))).toContain("not known");
  }
});

test("a stale washout polling status is late, and an uncertain owner delivery stays visible", () => {
  const watching = composeWatchers(sources({ ...status, checkedAt: "2026-10-23T04:00:00Z" }), context, now + 20 * 60_000);
  expect(watching.rows.find(r => r.key === "breadth-washout")!.state).toBe("late");
  const failed = composeWatchers(sources({ ...status, status: "early note sent", error: "Owner delivery is uncertain." }), context, now);
  expect(failed.rows.find(r => r.key === "breadth-washout")).toMatchObject({ state: "failed", reason: "Owner delivery is uncertain." });
});

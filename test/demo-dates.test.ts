import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { demoMoment } from "../src/demo-clock";

// The demo once compared a made-up statement with a separate made-up euro rate and called a US holiday
// a trading day, so its first page showed a daily loss that no other page did. A visitor can start it
// on any day, so these start it on awkward ones and read the same figure from every page.
const STARTS: [why: string, start: string, shown: string][] = [
  ["on a US holiday, the day after an early close", "2026-12-25T10:00:00Z", "2026-12-23"],
  ["during US hours on the first session of a year", "2027-01-04T15:00:00Z", "2026-12-31"],
  ["on the evening of an early close", "2026-11-27T20:00:00Z", "2026-11-25"],
  ["on a Monday morning, months later", "2027-04-05T06:00:00Z", "2027-04-01"],
  ["just after a full session, with US clocks already on summer time and European ones not", "2027-03-16T22:00:00Z", "2027-03-16"],
  ["on a weekend, more than a year later", "2028-02-27T12:00:00Z", "2028-02-24"],
  ["years after the published trading calendar ends", "2035-06-01T12:00:00Z", "2028-12-07"],
];

async function demoOn(start: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "demo-dates-"))), folder = (name: string) => { const path = join(root, name); mkdirSync(path); return path; };
  const child = Bun.spawn([process.execPath, "run", "test/fixtures/demo-dates-probe.ts"], {
    cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe",
    env: { PATH: process.env.PATH!, HOME: folder("home"), TMPDIR: folder("tmp"), DESK_HTTP_STATE_DIR: folder("http"), DESK_HTTP_PACE_MS: "0", DEMO_START: start },
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`The demo started at ${start} failed: ${err.slice(-2000)}`);
  return JSON.parse(out);
}

for (const [why, start, shown] of STARTS) test.concurrent(`the demo's pages agree when it is started ${why}`, async () => {
  const d = await demoOn(start);
  // One evening everywhere: the server, the browser, the account, the returns and the market table.
  expect(d.serverClock).toBe(demoMoment(new Date(start)).getTime());
  expect(Number(d.pageClock)).toBe(d.serverClock);
  expect(d.banner).toContain(`${Number(shown.slice(8))} ${new Date(`${shown}T12:00:00Z`).toLocaleString("en-GB", { month: "long", timeZone: "UTC" })}`);
  expect(d.days).toEqual({ first: shown, account: shown, returns: shown, returnsLast: shown, tape: shown });

  // Today: the first page's live figure, the Portfolio page's figure and the chart's last step.
  expect(d.today.sessionDate).toBe(shown);
  expect([d.today.portfolioReason, d.today.benchmarkReason]).toEqual([null, null]);
  for (const today of [d.returnsPage.today, d.returnsPage.youToday, d.nowPage.today]) expect(today).toBeCloseTo(d.today.portfolioPct, 2);
  expect(d.returnsPage.indexToday).toBeCloseTo(d.today.benchmarkPct, 2);
  // Since the start: the first page and the Portfolio page.
  expect(d.latest.portfolioPct).toBeCloseTo(d.returnsPage.you, 6);
  expect(d.latest.benchmarkPct).toBeCloseTo(d.returnsPage.index, 6);
  expect(d.nowPage.you).toBeCloseTo(d.returnsPage.you, 6);

  // Daily moves a reader would believe, and none of them blank or flat.
  expect(d.biggestDay).toBeLessThan(5);
  for (const move of [d.today.portfolioPct, d.today.benchmarkPct]) { expect(Math.abs(move)).toBeGreaterThan(0.05); expect(Math.abs(move)).toBeLessThan(2); }
  expect(d.holdings).toHaveLength(5);
  for (const move of [...d.holdings, ...d.tape]) { expect(typeof move).toBe("number"); expect(Math.abs(move)).toBeLessThan(6); }

  // The browser's price stream leaves every move of the market table as it was served.
  expect(d.moves.served.length).toBeGreaterThan(10);
  expect(d.moves.repainted).toEqual(d.moves.served);
  for (const move of d.moves.repainted) expect(move).toMatch(/\d/);

  // Nothing calls itself old, missing or late, and the calendar looks ahead.
  expect(d.old).toEqual([]);
  expect(d.errors).toEqual([]);
  expect(d.calendar.checkedAt).toBe(shown);
  expect(d.calendar.freshness.state).toBe("fresh");
  expect(d.calendar.rows.length).toBeGreaterThan(0);
  for (const date of d.calendar.rows) expect(date >= shown).toBe(true);
  for (const evidence of [d.planCalendar, d.deskCalendar]) { expect(evidence.checkedAt).toBe(shown); expect(evidence.through > shown).toBe(true); }
  expect(d.watching.rows.map((row: any) => row.state)).toEqual(d.watching.rows.map(() => "ok"));
  expect(d.outside).toBe(0);
});

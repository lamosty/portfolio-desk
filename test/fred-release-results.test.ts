import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fredFreshness, fredReleaseWindow, releaseCalendarView, type ReleaseLastValue, type Series } from "../src/data/fred";

const today = "2026-12-10", through = "2026-12-24", now = Date.parse("2026-12-10T18:00:00Z");
const cpiDate = [{ release_id: 10, date: today }];
const value = (id: string, previous: number, latest: number, savedAt = "2026-12-10T14:00:00Z", date = "2026-11-01"): ReleaseLastValue => {
  const prior = new Date(Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 2, 1)).toISOString().slice(0, 10);
  return { id, date, savedAt, obs: [{ date: prior, value: previous }, { date, value: latest }] };
};

test("CPI saved before release is stale after release and says it is not in this read yet", () => {
  const event = releaseCalendarView(cpiDate, today, through, [value("CPIAUCSL", 100, 101, "2026-12-10T12:00:00Z")], now).events[0]!;
  expect(event.status).toBe("not-in-copy");
  expect(event.stale).toBe("released at 08:30 New York time, not in this read yet");
  expect(event.publishedValues).toEqual([]);
});

test("CPI saved after release has the published index and month-on-month percent change", () => {
  const event = releaseCalendarView(cpiDate, today, through, [value("CPIAUCSL", 100, 101)], now).events[0]!;
  expect(event.status).toBe("published");
  expect(event).not.toHaveProperty("stale");
  expect(event.publishedValues).toEqual([{ id: "CPIAUCSL", date: "2026-11-01", savedAt: "2026-12-10T14:00:00Z", label: "Published", value: 101, units: "CPI index", momPct: 1 }]);
  expect(event.lastValues[0]).not.toHaveProperty("obs");
});

test("a post-release fetch still holding the prior month is not a published result", () => {
  const old = value("CPIAUCSL", 99, 100, "2026-12-10T14:00:00Z", "2026-10-01");
  const event = releaseCalendarView(cpiDate, today, through, [old], now).events[0]!;
  expect(event.status).toBe("not-in-copy");
  const series: Series = { id: old.id, title: "Invented", units: "Index", frequency: "Monthly", obs: old.obs!, savedAt: old.savedAt };
  expect(fredFreshness(series, cpiDate, now).stale).toContain("not in this read yet");
});

test("today's release stays upcoming before its New York release time", () => {
  const event = releaseCalendarView(cpiDate, today, through, [value("CPIAUCSL", 100, 101)], Date.parse("2026-12-10T13:29:59Z")).events[0]!;
  expect(event.status).toBe("upcoming");
  expect(event).not.toHaveProperty("stale");
  expect(event).not.toHaveProperty("publishedValues");
});

test("the seven-day lookback includes its boundary and keeps upcoming releases", () => {
  const result = releaseCalendarView([
    { release_id: 10, date: "2026-12-02" }, { release_id: 50, date: "2026-12-03" },
    { release_id: 10, date: today }, { release_id: 54, date: through }, { release_id: 54, date: "2026-12-25" },
  ], today, through, [], now);
  expect(fredReleaseWindow(today)).toEqual({ from: "2026-12-03", through });
  expect(result.from).toBe("2026-12-03");
  expect(result.events.map(e => e.date)).toEqual(["2026-12-03", today, through]);
  expect(result.events.at(-1)!.status).toBe("upcoming");
});

test("PCE and retail sales publish monthly changes, jobs publishes change and unemployment, GDP its annualised rate and JOLTS its level", () => {
  const saved = "2026-12-10T16:00:00Z";
  const result = releaseCalendarView([54, 9, 50, 53, 192].map(release_id => ({ release_id, date: today })), today, through, [
    value("PCEPILFE", 200, 201, saved), value("RSAFS", 500, 505, saved),
    value("PAYEMS", 1000, 1123, saved), value("UNRATE", 4, 4.1, saved),
    value("A191RL1Q225SBEA", 2, 3.2, saved, "2026-07-01"),
    value("JTSJOL", 7000, 7100, saved, "2026-10-01"),
  ], now);
  expect(result.events.every(e => e.status === "published")).toBe(true);
  const published = result.events.flatMap(e => e.publishedValues ?? []);
  expect(published.find(v => v.id === "PCEPILFE")).toMatchObject({ label: "Published", momPct: 0.5 });
  expect(published.find(v => v.id === "RSAFS")).toMatchObject({ momPct: 1 });
  expect(published.find(v => v.id === "PAYEMS")).toMatchObject({ change: 123, units: "Thousands of jobs" });
  expect(published.find(v => v.id === "UNRATE")).toMatchObject({ value: 4.1, previous: 4 });
  expect(published.find(v => v.id === "A191RL1Q225SBEA")).toMatchObject({ annualisedPct: 3.2 });
  expect(published.find(v => v.id === "JTSJOL")).toMatchObject({ value: 7100, previous: 7000 });
  expect(result.events.find(e => e.releaseId === 192)!.releasedAt).toBe("2026-12-10T15:00:00.000Z");
});

test("a missing jobs component keeps the release incomplete and stale", () => {
  const event = releaseCalendarView([{ release_id: 50, date: today }], today, through, [value("PAYEMS", 1000, 1100)], now).events[0]!;
  expect(event.status).toBe("not-in-copy");
  expect(event.stale).toContain("not in this read yet");
});

test("calendar requests include the past week, and each read requests fresh dates", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "desk-fred-calendar-window-"));
  const script = `
    import {fredReleaseCalendar,fredReleaseDates} from './src/data/fred';import {withPoliteHttp} from './src/data/polite-http';import {join} from 'node:path';
    const calls=[];let clock=Date.now();
    globalThis.fetch=async u=>{const p=new URL(u).searchParams,id=Number(p.get('release_id'));calls.push([id,p.get('realtime_start'),p.get('realtime_end')]);return Response.json({count:1,release_dates:[{release_id:id,date:'2026-12-03'}]});};
    const result=await withPoliteHttp({stateDir:join(process.env.DESK_DATA_DIR,'http'),now:()=>clock,sleep:async ms=>{clock+=ms;}},async()=>{
      const calendar=await fredReleaseCalendar([], '2026-12-10');
      await fredReleaseDates(10,'2026-12-03','2026-12-24');
      await fredReleaseDates(10,'2026-12-03','2026-12-24');
      return calendar;
    });
    console.log(JSON.stringify({calls,events:result.events.map(e=>e.date),from:result.from}));`;
  const child = Bun.spawnSync({ cmd: ["bun", "-e", script], cwd: join(import.meta.dir, ".."), env: { ...process.env,
    DESK_DATA_DIR: dataDir, DESK_ENV_FILE: join(dataDir, "absent.env"), OML_DIR: join(dataDir, "absent"), FRED_API_KEY: "synthetic-test-key",
  } });
  expect(child.exitCode).toBe(0);
  const result = JSON.parse(child.stdout.toString()) as { calls: [number, string, string][]; events: string[]; from: string };
  expect(result.calls).toHaveLength(8);
  expect(result.calls.every(([, from, end]) => from === "2026-12-03" && end === through)).toBe(true);
  expect(result.events).toEqual(Array(6).fill("2026-12-03"));
  expect(result.from).toBe("2026-12-03");
});

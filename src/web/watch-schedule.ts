/** Run times of the desk's watchers from the owner's schedule file (~/.oml-desk/watchers-schedule.json).
 * Days are 1 (Monday) to 7 (Sunday) in the timing's own zone; an interval runs from start in steps of
 * everyMinutes while before end. A watcher may list several timings; its runs are their union. */
export type WatchTiming =
  | { kind: "interval"; timeZone: string; days: number[]; start: string; end: string; everyMinutes: number }
  | { kind: "weekly"; timeZone: string; days: number[]; time: string };

const WEEKDAY: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
const minuteOf = (hhmm: string) => { const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm); return m ? Number(m[1]) * 60 + Number(m[2]) : NaN; };
const formats = new Map<string, Intl.DateTimeFormat>();
function wall(at: number, timeZone: string) {
  let f = formats.get(timeZone);
  if (!f) formats.set(timeZone, f = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }));
  const p = Object.fromEntries(f.formatToParts(at).map(x => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, minute: Number(p.hour) * 60 + Number(p.minute), weekday: WEEKDAY[p.weekday ?? ""] };
}
// Every first-page visit asks for the same few hundred day, minute and zone triples (each job's runs
// eight days either way), and each answer costs three time-zone formats. The answers never change,
// so they are kept; the cap bounds a server that runs for weeks, since the keys carry the day.
const instants = new Map<string, number>();
/** The instant a wall clock reads `minute` on `day` in `timeZone`, settled across offset changes. */
export function zonedInstant(day: string, minute: number, timeZone: string): number {
  const key = `${day} ${minute} ${timeZone}`, kept = instants.get(key);
  if (kept !== undefined) return kept;
  const target = Date.parse(`${day}T00:00:00Z`) + minute * 60_000;
  let at = target;
  for (let i = 0; i < 3; i++) { const w = wall(at, timeZone); at += target - (Date.parse(`${w.day}T00:00:00Z`) + w.minute * 60_000); }
  if (instants.size >= 50_000) instants.clear();
  instants.set(key, at);
  return at;
}
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const weekdayOf = (day: string) => ((new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7) + 1;

function runsOn(t: WatchTiming, day: string): number[] {
  if (!t.days.includes(weekdayOf(day))) return [];
  if (t.kind === "weekly") { const m = minuteOf(t.time); return Number.isFinite(m) ? [zonedInstant(day, m, t.timeZone)] : []; }
  const start = minuteOf(t.start), end = minuteOf(t.end), out: number[] = [];
  if (!Number.isFinite(start) || !Number.isFinite(end) || !(t.everyMinutes > 0)) return [];
  for (let m = start; m < end; m += t.everyMinutes) out.push(zonedInstant(day, m, t.timeZone));
  return out;
}
/** The last scheduled run at or before `now` and the first after it, within eight days either way. */
export function scheduledRuns(timing: WatchTiming | WatchTiming[] | null | undefined, now: number): { previous: number | null; next: number | null } {
  const list = timing ? (Array.isArray(timing) ? timing : [timing]) : [];
  let previous: number | null = null, next: number | null = null;
  for (const t of list) {
    const today = wall(now, t.timeZone).day;
    for (let n = -8; n <= 8; n++) for (const at of runsOn(t, addDays(today, n))) {
      if (at <= now) { if (previous === null || at > previous) previous = at; }
      else if (next === null || at < next) next = at;
    }
  }
  return { previous, next };
}

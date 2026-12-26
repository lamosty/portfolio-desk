/** "Watching for you": one plain line per watcher the owner relies on, read from the watchers' own
 * state files and the owner's schedule file (~/.oml-desk/watchers-schedule.json). Read-only: no
 * locks, no writes, no provider calls, and never a call to the agents' board. */
import { closeSync, fstatSync, openSync, readFileSync, readdirSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Series } from "../data/fred";
import { morningWarning } from "../morning-warning";
import { frontMonthWtiCloses } from "./prices";
import { scheduledRuns, type WatchTiming } from "./watch-schedule";
import { breadthReadingText, readBreadthWatch } from "../breadth-watch";
import { readPlayMoneyWatch } from "../play-money-watch";
import { playMoneyText } from "../play-money";
import { deskTimeZone } from "../config";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => v && typeof v === "object" && !Array.isArray(v) ? v as Json : {};
const arr = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
const str = (v: unknown) => typeof v === "string" && v ? v : null;
const num = (v: unknown) => typeof v === "number" && Number.isFinite(v) ? v : null;
const iso = (v: unknown) => { const n = typeof v === "number" ? v : typeof v === "string" ? Date.parse(v) : NaN; return Number.isFinite(n) ? new Date(n).toISOString() : null; };
function readJson(file: string): Json | null { try { return obj(JSON.parse(readFileSync(file, "utf8"))); } catch { return null; } }
/** The end of a log, so a long file is never read whole. */
function tail(file: string, bytes = 65_536): string {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r"); const size = fstatSync(fd).size, start = Math.max(0, size - bytes), buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString("utf8");
    return start ? text.slice(text.indexOf("\n") + 1) : text;
  } catch { return ""; } finally { if (fd !== undefined) closeSync(fd); }
}

export type ScheduleRow = { key: string; label: string; cadence: string; status?: string; timing: WatchTiming | WatchTiming[] | null };
export type WatchNote = { job: string; at: string; title: string; file: string };
export type WatchSources = {
  breadth?: ReturnType<typeof readBreadthWatch>;
  playMoney?: ReturnType<typeof readPlayMoneyWatch>;
  schedule: ScheduleRow[] | null;
  blackSwan: { at: string | null; unavailable: string[]; hits: { at: string; verdict: string | null }[] } | null;
  bandStatus: { checkedAt: string | null; status: string | null } | null;
  xFeed: { statusAt: string | null; allowed: boolean | null; reason: string | null; feedDaysLeft: number | null; cycleEnd: string | null; lastRunAt: string | null; lastPostAt: string | null } | null;
  broker: { at: string; status: string }[];
  builders: { collectedAt: string | null; failures: number; flags: { day: string; failures: number }[] } | null;
  switch2022: { reds: number; unavailable: number; of: number; on: boolean; dataThrough: string | null } | null;
  notes: WatchNote[];
};

// Black-swan sources by their plain names; an unknown id reads with spaces for dashes.
const SOURCE_NAMES: Record<string, string> = { aws: "Amazon cloud", azure: "Microsoft cloud", google: "Google cloud", cloudflare: "Cloudflare", nasdaq: "Nasdaq", nyse: "NYSE", cboe: "Cboe",
  ibkr: "the broker", "fedwire-fedach-fednow": "Fed payment systems", "cisa-advisories": "US cyber advisories", "cisa-news": "US cyber news", "cisa-directives": "US cyber directives", fred: "Fed data",
  qqq: "the Nasdaq 100 fund's price", bitcoin: "bitcoin's price", stablecoins: "stablecoin prices", "local-x": "the desk's X posts", "desk-news": "the desk's news", "coinbase-status": "Coinbase status", "kraken-status": "Kraken status",
  "nasdaq-halts": "Nasdaq trading halts", jpx: "the Japan exchange", nyfed: "the New York Fed", "broad-news": "wider news", "european-venues": "European exchanges", gdelt: "world news" };
const sourceName = (id: string) => SOURCE_NAMES[id] ?? id.replace(/[-_]+/g, " ");

// The X store holds tens of thousands of records; only the newest few hundred are read, once per change.
let xRecordsSeen: { key: string; lastRunAt: string | null; lastPostAt: string | null } | null = null;
function xRecords(dir: string) {
  const records = join(dir, "records");
  let key: string;
  try { key = String(statSync(records).mtimeMs); } catch { return { lastRunAt: null, lastPostAt: null }; }
  if (xRecordsSeen?.key === key) return xRecordsSeen;
  const names = readdirSync(records).filter(n => /^\d+\.json$/.test(n)).sort();
  let lastRunAt: string | null = null, lastPostAt: string | null = null;
  for (let i = names.length - 1; i >= Math.max(0, names.length - 600) && !(lastRunAt && lastPostAt); i--) {
    const event = obj(readJson(join(records, names[i]!))?.event);
    if (!lastRunAt && event.type === "run") lastRunAt = iso(event.at);
    if (!lastPostAt && event.type === "response") lastPostAt = arr(obj(event.timeline).posts).map(p => iso(obj(obj(p).post).created_at)).filter((t): t is string => !!t).sort().at(-1) ?? null;
  }
  return xRecordsSeen = { key, lastRunAt, lastPostAt };
}

async function switch2022(today: string) {
  // This view never requests live series. Old FRED files cannot establish a green switch.
  const got = new Map<string, Series>();
  const w = morningWarning(got, today, await frontMonthWtiCloses(AbortSignal.timeout(60_000)));
  return { reds: w.knownRedCount, unavailable: w.unavailableCount, of: w.rows.length, on: w.switchOn, dataThrough: w.rows.map(r => r.date).filter((d): d is string => !!d).sort().at(-1) ?? null };
}

/** Reads every watcher's saved state. Call inside withCachedData to prevent provider calls. */
export async function readWatchSources(dataDir: string, now: number, notes: WatchNote[]): Promise<WatchSources> {
  const schedule = readJson(join(dataDir, "watchers-schedule.json"));
  const swanStatus = readJson(join(dataDir, "black-swan/status.json")), swanState = readJson(join(dataDir, "black-swan/state.json"));
  const budget = obj(readJson(join(dataDir, "x-feed/private/budget-state.json"))?.lastStatus);
  const counts = tail(join(dataDir, "builders/counts.jsonl"), 262_144).split("\n").flatMap(line => { try { return [obj(JSON.parse(line))]; } catch { return []; } });
  const collectedAt = counts.map(c => iso(c.collectedAt)).filter((t): t is string => !!t).sort().at(-1) ?? null;
  let flagDays: string[] = [];
  try { flagDays = readdirSync(join(dataDir, "builders/flags")).filter(n => /^\d{4}-\d{2}-\d{2}\.json$/.test(n)).sort().slice(-7); } catch { /* none yet */ }
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: deskTimeZone() }).format(now);
  return {
    breadth: readBreadthWatch(dataDir),
    playMoney: readPlayMoneyWatch(dataDir),
    schedule: schedule ? arr(schedule.watchers).map(obj).filter(w => str(w.key) && str(w.label)).map(w => ({ key: w.key as string, label: w.label as string, cadence: str(w.cadence) ?? "", ...(str(w.status) ? { status: w.status as string } : {}), timing: (w.timing ?? null) as ScheduleRow["timing"] })) : null,
    blackSwan: swanStatus ? {
      at: iso(swanStatus.at),
      unavailable: Object.entries(obj(swanStatus.sources)).filter(([, s]) => obj(s).status === "unavailable").map(([id]) => sourceName(id)),
      hits: Object.values(obj(swanState?.hits)).map(obj).flatMap(h => { const at = iso(h.at); if (!at) return []; let verdict: string | null = null; try { verdict = str(obj(JSON.parse(String(h.lastVerdict))).verdict); } catch { /* no verdict yet */ } return [{ at, verdict }]; }).sort((a, b) => a.at.localeCompare(b.at)),
    } : null,
    bandStatus: (() => { const s = readJson(join(dataDir, "logs/btc-band-rule-status.json")); return s ? { checkedAt: iso(s.checkedAt), status: str(s.status) } : null; })(),
    xFeed: Object.keys(budget).length || xRecords(join(dataDir, "x-feed")).lastRunAt ? {
      statusAt: iso(budget.at), allowed: typeof budget.allowed === "boolean" ? budget.allowed : null, reason: str(budget.reason),
      feedDaysLeft: num(obj(budget.budget).feedDaysLeft), cycleEnd: str(obj(budget.budget).cycleEnd), ...(({ lastRunAt, lastPostAt }) => ({ lastRunAt, lastPostAt }))(xRecords(join(dataDir, "x-feed"))),
    } : null,
    broker: tail(join(dataDir, "logs/broker-status.log")).split("\n").flatMap(line => { const m = /^(\S+)\s+(\S.*)$/.exec(line.trim()); const at = m ? iso(m[1]) : null; return at ? [{ at, status: m![2]!.trim() }] : []; }),
    builders: collectedAt || flagDays.length ? {
      collectedAt, failures: counts.filter(c => c.metric === "failure" && iso(c.collectedAt)?.slice(0, 10) === collectedAt?.slice(0, 10)).length,
      flags: flagDays.map(file => ({ day: file.slice(0, 10), failures: arr(readJson(join(dataDir, "builders/flags", file))?.failures).length })),
    } : null,
    switch2022: await switch2022(new Intl.DateTimeFormat("sv-SE", { timeZone: "America/New_York" }).format(now)).catch(() => null),
    notes: notes.filter(n => ["morning", "xread", "builders-read"].includes(n.job)),
  };
}

export type WatchState = "ok" | "late" | "failed" | "unknown" | "testing";
// lastText/nextText are full phrases for the watchers page; lastShort/nextShort are bare times for the
// first page's one-line rows.
export type WatchRow = { key: string; label: string; cadence: string; state: WatchState; reason: string | null; lastAt: string | null; lastText: string; lastShort: string | null; nextAt: string | null; nextText: string; nextShort: string | null; result: string; history: { at: string; text: string; href?: string }[] };
export type WatchContext = {
  levelStatus: Json | null; levelState: Json | null;
  refresh: { checkedAt: string; status: string } | null;
  check: { checkedAt: string; result: string } | null;
  bitcoin: { status?: string | null; statusText?: string | null; purchaseAsOf?: string | null; fittedAt?: string | null; bandText?: string | null; noticeAt?: string | null } | null;
  readingAt: string | null; temperature: { value: number; zone: string } | null;
};

const dayIn = (at: number) => new Intl.DateTimeFormat("sv-SE", { timeZone: deskTimeZone() }).format(at);
const clockIn = (at: number) => new Intl.DateTimeFormat("en-GB", { timeZone: deskTimeZone(), hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(at);
const dateIn = (at: number) => new Intl.DateTimeFormat("en-GB", { timeZone: deskTimeZone(), day: "numeric", month: "short" }).format(at);
const weekdayIn = (at: number) => new Intl.DateTimeFormat("en-GB", { timeZone: deskTimeZone(), weekday: "short" }).format(at);
const plusDay = (day: string, n: number) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
/** "20:25", "yesterday 07:02", "tomorrow 07:00", "Mon 08:00" within a week ahead, else "21 Oct 07:02". */
export function when(at: string | number, now: number) {
  const ms = typeof at === "number" ? at : Date.parse(at), day = dayIn(ms), today = dayIn(now), clock = clockIn(ms);
  if (day === today) return clock;
  if (day === plusDay(today, -1)) return `yesterday ${clock}`;
  if (day === plusDay(today, 1)) return `tomorrow ${clock}`;
  if (ms > now && ms - now < 6.5 * 864e5) return `${weekdayIn(ms)} ${clock}`;
  return `${dateIn(ms)} ${clock}`;
}
/** A bare time: "20:25" today, "Wed 09:00" within a week ahead, else the date ("21 Oct"). */
export function short(at: string | number, now: number) {
  const ms = typeof at === "number" ? at : Date.parse(at);
  if (dayIn(ms) === dayIn(now)) return clockIn(ms);
  return ms > now && ms - now < 6.5 * 864e5 ? `${weekdayIn(ms)} ${clockIn(ms)}` : dateIn(ms);
}
const dateWords = (day: string) => new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "numeric", month: "short" }).format(Date.parse(`${day}T12:00:00Z`));
// How long past a scheduled run a watcher may report before it counts as late.
export function watchGrace(timing: ScheduleRow["timing"]) {
  const steps = (timing ? (Array.isArray(timing) ? timing : [timing]) : []).flatMap(t => t.kind === "interval" ? [t.everyMinutes] : []);
  return (steps.length ? Math.min(30, Math.max(5, 2 * Math.min(...steps))) : 60) * 60_000;
}

type Part = { lastAt: string | null; lastText?: string; lastShort?: string; result: string; state?: WatchState; reason?: string | null; history?: WatchRow["history"]; onTimeCheck?: false };
function part(key: string, s: WatchSources, c: WatchContext, now: number): Part | null {
  const latest = (job: string) => s.notes.filter(n => n.job === job).sort((a, b) => b.at.localeCompare(a.at));
  switch (key) {
    case "play-money": {
      const p = s.playMoney;
      if (!p) return null;
      const known = p.reading.usedPct !== null;
      return { lastAt: iso(p.checkedAt ?? p.reading.asOf), result: `${playMoneyText(p.reading).replace(/^Play money: /, "")}${p.reading.asOf ? ` Reading ${when(p.reading.asOf, now)}.` : ""}`,
        ...(!known ? { state: "unknown" as const, reason: p.reading.reason ?? "Play money is not known." } : p.error ? { state: "failed" as const, reason: p.error } : {}),
        history: [...p.attempts].reverse().map(a => ({ at: a.at, text: `${a.text} ${a.outcome === "accepted" ? "Sent." : a.outcome === "accepted_without_reply_link" ? "Sent without a reply link." : a.outcome === "suppressed" ? "Kept quiet under owner mode." : `Delivery ${a.outcome}.`}` })) };
    }
    case "breadth-washout": {
      const b = s.breadth, status = b?.status;
      const reading = status?.reading, date = status?.day;
      const known = typeof reading === "number" && !!date;
      const close = b?.close, closeText = close ? ` Close reading: ${close.reading === null ? (close.note ?? "not known").replace(/\.$/, "") : `${breadthReadingText(close.reading, close.day)}, ${close.coverage.covered} of ${close.coverage.members} stocks`}; verdict at the 07:00 poll.` : "";
      const result = `${known ? breadthReadingText(reading, date) : "not known"}; early note at 33%, alert at 30%; ${status?.status ?? "not known"}${closeText}`;
      return { lastAt: iso(status?.checkedAt), result,
        ...(!known ? { state: "unknown" as const, reason: status?.error ?? "Not enough closing prices for a reading." } : status?.error ? { state: "failed" as const, reason: status.error } : {}),
        history: [...(b?.episodes ?? [])].reverse().flatMap(e => [
          ...(e.rearmed ? [{ at: e.rearmed, text: "Closed above 36%; both washout lines armed again." }] : []),
          ...[...e.attempts].reverse().map(a => ({ at: a.at, text: `${a.text} ${a.kind === "early" ? "Lead note" : "Owner alert"}: ${a.outcome === "accepted" ? "sent" : a.outcome === "accepted_without_reply_link" ? "sent without a reply link" : a.outcome === "sending" ? "delivery uncertain" : a.outcome}.` })),
        ]) };
    }
    case "price-lines": {
      const status = c.levelStatus, asOf = iso(status?.asOf), notices = arr(c.levelState?.notices).map(obj).filter(n => str(n.day)).sort((a, b) => String(b.day).localeCompare(String(a.day)));
      const today = dayIn(now), firedToday = notices.filter(n => n.day === today).length, missing = arr(status?.coverage).map(obj).filter(x => x.state === "missing_coverage").length;
      return { lastAt: asOf, result: firedToday ? `fired today${firedToday > 1 ? ` (${firedToday})` : ""}` : notices[0] ? `last fired ${dateWords(String(notices[0].day))}` : "nothing yet",
        ...(typeof status?.error === "string" ? { state: "failed" as const, reason: "Its last check failed." } : arr(status?.errors).length ? { state: "late" as const, reason: "Some prices could not be read at the last check." } : missing ? { state: "late" as const, reason: `No current price for ${missing} ${missing === 1 ? "line" : "lines"}.` } : {}),
        history: notices.slice(0, 12).map(n => ({ at: String(n.day), text: str(n.text) ?? `${str(n.symbol) ?? "A line"} fired` })) };
    }
    case "black-swan": {
      const b = s.blackSwan; if (!b) return null; const hit = b.hits.at(-1);
      return { lastAt: b.at, result: hit ? `last alert ${when(hit.at, now)}${hit.verdict ? `, judged ${hit.verdict}` : ""}` : "nothing yet", reason: b.unavailable.length ? `Not reading ${b.unavailable.join(", ")}.` : null,
        history: [...b.hits].reverse().map(h => ({ at: h.at, text: `Alert to the lead${h.verdict ? `, judged ${h.verdict}` : ""}; nothing sent to you.` })) };
    }
    case "switch-2022": {
      const w = s.switch2022; if (!w) return null;
      // The switch reads published data, which lags a day or two; its age is the newest data date.
      return { lastAt: w.dataThrough, lastText: w.dataThrough ? `data to ${dateWords(w.dataThrough)}` : "no data read", ...(w.dataThrough ? { lastShort: dateWords(w.dataThrough) } : {}), onTimeCheck: false,
        result: `${w.reds} of ${w.of} red, ${w.reds >= 3 ? "switch on" : w.unavailable ? "incomplete, switch unconfirmed" : "switch off"}`, ...(w.unavailable ? { state: "late" as const, reason: `${w.unavailable} of the ${w.of} readings are unavailable.` } : {}) };
    }
    case "btc-band-rule": {
      const b = c.bitcoin, failed = s.bandStatus?.status === "error" && (!b?.fittedAt || (s.bandStatus.checkedAt ?? "") > b.fittedAt);
      return { lastAt: iso(b?.fittedAt), result: b?.noticeAt ? `notice sent ${when(b.noticeAt, now)}` : (b?.bandText ?? "nothing yet"), ...(failed ? { state: "failed" as const, reason: "The last refit failed." } : {}) };
    }
    case "btc-weekly-buy": return c.bitcoin ? { lastAt: iso(c.bitcoin.purchaseAsOf), result: c.bitcoin.status === "bought" ? "bought this week" : "not bought yet this week" } : null;
    case "btc-reading": return { lastAt: iso(c.readingAt), result: c.temperature ? `temperature ${c.temperature.value}, ${c.temperature.zone}` : "" };
    case "x-feed": {
      const x = s.xFeed; if (!x) return null;
      const days = x.feedDaysLeft === null ? "" : `about ${Math.floor(x.feedDaysLeft)} days of feed left before the cap or prepaid balance runs out`;
      return { lastAt: x.lastRunAt ?? x.statusAt, result: [x.lastPostAt ? `last post ${when(x.lastPostAt, now)}` : "no posts yet", days].filter(Boolean).join(" · "),
        ...(x.allowed === false ? { state: "failed" as const, reason: x.reason === "room_exhausted" ? "Paused: the cap or prepaid balance is used up." : "Paid reads are paused." } : {}) };
    }
    case "broker": {
      const last = s.broker.at(-1); if (!last) return null;
      const connected = last.status === "connected";
      let from = s.broker.length - 1; while (from > 0 && s.broker[from - 1]!.status !== "connected") from--;
      const downFrom = s.broker[from]!;
      const changes = s.broker.filter((l, i) => i === 0 || s.broker[i - 1]!.status !== l.status).reverse().slice(0, 12);
      return { lastAt: last.at, result: connected ? "connected" : "not connected", ...(connected ? {} : { state: "failed" as const, reason: `Not connected since ${when(downFrom.at, now)}.` }),
        history: changes.map(l => ({ at: l.at, text: l.status === "connected" ? "Connected." : `Not connected (${l.status}).` })) };
    }
    case "account": return c.refresh ? { lastAt: iso(c.refresh.checkedAt), result: c.refresh.status === "connected" ? "read" : "not read", ...(c.refresh.status === "connected" ? {} : { state: "failed" as const, reason: "The broker was not connected at the last refresh." }) } : null;
    case "morning-read": case "x-read": {
      const notes = latest(key === "morning-read" ? "morning" : "xread"); if (!notes.length) return null;
      return { lastAt: notes[0]!.at, lastText: `written ${when(notes[0]!.at, now)}`, result: "", history: notes.slice(0, 12).map(n => ({ at: n.at, text: n.title, href: `/desk?note=${encodeURIComponent(n.file)}` })) };
    }
    case "page-check": return c.check ? { lastAt: iso(c.check.checkedAt), result: c.check.result === "passed" ? "Checked against your agreements and account" : c.check.result === "failed" ? "differences go to the builders" : "",
      ...(c.check.result === "error" ? { state: "failed" as const, reason: "The check could not run." } : {}) } : null;
    case "builders-read": {
      const b = s.builders, read = latest("builders-read")[0]; if (!b) return null;
      return { lastAt: b.collectedAt, lastText: b.collectedAt ? `collected ${when(b.collectedAt, now)}` : undefined, result: read ? `last read ${when(read.at, now)}` : "nothing yet",
        ...(b.failures ? { state: "late" as const, reason: `${b.failures} ${b.failures === 1 ? "source" : "sources"} failed at the last collection.` } : {}),
        history: [...b.flags].reverse().map(f => ({ at: f.day, text: f.failures ? `Collected; ${f.failures} ${f.failures === 1 ? "source" : "sources"} failed.` : "Collected." })) };
    }
  }
  return null;
}

export function composeWatchers(s: WatchSources | null, c: WatchContext, now: number): { rows: WatchRow[]; summary: string; available: boolean; timeZone?: string } {
  if (!s?.schedule) return { rows: [], summary: "The watchers' schedule can't be read.", available: false };
  // This watch runs inside the price-line job, so its row follows that job's existing schedule.
  // No separate installation schedule (or second polling process) is needed.
  const priceSchedule = s.schedule.find(w => w.key === "price-lines");
  let schedule = s.breadth && priceSchedule && !s.schedule.some(w => w.key === "breadth-washout")
    ? [...s.schedule, { ...priceSchedule, key: "breadth-washout", label: "Stocks above their 50-day average", cadence: "each new US close; checked every 5 minutes" }] : s.schedule;
  if (s.playMoney && priceSchedule && !schedule.some(w => w.key === "play-money")) schedule = schedule.flatMap(w => w.key === "price-lines"
    ? [w, { ...priceSchedule, key: "play-money", label: "Play money", cadence: "every 5 minutes" }] : [w]);
  const rows = schedule.map((w): WatchRow => {
    const p = part(w.key, s, c, now), runs = scheduledRuns(w.timing, now);
    // The newest run already past its grace must have reported (a two-minute early start counts).
    const due = scheduledRuns(w.timing, now - watchGrace(w.timing)).previous;
    const lastAt = p?.lastAt ?? null;
    let state: WatchState = p?.state ?? "ok", reason = p?.reason ?? null;
    if (!p || !lastAt) { state = "unknown"; reason = "No check recorded where this page can read it."; }
    else if (state === "ok" && p.onTimeCheck !== false && due !== null && Date.parse(lastAt) < due - 120_000) {
      state = "late"; reason = `Due ${when(due, now)}; last ${p.lastText ?? `checked ${when(lastAt, now)}`}.`;
    }
    if (w.status === "testing") state = "testing";
    return { key: w.key, label: w.label, cadence: w.cadence, state, reason, lastAt, lastText: p?.lastText ?? (lastAt ? `checked ${when(lastAt, now)}` : "no check recorded"), lastShort: p?.lastShort ?? (lastAt ? short(lastAt, now) : null),
      nextAt: runs.next === null ? null : new Date(runs.next).toISOString(), nextText: runs.next === null ? w.cadence : `next ${when(runs.next, now)}`, nextShort: runs.next === null ? null : short(runs.next, now),
      result: p?.result || (lastAt ? "" : "can't tell"), history: p?.history ?? [] };
  });
  const count = (st: WatchState) => rows.filter(r => r.state === st).length, attention = count("late") + count("failed");
  const summary = [`${count("ok")} on time`, attention ? `${attention} ${attention === 1 ? "needs" : "need"} a look` : "", count("unknown") ? `${count("unknown")} can't tell` : "", count("testing") ? `${count("testing")} in testing` : ""].filter(Boolean).join(" · ");
  return { rows, summary, available: true, timeZone: deskTimeZone() };
}

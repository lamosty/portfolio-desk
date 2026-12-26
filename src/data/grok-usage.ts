import { chmodSync, closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { grokXEnv, resolveGrokBin, versionRefusal } from "./grok-x";

/** Standalone Grok weekly-usage meter. Kept independent of desk config and ~/.oml-desk
 *  so other projects sharing the same Grok plan can invoke scripts/grok-usage.ts directly. */

export type GrokUsageReading = { at: string; plan: string; weeklyPct: number; resetsAt: string };
export type GrokUsageError = { at: string; error: string };
export type GrokUsageEntry = GrokUsageReading | GrokUsageError;

export const GROK_USAGE_LOCK_WAIT_MS = 3 * 60 * 1000;
export const GROK_USAGE_READY_TIMEOUT_MS = 60 * 1000;
export const GROK_USAGE_PANEL_TIMEOUT_MS = 30 * 1000;
export const GROK_USAGE_POLL_MS = 1000;

const home = (env: Record<string, string | undefined> = process.env) => env.HOME || homedir();
const expand = (p: string, env: Record<string, string | undefined> = process.env) =>
  p.startsWith("~/") ? join(home(env), p.slice(2)) : p;

export function grokUsageDir(env: Record<string, string | undefined> = process.env): string {
  const custom = env.GROK_USAGE_DIR?.trim();
  return custom ? expand(custom, env) : join(home(env), ".local", "share", "grok-usage");
}
export function grokUsageLatestPath(env: Record<string, string | undefined> = process.env): string {
  const custom = env.GROK_USAGE_LATEST?.trim();
  return custom ? expand(custom, env) : join(grokUsageDir(env), "latest.json");
}
export function grokUsageHistoryPath(env: Record<string, string | undefined> = process.env): string {
  const custom = env.GROK_USAGE_HISTORY?.trim();
  return custom ? expand(custom, env) : join(grokUsageDir(env), "history.jsonl");
}
export const grokUsageLockPath = (env: Record<string, string | undefined> = process.env) => join(grokUsageDir(env), "lock");
export const grokUsageTmpDir = (env: Record<string, string | undefined> = process.env) => join(grokUsageDir(env), "tmp");

export function ensurePrivateDir(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
};

/** Acquires the usage-meter lock, waiting up to `waitMs` (default 3 minutes). A stale lock left by a dead pid
 *  is taken over immediately. Returns undefined when still busy after the wait. */
export async function acquireGrokUsageLock(
  lockFile: string,
  o: { waitMs?: number; pollMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<(() => void) | undefined> {
  ensurePrivateDir(dirname(lockFile));
  const now = o.now ?? Date.now, sleep = o.sleep ?? (ms => Bun.sleep(ms));
  const waitMs = o.waitMs ?? GROK_USAGE_LOCK_WAIT_MS, pollMs = Math.max(10, o.pollMs ?? 500);
  const deadline = now() + waitMs;

  while (true) {
    try {
      const fd = openSync(lockFile, "wx", 0o600);
      try { writeSync(fd, `${process.pid}\n`); } finally { closeSync(fd); }
      try { chmodSync(lockFile, 0o600); } catch { /* Best effort. */ }
      return () => {
        try { if (Number(readFileSync(lockFile, "utf8").trim()) === process.pid) unlinkSync(lockFile); } catch { /* Gone. */ }
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let owner = NaN;
      try { owner = Number(readFileSync(lockFile, "utf8").trim()); } catch { /* May be mid-write or vanished. */ }
      if (Number.isInteger(owner) && owner > 0 && !alive(owner)) {
        try { unlinkSync(lockFile); } catch { /* Another caller cleared it first. */ }
        continue;
      }
      if (now() >= deadline) return undefined;
      await sleep(Math.min(pollMs, Math.max(10, deadline - now())));
    }
  }
}

// ---- Pane stripping and parsing.

const ANSI = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_])/g;
export function stripAnsi(text: string): string {
  return text.replace(ANSI, "").replace(/\r/g, "");
}

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5,
  jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9,
  oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};
const WEEKDAYS: Record<string, number> = {
  sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2, wed: 3, wednesday: 3,
  thu: 4, thur: 4, thurs: 4, thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6,
};
const TZ_OFFSETS: Record<string, number> = {
  UTC: 0, GMT: 0, Z: 0,
  CET: 60, CEST: 120, WET: 0, WEST: 60, EET: 120, EEST: 180, BST: 60,
  EST: -300, EDT: -240, CST: -360, CDT: -300, MST: -420, MDT: -360, PST: -480, PDT: -420,
};

function wallTimeToUtcMs(
  year: number, month: number, day: number, hour: number, minute: number, second: number,
  tz: { kind: "local" } | { kind: "offset"; minutes: number } | { kind: "iana"; zone: string },
): number | undefined {
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
    return undefined;
  }
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return undefined;

  if (tz.kind === "offset") {
    return Date.UTC(year, month - 1, day, hour, minute, second) - tz.minutes * 60_000;
  }
  if (tz.kind === "local") {
    return new Date(year, month - 1, day, hour, minute, second, 0).getTime();
  }
  // Convert wall clock in a named IANA timezone via two-pass offset lookup.
  const guess = Date.UTC(year, month - 1, day, hour, minute, second);
  const partsOf = (ms: number) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
      timeZone: tz.zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    }).formatToParts(new Date(ms)).map(x => [x.type, Number(x.value)]));
    return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour === 24 ? 0 : p.hour!, p.minute!, p.second!);
  };
  try {
    let ms = guess - (partsOf(guess) - guess);
    ms = ms - (partsOf(ms) - guess);
    return Number.isFinite(ms) ? ms : undefined;
  } catch {
    return undefined;
  }
}

function parseClock(raw: string): { hour: number; minute: number; second: number; tz: { kind: "local" } | { kind: "offset"; minutes: number } | { kind: "iana"; zone: string } } | undefined {
  const s = raw.trim();
  const m = s.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+)\)|\s+([+-]\d{2}:?\d{2}|Z|[A-Z]{2,5}))?$/i);
  if (!m) return undefined;
  let hour = Number(m[1]), minute = Number(m[2]), second = m[3] ? Number(m[3]) : 0;
  const ampm = m[4]?.toLowerCase();
  if (ampm) {
    if (hour < 1 || hour > 12) return undefined;
    if (ampm === "am") hour = hour === 12 ? 0 : hour;
    else hour = hour === 12 ? 12 : hour + 12;
  }
  let tz: { kind: "local" } | { kind: "offset"; minutes: number } | { kind: "iana"; zone: string } = { kind: "local" };
  if (m[5]) {
    tz = { kind: "iana", zone: m[5] };
  } else if (m[6]) {
    const token = m[6].toUpperCase();
    if (token in TZ_OFFSETS) tz = { kind: "offset", minutes: TZ_OFFSETS[token]! };
    else {
      const om = token.match(/^([+-])(\d{2}):?(\d{2})$/);
      if (!om) return undefined;
      const sign = om[1] === "-" ? -1 : 1;
      tz = { kind: "offset", minutes: sign * (Number(om[2]) * 60 + Number(om[3])) };
    }
  }
  return { hour, minute, second, tz };
}

function localCalendarDate(now: number, tz: { kind: "local" } | { kind: "offset"; minutes: number } | { kind: "iana"; zone: string }) {
  if (tz.kind === "offset") {
    const d = new Date(now + tz.minutes * 60_000);
    return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), weekday: d.getUTCDay() };
  }
  if (tz.kind === "local") {
    const d = new Date(now);
    return { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), weekday: d.getDay() };
  }
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: tz.zone, year: "numeric", month: "2-digit", day: "2-digit", weekday: "short",
  }).formatToParts(new Date(now)).map(x => [x.type, x.value]));
  return { year: Number(p.year), month: Number(p.month), day: Number(p.day), weekday: WEEKDAYS[p.weekday!.toLowerCase()] ?? 0 };
}

/** Parses a reset date/time string like "Dec 21, 22:05", "Mon Dec 21, 10:05 PM CET", "2026-12-21, 22:05"
 *  into an ISO 8601 UTC timestamp, inferring the year around `now` when omitted. */
export function parseResetTime(raw: string, now: number, defaultTimeZone?: string): string | undefined {
  const cleaned = raw.replace(/[│┃║┌┐└┘─━═╭╮╰╯]+/g, " ").replace(/\s+/g, " ").trim().replace(/\.$/, "");
  if (!cleaned) return undefined;
  // Direct ISO timestamp.
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(cleaned) && Number.isFinite(Date.parse(cleaned))) {
    return new Date(Date.parse(cleaned)).toISOString();
  }
  // Split date part and time part (separated by comma or " at ").
  const split = cleaned.match(/^(.+?)(?:,\s*|\s+at\s+)(\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:am|pm))?(?:\s*\([^)]+\)|\s+(?:[+-]\d{2}:?\d{2}|Z|[A-Z]{2,5}))?)$/i);
  if (!split) return undefined;
  const datePart = split[1]!.trim(), timePart = split[2]!.trim();
  const clock = parseClock(timePart);
  if (!clock) return undefined;
  const tz = clock.tz.kind === "local" && defaultTimeZone ? { kind: "iana" as const, zone: defaultTimeZone } : clock.tz;

  let year: number | undefined, month: number | undefined, day: number | undefined;
  const baseDate = localCalendarDate(now, tz);

  // Strip optional leading weekday ("Mon, Dec 21" / "Monday Dec 21").
  const noWd = datePart.replace(/^(?:sun|sunday|mon|monday|tue|tues|tuesday|wed|wednesday|thu|thur|thurs|thursday|fri|friday|sat|saturday),?\s+/i, "").trim();

  let m: RegExpMatchArray | null;
  if (/^today$/i.test(datePart)) {
    ({ year, month, day } = baseDate);
  } else if (/^tomorrow$/i.test(datePart)) {
    const t = new Date(Date.UTC(baseDate.year, baseDate.month - 1, baseDate.day + 1));
    year = t.getUTCFullYear(); month = t.getUTCMonth() + 1; day = t.getUTCDate();
  } else if (datePart.toLowerCase() in WEEKDAYS) {
    const targetWd = WEEKDAYS[datePart.toLowerCase()]!;
    let delta = (targetWd - baseDate.weekday + 7) % 7;
    const sameDay = wallTimeToUtcMs(baseDate.year, baseDate.month, baseDate.day, clock.hour, clock.minute, clock.second, tz);
    if (delta === 0 && sameDay !== undefined && sameDay <= now) delta = 7;
    const t = new Date(Date.UTC(baseDate.year, baseDate.month - 1, baseDate.day + delta));
    year = t.getUTCFullYear(); month = t.getUTCMonth() + 1; day = t.getUTCDate();
  } else if ((m = noWd.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/))) {
    year = Number(m[1]); month = Number(m[2]); day = Number(m[3]);
  } else if ((m = noWd.match(/^([A-Za-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?$/))) {
    month = MONTHS[m[1]!.toLowerCase()]; day = Number(m[2]); year = m[3] ? Number(m[3]) : undefined;
  } else if ((m = noWd.match(/^(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+)\.?(?:,?\s+(\d{4}))?$/))) {
    day = Number(m[1]); month = MONTHS[m[2]!.toLowerCase()]; year = m[3] ? Number(m[3]) : undefined;
  } else if ((m = noWd.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?$/))) {
    month = Number(m[1]); day = Number(m[2]); year = m[3] ? Number(m[3]) : undefined;
  } else {
    return undefined;
  }

  if (!month || !day) return undefined;
  if (year !== undefined) {
    const ms = wallTimeToUtcMs(year, month, day, clock.hour, clock.minute, clock.second, tz);
    return ms !== undefined ? new Date(ms).toISOString() : undefined;
  }
  // Without a year, choose among [y-1, y, y+1] the candidate in the upcoming reset window (closest to now + 3.5d).
  const target = now + 3.5 * 864e5;
  const candidates = [baseDate.year - 1, baseDate.year, baseDate.year + 1]
    .map(y => wallTimeToUtcMs(y, month!, day!, clock.hour, clock.minute, clock.second, tz))
    .filter((ms): ms is number => ms !== undefined);
  if (!candidates.length) return undefined;
  const best = candidates.sort((a, b) => Math.abs(a - target) - Math.abs(b - target))[0]!;
  return new Date(best).toISOString();
}

export type ParsedUsagePane =
  | { ok: true; plan: string; weeklyPct: number; resetsAt: string }
  | { ok: false; error: string };

/** Extracts weekly limit plan, percentage and reset time from a captured /usage pane.
 *  Never echoes pane contents in error messages. */
export function parseUsagePane(rawPane: string, now: number, defaultTimeZone?: string): ParsedUsagePane {
  const clean = stripAnsi(rawPane);
  const lines = clean.split("\n").map(l => l.replace(/[│┃║┌┐└┘─━═╭╮╰╯]+/g, " ").trim()).filter(Boolean);

  let plan: string | undefined;
  let weeklyPct: number | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const header = line.match(/Weekly\s+limit\s*\(([^)]{1,60})\)(.*)$/i);
    if (!header) continue;
    plan = header[1]!.trim();
    const tail = header[2]!;
    const pctHere = tail.match(/(\d+(?:\.\d+)?)\s*%/);
    if (pctHere) {
      weeklyPct = Number(pctHere[1]);
      break;
    }
    const next = lines[i + 1];
    const pctNext = next?.match(/(\d+(?:\.\d+)?)\s*%/);
    if (pctNext) {
      weeklyPct = Number(pctNext[1]);
      break;
    }
  }

  if (!plan || weeklyPct === undefined) return { ok: false, error: "weekly limit line not found" };
  if (!Number.isFinite(weeklyPct) || weeklyPct < 0 || weeklyPct > 100) return { ok: false, error: "weekly percentage out of range" };

  let resetRaw: string | undefined;
  for (const line of lines) {
    const m = line.match(/Resets?\s*:\s*(.+)$/i);
    if (m) { resetRaw = m[1]!.trim(); break; }
  }
  if (!resetRaw) return { ok: false, error: "reset line not found" };

  const resetsAt = parseResetTime(resetRaw, now, defaultTimeZone);
  if (!resetsAt) return { ok: false, error: "reset time unreadable" };

  return { ok: true, plan, weeklyPct, resetsAt };
}

/** True when a captured tmux pane looks ready for interactive slash commands. */
export function isGrokPaneReady(rawPane: string): boolean {
  const text = stripAnsi(rawPane).trim();
  if (!text) return false;
  return /(?:^|\n)\s*[>❯›]\s*(?:\S|$)/m.test(text)
    || /\b(?:\/help|Type a message|Ask anything|Shift\+Tab|grok-\d)/i.test(text);
}

// ---- Reading and writing latest.json and history.jsonl.

export function isUsageReading(e: unknown): e is GrokUsageReading {
  if (!e || typeof e !== "object" || Array.isArray(e)) return false;
  const r = e as Record<string, unknown>;
  return typeof r.at === "string" && Number.isFinite(Date.parse(r.at))
    && typeof r.plan === "string" && r.plan.length > 0
    && typeof r.weeklyPct === "number" && Number.isFinite(r.weeklyPct) && r.weeklyPct >= 0 && r.weeklyPct <= 100
    && typeof r.resetsAt === "string" && Number.isFinite(Date.parse(r.resetsAt));
}

export function writeGrokUsageLatest(file: string, reading: GrokUsageReading) {
  ensurePrivateDir(dirname(file));
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(reading) + "\n", { flag: "wx", mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  chmodSync(file, 0o600);
}

export function appendGrokUsageHistory(file: string, entry: GrokUsageEntry) {
  ensurePrivateDir(dirname(file));
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND, 0o600);
  try { writeSync(fd, JSON.stringify(entry) + "\n"); } finally { closeSync(fd); }
  chmodSync(file, 0o600);
}

export function readLatestGrokUsage(file = grokUsageLatestPath()): GrokUsageReading | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return isUsageReading(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Current week's usage reading, or undefined when missing, unreadable, or its reset time has passed. */
export function currentWeekUsage(now = Date.now(), file = grokUsageLatestPath()): GrokUsageReading | undefined {
  const latest = readLatestGrokUsage(file);
  if (!latest) return undefined;
  return Date.parse(latest.resetsAt) > now ? latest : undefined;
}

export function readGrokUsageHistory(file = grokUsageHistoryPath()): GrokUsageEntry[] {
  if (!existsSync(file)) return [];
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch { return []; }
  const out: GrokUsageEntry[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (isUsageReading(parsed)) out.push(parsed);
      else if (parsed && typeof parsed === "object" && typeof parsed.at === "string" && typeof parsed.error === "string") {
        out.push({ at: parsed.at, error: parsed.error });
      }
    } catch { /* Skip torn lines. */ }
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

// ---- Running interactive grok inside a dedicated detached tmux session.

type SpawnResult = { exitCode: number; stdout: string; stderr: string };
export type TmuxRunner = (args: string[], env: Record<string, string | undefined>) => SpawnResult;

const defaultTmuxRunner: TmuxRunner = (args, env) => {
  const r = Bun.spawnSync(["tmux", ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  return { exitCode: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
};

const GROK_ISOLATION_KEYS = [
  "GROK_CLAUDE_AGENTS_ENABLED",
  "GROK_CLAUDE_HOOKS_ENABLED",
  "GROK_CLAUDE_MCPS_ENABLED",
  "GROK_CLAUDE_RULES_ENABLED",
  "GROK_CLAUDE_SKILLS_ENABLED",
  "GROK_MAXIMUM_VERSION",
  "GROK_REQUIRED_MAXIMUM_VERSION",
] as const;

export type UsageProbeOptions = {
  bin?: string;
  tmpParent?: string;
  env?: Record<string, string | undefined>;
  readyTimeoutMs?: number;
  panelTimeoutMs?: number;
  pollMs?: number;
  defaultTimeZone?: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  tmux?: TmuxRunner;
};

export type UsageProbeResult =
  | { ok: true; reading: GrokUsageReading }
  | { ok: false; error: string; versionRefused?: boolean };

/** Starts `grok` in a fresh empty folder inside a detached tmux session (`grok-usage-<pid>`),
 *  waits for the prompt, sends `/usage` and Enter, parses the panel, and always kills that exact session. */
export async function readGrokUsageViaTmux(o: UsageProbeOptions = {}): Promise<UsageProbeResult> {
  const baseEnv = o.env ?? process.env;
  const bin = o.bin ?? resolveGrokBin(baseEnv.GROK_BIN, baseEnv.PATH ?? "");
  if (!bin) return { ok: false, error: "grok program not found" };
  const tmpParent = o.tmpParent ?? grokUsageTmpDir(baseEnv);
  ensurePrivateDir(tmpParent);

  const cwd = mkdtempSync(join(tmpParent, "run-"));
  chmodSync(cwd, 0o700);
  const session = `grok-usage-${process.pid}`;
  const sessionTarget = `=${session}`;
  const paneTarget = `=${session}:`;
  const env = grokXEnv(baseEnv);
  const grokEnvArgs = GROK_ISOLATION_KEYS.map(k => `${k}=${env[k] ?? ""}`);
  const tmux = o.tmux ?? defaultTmuxRunner;
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? (ms => Bun.sleep(ms));
  const pollMs = Math.max(10, o.pollMs ?? GROK_USAGE_POLL_MS);
  const readyTimeoutMs = o.readyTimeoutMs ?? GROK_USAGE_READY_TIMEOUT_MS;
  const panelTimeoutMs = o.panelTimeoutMs ?? GROK_USAGE_PANEL_TIMEOUT_MS;

  let started = false;
  try {
    const startRes = tmux(
      ["new-session", "-d", "-s", session, "-c", cwd, "-x", "120", "-y", "40", "--", "env", ...grokEnvArgs, bin],
      env,
    );
    if (startRes.exitCode !== 0) {
      return { ok: false, error: "failed to start tmux session" };
    }
    started = true;

    // Wait until CLI is ready (capture every second, at most 60 seconds).
    const readyDeadline = now() + readyTimeoutMs;
    let ready = false;
    let lastNonEmpty = "";
    let stableTicks = 0;
    while (true) {
      const cap = tmux(["capture-pane", "-p", "-t", paneTarget], env);
      if (cap.exitCode !== 0) {
        return { ok: false, error: "grok exited before ready" };
      }
      const pane = stripAnsi(cap.stdout);
      if (versionRefusal(pane)) {
        return { ok: false, error: "grok version refused by ceiling", versionRefused: true };
      }
      if (isGrokPaneReady(pane)) {
        ready = true;
        break;
      }
      const trimmed = pane.trim();
      if (trimmed) {
        if (trimmed === lastNonEmpty) stableTicks++;
        else { lastNonEmpty = trimmed; stableTicks = 0; }
        if (stableTicks >= 2) { ready = true; break; }
      }
      if (now() >= readyDeadline) break;
      await sleep(Math.min(pollMs, Math.max(10, readyDeadline - now())));
    }
    if (!ready) {
      return { ok: false, error: "timed out waiting for grok prompt" };
    }

    // Send /usage and Enter.
    const sendText = tmux(["send-keys", "-t", paneTarget, "-l", "/usage"], env);
    if (sendText.exitCode !== 0) return { ok: false, error: "failed to send /usage" };
    await sleep(Math.min(200, pollMs));
    const sendEnter = tmux(["send-keys", "-t", paneTarget, "Enter"], env);
    if (sendEnter.exitCode !== 0) return { ok: false, error: "failed to submit /usage" };

    // Wait for the usage panel (capture every second, at most 30 seconds).
    const panelDeadline = now() + panelTimeoutMs;
    let lastError = "usage panel not shown";
    while (true) {
      const cap = tmux(["capture-pane", "-p", "-t", paneTarget], env);
      if (cap.exitCode !== 0) {
        return { ok: false, error: "grok exited before showing usage" };
      }
      const parsed = parseUsagePane(cap.stdout, now(), o.defaultTimeZone);
      if (parsed.ok) {
        return {
          ok: true,
          reading: {
            at: new Date(now()).toISOString(),
            plan: parsed.plan,
            weeklyPct: parsed.weeklyPct,
            resetsAt: parsed.resetsAt,
          },
        };
      }
      lastError = parsed.error;
      if (now() >= panelDeadline) break;
      await sleep(Math.min(pollMs, Math.max(10, panelDeadline - now())));
    }
    return { ok: false, error: `usage panel unreadable (${lastError})` };
  } finally {
    if (started) {
      try { tmux(["kill-session", "-t", sessionTarget], env); } catch { /* Already gone. */ }
    }
    rmSync(cwd, { recursive: true, force: true });
  }
}

// ---- Reporting helpers for grok-x-measure and grok-x-value.

const round1 = (n: number) => Math.round(n * 10) / 10;

/** Formats weekly usage readings for grok-x-measure: latest weekly % and per-day changes in [fromDay, toDay]. */
export function formatUsageMeasure(entries: GrokUsageEntry[], fromDay: string, toDay: string): string[] {
  const readings = entries.filter(isUsageReading).sort((a, b) => a.at.localeCompare(b.at));
  if (!readings.length) return [];

  const latest = readings.at(-1)!;
  const out = [
    "Weekly usage (includes other projects sharing the same Grok plan):",
    `Latest: ${latest.plan} ${latest.weeklyPct}% at ${latest.at} (resets ${latest.resetsAt}).`,
  ];

  const byDay = new Map<string, GrokUsageReading[]>();
  for (const r of readings) {
    const day = r.at.slice(0, 10);
    if (day < fromDay || day > toDay) continue;
    const list = byDay.get(day) ?? [];
    list.push(r);
    byDay.set(day, list);
  }
  if (!byDay.size) {
    out.push(`No usage readings between ${fromDay} and ${toDay} (UTC).`);
    return out;
  }

  for (const [day, list] of [...byDay].sort(([a], [b]) => a.localeCompare(b))) {
    // Baseline: last valid reading strictly before this UTC day, if it belongs to the same reset week.
    const first = list[0]!;
    const prior = readings.filter(r => r.at.slice(0, 10) < day).at(-1);
    const sameWeekAsPrior = prior !== undefined && prior.resetsAt === first.resetsAt;
    const segments: { start: number; end: number; afterReset: boolean }[] = [];
    let segStart = sameWeekAsPrior ? prior!.weeklyPct : first.weeklyPct;
    let segEnd = first.weeklyPct;
    let curReset = first.resetsAt;
    let afterReset = false;

    for (let i = 1; i < list.length; i++) {
      const r = list[i]!;
      if (r.resetsAt !== curReset) {
        segments.push({ start: segStart, end: segEnd, afterReset });
        segStart = 0;
        segEnd = r.weeklyPct;
        curReset = r.resetsAt;
        afterReset = true;
      } else {
        segEnd = r.weeklyPct;
      }
    }
    segments.push({ start: segStart, end: segEnd, afterReset });

    const sign = (d: number) => `${d >= 0 ? "+" : ""}${round1(d)}%`;
    if (segments.length === 1 && !sameWeekAsPrior && list.length === 1) {
      out.push(`${day}: ${first.weeklyPct}% (1 reading, no earlier same-week reading).`);
    } else if (segments.length === 1) {
      const s = segments[0]!;
      out.push(`${day}: ${s.start}% -> ${s.end}% (${sign(s.end - s.start)}, ${list.length} reading${list.length === 1 ? "" : "s"}).`);
    } else {
      const total = segments.reduce((sum, s) => sum + (s.end - s.start), 0);
      const parts = segments.map(s => s.afterReset
        ? `reset -> ${s.end}% (${sign(s.end - s.start)})`
        : `${s.start}% -> ${s.end}% (${sign(s.end - s.start)})`);
      out.push(`${day}: ${parts.join(", ")} (total ${sign(total)}, ${list.length} readings).`);
    }
  }
  return out;
}

export function grokUsageReady(env: Record<string, string | undefined> = process.env): { ok: true; bin: string } | { ok: false; line: string } {
  const bin = resolveGrokBin(env.GROK_BIN, env.PATH ?? "");
  if (!bin) return { ok: false, line: "Grok usage: the grok program was not found; nothing to do." };
  if (!existsSync(join(home(env), ".grok", "auth.json"))) return { ok: false, line: "Grok usage: not signed in to Grok (no sign-in file); nothing to do." };
  return { ok: true, bin };
}

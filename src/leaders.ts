import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { loadThemes, themeChanges, type ThemeRow } from "./calc/themes";
import { verifiedThemeBar } from "./calc/theme-strength";
import { allSymbols, deskBarFile, historyBars, type Bar } from "./data/bars";
import { expectedHistorySessions, settledUSSessionDate, usRegularCloseMinute } from "./data/volume";
import { wholeFieldUniverse } from "./data/whole-field-universe";
import { config } from "./config";
import { realHistory } from "./web/market-history";
import { readWatchlist } from "./data/watchlist";

export type LeadersKind = "stock" | "group" | "index" | "cross-asset";
export type LeadersDirection = "buy" | "sell";
export type LeadersFlagName = "top3" | "jump" | "leader" | "riser" | "steady-riser" | "rs-high" | "accumulation" | "trend-regain" | "laggard" | "steady-faller" | "rs-low" | "distribution" | "trend-break" | "held-bottom" | "held-breadth" | "extreme";
export type LeadersMetrics = {
  close?: number; return20d?: number; return60d?: number;
  excessQqq20d?: number; excessQqq60d?: number; excessSpy20d?: number; excessSpy60d?: number;
  groupExcess20d?: number; groupExcess60d?: number; groupNames?: string[];
  percentile60d?: number; percentileChange5?: number; percentileChange20?: number;
  rank60d?: number; rank60dChange5?: number; rank60dChange20?: number;
  rank20d?: number; rankChange1w?: number; rankedGroups?: number;
  sma50?: number; sma200?: number; above50d?: boolean; above200d?: boolean;
  weeklyClose?: number; sma20w?: number; above20w?: boolean;
  rsQqq?: number; rsGroup?: number;
  volumeRatio20?: number; volumeRatio50?: number; volumeRatio60?: number;
  return20dPercentile5y?: number; return60dPercentile5y?: number; historyPercentileSessions?: number;
  priceDrawdown252Pct?: number; rsHighWindow?: number; rsLowWindow?: number;
  members?: number; pctAbove50d?: number; pctAbove200d?: number;
  breadth50dChange20?: number; returnHistoryFrom?: string;
  percentileWeeklyMarks?: (number | null)[]; rank60dWeeklyMarks?: (number | null)[];
  trendTriggerDate?: string;
};
export type LeadersRow = {
  key: string; kind: LeadersKind; name: string; symbol?: string;
  instrument?: string; held: boolean; watchlist: boolean; universe: boolean;
  metrics: LeadersMetrics; theme?: ThemeRow; groupBasis?: "theme" | "fund"; unavailable?: string;
  flags: { flag: LeadersFlagName; direction: LeadersDirection; isNew: boolean; since: string }[];
};
export type LeadersWhyRead = {
  status: "pending" | "done" | "not-read"; notePaths?: string[]; reason?: string;
  verdict?: { reason: "found" | "none"; business?: "holds" | "fails" | "unclear" };
  nextReadAt?: string; lastReadAt?: string; lastFlagSession?: string; watchStatus?: "watching" | "dropped";
  check?: { status: "due" | "checking" | "done"; dueAt?: string; checkNote?: string; reviewNote?: string; verdict?: "agree" | "disagree"; ideaIds?: string[];
    /** The newest run of this pair that failed before its model started; cleared when the pair completes. */
    lastFailure?: { at: string; job: string; reason: string } };
};
export type LeadersFlag = Omit<LeadersRow, "flags"> & {
  id: string; sessionDate: string; flag: LeadersFlagName; direction: LeadersDirection;
  isNew: boolean; since: string; whyRead: LeadersWhyRead;
};
export type LeadersSession = {
  version: 1; asOf: string; observedAt: string;
  membershipBasis: string; rows: LeadersRow[];
};
export type LeadersView = {
  asOf: string | null; sessions: string[]; flags: LeadersFlag[];
  groups: LeadersRow[]; indexes: LeadersRow[]; crossAssets: LeadersRow[];
  disclaimer: string;
};

export const LEADERS_DISCLAIMER = "Where to look, never a call; a laggard flag is never a sell reason.";

/** Read stored observations only; never collect bars or rewrite observations. */
export function readLeadersView(dataDir: string, now: string | Date = new Date()): LeadersView {
  return readStoredLeadersView(dataDir, now);
}

const validDate = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
const rounded = (n: number | undefined): number | undefined => n === undefined || !Number.isFinite(n) ? undefined : Math.round(n * 10000) / 10000;
const median = (xs: number[]) => {
  const sorted = xs.filter(Number.isFinite).sort((a, b) => a - b), m = Math.floor(sorted.length / 2);
  return sorted.length ? sorted.length % 2 ? sorted[m]! : (sorted[m - 1]! + sorted[m]!) / 2 : undefined;
};
const difference = (a: number | undefined, b: number | undefined) => a === undefined || b === undefined ? undefined : a - b;
const pct = (values: number[], value: number) => values.length === 1 ? 50 : values.length ? 100 * (values.filter(v => v < value).length + (values.filter(v => v === value).length - 1) / 2) / (values.length - 1) : undefined;
const directory = (dataDir: string) => join(dataDir, "leaders");

function privateDirectory(path: string) {
  try { mkdirSync(path, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  const s = lstatSync(path);
  if (!s.isDirectory() || s.uid !== process.getuid?.() || (s.mode & 0o077) !== 0) throw new Error("Leaders require an owner-only directory without symlinks.");
}
function readPrivateJson(file: string): unknown {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.uid !== process.getuid?.() || (s.mode & 0o077) !== 0 || s.size > 32 * 1024 * 1024) throw new Error("Invalid private leaders file.");
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally { closeSync(fd); }
}

export function readLeadersSessions(dataDir: string, through: string, limit = 8): LeadersSession[] {
  let names: string[];
  try {
    // A job's desk server reads a draft data folder whose entries are links to the live
    // one (ops/job-run.ts), so the reader follows the link and checks the folder behind it.
    // The writer keeps its no-link rule in privateDirectory.
    const s = statSync(directory(dataDir));
    if (!s.isDirectory() || s.uid !== process.getuid?.() || (s.mode & 0o077) !== 0) throw new Error("Invalid leaders directory.");
    names = readdirSync(directory(dataDir));
  } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
  const present = new Set(names);
  return names.filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f) && f.slice(0, 10) <= through).sort().slice(-limit).map(f => {
    const s = readPrivateJson(join(directory(dataDir), f)) as LeadersSession;
    if (s.version !== 1 || !validDate(s.asOf) || `${s.asOf}.json` !== f || !Array.isArray(s.rows)) throw new Error("Invalid saved leaders session.");
    const late = (r: LeadersRow) => r.kind === "cross-asset" && r.unavailable !== undefined && (LATE_KEYS as readonly string[]).includes(r.key);
    return s.rows.some(late) ? { ...s, rows: s.rows.map(r => late(r) ? lateRow(dataDir, s.asOf, r.key, present) ?? r : r) } : s;
  });
}

/** Bitcoin's UTC day and oil's settled futures bar end after the nightly watch, so
 * scripts/leaders-late.ts stores those two rows beside the session the next morning,
 * one file per row, and never rewrites the session itself. */
export const LATE_KEYS = ["bitcoin", "oil"] as const;
const lateName = (asOf: string, key: string) => `${asOf}.late-${key}.json`;
// A late file that fails any check is skipped and the stored row stands: readers
// such as whats_new turn any reader error into a blank for the whole leaders part.
function lateRow(dataDir: string, asOf: string, key: string, names: Set<string>): LeadersRow | undefined {
  if (!names.has(lateName(asOf, key))) return;
  try {
    const late = readPrivateJson(join(directory(dataDir), lateName(asOf, key))) as { version?: unknown; asOf?: unknown; row?: LeadersRow }, row = late.row;
    if (late.version !== 1 || late.asOf !== asOf || !row || typeof row !== "object" || row.kind !== "cross-asset" || row.key !== key || row.unavailable !== undefined
      || !row.metrics || typeof row.metrics !== "object" || !Array.isArray(row.flags)) return;
    return row;
  } catch { return; }
}

/** First write wins per row, as for sessions; only an available row is stored. */
export function saveLeadersLateRow(dataDir: string, asOf: string, observedAt: string, row: LeadersRow) {
  if (!validDate(asOf) || row.kind !== "cross-asset" || !(LATE_KEYS as readonly string[]).includes(row.key) || row.unavailable !== undefined) throw new Error("A late leaders row needs an available bitcoin or oil row.");
  privateDirectory(directory(dataDir));
  return firstWrite(dataDir, join(directory(dataDir), lateName(asOf, row.key)), JSON.stringify({ version: 1, asOf, observedAt, row }) + "\n");
}

/** The late run's whole bitcoin series. It lives in the leaders folder because a job's
 * draft data folder links only the top-level entries that existed when it was made. */
const bitcoinFile = (dataDir: string) => join(directory(dataDir), "bitcoin-daily.json");
export function saveLeadersBitcoinDaily(dataDir: string, value: { source: string; fetchedAt: string; rows: { date: string; close: number }[] }) {
  privateDirectory(directory(dataDir));
  const temp = join(directory(dataDir), `.${randomUUID()}.tmp`);
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, JSON.stringify(value) + "\n"); fsyncSync(fd); } finally { closeSync(fd); }
  try { renameSync(temp, bitcoinFile(dataDir)); } catch (e) { unlinkSync(temp); throw e; }
  const dirfd = openSync(directory(dataDir), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(dirfd); } finally { closeSync(dirfd); }
}

/** The band rule's file (written once a week) or the late run's, whichever ends later.
 * A missing file is no error; an unreadable one is, as the band file always was. */
export function leadersBitcoinBars(dataDir: string): Bar[] {
  const read = (load: () => unknown, message: string): Bar[] => {
    try { const raw = load() as { rows?: Bar[] } | Bar[]; return (Array.isArray(raw) ? raw : raw.rows!).map((b: Bar) => ({ date: b.date, close: b.close })); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(message); return []; }
  };
  const band = read(() => JSON.parse(readFileSync(join(dataDir, "btc-band-rule", "daily.json"), "utf8")), "Stored bitcoin daily history is invalid.");
  const late = read(() => readPrivateJson(bitcoinFile(dataDir)), "The leaders bitcoin daily history is invalid.");
  return (late.at(-1)?.date ?? "") > (band.at(-1)?.date ?? "") ? late : band;
}

/** A new occurrence needs five stored sessions free of the same flag. Repeated
 * flags retain their occurrence date, including gaps shorter than five sessions. */
export function markLeadersFlags(session: LeadersSession, prior: LeadersSession[]): LeadersSession {
  const previous = prior.filter(s => s.asOf < session.asOf).sort((a, b) => a.asOf.localeCompare(b.asOf)).slice(-5);
  return { ...session, rows: session.rows.map(row => ({ ...row, flags: row.flags.map(flag => {
    const seen = previous.flatMap(s => s.rows.filter(r => r.kind === row.kind && r.key === row.key).flatMap(r => r.flags.filter(f => f.flag === flag.flag)));
    return { ...flag, isNew: seen.length === 0, since: seen.map(f => f.since).sort()[0] ?? session.asOf };
  }) })) };
}

/** Atomic first write wins, even when two scheduled reruns overlap. */
export function saveLeadersSession(dataDir: string, session: LeadersSession) {
  if (!validDate(session.asOf) || session.asOf > settledUSSessionDate(session.observedAt)) throw new Error("Leaders need a settled session.");
  privateDirectory(directory(dataDir));
  const file = join(directory(dataDir), `${session.asOf}.json`);
  const status = firstWrite(dataDir, file, JSON.stringify(session) + "\n");
  const retained = readPrivateJson(file) as LeadersSession;
  if (retained.asOf !== session.asOf || retained.version !== 1 || !Array.isArray(retained.rows)) throw new Error("Invalid retained leaders session.");
  return { status, session: retained };
}
function firstWrite(dataDir: string, file: string, text: string) {
  const temp = join(directory(dataDir), `.${randomUUID()}.tmp`);
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  let status: "saved" | "already-observed" = "saved";
  try { try { linkSync(temp, file); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; status = "already-observed"; } }
  finally { unlinkSync(temp); }
  const dirfd = openSync(directory(dataDir), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(dirfd); } finally { closeSync(dirfd); }
  return status;
}

function readStoredLeadersView(dataDir: string, now: string | Date): LeadersView {
  const sessions = readLeadersSessions(dataDir, settledUSSessionDate(new Date(now).toISOString()));
  const last = sessions.at(-1), recent = sessions.slice(-5);
  type State = { version: 1; items: Record<string, LeadersWhyRead> };
  let state: State = { version: 1, items: {} };
  try {
    state = readPrivateJson(join(directory(dataDir), "why-read-state.json")) as State;
    if (state.version !== 1 || !state.items || typeof state.items !== "object") throw new Error("Invalid why-read state.");
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  const found = new Map<string, LeadersFlag>();
  for (const session of recent) for (const row of session.rows) for (const flag of row.flags) {
    const id = `${flag.since}:${row.kind}:${row.key}:${flag.flag}`;
    const age = sessions.filter(s => s.asOf > flag.since).length;
    const whyRead = state.items[id] ?? { status: age >= 3 ? "not-read" : "pending" };
    const { flags, ...base } = row;
    found.set(id, { ...base, ...flag, id, sessionDate: session.asOf, isNew: flag.isNew || found.get(id)?.isNew === true, whyRead });
  }
  const all = [...found.values()];
  // Strength is the plain cross-sectional percentile, never a blended score.
  const strongest = (direction: LeadersDirection) => all.filter(f => f.kind === "stock" && !f.held && !f.watchlist && f.isNew && f.direction === direction)
    .sort((a, b) => (direction === "buy" ? 1 : -1) * ((b.metrics.percentile60d ?? -1) - (a.metrics.percentile60d ?? -1)) || a.id.localeCompare(b.id)).slice(0, 10);
  const flags = [...all.filter(f => f.kind !== "stock" || f.held || f.watchlist), ...strongest("buy"), ...strongest("sell")];
  return { asOf: last?.asOf ?? null, sessions: recent.map(s => s.asOf), flags,
    groups: last?.rows.filter(r => r.kind === "group").sort((a, b) => (a.metrics.rank60d ?? Infinity) - (b.metrics.rank60d ?? Infinity)) ?? [],
    indexes: last?.rows.filter(r => r.kind === "index") ?? [], crossAssets: last?.rows.filter(r => r.kind === "cross-asset") ?? [], disclaimer: LEADERS_DISCLAIMER };
}

export type LeadersGroupInput = { key: string; name: string; members: string[]; basis?: "theme" | "fund"; etf?: string; scopeNote?: string; membershipSources?: ThemeRow["membershipSources"] };
export type LeadersStockInput = { symbol: string; name?: string; held: boolean; watchlist: boolean; universe: boolean; identityUnresolved?: boolean; fallbackGroup?: string };
export type LeadersAssetInput = { key: string; symbol: string; name: string; instrument: string; bars: Bar[]; calendar?: "daily" };
export type LeadersInput = { histories: Map<string, Bar[]>; groups: LeadersGroupInput[]; stocks: LeadersStockInput[]; assets: LeadersAssetInput[]; now: string };

export const DEFAULT_LEADERS_THRESHOLDS = {
  topRank: 3, jumpPlaces: 5, leaderPercentile: 90, riserPoints5: 25, riserPercentile: 67,
  steadyStockPoints: 20, steadyGroupPlaces: 5, rsPriceGapPct: 5,
  accumulationRatio: 1.5, distributionRatio: .67, laggardPercentile: 10, laggardGroupGap: 15,
  trendPriorSessions: 20, heldBreadthDrop: 20, extremeLowPercentile: 5, extremeHighPercentile: 95,
  riserSessions: 5, steadyMarks: 5, rsLookback: 252, accumulationWindow: 50,
  rsHighLookback: 126, rsHighPriceGapPct: 0,
} as const;
export type LeadersThresholds = { -readonly [K in keyof typeof DEFAULT_LEADERS_THRESHOLDS]: number };
export function leadersThresholds(raw: unknown): LeadersThresholds {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid replay thresholds.");
  const out: LeadersThresholds = { ...DEFAULT_LEADERS_THRESHOLDS };
  for (const [key, value] of Object.entries(raw)) {
    if (!Object.hasOwn(out, key) || typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new Error("Invalid replay threshold.");
    out[key as keyof LeadersThresholds] = value;
  }
  if ([out.trendPriorSessions, out.riserSessions, out.steadyMarks, out.rsLookback, out.rsHighLookback, out.accumulationWindow].some(n => !Number.isInteger(n) || n < 1)
    || out.steadyMarks < 2 || out.extremeLowPercentile >= out.extremeHighPercentile) throw new Error("Invalid replay threshold range.");
  return out;
}

type Series = ReturnType<typeof makeSeries>;
function makeSeries(rows: Bar[], dates: string[], verified: boolean, dailyCalendar = false) {
  const by = new Map<string, Bar>(), duplicates = new Set<string>();
  for (const b of rows) { if (by.has(b.date)) duplicates.add(b.date); by.set(b.date, b); }
  const xs = dates.map(d => { const b = by.get(d); return !duplicates.has(d) && b && (verified ? verifiedThemeBar(b) : b.complete !== false && Number.isFinite(b.close) && b.close > 0) ? b : undefined; });
  const sums = [0], gaps = [0], basisChanges = [0], up = [0], down = [0], volumeGaps = [0];
  for (let i = 0; i < xs.length; i++) {
    const b = xs[i], before = xs[i - 1];
    sums.push(sums[i]! + (b?.close ?? 0)); gaps.push(gaps[i]! + Number(!b));
    basisChanges.push(basisChanges[i]! + Number(!!(b && before && b.provenance?.adjustment !== before.provenance?.adjustment)));
    const volume = b?.volume, volumeValid = b && before && typeof volume === "number" && Number.isFinite(volume) && volume >= 0 && b.volumeComplete !== false;
    up.push(up[i]! + (volumeValid && b.close > before.close ? volume! : 0));
    down.push(down[i]! + (volumeValid && b.close < before.close ? volume! : 0));
    volumeGaps.push(volumeGaps[i]! + Number(!volumeValid));
  }
  const window = (i: number, n: number) => i >= n - 1 && gaps[i + 1] === gaps[i - n + 1] && basisChanges[i + 1] === basisChanges[i - n + 2];
  const average = (i: number, n: number) => window(i, n) ? (sums[i + 1]! - sums[i - n + 1]!) / n : undefined;
  const returns = (i: number, n: number) => window(i, n + 1) ? (xs[i]!.close / xs[i - n]!.close - 1) * 100 : undefined;
  const volumeRatio = (i: number, n: number) => {
    if (!window(i, n + 1) || volumeGaps[i + 1] !== volumeGaps[i - n + 1]) return undefined;
    const u = up[i + 1]! - up[i - n + 1]!, d = down[i + 1]! - down[i - n + 1]!;
    // Zero down-volume has no finite ratio; do not turn a missing denominator into accumulation.
    return d > 0 ? u / d : undefined;
  };
  const weekly: { date: string; close: number; sma?: number; crossed?: "buy" | "sell" }[] = [];
  for (let i = 0; i < xs.length; i++) {
    const d = dates[i]!, end = new Date(`${d}T12:00:00Z`);
    end.setUTCDate(end.getUTCDate() + ((5 - end.getUTCDay() + 7) % 7));
    let weekEnd = end.toISOString().slice(0, 10);
    if (!dailyCalendar) while (weekEnd >= "2026-01-01" && usRegularCloseMinute(weekEnd) === undefined) weekEnd = new Date(Date.parse(weekEnd) - 864e5).toISOString().slice(0, 10);
    // Daily bitcoin weeks close Sunday UTC. Missing Friday/holiday closes stay missing.
    if (dailyCalendar) {
      const sunday = new Date(`${d}T12:00:00Z`); sunday.setUTCDate(sunday.getUTCDate() + ((7 - sunday.getUTCDay()) % 7)); weekEnd = sunday.toISOString().slice(0, 10);
    }
    if (d !== weekEnd) continue;
    weekly.push({ date: d, close: xs[i]?.close ?? NaN });
    const w = weekly.at(-1)!, window = weekly.slice(-20);
    if (window.length === 20 && window.every(x => Number.isFinite(x.close))) w.sma = window.reduce((sum, x) => sum + x.close, 0) / 20;
    const prev = weekly.at(-2);
    if (w.sma !== undefined && prev?.sma !== undefined && Number.isFinite(prev.close)) {
      if (w.close > w.sma && prev.close <= prev.sma) w.crossed = "buy";
      if (w.close < w.sma && prev.close >= prev.sma) w.crossed = "sell";
    }
  }
  return { xs, dates, window, average, returns, volumeRatio, weekly };
}

function priceMetrics(s: Series, i: number): LeadersMetrics {
  const close = s.xs[i]?.close;
  if (close === undefined) return {};
  const sma50 = s.average(i, 50), sma200 = s.average(i, 200);
  return { close, return20d: s.returns(i, 20), return60d: s.returns(i, 60), sma50, sma200,
    above50d: sma50 === undefined ? undefined : close > sma50, above200d: sma200 === undefined ? undefined : close > sma200,
    volumeRatio20: s.volumeRatio(i, 20), volumeRatio50: s.volumeRatio(i, 50), volumeRatio60: s.volumeRatio(i, 60) };
}
function trendFlags(s: Series, i: number, weekly: boolean, t: LeadersThresholds): LeadersFlagName[] {
  const close = s.xs[i]?.close, ma = s.average(i, 200);
  if (close === undefined) return [];
  const flags: LeadersFlagName[] = [];
  if (ma !== undefined && i >= 199 + t.trendPriorSessions) {
    const previous = Array.from({ length: t.trendPriorSessions }, (_, n) => { const j = i - n - 1; return difference(s.xs[j]?.close, s.average(j, 200)); });
    if (close > ma && previous.every(v => v !== undefined && v < 0)) flags.push("trend-regain");
    if (close < ma && previous.every(v => v !== undefined && v > 0)) flags.push("trend-break");
  }
  const w = s.weekly.findLast(w => w.date <= s.dates[i]!);
  if (weekly && w && w.date === s.dates[i] && w.crossed) flags.push(w.crossed === "buy" ? "trend-regain" : "trend-break");
  return [...new Set(flags)];
}
function rsFlags(price: Series, rsLines: (number | undefined)[][], i: number, t: LeadersThresholds, tunedHigh: boolean): { flags: LeadersFlagName[]; drawdown?: number; highWindow?: number; lowWindow?: number } {
  // Require 252 complete price sessions. Only the high's strength-line
  // window and gap change for stocks/themes; fund highs and all lows stay fixed.
  if (!price.window(i, 252)) return { flags: [] };
  const closes = price.xs.slice(i - 251, i + 1).map(b => b!.close), close = closes.at(-1)!;
  const drawdown = (close / Math.max(...closes) - 1) * 100, fromLow = (close / Math.min(...closes) - 1) * 100;
  const flags: LeadersFlagName[] = []; let highWindow: number | undefined, lowWindow: number | undefined;
  const highLookback = tunedHigh ? t.rsHighLookback : t.rsLookback, highGap = tunedHigh ? t.rsHighPriceGapPct : t.rsPriceGapPct;
  for (const line of rsLines) {
    const value = line[i]; if (value === undefined || !Number.isFinite(value)) continue;
    const window = (lookback: number) => [...new Set([lookback, 126])].filter(n => n <= lookback).find(n => i >= n - 1 && line.slice(i - n + 1, i + 1).every(v => v !== undefined && Number.isFinite(v)));
    const high = window(highLookback), low = window(t.rsLookback);
    if (high && value >= Math.max(...line.slice(i - high + 1, i + 1) as number[]) && (highGap === 0 || drawdown <= -highGap)) { flags.push("rs-high"); highWindow = high; }
    if (low && value <= Math.min(...line.slice(i - low + 1, i + 1) as number[]) && fromLow >= t.rsPriceGapPct) { flags.push("rs-low"); lowWindow = low; }
  }
  return { flags: [...new Set(flags)], drawdown, highWindow, lowWindow };
}
const sellFlags = new Set<LeadersFlagName>(["laggard", "steady-faller", "rs-low", "distribution", "trend-break", "held-bottom", "held-breadth"]);
const flagsFor = (names: LeadersFlagName[], asOf: string) => [...new Set(names)].map(flag => ({ flag, direction: sellFlags.has(flag) ? "sell" as const : "buy" as const, isNew: true, since: asOf }));
function rising(values: (number | undefined)[], min: number, better: 1 | -1) {
  return values.every(v => v !== undefined) && values.slice(1).every((v, i) => better * (values[i]! - v!) > 0) && better * (values[0]! - values.at(-1)!) >= min;
}

/** One prepared history, shared by live capture and replay. Every historical
 * window ends at that session; today's memberships are explicitly restated. */
export function leadersEngine(input: LeadersInput, thresholds: LeadersThresholds = DEFAULT_LEADERS_THRESHOLDS) {
  const t = thresholds;
  const through = settledUSSessionDate(input.now);
  const benchmarkDates = [...new Set(["QQQ", "SPY"].flatMap(s => (input.histories.get(s) ?? []).filter(verifiedThemeBar).map(b => b.date)))].sort();
  const sessions = expectedHistorySessions(benchmarkDates, through, benchmarkDates[0] ?? through);
  const series = new Map([...input.histories].map(([symbol, rows]) => [symbol, makeSeries(rows, sessions, true)]));
  const qqq = series.get("QQQ"), spy = series.get("SPY");
  const groups = input.groups.map(g => ({ ...g, members: [...new Set(g.members)] }));
  const groupSeries = new Map<string, Series>();
  const groupReturns = new Map<string, { r20: (number | undefined)[]; r60: (number | undefined)[] }>();
  for (const g of groups) {
    let level = 100;
    const rows = sessions.map((date, i): Bar => {
      const returns = g.members.flatMap(symbol => { const r = series.get(symbol)?.returns(i, 1); return r === undefined ? [] : [r]; });
      const daily = median(returns);
      if (daily !== undefined) level *= 1 + daily / 100;
      return { date, close: level, complete: i === 0 || daily !== undefined };
    });
    groupSeries.set(g.key, makeSeries(rows, sessions, false));
    groupReturns.set(g.key, { r20: sessions.map((_, i) => median(g.members.flatMap(symbol => { const r = series.get(symbol)?.returns(i, 20); return r === undefined ? [] : [r]; }))),
      r60: sessions.map((_, i) => median(g.members.flatMap(symbol => { const r = series.get(symbol)?.returns(i, 60); return r === undefined ? [] : [r]; }))) });
  }
  const ranks = (window: "r20" | "r60") => sessions.map((_, i) => new Map(groups.flatMap(g => {
    const value = groupReturns.get(g.key)![window][i]; return value === undefined ? [] : [{ key: g.key, value }];
  }).sort((a, b) => b.value - a.value || a.key.localeCompare(b.key)).map((r, i) => [r.key, i + 1])));
  const ranks20 = ranks("r20"), ranks60 = ranks("r60");
  const stockPercentiles = sessions.map((_, i) => {
    const values = input.stocks.flatMap(s => { const r = difference(series.get(s.symbol)?.returns(i, 60), qqq?.returns(i, 60)); return r === undefined || s.identityUnresolved ? [] : [{ symbol: s.symbol, value: r }]; });
    values.sort((a, b) => a.value - b.value || a.symbol.localeCompare(b.symbol));
    const out = new Map<string, number>();
    for (let j = 0; j < values.length;) {
      let end = j + 1; while (end < values.length && values[end]!.value === values[j]!.value) end++;
      const value = values.length === 1 ? 50 : ((j + end - 1) / 2) / (values.length - 1) * 100;
      for (let k = j; k < end; k++) out.set(values[k]!.symbol, value);
      j = end;
    }
    return out;
  });
  const ratio = (a: Series, b: Series) => sessions.map((_, i) => a.xs[i] && b.xs[i] ? a.xs[i]!.close / b.xs[i]!.close : undefined);
  const stockGroups = new Map(input.stocks.map(stock => [stock.symbol, groups.filter(g => g.members.includes(stock.symbol))]));
  const ownSeries = new Map<string, Series>();
  for (const stock of input.stocks) {
    const own = stockGroups.get(stock.symbol)!;
    const signature = own.length ? own.map(g => g.key).sort().join("|") : stock.fallbackGroup;
    if (!signature || ownSeries.has(signature)) continue;
    const members = own.length ? [...new Set(own.flatMap(g => g.members))] : input.stocks.filter(s => s.fallbackGroup === signature).map(s => s.symbol);
    let level = 100;
    ownSeries.set(signature, makeSeries(sessions.map((date, i) => {
      const daily = median(members.flatMap(symbol => { const r = series.get(symbol)?.returns(i, 1); return r === undefined ? [] : [r]; }));
      if (daily !== undefined) level *= 1 + daily / 100;
      return { date, close: level, complete: i === 0 || daily !== undefined };
    }), sessions, false));
  }
  const stockRs = new Map(input.stocks.map(stock => {
    const s = series.get(stock.symbol), own = stockGroups.get(stock.symbol)!;
    const group = ownSeries.get(own.length ? own.map(g => g.key).sort().join("|") : stock.fallbackGroup ?? "");
    return [stock.symbol, { qqq: s && qqq ? ratio(s, qqq) : [], group: s && group ? ratio(s, group) : [], own }];
  }));
  const groupRs = new Map(groups.map(g => [g.key, qqq ? ratio(groupSeries.get(g.key)!, qqq) : []]));
  const assets = input.assets.map(asset => {
    const dates = asset.calendar === "daily" ? (() => { const out: string[] = []; for (let d = asset.bars[0]?.date ?? through; d <= through; d = new Date(Date.parse(d) + 864e5).toISOString().slice(0, 10)) out.push(d); return out; })() : sessions;
    return { ...asset, series: makeSeries(asset.bars, dates, asset.calendar !== "daily" && asset.key !== "oil", asset.calendar === "daily") };
  });
  const at = (asOf: string, details = true, only?: ReadonlySet<string>): LeadersSession | null => {
    const i = sessions.indexOf(asOf);
    if (i < 0 || !qqq?.xs[i] || !spy?.xs[i]) return null;
    const benchmark = (m: LeadersMetrics): LeadersMetrics => ({ ...m, excessQqq20d: difference(m.return20d, qqq.returns(i, 20)), excessQqq60d: difference(m.return60d, qqq.returns(i, 60)),
      excessSpy20d: difference(m.return20d, spy.returns(i, 20)), excessSpy60d: difference(m.return60d, spy.returns(i, 60)) });
    const rows: LeadersRow[] = [];
    for (const stock of input.stocks) {
      if (only && !only.has(`stock:${stock.symbol}`)) continue;
      const s = series.get(stock.symbol), r = stockRs.get(stock.symbol)!;
      const base = { key: stock.symbol, kind: "stock" as const, name: stock.name ?? stock.symbol, symbol: stock.symbol, held: stock.held, watchlist: stock.watchlist, universe: stock.universe };
      if (!s?.xs[i] || stock.identityUnresolved) { rows.push({ ...base, metrics: {}, flags: [], unavailable: "No verified settled close or unresolved listing identity." }); continue; }
      const members = r.own.length ? [...new Set(r.own.flatMap(g => g.members))] : stock.fallbackGroup ? input.stocks.filter(s => s.fallbackGroup === stock.fallbackGroup).map(s => s.symbol) : [];
      const ownReturn = (n: number) => median(members.flatMap(symbol => { const value = series.get(symbol)?.returns(i, n); return value === undefined ? [] : [value]; }));
      const m = benchmark(priceMetrics(s, i));
      m.groupNames = r.own.length ? r.own.map(g => g.name) : [stock.fallbackGroup ?? "no group"];
      m.groupExcess20d = difference(m.return20d, ownReturn(20)); m.groupExcess60d = difference(m.return60d, ownReturn(60));
      m.percentile60d = stockPercentiles[i]?.get(stock.symbol);
      m.percentileChange5 = difference(m.percentile60d, stockPercentiles[i - 5]?.get(stock.symbol)); m.percentileChange20 = difference(m.percentile60d, stockPercentiles[i - 20]?.get(stock.symbol));
      m.rsQqq = r.qqq[i]; m.rsGroup = r.group[i];
      const rs = rsFlags(s, [r.qqq, r.group], i, t, true); m.priceDrawdown252Pct = rs.drawdown; m.rsHighWindow = rs.highWindow; m.rsLowWindow = rs.lowWindow;
      const flags = [...rs.flags, ...trendFlags(s, i, false, t)];
      if (m.percentile60d !== undefined && m.percentile60d >= t.leaderPercentile && (m.groupExcess60d ?? -Infinity) > 0) flags.push("leader");
      const riserChange = difference(m.percentile60d, stockPercentiles[i - t.riserSessions]?.get(stock.symbol));
      if ((riserChange ?? -Infinity) >= t.riserPoints5 && (m.percentile60d ?? -Infinity) >= t.riserPercentile) flags.push("riser");
      if (m.percentile60d !== undefined && m.percentile60d <= t.laggardPercentile || (m.groupExcess60d ?? Infinity) <= -t.laggardGroupGap) flags.push("laggard");
      const marks = Array.from({ length: t.steadyMarks }, (_, n) => stockPercentiles[i - n * 5]?.get(stock.symbol));
      m.percentileWeeklyMarks = marks.map(v => v ?? null);
      if (rising(marks, t.steadyStockPoints, 1)) flags.push("steady-riser"); if (rising(marks, t.steadyStockPoints, -1)) flags.push("steady-faller");
      const flow = s.volumeRatio(i, t.accumulationWindow);
      if ((flow ?? 0) >= t.accumulationRatio) flags.push("accumulation"); if (flow !== undefined && flow <= t.distributionRatio) flags.push("distribution");
      rows.push({ ...base, metrics: m, flags: flagsFor(flags, asOf) });
    }
    for (const g of groups) {
      if (only && !only.has(`group:${g.key}`)) continue;
      const s = groupSeries.get(g.key)!, returns = groupReturns.get(g.key)!, rs = groupRs.get(g.key)!;
      const memberRows = g.members.flatMap(symbol => { const s = series.get(symbol); return s?.xs[i] && s.returns(i, 60) !== undefined ? [{ symbol, s, m: priceMetrics(s, i) }] : []; });
      const breadth = (n: number) => {
        const eligible = memberRows.filter(r => r.s.average(i, n) !== undefined);
        return eligible.length ? eligible.filter(r => r.s.xs[i]!.close > r.s.average(i, n)!).length / eligible.length * 100 : undefined;
      };
      const breadthChange = () => {
        const eligible = g.members.flatMap(symbol => { const s = series.get(symbol); return s?.average(i, 50) !== undefined && s.average(i - 20, 50) !== undefined ? [s] : []; });
        return eligible.length ? 100 * (eligible.filter(s => s.xs[i]!.close > s.average(i, 50)!).length - eligible.filter(s => s.xs[i - 20]!.close > s.average(i - 20, 50)!).length) / eligible.length : undefined;
      };
      const m = benchmark({ ...priceMetrics(s, i), return20d: returns.r20[i], return60d: returns.r60[i], members: memberRows.length, pctAbove50d: breadth(50), pctAbove200d: breadth(200), breadth50dChange20: breadthChange(),
        rank60d: ranks60[i]?.get(g.key), rank60dChange5: difference(ranks60[i - 5]?.get(g.key), ranks60[i]?.get(g.key)), rank60dChange20: difference(ranks60[i - 20]?.get(g.key), ranks60[i]?.get(g.key)),
        rank20d: ranks20[i]?.get(g.key), rankChange1w: difference(ranks20[i - 5]?.get(g.key), ranks20[i]?.get(g.key)), rankedGroups: ranks60[i]!.size,
        rsQqq: rs[i], volumeRatio20: median(memberRows.flatMap(r => r.m.volumeRatio20 === undefined ? [] : [r.m.volumeRatio20])),
        volumeRatio50: median(memberRows.flatMap(r => r.m.volumeRatio50 === undefined ? [] : [r.m.volumeRatio50])), volumeRatio60: median(memberRows.flatMap(r => r.m.volumeRatio60 === undefined ? [] : [r.m.volumeRatio60])) });
      const rsResult = rsFlags(s, [rs], i, t, g.basis !== "fund"); m.priceDrawdown252Pct = rsResult.drawdown; m.rsHighWindow = rsResult.highWindow; m.rsLowWindow = rsResult.lowWindow;
      const flags = [...rsResult.flags, ...trendFlags(s, i, false, t)], held = input.stocks.some(stock => stock.held && g.members.includes(stock.symbol));
      if ((m.rank60d ?? Infinity) <= t.topRank && (m.excessQqq60d ?? -Infinity) > 0 && (m.excessSpy60d ?? -Infinity) > 0) flags.push("top3");
      if ((m.rankChange1w ?? -Infinity) >= t.jumpPlaces && (m.rank20d ?? Infinity) <= Math.ceil(ranks20[i]!.size / 2)) flags.push("jump");
      const marks = Array.from({ length: t.steadyMarks }, (_, n) => ranks60[i - n * 5]?.get(g.key));
      m.rank60dWeeklyMarks = marks.map(v => v ?? null);
      if (rising(marks, t.steadyGroupPlaces, -1)) flags.push("steady-riser"); if (rising(marks, t.steadyGroupPlaces, 1)) flags.push("steady-faller");
      const flow = median(memberRows.flatMap(r => { const value = r.s.volumeRatio(i, t.accumulationWindow); return value === undefined ? [] : [value]; }));
      if ((flow ?? 0) >= t.accumulationRatio) flags.push("accumulation"); if (flow !== undefined && flow <= t.distributionRatio) flags.push("distribution");
      if (held && (m.rank60d ?? 0) > ranks60[i]!.size - Math.floor(ranks60[i]!.size / 3)) flags.push("held-bottom");
      if (held && (m.breadth50dChange20 ?? Infinity) <= -t.heldBreadthDrop) flags.push("held-breadth");
      let theme: ThemeRow | undefined;
      if (details) {
        const dates = sessions.slice(0, i + 1), changes = (n: number) => { const change = themeChanges(g.members, input.histories, dates, n); const bench = qqq.returns(i, n); return { ...change, benchmarkReturnPct: bench, medianExcessBenchmarkPp: difference(change.medianReturnPct, bench) }; };
        const sorted = [...memberRows].sort((a, b) => (b.m.return20d ?? -Infinity) - (a.m.return20d ?? -Infinity));
        const etf = g.etf ? series.get(g.etf) : undefined;
        theme = { theme: g.name, median20d: m.return20d, median60d: m.return60d, pctAbove50d: m.pctAbove50d, pctAbove200d: m.pctAbove200d, members: memberRows.length,
          constituents: memberRows.map(r => r.symbol), breadth50dMembers: memberRows.filter(r => r.m.sma50 !== undefined).length, breadth200dMembers: memberRows.filter(r => r.m.sma200 !== undefined).length,
          leaders: sorted.slice(0, 3).map(r => r.symbol), laggards: sorted.slice(-3).reverse().map(r => r.symbol), changes1w: changes(5), changes4w: changes(20), etf: g.etf, etf20d: etf?.returns(i, 20),
          etfTrend: etf?.average(i, 200) === undefined ? undefined : etf.xs[i]!.close > etf.average(i, 200)! ? "above 200-day" : "below 200-day", scopeNote: g.scopeNote, membershipSources: g.membershipSources,
          held: input.stocks.filter(stock => stock.held && g.members.includes(stock.symbol)).map(stock => stock.symbol) };
      }
      rows.push({ key: g.key, name: g.name, kind: "group", groupBasis: g.basis ?? "theme", held, watchlist: false, universe: false, metrics: m, theme, flags: flagsFor(flags, asOf) });
    }
    for (const [symbol, name] of [["SPY", "S&P 500"], ["QQQ", "Nasdaq 100"], ["IWM", "Russell 2000"], ["RSP", "S&P 500 equal weight"], ["QQQE", "Nasdaq 100 equal weight"]]) {
      if (only && !only.has(`index:${symbol}`)) continue;
      const s = series.get(symbol!); if (!s) continue;
      rows.push(assetRow({ key: symbol!, symbol: symbol!, name: name!, instrument: `${symbol} ETF`, series: s }, i, asOf, "index", t, qqq));
    }
    for (const asset of assets) {
      if (only && !only.has(`cross-asset:${asset.key}`)) continue;
      const j = asset.series.dates.indexOf(asOf);
      rows.push(assetRow(asset, j, asOf, "cross-asset", t, undefined, sessions[i - 1]));
    }
    return { version: 1, asOf, observedAt: input.now, membershipBasis: "Current theme, Favorites, stored stock universe and saved holdings restated historically; no historical membership claim. Own group pools distinct members of all themes; stored sector/industry is used only when no theme exists. Group index compounds median eligible daily member price returns. Windows use all expected dates on one verified adjustment basis; no price substitution. Returns exclude dividends, costs and FX.",
      rows: rows.map(r => ({ ...r, metrics: Object.fromEntries(Object.entries(r.metrics).filter(([, value]) => value !== undefined).map(([key, value]) => [key, typeof value === "number" ? rounded(value) : value])) as LeadersMetrics })) };
  };
  return { sessions, at };
}

function assetRow(asset: { key: string; symbol: string; name: string; instrument: string; series: Series }, i: number, asOf: string, kind: "index" | "cross-asset", t: LeadersThresholds, qqq?: Series, after?: string): LeadersRow {
  const s = asset.series, m = priceMetrics(s, i), flags = trendFlags(s, i, kind === "cross-asset", t);
  if (kind === "cross-asset" && after && s.xs[i]) {
    // Sunday bitcoin weekly closes are first observed by Monday's settled-US
    // capture; weekend daily crossings must not vanish between scheduled runs.
    for (let j = i; j >= 0 && s.dates[j]! > after; j--) {
      const triggered = trendFlags(s, j, true, t);
      if (triggered.length) { flags.push(...triggered); m.trendTriggerDate = s.dates[j]; }
    }
  }
  const w = s.weekly.findLast(w => w.date <= asOf);
  if (w && Number.isFinite(w.close)) { m.weeklyClose = w.close; m.sma20w = w.sma; m.above20w = w.sma === undefined ? undefined : w.close > w.sma; }
  if (qqq?.xs[i] && s.xs[i]) m.rsQqq = s.xs[i]!.close / qqq.xs[i]!.close;
  const from = new Date(`${asOf}T12:00:00Z`); from.setUTCFullYear(from.getUTCFullYear() - 5);
  const start = from.toISOString().slice(0, 10);
  const past = s.dates.flatMap((date, j) => date >= start && j <= i ? [j] : []);
  const returns20 = past.flatMap(j => { const r = s.returns(j, 20); return r === undefined ? [] : [r]; }), returns60 = past.flatMap(j => { const r = s.returns(j, 60); return r === undefined ? [] : [r]; });
  m.historyPercentileSessions = returns20.length; m.returnHistoryFrom = past.length ? s.dates[past[0]!] : undefined;
  if (m.return20d !== undefined) m.return20dPercentile5y = pct(returns20, m.return20d);
  if (m.return60d !== undefined) m.return60dPercentile5y = pct(returns60, m.return60d);
  // Require a three-year minimum. Keep the actual eligible span
  // alongside the percentile; a shorter saved history is never called five years.
  const firstReturnIndex = past.find(j => s.returns(j, 20) !== undefined);
  m.returnHistoryFrom = firstReturnIndex === undefined ? undefined : s.dates[firstReturnIndex];
  const threeYears = new Date(`${asOf}T12:00:00Z`); threeYears.setUTCFullYear(threeYears.getUTCFullYear() - 3);
  const fullHistory = m.returnHistoryFrom !== undefined && m.returnHistoryFrom <= threeYears.toISOString().slice(0, 10);
  const extreme = fullHistory && m.return20dPercentile5y !== undefined && (m.return20dPercentile5y < t.extremeLowPercentile || m.return20dPercentile5y > t.extremeHighPercentile);
  const row: LeadersRow = { key: asset.key, symbol: asset.symbol, name: asset.name, instrument: asset.instrument, kind, held: false, watchlist: false, universe: false, metrics: m,
    flags: flagsFor(flags, asOf), ...(s.xs[i] ? {} : { unavailable: "No settled close for this session; no flag inferred from stale prices." }) };
  // Direction follows the tail: a low percentile is a sell flag even when the return is still positive.
  if (extreme) row.flags.push({ flag: "extreme", direction: m.return20dPercentile5y! > t.extremeHighPercentile ? "buy" : "sell", isNew: true, since: asOf });
  return row;
}

/** Local inputs only: this must remain safe to call from an offline replay. */
export function loadLeadersInput(now = new Date().toISOString()): LeadersInput {
  const u = wholeFieldUniverse(), themes = loadThemes(), dataDir = config().dataDir;
  const groups = Object.entries(themes.universes).filter(([key]) => !key.startsWith("_") && !["INVERSE", "NDX", "SPX"].includes(key.toUpperCase())).map(([key, members]) => {
    const meta = themes.universeMeta?.[key]; return { key, name: meta?.label ?? key, members: members.map(s => s.toUpperCase()), basis: "theme" as const, etf: meta?.etfProxy, scopeNote: meta?.scopeNote, membershipSources: meta?.sources };
  });
  const assets: LeadersAssetInput[] = [];
  assets.push({ key: "bitcoin", symbol: "BTC-USD", name: "Bitcoin", instrument: "Coin Metrics daily UTC bitcoin/USD close", bars: leadersBitcoinBars(dataDir), calendar: "daily" });
  const oil = realHistory("CL=F");
  assets.push({ key: "oil", symbol: "CL=F", name: "Oil", instrument: "NYMEX front-month WTI futures (CL=F), Yahoo stored closes; roll effects included", bars: oil?.currency === "USD" ? oil.bars : [] });
  for (const [symbol, name, instrument] of [["GLD", "Gold", "SPDR Gold Shares ETF"], ["TLT", "Long Treasuries", "iShares 20+ Year Treasury Bond ETF"], ["IEF", "Intermediate Treasuries", "iShares 7–10 Year Treasury Bond ETF"], ["UUP", "US dollar", "Invesco DB US Dollar Index Bullish Fund"], ["HYG", "High-yield credit", "iShares iBoxx High Yield Corporate Bond ETF"], ["LQD", "Investment-grade credit", "iShares iBoxx Investment Grade Corporate Bond ETF"]]) assets.push({ key: symbol!, symbol: symbol!, name: name!, instrument: instrument!, bars: historyBars(symbol!) });
  const histories = new Map([...new Set([...u.symbols, "QQQ", "SPY", "IWM", "RSP", "QQQE", ...groups.flatMap(g => g.etf ? [g.etf] : [])])].map(symbol => [symbol, historyBars(symbol)]));
  let stored = new Set<string>(); try { stored = new Set(allSymbols()); } catch { /* An empty store remains explicit in row coverage. */ }
  const labels = new Map(readWatchlist()?.entries.map(e => [(e.symbol ?? e.sourceSymbol).toUpperCase(), e.label]));
  const stockInputs = u.members.filter(m => m.held || m.favorite || !["SPY", "QQQ", "IWM", "RSP", "QQQE", "GLD", "TLT", "IEF", "UUP", "HYG", "LQD"].includes(m.symbol)).map(m => {
    let fallbackGroup: string | undefined, name = labels.get(m.symbol);
    // Classification may be saved by an importer in the bar metadata. Never
    // fetch a profile merely to fill a missing group, or infer one from a name.
    try {
      const raw = JSON.parse(readFileSync(deskBarFile(m.symbol), "utf8"));
      const classification = raw.meta?.industry ?? raw.industry ?? raw.meta?.sector ?? raw.sector;
      if (typeof classification === "string" && classification.trim()) fallbackGroup = classification.trim();
      if (!name && typeof raw.meta?.name === "string") name = raw.meta.name;
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT" && !m.identityUnresolved) throw e; }
    return { symbol: m.symbol, name, held: m.held, watchlist: m.favorite, universe: stored.has(m.symbol), identityUnresolved: m.identityUnresolved, fallbackGroup };
  });
  return { now, histories, groups, assets, stocks: stockInputs };
}

export function leadersSummary(session: LeadersSession) {
  const byKind: Record<string, number> = {}, byFlag: Record<string, number> = {}, newByFlag: Record<string, number> = {};
  for (const row of session.rows) { byKind[row.kind] = (byKind[row.kind] ?? 0) + 1; for (const flag of row.flags) { byFlag[flag.flag] = (byFlag[flag.flag] ?? 0) + 1; if (flag.isNew) newByFlag[flag.flag] = (newByFlag[flag.flag] ?? 0) + 1; } }
  return { asOf: session.asOf, byKind, byFlag, newByFlag };
}

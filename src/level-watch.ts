import { osFlock } from "./flock";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, openSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGREEMENTS_ACTIVATE_JOURNAL, AGREEMENTS_ROLLBACK_JOURNAL, bookLevelKey, type BookFenceError, type BookPlanStep, type SourcedLevel } from "./agreement-types";
export { AGREEMENTS_ACTIVATE_JOURNAL, AGREEMENTS_ROLLBACK_JOURNAL };
import { loadLevelsForRead, loadPlanSteps } from "./store-readers";
import { levelStepCheckBlock, matchingWaitingSteps } from "./plan-step-trigger";
import { ownedText, safeRoot } from "./idea-journal";
import { sessionClock, settledUSSessionDate, usRegularCloseMinute } from "./data/volume";
import { politeFetch, type PolitePolicy } from "./data/polite-http";
import { budgetStatus, marketDataLevelPrices } from "./data/marketdata";
import { deskTimeZone, config, ownTerms } from "./config";
import { withCachedData } from "./data/access";
import { settledPreviousClose } from "./data/bars";
import { companyFor } from "./data/sec";
import { issuerName, marketName } from "./market-names";
import { isBookSellLine, readVerifiedIdeaJournal, resolveHoldingExit, resolveIdeaFamilies } from "./store";
import { freshHeldSymbols } from "./fill-evidence";

export const LEVEL_MAX_AGE_MS = 5 * 60_000;
// Yahoo carries CME futures about 10 minutes late, so a five-minute limit would mark them stale on every poll.
/** Observed on every poll without a Book level: the account's opening line (project rule 2) reads the
 *  S&P 500 fund, the Nasdaq 100 fund and bitcoin only from these saved observations. They never arm an
 *  alarm or count as level coverage. Each US fund costs one MarketData credit per regular-session poll.
 *  Only the job passes it, so offline consumers and tests quote just their own levels. */
export const ALWAYS_OBSERVED = ["SPY", "QQQ", "BTC-USD"] as const;
export const levelMaxAge = (symbol: string) => symbol.endsWith("=F") ? 20 * 60_000 : LEVEL_MAX_AGE_MS;
// The timer polls every 5 minutes from 07:00 to 23:00 local time (ops/systemd/desk-level-watch.timer).
// Readers allow one missed poll plus a margin before calling its status or prices out of date.
export const LEVEL_STATUS_MAX_AGE_MS = 12 * 60_000;
export const levelPriceMaxAge = (symbol: string) => levelMaxAge(symbol) + 7 * 60_000;
type RegularClose = { price: number; at: number; day: string; previous?: number };
export type LevelSource = "marketdata" | "yahoo";
/** previousDate: the venue day of `previous`, set only for an around-the-clock symbol whose daily closes confirm it. */
export type LevelQuote = { price: number; at: number; source?: LevelSource; reused?: boolean; previous?: number; previousDate?: string; close?: RegularClose; closes?: RegularClose[] };
export type ChannelState = "pending" | "sending" | "accepted" | "accepted_without_reply_link" | "failed" | "uncertain" | "suppressed";
// at: when the price crossed (the poll or close it was seen at); notices saved before it existed lack it.
export type LevelNotice = { id: string; generation: string; text: string; leadText?: string; telegramText?: string; symbol: string; levelKey: string; day: string; kind: "touch" | "warning" | "confirmed" | "held"; at?: string; phone?: false; channels: { telegram: ChannelState; lead: ChannelState } };
type LevelMemory = { revision: string; generation: string; active: boolean; armed: boolean; lastTouchDay?: string; warnings: string[]; closes: string[]; closeChecks?: Record<string, { previous?: number }> };
export type LevelState = { version: 1; levels: Record<string, LevelMemory>; notices: LevelNotice[]; marketDataPollAt?: number; observations?: Record<string, { price: number; at: number; source?: LevelSource; previousClose?: number; previousCloseDate?: string }> };
export const newLevelState = (): LevelState => ({ version: 1, levels: {}, notices: [] });
// Yahoo exchange suffixes, futures, crypto, indexes and option contracts stay outside this US share route.
export const usLevelSymbol = (symbol: string) => /^[A-Z]{1,6}(?:[.-][AB])?$/.test(symbol);
export const aroundClock = (symbol: string) => symbol.endsWith("=F") || symbol.endsWith("-USD");
const positive = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
export function localClock(now: number) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("sv-SE", { timeZone: deskTimeZone(), year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now).map(p => [p.type, p.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, minute: Number(p.hour) * 60 + Number(p.minute) };
}
export const inLevelWindow = (now: number) => { const m = localClock(now).minute; return m >= 420 && m <= 1380; };
export function levelSession(now: number) {
  const c = sessionClock(new Date(now).toISOString()), end = usRegularCloseMinute(c.date);
  return { ...c, end, phase: end === undefined || c.minute < 240 || c.minute >= (end === 780 ? 1020 : 1200) ? "closed" : c.minute >= 570 && c.minute < end ? "regular" : "extended" };
}
function nyInstant(day: string, minute: number) {
  let at = Date.parse(day + "T12:00:00Z");
  for (let n = 0; n < 3; n++) { const c = sessionClock(new Date(at).toISOString()); at += ((Date.parse(day) - Date.parse(c.date)) / 864e5 * 1440 + minute - c.minute) * 60000; }
  return at;
}

/** A fetch time cannot refresh a trade/candle. A candle is dated by its native
 * start; no synthetic timestamp or last-price fallback conceals a missing tail. */
export function yahooLevelQuote(payload: any, symbol: string, now: number, closeDay?: string): LevelQuote | undefined {
  const r = payload?.chart?.result?.[0], m = r?.meta;
  if (!m || m.symbol !== symbol) return;
  const times = Array.isArray(r.timestamp) ? r.timestamp : [], closes = Array.isArray(r.indicators?.quote?.[0]?.close) ? r.indicators.quote[0].close : [];
  const points: { price: number; at: number }[] = [];
  if (positive(m.regularMarketPrice) && positive(m.regularMarketTime)) points.push({ price: m.regularMarketPrice, at: m.regularMarketTime * 1000 });
  for (let i = 0; i < times.length; i++) if (positive(closes[i]) && positive(times[i])) points.push({ price: closes[i], at: times[i] * 1000 });
  const previous = positive(m.chartPreviousClose) ? m.chartPreviousClose : undefined;
  const s = levelSession(now), day = closeDay ?? s.date, minute = usRegularCloseMinute(day), end = minute === undefined ? undefined : nyInstant(day, minute);
  // Never use the candle starting AT the close: it belongs to after-hours.
  // Keep the provider's original trade/candle time even for a settled close.
  let exactClose: LevelQuote["close"];
  if (end !== undefined && now > end) {
    if (positive(m.regularMarketPrice) && positive(m.regularMarketTime) && m.regularMarketTime * 1000 >= end - 60000 && m.regularMarketTime * 1000 <= end)
      exactClose = { price: m.regularMarketPrice, at: m.regularMarketTime * 1000, day, previous };
    else {
      const i = times.findIndex((t: number) => t * 1000 === end - 300000);
      if (i >= 0 && positive(closes[i])) exactClose = { price: closes[i], at: times[i] * 1000, day, previous };
    }
  }
  const current = points.filter(p => p.at <= now && now - p.at <= levelMaxAge(symbol)
    && (aroundClock(symbol) || s.phase !== "closed" && levelSession(p.at).phase === s.phase && sessionClock(new Date(p.at).toISOString()).date === s.date))
    .sort((a, b) => b.at - a.at)[0];
  if (!current && !exactClose) return;
  return { price: current?.price ?? exactClose!.price, at: current?.at ?? -1, previous, ...(exactClose ? { close: exactClose } : {}) };
}

export async function fetchYahooLevel(symbol: string, now: number, signal: AbortSignal, clock = Date.now, closeDay?: string, httpPolicy: PolitePolicy = {}): Promise<LevelQuote | undefined> {
  const range = closeDay ? `period1=${nyInstant(closeDay, 0) / 1000}&period2=${(nyInstant(closeDay, 1440)) / 1000}` : "range=1d";
  const payload = await yahooChart(symbol, `interval=5m&${range}&includePrePost=true`, closeDay ? 24 * 3600_000 : 240_000, signal, httpPolicy);
  try { return payload === undefined ? undefined : yahooLevelQuote(payload, symbol, clock(), closeDay); } catch { return; }
}

export type DailyCloses = { timeZone: string; closes: { date: string; close: number }[] };
const venueDay = (ms: number, timeZone: string) => new Intl.DateTimeFormat("sv-SE", { timeZone }).format(new Date(ms));
/** Yahoo dates a daily bar by its start in the exchange's own zone (UTC for crypto, New York for CME futures). */
export function yahooDailyCloses(payload: any, symbol: string): DailyCloses | undefined {
  const r = payload?.chart?.result?.[0], m = r?.meta, timeZone = m?.exchangeTimezoneName;
  if (!m || m.symbol !== symbol || typeof timeZone !== "string") return;
  const times = Array.isArray(r.timestamp) ? r.timestamp : [], closes = Array.isArray(r.indicators?.quote?.[0]?.close) ? r.indicators.quote[0].close : [];
  try {
    return { timeZone, closes: times.flatMap((t: unknown, i: number) => positive(t) && positive(closes[i]) ? [{ date: venueDay(t * 1000, timeZone), close: closes[i] as number }] : [])
      .sort((a: { date: string }, b: { date: string }) => a.date.localeCompare(b.date)) };
  } catch { return; } // an unknown zone name
}
/** Five daily closes, cached an hour: about one Yahoo read per around-the-clock symbol per hour. */
export async function fetchYahooDaily(symbol: string, signal: AbortSignal, httpPolicy: PolitePolicy = {}): Promise<DailyCloses | undefined> {
  const payload = await yahooChart(symbol, "interval=1d&range=5d", 3600_000, signal, httpPolicy);
  return payload === undefined ? undefined : yahooDailyCloses(payload, symbol);
}
/** An around-the-clock symbol has no US session calendar, so its previous close gets a date only when it is
 *  the venue's newest daily close before the quote's own venue day, within 0.05% (the site's tape uses the
 *  same tolerance). Otherwise it stays undated and readers show its move as unavailable rather than guess.
 *  CME's evening session (18:00 to midnight New York) and a stale cached day read as undated. */
export function datePreviousClose(previous: number, at: number, daily: DailyCloses): string | undefined {
  let quoteDay: string; try { quoteDay = venueDay(at, daily.timeZone); } catch { return; }
  const last = daily.closes.filter(c => c.date < quoteDay).at(-1);
  return last && Math.abs(previous / last.close - 1) <= 0.0005 ? last.date : undefined;
}

/** One bounded Yahoo chart read on the machine-wide polite host gate; undefined on any failure. */
export async function yahooChart(symbol: string, query: string, cacheMs: number, signal: AbortSignal, httpPolicy: PolitePolicy): Promise<unknown> {
  const requestStop = new AbortController(); let requestTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const response = await politeFetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?${query}`, {
      redirect: "error", signal: AbortSignal.any([signal, requestStop.signal]),
    }, { cacheMs, ...httpPolicy, beforeRequest: async () => {
      await httpPolicy.beforeRequest?.();
      // The run bounds queueing; the original ten-second network limit starts
      // only when the shared host gate actually permits this symbol to dispatch.
      requestTimer = setTimeout(() => requestStop.abort(), 10_000);
    } });
    if (!response.ok || !response.body) return;
    const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
    try { for (;;) { const r = await reader.read(); if (r.done) break; size += r.value.length; if (size > 1048576) return; chunks.push(r.value); } }
    finally { await reader.cancel().catch(() => {}); }
    signal.throwIfAborted();
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch { return; }
  finally { clearTimeout(requestTimer); }
}

function threshold(l: SourcedLevel, q: LevelQuote): number | undefined {
  if (l.op === "below" || l.op === "above") return l.level;
  return q.previous ? q.previous * (1 + (l.op === "dropPct" ? -1 : 1) * l.level / 100) : undefined;
}
const downward = (l: SourcedLevel) => l.op === "below" || l.op === "dropPct";
export type LoadedLevels = { ok: true; levels: SourcedLevel[]; errors?: BookFenceError[] } | { ok: false; errors: BookFenceError[] };
export type LoadedPlan = { ok: true; plan: BookPlanStep[]; errors?: BookFenceError[] } | { ok: false; errors: BookFenceError[] };
/** Path-free revision for migrated/new structured levels; toggles on note or phone: false only. */
export const canonicalLevelRevision = (l: Pick<SourcedLevel, "note" | "phone">) =>
  JSON.stringify(l.phone === false ? [l.note, { phone: false }] : [l.note]);
/** Legacy Book-sourced revision format expected by pre-cutover level-watch binaries. */
export const legacyBookRevision = (l: Pick<SourcedLevel, "note" | "phone" | "sources">) =>
  JSON.stringify(l.phone === false ? [l.note, l.sources, { phone: false }] : [l.note, l.sources]);
/** Matches both canonical revisions and legacy Book-sourced revisions so cutover keeps generations intact. */
export function revisionMatchesLevel(revision: string, l: Pick<SourcedLevel, "note" | "phone">): boolean {
  if (revision === canonicalLevelRevision(l)) return true;
  try {
    const parsed: unknown = JSON.parse(revision);
    if (!Array.isArray(parsed) || parsed[0] !== l.note) return false;
    const hasSources = Array.isArray(parsed[1]) && parsed[1].every((s: unknown) => typeof s === "string");
    if (!hasSources) return false;
    if (l.phone !== false) return parsed.length === 2;
    return parsed.length === 3 && !!parsed[2] && typeof parsed[2] === "object" && !Array.isArray(parsed[2])
      && (parsed[2] as { phone?: unknown }).phone === false && Object.keys(parsed[2] as object).length === 1;
  } catch { return false; }
}
const initialLevelRevision = (l: SourcedLevel) =>
  l.sources.length > 0 && l.sources.every(s => s.endsWith(".md")) ? legacyBookRevision(l) : canonicalLevelRevision(l);
/** The caller already matched the economic key. Wording may retire old unsent
 * text, but cannot cancel a closing obligation for that same line. */
function closingRevisionMatches(revision: string, l: SourcedLevel): boolean {
  if (l.basis !== "close") return false;
  try {
    const parsed: unknown = JSON.parse(revision);
    return Array.isArray(parsed) && typeof parsed[0] === "string"
      && revisionMatchesLevel(revision, { note: parsed[0], phone: l.phone });
  } catch { return false; }
}
/** True when a close-basis level still has an unresolved close check or an unclosed warning day. */
export function hasPendingCloseObligation(memory: { closeChecks?: Record<string, unknown>; warnings?: string[]; closes?: string[] } | undefined): boolean {
  if (!memory) return false;
  if (Object.keys(memory.closeChecks ?? {}).length > 0) return true;
  const closes = memory.closes ?? [];
  return (memory.warnings ?? []).some(day => !closes.includes(day));
}
export const LEVEL_WATCH_LOCK_FILE = "level-watch.lock";
export class LevelWatchBusyError extends Error {
  constructor() { super("level-watch.lock is busy."); }
}
const LW_LOCK_EX = 2, LW_LOCK_NB = 4, LW_LOCK_UN = 8;
const lwSleep = (ms: number) => { if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

/** Acquires the same OS kernel flock (`level-watch.lock`) that `scripts/level-watch.ts` holds during polls. */
export function withLevelWatchLock<T>(root: string, fn: () => T, waitMs = 3000): T {
  const dir = safeRoot(root), lockPath = join(dir, LEVEL_WATCH_LOCK_FILE);
  if (existsSync(lockPath)) {
    const st = lstatSync(lockPath);
    if (st.isSymbolicLink() || !st.isFile()) throw new Error("level-watch.lock must be a regular owned file.");
  }
  const fd = openSync(lockPath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid?.()) throw new Error("level-watch.lock is not an owned regular file.");
    const deadline = performance.now() + Math.max(0, waitMs);
    while (osFlock(fd, LW_LOCK_EX | LW_LOCK_NB) !== 0) {
      if (performance.now() >= deadline) throw new LevelWatchBusyError();
      lwSleep(10);
    }
    try { return fn(); } finally { osFlock(fd, LW_LOCK_UN); }
  } finally { closeSync(fd); }
}

/** Translates active level revisions in LevelState to exact legacy Book format for lossless rollback to pre-cutover code. */
export function translateStateForLegacyBook(state: LevelState, legacyLevels: SourcedLevel[]): LevelState {
  const next = structuredClone(state);
  for (const l of legacyLevels) {
    const memory = next.levels[bookLevelKey(l)];
    if (memory && memory.generation !== "removed" && revisionMatchesLevel(memory.revision, l)) {
      memory.revision = legacyBookRevision(l);
    }
  }
  return next;
}
function crossed(l: SourcedLevel, price: number, target: number, buffer = 0) {
  return downward(l) ? price < target * (1 - buffer) : price > target * (1 + buffer);
}

export function evaluateBookLevels(levels: SourcedLevel[], quotes: Record<string, LevelQuote | undefined>, state: LevelState, now: number, names: Record<string, string> = {},
  permits: (level: SourcedLevel, day: string) => boolean = () => true, observed: readonly string[] = []) {
  // Retain the provider's latest observation even when this poll cannot arm an
  // alarm. Never refresh its age with poll time, a missing quote or a close retry.
  for (const symbol of new Set([...levels.map(l => l.symbol), ...observed])) {
    const q = quotes[symbol]; if (!q) continue;
    const latest = [q, q.close, ...(q.closes ?? [])].filter((p): p is { price: number; at: number } =>
      !!p && positive(p.price) && positive(p.at) && p.at <= now).sort((a, b) => b.at - a.at)[0];
    if (latest && (!state.observations?.[symbol] || latest.at >= state.observations[symbol]!.at)) {
      const previous = latest === q ? q.previous : (latest as RegularClose).previous;
      const quoteDay = sessionClock(new Date(latest.at).toISOString()).date;
      // Noon UTC is before the regular close in New York, so this calendar read
      // names the preceding trading session, including weekends and holidays.
      // Around-the-clock symbols carry only a date their daily closes confirmed (datePreviousClose).
      const previousCloseDate = usLevelSymbol(symbol) ? settledUSSessionDate(`${quoteDay}T12:00:00Z`) : latest === q ? q.previousDate : undefined;
      (state.observations ??= {})[symbol] = { price: latest.price, at: latest.at, ...(q.source ? { source: q.source } : {}),
        ...(previous ? { previousClose: previous, ...(previousCloseDate ? { previousCloseDate } : {}) } : {}) };
    }
  }
  const day = localClock(now).day, s = levelSession(now), active = levels;
  for (const memory of Object.values(state.levels)) memory.active = false;
  const generated: LevelNotice[] = [];
  for (const l of active) {
    const key = bookLevelKey(l), prior = state.levels[key];
    // The previous poll marks removed entries; a removed and re-added row starts afresh. An edited row
    // starts a new generation that keeps its crossing, unless the old generation's touch notice never
    // reached the lead: starting afresh then announces that crossing with the new text.
    // Moving an unchanged row between stores keeps its existing revision and generation.
    let memory = prior;
    if (!memory || !revisionMatchesLevel(memory.revision, l) || memory.generation === "removed") {
      const carry = !!prior && prior.generation !== "removed" && !state.notices.some(n => n.generation === prior.generation && n.kind === "touch"
        && n.channels.lead === "pending" && (n.channels.telegram === "pending" || n.channels.telegram === "suppressed"));
      const carryClosing = !!prior && prior.generation !== "removed" && closingRevisionMatches(prior.revision, l);
      memory = state.levels[key] = { revision: initialLevelRevision(l), generation: crypto.randomUUID(), active: true, armed: carry ? prior!.armed : true,
        ...(carry && prior!.lastTouchDay ? { lastTouchDay: prior!.lastTouchDay } : {}),
        warnings: carryClosing ? [...prior!.warnings] : [], closes: carryClosing ? [...prior!.closes] : [],
        ...(carryClosing && prior!.closeChecks ? { closeChecks: structuredClone(prior!.closeChecks) } : {}) };
    }
    memory.active = true;
    const withinDate = (!l.until || day <= l.until) && permits(l, s.date);
    if (l.basis === "close") {
      memory.closeChecks ??= {};
      // Older saved warnings also carry a closing obligation after restart.
      for (const date of memory.warnings) if (!memory.closes.includes(date)) memory.closeChecks[date] ??= {};
      if (withinDate && s.end !== undefined && now >= nyInstant(s.date, s.end) && !memory.closes.includes(s.date)) memory.closeChecks[s.date] ??= {};
    }
    const q = quotes[l.symbol]; if (!q) continue;
    const target = threshold(l, q);
    const eventDay = aroundClock(l.symbol) ? day : s.date;
    const emit = (kind: LevelNotice["kind"], price: number, at: number, extended = false, noticeDay = eventDay, previous = q.previous) => {
      const id = JSON.stringify([key, memory!.generation, kind, noticeDay]);
      if (state.notices.some(n => n.id === id)) return;
      const plain = (v: number) => String(Number(v.toFixed(2))), direction = downward(l) ? "below" : "above", opposite = downward(l) ? "above" : "below";
      const change = (price / previous! - 1) * 100;
      const movement = l.op.endsWith("Pct") ? `${change < 0 ? "down" : "up"} ${plain(Math.abs(change))}% on the day` : `${direction} the ${plain(l.level)} line`;
      const clock = localClock(at).minute, hhmm = `${String(Math.floor(clock / 60)).padStart(2, "0")}:${String(clock % 60).padStart(2, "0")}`;
      const thin = extended ? `, ${levelSession(at).minute < 570 ? "before" : "after"} US hours, thin trading` : "";
      const date = noticeDay !== s.date ? ` on ${new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric" }).format(new Date(noticeDay + "T12:00:00Z"))}` : "";
      const name = marketName(l.symbol) ?? (names[l.symbol] ? `${names[l.symbol]} (${l.symbol})` : l.symbol);
      const lead = `${l.note}: ${name}`, closing = `${lead} closed${date} at ${plain(price)}`;
      const text = kind === "touch" ? `${lead} at ${plain(price)}, ${movement} (${hhmm} ${deskTimeZone().split("/").at(-1)!.replaceAll("_", " ")}${thin}). Nothing was traded; the desk has seen it too.`
        : kind === "warning" ? `${lead} at ${plain(price)}, ${movement} (${hhmm} ${deskTimeZone().split("/").at(-1)!.replaceAll("_", " ")}). This line is judged at the close, so nothing to do yet; the close result follows tonight.`
        : kind === "confirmed" ? `${closing}, ${movement}. The close confirms it. Nothing was traded; the desk has seen it too.`
        : `${closing}, ${l.op.endsWith("Pct") ? movement : `back ${opposite} the ${plain(l.level)} line`}, so the close did not confirm it. No action.`;
      // Book notes can contain buying instructions and funding plans. The phone
      // gets only the observed crossing; the lead retains the full agreed terms.
      const phonePrice = kind === "confirmed" || kind === "held" ? `closed${date} at` : "at";
      const phoneMovement = kind === "held" && !l.op.endsWith("Pct") ? `back ${opposite} the ${plain(l.level)} line` : movement;
      const telegramText = `${name} ${phonePrice} ${plain(price)}, ${phoneMovement} (${hhmm} ${deskTimeZone().split("/").at(-1)!.replaceAll("_", " ")}${thin}).${kind === "warning" ? " Judged at the close." : ""} Information only; nothing was traded.`;
      const notice: LevelNotice = { id, generation: memory!.generation, text, telegramText, symbol: l.symbol, levelKey: key, day: noticeDay, kind, at: new Date(at).toISOString(),
        ...(l.phone === false ? { phone: false as const } : {}), channels: { telegram: l.phone === false ? "suppressed" : "pending", lead: "pending" } };
      state.notices.push(notice); generated.push(notice);
    };
    if (l.basis === "close") {
      for (const [date, check] of Object.entries(memory.closeChecks!)) {
        if (!permits(l, date)) { delete memory.closeChecks![date]; continue; }
        const minute = usRegularCloseMinute(date); if (minute === undefined || now <= nyInstant(date, minute)) continue;
        const close = [q.close, ...(q.closes ?? [])].find(c => c?.day === date); if (!close) continue;
        const previous = check.previous ?? close.previous ?? (date === s.date ? q.previous : undefined), bound = threshold(l, { ...q, previous });
        if (!bound) continue;
        const hit = crossed(l, close.price, bound);
        if (hit || memory.warnings.includes(date)) emit(hit ? "confirmed" : "held", close.price, close.at, false, date, previous);
        memory.closes.push(date); delete memory.closeChecks![date];
      }
      if (s.end !== undefined && now >= nyInstant(s.date, s.end)) continue;
    }
    if (!withinDate) continue;
    if (!target) continue;
    const current = q.at > 0 && q.at <= now && now - q.at <= levelMaxAge(l.symbol);
    if (!current || !aroundClock(l.symbol) && s.phase === "closed") continue;
    const extended = !aroundClock(l.symbol) && s.phase === "extended";
    if (l.basis === "close") {
      if (crossed(l, q.price, target, extended ? 0.02 : 0) && !memory.warnings.includes(s.date)) { emit("warning", q.price, q.at, extended); memory.warnings.push(s.date); memory.closeChecks![s.date] = { previous: q.previous }; }
    } else {
      if (downward(l) ? q.price >= target * 1.01 : q.price <= target * 0.99) memory.armed = true;
      // A crossing while armed is always used up; it rings only when the row has not rung that day.
      if (memory.armed && crossed(l, q.price, target, extended ? 0.02 : 0)) {
        if (memory.lastTouchDay !== eventDay) { emit("touch", q.price, q.at, extended); memory.lastTouchDay = eventDay; }
        memory.armed = false;
      }
    }
  }
  for (const memory of Object.values(state.levels)) if (!memory.active) memory.generation = "removed";
  return generated;
}

export function saveLevelJson(root: string, file: string, value: unknown) {
  safeRoot(root);
  const path = join(root, file), temp = `${path}.${crypto.randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  const fd = openSync(temp, constants.O_RDONLY); try { fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temp, path);
  const dir = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY); try { fsyncSync(dir); } finally { closeSync(dir); }
}
export function readLevelState(root: string): LevelState {
  if (!existsSync(join(root, "level-watch-state.json"))) return newLevelState();
  const state = JSON.parse(ownedText(join(root, "level-watch-state.json"))) as LevelState;
  if (state.version !== 1 || !state.levels || !Array.isArray(state.notices)) throw new Error("Invalid level watcher state; no dispatch attempted.");
  for (const n of state.notices) for (const channel of ["telegram", "lead"] as const) if (n.channels[channel] === "sending") n.channels[channel] = "uncertain";
  return state;
}
export type LevelPollOptions = {
  heldSymbols?: (now: number) => Set<string> | undefined;
  root: string; bookRoot?: string; now: number; signal: AbortSignal;
  clock?: () => number;
  quote?: typeof fetchYahooLevel;
  marketDataPrices?: typeof marketDataLevelPrices;
  budget?: (now: number) => Pick<ReturnType<typeof budgetStatus>, "usedLast24h" | "budget">;
  dryRun?: boolean;
  /** Symbols to quote and save without a Book level; the job passes ALWAYS_OBSERVED. */
  observed?: readonly string[];
  /** Daily closes that date an around-the-clock previous close; Yahoo by default unless `quote` is injected. */
  daily?: (symbol: string, signal: AbortSignal) => Promise<DailyCloses | undefined>;
  /** Optional structured level source; defaults to Book chapters. Returning ok: false fails closed without wiping state. */
  loadLevels?: () => LoadedLevels;
  /** Optional waiting-plan source; defaults to Book chapters. */
  loadPlan?: () => LoadedPlan;
  /** Set by the launcher when its own transition recovery failed: the poll evaluates nothing. */
  transitionError?: string;
  /** Set by the launcher after activation when the Book's agreement fences changed; saved in the status. */
  agreementFencesChanged?: string;
  send: (channel: "telegram" | "lead", notice: LevelNotice, signal: AbortSignal) => Promise<"accepted" | "accepted_without_reply_link" | "failed" | "uncertain">;
};

function readLevelsSource(o: Pick<LevelPollOptions, "root" | "loadLevels">): LoadedLevels {
  if (o.loadLevels) {
    try { return o.loadLevels(); }
    catch { return { ok: false, errors: [{ path: "levels", block: 0, message: "Level source could not be read; retained state left untouched." }] }; }
  }
  const loaded = loadLevelsForRead(undefined, o.root);
  if (loaded.errors.length > 0) return { ok: false, errors: loaded.errors };
  return { ok: true, levels: loaded.levels, errors: [] };
}
function readPlanSource(o: Pick<LevelPollOptions, "root" | "loadPlan">): LoadedPlan {
  if (o.loadPlan) {
    try { return o.loadPlan(); }
    catch { return { ok: false, errors: [{ path: "plan", block: 0, message: "Plan source could not be read." }] }; }
  }
  const loaded = loadPlanSteps(undefined, o.root);
  return { ok: true, plan: loaded.plan, errors: loaded.errors };
}

function bookLevelGuard(root: string, levels: SourcedLevel[], now: number) {
  let families: ReturnType<typeof resolveIdeaFamilies> | undefined;
  const hasSellLines = levels.some(isBookSellLine);
  if (hasSellLines) {
    try { families = resolveIdeaFamilies(readVerifiedIdeaJournal(root).ideas, now); }
    catch { /* Without a verified journal the worker cannot authorize a sell line. */ }
  }
  return {
    journalUnavailable: hasSellLines && !families,
    permits(level: SourcedLevel, day: string) {
      if (!isBookSellLine(level)) return true;
      if (!families) return false;
      const { exit } = resolveHoldingExit(level.symbol, families.values(), levels, day);
      return !!exit?.active && !!exit.bookLine && bookLevelKey(exit.bookLine) === bookLevelKey(level);
    },
  };
}

// Journal filename constants live in ./agreement-types.ts to keep module imports acyclic.

/** Durable transition gate checked by both runtimes even when agreements.json is absent. */
export function hasPendingAgreementsTransition(root: string): { pending: false } | { pending: true; kind: "rollback" | "activate"; file: string } {
  if (existsSync(join(root, AGREEMENTS_ROLLBACK_JOURNAL))) return { pending: true, kind: "rollback", file: AGREEMENTS_ROLLBACK_JOURNAL };
  if (existsSync(join(root, AGREEMENTS_ACTIVATE_JOURNAL))) return { pending: true, kind: "activate", file: AGREEMENTS_ACTIVATE_JOURNAL };
  return { pending: false };
}

/** One sentence for a pending transition, naming a failed recovery when there was one. */
export function agreementsTransitionMessage(transition: ReturnType<typeof hasPendingAgreementsTransition>, recoveryError?: string): string | undefined {
  if (!transition.pending && !recoveryError) return undefined;
  const head = transition.pending
    ? `Agreements ${transition.kind} transition is pending (${transition.file})`
    : "Agreements transition recovery did not finish";
  return recoveryError ? `${head}; recovery failed: ${recoveryError}. No level was evaluated.` : `${head}; run coordinated recovery before polling.`;
}

export async function runLevelPoll(o: LevelPollOptions) {
  const transition = hasPendingAgreementsTransition(o.root);
  if (transition.pending || o.transitionError) {
    const message = agreementsTransitionMessage(transition, o.transitionError)!;
    const status = {
      asOf: new Date(o.now).toISOString(),
      inWindow: inLevelWindow(o.now),
      levels: 0,
      // Read by the health sweep, so a stuck transition shows outside the watcher's own log.
      agreementsTransition: message,
      errors: [{ path: transition.pending ? transition.file : "agreements", block: 0, message }],
      noLongerHeld: [] as string[],
      coverage: [] as { symbol: string; state: string; reason?: string; at?: string; source?: LevelSource; ageMs?: number; reused?: boolean; closeDay?: string }[],
      pendingCloses: [] as { symbol: string; day: string }[],
      delivery: [] as { id: string; channels: LevelNotice["channels"]; reason?: string }[],
      telegramPreview: [] as string[],
    };
    if (!o.dryRun) saveLevelJson(o.root, "level-watch-status.json", status);
    return { ...status, evaluated: false, evaluatedState: undefined as LevelState | undefined };
  }
  const loaded = readLevelsSource(o), active = loaded.ok ? loaded.levels.filter(l => !l.until || localClock(o.now).day <= l.until) : [];
  const status = { asOf: new Date(o.now).toISOString(), inWindow: inLevelWindow(o.now), levels: active.length, errors: [...(loaded.errors ?? [])],
    ...(o.agreementFencesChanged ? { agreementFencesChanged: o.agreementFencesChanged } : {}),
    noLongerHeld: [] as string[], coverage: [] as { symbol: string; state: string; reason?: string; at?: string; source?: LevelSource; ageMs?: number; reused?: boolean; closeDay?: string }[], pendingCloses: [] as { symbol: string; day: string }[], delivery: [] as { id: string; channels: LevelNotice["channels"]; reason?: string }[], telegramPreview: [] as string[] };
  if (!status.inWindow) { if (!o.dryRun) saveLevelJson(o.root, "level-watch-status.json", status); return { ...status, evaluated: false, evaluatedState: undefined as LevelState | undefined }; }
  const state = readLevelState(o.root);
  if (!loaded.ok) { if (!o.dryRun) saveLevelJson(o.root, "level-watch-status.json", status); return { ...status, evaluated: false, evaluatedState: structuredClone(state) }; }
  const clock = o.clock ?? (() => o.now), quote = o.quote ?? ((symbol, now, signal, _clock, closeDay) => fetchYahooLevel(symbol, now, signal, clock, closeDay));
  const daily = o.daily ?? (o.quote ? undefined : (symbol: string, signal: AbortSignal) => fetchYahooDaily(symbol, signal));
  const levelSymbols = [...new Set(active.map(l => l.symbol))], quotes: Record<string, LevelQuote | undefined> = {};
  const symbols = [...new Set([...levelSymbols, ...(o.observed ?? [])])];
  // Injecting the legacy quote reader alone keeps offline consumers/tests offline.
  const usSymbols = (!o.quote || o.marketDataPrices) && levelSession(clock()).phase === "regular" ? symbols.filter(usLevelSymbol) : [];
  let reuse = false;
  try {
    const b = usSymbols.length ? (o.budget ?? budgetStatus)(clock()) : undefined;
    reuse = !!b && b.budget - b.usedLast24h <= 1500 && state.marketDataPollAt !== undefined
      && clock() >= state.marketDataPollAt && clock() - state.marketDataPollAt < 10 * 60_000;
  } catch { /* The client enforces a missing/invalid budget; Yahoo remains the fallback. */ }
  if (usSymbols.length && !reuse && !o.signal.aborted) {
    state.marketDataPollAt = clock();
    try {
      const paid = await (o.marketDataPrices ?? marketDataLevelPrices)(usSymbols, o.signal);
      for (const symbol of usSymbols) {
        const q = paid[symbol];
        if (q && positive(q.price) && positive(q.at) && q.at <= clock()) quotes[symbol] = { ...q, source: "marketdata" };
      }
    } catch { /* A refusal or failed batch falls back to Yahoo for this poll. */ }
  }
  // Remaining Yahoo reads stay serial on the machine-wide polite host gate.
  for (const symbol of symbols) {
    if (o.signal.aborted) break;
    if (usSymbols.includes(symbol) && reuse) {
      const q = state.observations?.[symbol];
      // Historical observations keep their source. When Yahoo is off only
      // identified MarketData prices may supply this poll from disk.
      if (q && q.source !== "marketdata" && !ownTerms("yahoo")) continue;
      if (q) { quotes[symbol] = { price: q.price, at: q.at, source: q.source, previous: q.previousClose, reused: true }; continue; }
    }
    if (quotes[symbol]) continue;
    try {
      const q = await quote(symbol, clock(), o.signal);
      // Yahoo's previous close can be a session behind before the open; percentage lines and the saved
      // observation (the account's opening line reads it) use the newest saved close then.
      const quoteDay = q && (q.at > 0 ? sessionClock(new Date(q.at).toISOString()).date : levelSession(clock()).date);
      const previous = q?.previous !== undefined && quoteDay && usLevelSymbol(symbol) ? withCachedData(() => settledPreviousClose(symbol, q.previous, quoteDay)) : q?.previous;
      quotes[symbol] = q ? { ...q, source: "yahoo", ...(previous !== q.previous ? { previous } : {}) } : undefined;
      // The account's opening line gives bitcoin's and oil's move only from a dated previous close.
      if (q && daily && aroundClock(symbol) && q.previous !== undefined && q.at > 0 && !o.signal.aborted) {
        const closes = await daily(symbol, o.signal).catch(() => undefined), previousDate = closes && datePreviousClose(q.previous, q.at, closes);
        if (previousDate) quotes[symbol] = { ...quotes[symbol]!, previousDate };
      }
    }
    catch { quotes[symbol] = undefined; }
  }
  // Retry each unresolved New York day explicitly, rather than asking the next
  // day's chart for its latest close. Removal still cancels that level.
  for (const l of loaded.levels.filter(l => l.basis === "close")) {
    const memory = state.levels[bookLevelKey(l)];
    if (!memory || memory.generation === "removed" || !closingRevisionMatches(memory.revision, l)) continue;
    const pending = new Set([...Object.keys(memory.closeChecks ?? {}), ...memory.warnings.filter(day => !memory.closes.includes(day))]);
    for (const day of pending) {
      if (day >= levelSession(clock()).date || o.signal.aborted) continue;
      let historical: LevelQuote | undefined;
      try { historical = await quote(l.symbol, clock(), o.signal, clock, day); } catch { /* Retain the pending check. */ }
      if (historical?.close?.day === day) {
        const current = quotes[l.symbol] ?? { price: historical.close.price, at: -1, source: "yahoo" as const };
        (current.closes ??= []).push(historical.close); quotes[l.symbol] = current;
      }
    }
  }
  // Use the page's configured/issuer names, but never delay an alert with a
  // provider lookup. A missing saved issuer list leaves the bare ticker.
  const names: Record<string, string> = {}, instruments = config().dailyPage?.instruments;
  await withCachedData(() => Promise.all([...new Set(loaded.levels.map(l => l.symbol))].map(async symbol => {
    if (marketName(symbol)) return;
    const configured = instruments?.[symbol];
    if (configured) { names[symbol] = configured.name; return; }
    try { const issuer = await companyFor(symbol); if (issuer?.name) names[symbol] = issuerName(issuer.name); }
    catch { /* Naming must not prevent delivery of a valid price crossing. */ }
  })));
  const evaluatedAt = clock();
  for (const symbol of levelSymbols) {
    const q = quotes[symbol], fresh = q && q.at > 0 && q.at <= evaluatedAt && evaluatedAt - q.at <= levelMaxAge(symbol);
    const session = levelSession(evaluatedAt), needsClose = active.some(l => l.symbol === symbol && l.basis === "close") && session.end !== undefined && evaluatedAt > nyInstant(session.date, session.end);
    const reason = active.some(l => l.symbol === symbol && l.op.endsWith("Pct")) && !q?.previous ? "previous_close_unavailable"
      : needsClose && !q?.close ? "regular_close_unavailable" : !fresh ? "fresh_observation_unavailable" : undefined;
    status.coverage.push({ symbol, state: reason ? "missing_coverage" : "current", ...(reason ? { reason } : {}), ...(q && positive(q.at) && q.at <= evaluatedAt ? { at: new Date(q.at).toISOString(), ageMs: evaluatedAt - q.at } : {}), ...(q?.source ? { source: q.source } : {}), ...(q?.reused ? { reused: true } : {}), ...(q?.close ? { closeDay: q.close.day } : {}) });
  }
  const atEvaluation = readLevelsSource(o);
  if (!atEvaluation.ok) {
    status.errors = [...atEvaluation.errors];
    if (!o.dryRun) saveLevelJson(o.root, "level-watch-status.json", status);
    return { ...status, evaluated: false, evaluatedState: structuredClone(state) };
  }
  status.errors = [...(atEvaluation.errors ?? [])];
  const guard = bookLevelGuard(o.root, atEvaluation.levels, evaluatedAt), evaluationDay = levelSession(evaluatedAt).date;
  const held = (o.heldSymbols ?? freshHeldSymbols)(evaluatedAt);
  // An expired sell line on a sold name is history, not a withheld alarm; the same `until`
  // test as the active and counted lines keeps it from raising a permanent stopped row.
  status.noLongerHeld = [...new Set(atEvaluation.levels.filter(l => isBookSellLine(l) && held && !held.has(l.symbol) && (!l.until || localClock(evaluatedAt).day <= l.until)).map(l => l.symbol))];
  const permits = (level: SourcedLevel, day: string) => (!isBookSellLine(level) || !held || held.has(level.symbol)) && guard.permits(level, day);
  if (guard.journalUnavailable) status.errors.push({ path: "ideas.jsonl", block: 0, message: "Idea journal unavailable; Book sell lines withheld." });
  const evaluatedLevels = atEvaluation.levels.filter(l => {
    if (permits(l, evaluationDay)) return true;
    if (!l.until || l.until >= evaluationDay || l.basis !== "close") return false;
    const memory = state.levels[bookLevelKey(l)];
    return [...Object.keys(memory?.closeChecks ?? {}), ...(memory?.warnings ?? [])].some(day => permits(l, day));
  });
  status.levels = evaluatedLevels.filter(l => !l.until || localClock(evaluatedAt).day <= l.until).length;
  const generated = evaluateBookLevels(evaluatedLevels, quotes, state, evaluatedAt, names, permits, o.observed);
  const waiting = readPlanSource(o);
  status.errors.push(...(waiting.errors ?? []));
  for (const notice of generated) {
    // A provisional close warning or a close that held did not trigger a plan.
    if (notice.kind !== "touch" && notice.kind !== "confirmed") continue;
    const block = waiting.ok ? levelStepCheckBlock(matchingWaitingSteps(waiting.plan, { kind: "level", symbol: notice.symbol }), `level alarm at ${notice.at}: ${notice.text}`) : "";
    if (block) notice.leadText = block + notice.text;
  }
  status.pendingCloses = evaluatedLevels.flatMap(l => Object.keys(state.levels[bookLevelKey(l)]?.closeChecks ?? {}).map(day => ({ symbol: l.symbol, day })));
  if (!o.dryRun) {
    saveLevelJson(o.root, "level-watch-state.json", state);
    saveLevelJson(o.root, "level-watch-status.json", status);
  }
  // Count every attempted delivery, including failures/uncertainty from older
  // versions. A note edit or a closing verdict must not send the same line twice.
  const telegramDay = (n: LevelNotice) => JSON.stringify([n.levelKey, n.day]);
  const telegramDays = new Set(state.notices.filter(n => n.channels.telegram !== "pending" && n.channels.telegram !== "suppressed").map(telegramDay));
  // Persist each channel intent independently before invoking any transport.
  // A crash leaves sending -> uncertain, never eligible for automatic replay.
  const stillCurrent = (notice: LevelNotice) => {
    const now = clock(), reread = readLevelsSource(o);
    if (!reread.ok) {
      for (const e of reread.errors) if (!status.errors.some(x => x.path === e.path && x.message === e.message)) status.errors.push(e);
      return false;
    }
    const current = reread.levels;
    const heldNow = (o.heldSymbols ?? freshHeldSymbols)(now);
    const closeVerdict = notice.kind === "confirmed" || notice.kind === "held";
    const matching = current.filter(l => bookLevelKey(l) === notice.levelKey && (!l.until || (closeVerdict ? notice.day : localClock(now).day) <= l.until));
    const l = matching[0], memory = state.levels[notice.levelKey];
    const valid = !!l && !!memory?.active && memory.generation === notice.generation && revisionMatchesLevel(memory.revision, l)
      && (!isBookSellLine(l) || (!heldNow || heldNow.has(l.symbol)) && bookLevelGuard(o.root, current, now).permits(l, closeVerdict ? notice.day : levelSession(now).date));
    // Restrict only the dispatched copy, including older notices without a phone flag.
    // Contradictory matching rows cannot broaden permission. Reuse this final read.
    return valid ? { phoneDisabled: notice.phone === false || matching.some(l => l.phone === false) } : undefined;
  };
  for (const notice of state.notices.filter(n => n.kind === "confirmed" || n.kind === "held" || n.day === (aroundClock(n.symbol) ? localClock(o.now).day : levelSession(o.now).date))) {
    if (o.signal.aborted) break;
    if (!stillCurrent(notice)) continue;
    if (notice.channels.telegram === "pending") {
      if (telegramDays.has(telegramDay(notice))) notice.channels.telegram = "suppressed";
      else {
        telegramDays.add(telegramDay(notice));
        if (o.dryRun) status.telegramPreview.push(notice.telegramText ?? notice.text);
      }
    }
    if (o.dryRun) continue; // Preview the exact payload, without saving or sending.
    await Promise.all((["telegram", "lead"] as const).map(async channel => {
      if (notice.channels[channel] !== "pending" || o.signal.aborted) return;
      const current = stillCurrent(notice);
      if (!current) return;
      const deliveryNotice = current.phoneDisabled ? { ...notice, phone: false as const } : notice;
      notice.channels[channel] = "sending"; saveLevelJson(o.root, "level-watch-state.json", state);
      const text = channel === "telegram" ? notice.telegramText : notice.leadText;
      try { notice.channels[channel] = await o.send(channel, text ? { ...deliveryNotice, text } : deliveryNotice, o.signal); } catch { notice.channels[channel] = "uncertain"; }
      saveLevelJson(o.root, "level-watch-state.json", state);
    }));
  }
  if (o.dryRun) return { ...status, evaluated: true, evaluatedState: structuredClone(state) };
  saveLevelJson(o.root, "level-watch-state.json", state);
  status.delivery = state.notices.filter(n => Object.values(n.channels).some(s => s !== "accepted" && s !== "suppressed")).map(n => ({ id: n.id, channels: n.channels,
    ...(n.channels.telegram === "accepted_without_reply_link" ? { reason: "Telegram accepted without the reply link; the owner's reply may not reach the lead." } : {}) }));
  saveLevelJson(o.root, "level-watch-status.json", status);
  return { ...status, evaluated: true, evaluatedState: structuredClone(state) };
}

export type CutoverDiff = {
  ok: boolean;
  evaluated: boolean;
  preservedGenerations: string[];
  resetGenerations: string[];
  retiredExpired: string[];
  unexpectedRemovals: string[];
  lostReceipts: string[];
  hysteresisDrifts: string[];
  newNotices: LevelNotice[];
  errors: BookFenceError[];
  evaluatedState: LevelState;
};

/** In-process, disk-safe cutover verification: requires an actual level evaluation and checks
 * retained generations, pending close obligations (both closeChecks and unclosed warnings),
 * hysteresis preservation, and delivery receipts against a candidate level source without writing or dispatching. */
export async function verifyAlarmCutover(o: Omit<LevelPollOptions, "dryRun">): Promise<CutoverDiff> {
  const before = readLevelState(o.root);
  const poll = await runLevelPoll({ ...o, dryRun: true });
  const errors: BookFenceError[] = [...poll.errors];
  if (!poll.evaluated || !poll.evaluatedState) {
    if (errors.length === 0) {
      errors.push({
        path: "level-watch",
        block: 0,
        message: !poll.inWindow
          ? "Cutover poll did not evaluate: clock is outside the active alarm window."
          : "Cutover poll did not complete level evaluation.",
      });
    }
    return {
      ok: false, evaluated: false,
      preservedGenerations: [], resetGenerations: [], retiredExpired: [],
      unexpectedRemovals: [], lostReceipts: [], hysteresisDrifts: [],
      newNotices: [], errors, evaluatedState: structuredClone(before),
    };
  }
  const after = poll.evaluatedState;
  const day = localClock(o.now).day;
  const beforeIds = new Set(before.notices.map(n => n.id));
  const newNotices = after.notices.filter(n => !beforeIds.has(n.id));
  const preservedGenerations: string[] = [], resetGenerations: string[] = [];
  const retiredExpired: string[] = [], unexpectedRemovals: string[] = [], hysteresisDrifts: string[] = [];
  for (const [key, prior] of Object.entries(before.levels)) {
    if (!prior.active || prior.generation === "removed") continue;
    const next = after.levels[key];
    if (!next || !next.active || next.generation === "removed") {
      let until: string | null = null;
      try { const parts = JSON.parse(key); until = typeof parts?.[4] === "string" ? parts[4] : null; } catch { until = null; }
      if (until && until < day && !hasPendingCloseObligation(prior)) retiredExpired.push(key);
      else unexpectedRemovals.push(key);
    } else if (next.generation === prior.generation) {
      preservedGenerations.push(key);
      const symbol = (() => { try { return JSON.parse(key)?.[0] as string | undefined; } catch { return undefined; } })();
      const hasCurrentQuote = !!symbol && poll.coverage.some(c => c.symbol === symbol && c.state === "current");
      const levelNotices = newNotices.filter(n => n.levelKey === key);
      const hadTouchEvent = levelNotices.some(n => n.kind === "touch");
      const resolvedDays = new Set(levelNotices.filter(n => n.kind === "confirmed" || n.kind === "held").map(n => n.day));
      const priorWarningsMissing = prior.warnings.some(d => !next.warnings.includes(d));
      const priorClosesMissing = prior.closes.some(d => !next.closes.includes(d));
      const priorPendingDays = new Set([...Object.keys(prior.closeChecks ?? {}), ...prior.warnings.filter(d => !prior.closes.includes(d))]);
      const pendingDropped = [...priorPendingDays].some(d => !next.closeChecks?.[d] && !next.closes.includes(d) && !resolvedDays.has(d));
      const lastTouchLost = !!prior.lastTouchDay && next.lastTouchDay !== prior.lastTouchDay && !hadTouchEvent;
      const armedDrifted = !hasCurrentQuote && next.armed !== prior.armed;
      if (priorWarningsMissing || priorClosesMissing || pendingDropped || lastTouchLost || armedDrifted) {
        hysteresisDrifts.push(key);
      }
    } else {
      resetGenerations.push(key);
    }
  }
  const afterById = new Map(after.notices.map(n => [n.id, n]));
  const lostReceipts: string[] = [];
  for (const prior of before.notices) {
    const next = afterById.get(prior.id);
    if (!next || next.generation !== prior.generation || next.channels.lead !== prior.channels.lead
      || (prior.channels.telegram !== "pending" && next.channels.telegram !== prior.channels.telegram)) {
      lostReceipts.push(prior.id);
    }
  }
  return {
    ok: errors.length === 0 && resetGenerations.length === 0 && unexpectedRemovals.length === 0
      && lostReceipts.length === 0 && hysteresisDrifts.length === 0,
    evaluated: true,
    preservedGenerations, resetGenerations, retiredExpired, unexpectedRemovals,
    lostReceipts, hysteresisDrifts, newNotices, errors, evaluatedState: after,
  };
}

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync, openSync, closeSync, fstatSync, constants } from "node:fs";
import { join } from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { config } from "../config";
import { cachedDataOnly } from "./access";
import { sessionClock, expectedHistorySessions } from "./volume";

// Desk-owned daily OHLCV is authoritative per symbol; legacy OML files remain a fallback.
// Never splice histories with different corporate-action/adjustment bases during migration.
// Scanner reads cache the last 400 sessions; history and provenance remain on disk.

export type Bar = { date: string; open?: number; high?: number; low?: number; close: number; volume?: number;
  complete?: boolean; volumeComplete?: boolean;
  provenance?: { source: string; fetchedAt?: string; adjustment?: string; currency?: string; session?: string; volumeBasis?: string; calendar?: "venue_unverified" } };

/** A request boundary, not a holiday calendar or evidence of venue completeness.
 * Keep the existing conservative 17:00 NY publication guard; do not skip NY holidays
 * for foreign contracts, whose venues may be open on those dates. */
export function nonUSQueryThrough(now = new Date().toISOString()) {
  const clock = sessionClock(now);
  let day = clock.minute >= 17 * 60 ? clock.date : new Date(Date.parse(`${clock.date}T12:00:00Z`) - 864e5).toISOString().slice(0, 10);
  while ([0, 6].includes(new Date(`${day}T12:00:00Z`).getUTCDay())) day = new Date(Date.parse(`${day}T12:00:00Z`) - 864e5).toISOString().slice(0, 10);
  return day;
}
export const nonUSHistory = (rows: Bar[]) => rows.some(b => b.provenance?.calendar === "venue_unverified" || (!!b.provenance?.currency && b.provenance.currency !== "USD"));
const KEEP = 400;
// Version 1 caches contain fabricated OHLC/volume; rebuild them even when the source is unchanged.
const CACHE_VERSION = 4;
const price = (x: unknown) => typeof x === "number" && Number.isFinite(x) && x > 0 ? x : undefined;
const observedVolume = (x: unknown) => typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : undefined;
const memo = new Map<string, { fingerprint: string; bars: Bar[] }>();
const historyReads = new AsyncLocalStorage<{
  files: Map<string, { fingerprint: string; rows: Bar[] }>;
  statuses: Map<string, ReturnType<typeof uncachedBarHistoryStatus>>;
}>();
/** Reuse history evidence within one calculation, never across page requests. */
export function withBarHistoryCache<T>(fn: () => T): T {
  return historyReads.getStore() ? fn() : historyReads.run({ files: new Map(), statuses: new Map() }, fn);
}
function historyFingerprint(files: string[]) {
  return files.map(file => { const s = statSync(file); return [file, s.mtimeMs, s.ctimeMs, s.size]; });
}

const historyDir = () => join(config().omlDir, "data", "market-history");
export const deskHistoryDir = (dataDir?: string) => join(dataDir ?? config().dataDir, "market-history");

/** Same symbol spelling as legacy files, without allowing paths outside the store. */
export function deskBarFile(symbol: string, dataDir?: string) {
  if (!/^[A-Za-z0-9][A-Za-z0-9 .^/\-]{0,31}$/.test(symbol)) throw new Error("Invalid bar symbol.");
  return join(deskHistoryDir(dataDir), `${symbol.toLowerCase().replace(/[^a-z0-9.-]/g, "-")}.json`);
}
function fileIn(dir: string, symbol: string): string | undefined {
  const s = symbol.trim().toLowerCase();
  for (const name of [s, s.replace(/[./ ]/g, "-"), s.replace(/[./ ]/g, "")]) {
    if (name.includes("/") || name === "." || name === "..") continue;
    const file = join(dir, `${name}.json`); if (existsSync(file)) return file;
  }
  return undefined;
}
function sources(symbol: string) {
  return [fileIn(deskHistoryDir(), symbol), fileIn(historyDir(), symbol)].filter((f): f is string => !!f);
}
function readBars(file: string): Bar[] {
  const cache = historyReads.getStore()?.files;
  const fingerprint = cache ? JSON.stringify(historyFingerprint([file])) : undefined;
  const hit = cache?.get(file);
  if (hit && hit.fingerprint === fingerprint) return hit.rows;
  type StoredBar = Partial<Bar> & { partial?: boolean };
  const raw = JSON.parse(readFileSync(file, "utf8")) as { series?: { TRADES?: StoredBar[] }; meta?: { source?: string; perSeriesStatus?: { TRADES?: { source?: string; fetchedAt?: string } } } };
  const status = raw.meta?.perSeriesStatus?.TRADES;
  const rows = (raw.series?.TRADES ?? []).filter((b): b is StoredBar & { date: string; close: number } =>
    typeof b.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(b.date) && price(b.close) !== undefined)
    .map((b): Bar => {
      const provenance = { ...b.provenance, source: b.provenance?.source ?? status?.source ?? raw.meta?.source ?? "local-history-unknown",
        adjustment: b.provenance?.adjustment ?? "unknown", session: b.provenance?.session ?? "unknown" };
      const fetchedAt = b.provenance?.fetchedAt ?? status?.fetchedAt;
      if (fetchedAt) provenance.fetchedAt = fetchedAt;
      // The legacy producer marked partial rows correctly; never lose that evidence in the reader.
      // A fetch before 17:00 NY also cannot certify that same day's delayed candle as settled.
      let premature = false;
      if (fetchedAt && Number.isFinite(Date.parse(fetchedAt))) {
        const clock = sessionClock(fetchedAt);
        premature = b.date > clock.date || (b.date === clock.date && clock.minute < 17 * 60);
      }
      const complete = b.complete !== false && b.partial !== true && !(b.volumeComplete === false && observedVolume(b.volume) !== undefined) && !premature;
      return { date: b.date, open: price(b.open), high: price(b.high), low: price(b.low), close: b.close,
        volume: observedVolume(b.volume), complete, volumeComplete: complete && b.volumeComplete !== false && observedVolume(b.volume) !== undefined, provenance };
    }).sort((a, b) => a.date.localeCompare(b.date));
  if (cache) cache.set(file, { fingerprint: fingerprint!, rows });
  return rows;
}
/** Coverage evidence includes partial observations; closing-price consumers use historyBars/bars. */
export function barHistoryStatus(symbol: string, sessions?: string[]) {
  const cache = historyReads.getStore()?.statuses;
  if (!cache) return uncachedBarHistoryStatus(symbol, sessions);
  // Include both stores and the benchmark: fallback selection and expected
  // sessions can change when any source is replaced during the calculation.
  let key: string;
  try { key = JSON.stringify([symbol, historyFingerprint(sources(symbol)),
    sessions ?? historyFingerprint(sources(config().benchmark))]); }
  catch { return uncachedBarHistoryStatus(symbol, sessions); }
  const hit = cache.get(key);
  if (hit) return hit;
  const status = uncachedBarHistoryStatus(symbol, sessions);
  cache.set(key, status);
  return status;
}
function uncachedBarHistoryStatus(symbol: string, sessions: string[] = historyBars(config().benchmark).map(b => b.date)) {
  const { file, rows, complete, incompleteCoverage } = selectHistory(symbol);
  if (file) {
    const dates = new Set(complete.map(b => b.date));
    const coverageFrom = fileCoverageFrom(file) ?? rows[0]!.date;
    const foreign = nonUSHistory(complete);
    return { asOf: complete.at(-1)!.date, firstDate: complete[0]!.date, coverageFrom, completeBars: complete.length,
      // Only when a skipped source had rows: an empty list on every symbol answer is noise.
      incompleteDates: rows.filter(b => b.complete === false).map(b => b.date), ...(incompleteCoverage.length ? { incompleteCoverage } : {}),
      missingSessions: foreign ? [] : expectedHistorySessions(sessions, undefined, coverageFrom).filter(d => d >= coverageFrom && !dates.has(d)),
      ...(foreign ? { calendarVerified: false, expectedThrough: null, calendarBasis: "Non-US venue calendar unavailable; New York dates are not its expected sessions." } : {}),
      sources: [...new Set(complete.map(b => b.provenance!.source))],
      adjustmentBases: [...new Set(complete.map(b => b.provenance!.adjustment))],
      latest: complete.at(-1)! };
  }
  return { asOf: null, firstDate: null, completeBars: 0, incompleteDates: [], missingSessions: expectedHistorySessions(sessions),
    sources: [], adjustmentBases: [], latest: null, ...(incompleteCoverage.length ? { incompleteCoverage } : {}) };
}
/** Owned history only: the collector must backfill missing owned dates, not depend on OML. */
export function deskHistoryBars(symbol: string, dataDir?: string): Bar[] {
  const file = fileIn(deskHistoryDir(dataDir), symbol); return file ? readBars(file) : [];
}

export type SavedBarEvidence = { date: string; close: number; rawComplete: boolean | null; rawPartial: boolean | null;
  rawVolumeComplete: boolean | null; provenance: { source: string | null; fetchedAt: string | null; adjustment: string | null;
    currency: string | null; session: string | null; calendar: string | null } };
/** Observe raw presence from one selected history, never normalized cache completion. */
export function savedBarEvidence(symbol: string, ownedOnly = false, dataDir?: string): { source: "owned" | "legacy" | null; rows: SavedBarEvidence[] } {
  deskBarFile(symbol, dataDir); // Existing symbol/path validation; this does not create a file.
  const ownDir = deskHistoryDir(dataDir);
  const selected = (ownedOnly || dataDir !== undefined)
    ? [fileIn(ownDir, symbol)].filter((f): f is string => !!f)
    : sources(symbol);
  for (const file of selected) {
    try {
      // Match the existing whole-history source choice, without inheriting its complete bit.
      if (!readBars(file).some(b => b.complete !== false)) continue;
      const raw = JSON.parse(readFileSync(file, "utf8")), status = raw.meta?.perSeriesStatus?.TRADES;
      const text = (v: unknown): string | null => typeof v === "string" && !!v ? v : null;
      const rows: SavedBarEvidence[] = (raw.series?.TRADES ?? []).filter((b: any) => typeof b.date === "string" && price(b.close) !== undefined)
        .map((b: any) => ({ date: b.date, close: b.close, rawComplete: typeof b.complete === "boolean" ? b.complete : null,
          rawPartial: typeof b.partial === "boolean" ? b.partial : null, rawVolumeComplete: typeof b.volumeComplete === "boolean" ? b.volumeComplete : null,
          provenance: { source: text(b.provenance?.source) ?? text(status?.source), fetchedAt: text(b.provenance?.fetchedAt) ?? text(status?.fetchedAt),
            adjustment: text(b.provenance?.adjustment), currency: text(b.provenance?.currency), session: text(b.provenance?.session), calendar: text(b.provenance?.calendar) } }));
      return { source: file.startsWith(ownDir + "/") ? "owned" : "legacy", rows };
    } catch { /* Same whole-file fallback boundary; no partial-row splice. */ }
  }
  return { source: null, rows: [] };
}
export type SavedPageHistory = { file: string | null; symbol: string; scopeMatches: boolean; currency: string | null;
  contract: { symbol?: string; secType?: string; currency?: string; conId?: number; primaryExch?: string } | null;
  rows: (SavedBarEvidence & { open: number | null; high: number | null; low: number | null })[] };
/** G's observational seam: one original source, literal flags, OHLC and native metadata. */
export function savedPageHistory(symbol: string): SavedPageHistory {
  deskBarFile(symbol);
  for (const file of sources(symbol)) {
    let fd: number | undefined;
    try {
      fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const s = fstatSync(fd); if (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid?.() || s.size > 12 * 1024 * 1024) throw new Error("Saved history unavailable.");
      const raw = JSON.parse(readFileSync(fd, "utf8")), status = raw.meta?.perSeriesStatus?.TRADES;
      if (!Array.isArray(raw.series?.TRADES) || raw.series.TRADES.length > 20000) throw new Error("Saved history unavailable.");
      const text = (v: unknown) => typeof v === "string" && !!v ? v : null;
      return { file, symbol, scopeMatches: (raw.symbol ?? raw.meta?.symbol) === symbol, currency: text(raw.meta?.currency), contract: raw.meta?.contract ?? null,
        rows: raw.series.TRADES.map((b: any) => ({ date: b.date, close: b.close, open: price(b.open) ?? null, high: price(b.high) ?? null, low: price(b.low) ?? null,
          rawComplete: typeof b.complete === "boolean" ? b.complete : null, rawPartial: typeof b.partial === "boolean" ? b.partial : null,
          rawVolumeComplete: typeof b.volumeComplete === "boolean" ? b.volumeComplete : null,
          provenance: { source: text(b.provenance?.source) ?? text(status?.source), fetchedAt: text(b.provenance?.fetchedAt) ?? text(status?.fetchedAt),
            adjustment: text(b.provenance?.adjustment), currency: text(b.provenance?.currency), session: text(b.provenance?.session), calendar: text(b.provenance?.calendar) } })) };
    } catch { /* Whole source fallback only; never repair a row from another history. */ }
    finally { if (fd !== undefined) closeSync(fd); }
  }
  return { file: null, symbol, scopeMatches: false, currency: null, contract: null, rows: [] };
}
/** Keep the requested history boundary even if a provider omits its first sessions. */
export function historyCoverageFrom(symbol: string): string | undefined {
  for (const file of sources(symbol)) {
    try {
      const from = fileCoverageFrom(file);
      if (from) return from;
      const first = readBars(file)[0]?.date;
      if (first) return first;
    } catch { /* try the legacy fallback */ }
  }
}
function fileCoverageFrom(file: string): string | undefined {
  try {
    const from = JSON.parse(readFileSync(file, "utf8")).meta?.coverageFrom;
    return typeof from === "string" && /^\d{4}-\d{2}-\d{2}$/.test(from) ? from : undefined;
  } catch { return undefined; }
}
/** Before the open, Yahoo's chartPreviousClose can be one session behind, distorting the quoted daily move.
 * A quoted previous close that equals the saved close one session before the newest
 * saved close ahead of the quote's day is that lag, and the newest saved close is the real basis. A
 * previous close matching neither stays, so a saved history missing the last session never overrules
 * a correct quote. Futures keep the site's roll-aware handling instead. */
export function sessionBehind(previousClose: number | undefined, previous?: { close: number }, before?: { close: number }) {
  return !!(typeof previousClose === "number" && previousClose > 0 && previous && before
    && Math.abs(previousClose / previous.close - 1) > .0005 && Math.abs(previousClose / before.close - 1) <= .0005);
}
/** The saved close to use as an equity quote's previous close on quoteDay: the quoted one unless it is a session behind. */
export function settledPreviousClose(symbol: string, previousClose: number | undefined, quoteDay: string) {
  const saved = bars(symbol), i = saved.findLastIndex(b => b.date < quoteDay);
  return i >= 1 && sessionBehind(previousClose, saved[i], saved[i - 1]) ? saved[i]!.close : previousClose;
}
export function bars(symbol: string): Bar[] {
  const files = sources(symbol); if (!files.length) return [];
  const fingerprint = JSON.stringify(files.map((file) => { const stat = statSync(file); return [file, stat.mtimeMs, stat.ctimeMs, stat.size]; }));
  const key = symbol.toUpperCase(), hit = memo.get(key);
  if (hit?.fingerprint === fingerprint) return hit.bars;
  const cacheFile = join(config().dataDir, "cache", "bars", deskBarFile(symbol).split("/").pop()!);
  if (existsSync(cacheFile)) {
    try {
      const c = JSON.parse(readFileSync(cacheFile, "utf8")) as { version?: number; fingerprint?: string; bars: Bar[] };
      if (c.version === CACHE_VERSION && c.fingerprint === fingerprint) { memo.set(key, { fingerprint, bars: c.bars }); return c.bars; }
    } catch {}
  }
  const out = historyBars(symbol).slice(-KEEP);
  if (!cachedDataOnly()) writeFileSync(cacheFile, JSON.stringify({ version: CACHE_VERSION, fingerprint, bars: out }));
  memo.set(key, { fingerprint, bars: out }); return out;
}
/** Full owned history, or a valid legacy file if the owned file is absent/unreadable. */
export function historyBars(symbol: string): Bar[] {
  return selectHistory(symbol).complete;
}
/** Price readers and their metadata choose one complete series together. Partial-only
 * sources remain coverage evidence and cannot describe another source's closes. */
function selectHistory(symbol: string) {
  const incompleteCoverage: { status: "incomplete"; dates: string[]; sources: string[]; adjustmentBases: (string | undefined)[] }[] = [];
  for (const file of sources(symbol)) {
    try {
      const rows = readBars(file), complete = rows.filter(b => b.complete !== false);
      if (complete.length) return { file, rows, complete, incompleteCoverage };
      if (rows.length) incompleteCoverage.push({ status: "incomplete", dates: rows.map(b => b.date),
        sources: [...new Set(rows.map(b => b.provenance!.source))], adjustmentBases: [...new Set(rows.map(b => b.provenance!.adjustment))] });
    } catch { /* try the legacy fallback */ }
  }
  return { file: undefined, rows: [], complete: [], incompleteCoverage };
}
/** Union of the owned store and optional legacy fallback. */
export function allSymbols(): string[] {
  const dirs = [deskHistoryDir(), historyDir()].filter(existsSync);
  if (!dirs.length) throw new Error("No local market data: run scripts/collect-bars.sh, or supply legacy omlDir/data/market-history.");
  return [...new Set(dirs.flatMap((dir) => readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5).toUpperCase())))].sort();
}

/** The latest settled session in the store, judged by the benchmark's last bar. */
export function lastSession(): string {
  return bars(config().benchmark).at(-1)?.date ?? "unknown";
}

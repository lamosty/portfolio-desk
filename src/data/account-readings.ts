import { chmodSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { config } from "../config";
import type { LiveFill, LiveSnapshot } from "./ibkr";
import { sessionClock } from "./volume";
import { restingOrdersSchema } from "./resting-orders";

const option = z.object({ underlying: z.string(), right: z.string(), strike: z.number(), expiry: z.string(), multiplier: z.number() });
const reading = z.object({ account: z.string().optional(), fetchedAt: z.iso.datetime(), accounts: z.number().int().positive(),
  baseCurrency: z.string(), netLiquidation: z.number(), netLiquidationAvailable: z.boolean().optional(), totalCash: z.number(),
  cashByCurrency: z.record(z.string(), z.number()).optional(), excessLiquidity: z.number().optional(),
  fx: z.record(z.string(), z.number()), positions: z.array(z.object({ symbol: z.string(), conId: z.number().optional(),
    exchange: z.string().optional(), primaryExchange: z.string().optional(), secType: z.string(), currency: z.string(), quantity: z.number(),
    marketPrice: z.number(), marketValue: z.number(), avgCost: z.number(), unrealizedPnl: z.number(), option: option.optional() })),
  restingOrders: restingOrdersSchema.optional(),
  fills: z.array(z.object({ execId: z.string().optional(), conId: z.number().optional(), time: z.string(), symbol: z.string(), underlying: z.string(), secType: z.string(), side: z.string(),
    quantity: z.number(), price: z.number(), currency: z.string(),
    multiplier: z.number().optional(), putCall: z.enum(["C", "P"]).optional(), strike: z.number().optional(), expiry: z.string().optional(),
    action: z.enum(["trade", "bust", "correction"]).optional(), cancelsExecId: z.string().optional(), assignmentLeg: z.boolean().optional() })) });
const dir = (dataDir?: string) => join(dataDir ?? config().dataDir, "account-readings");

function readingFiles(root: string, from: string, through = "9999") {
  if (!existsSync(root)) return [];
  return readdirSync(root).filter(n => /^\d{4}-\d{2}-\d{2}T.*Z\.json$/.test(n) && n >= from && n.slice(0, 10) <= through).sort();
}

// A reading is written once (temp file, then a hard link) and never rewritten, yet every
// site visit and standing-plan read walks all of them. With one more every five minutes,
// reading and validating them again would slow every visit to the first page. Parsed
// readings are kept per file, checked against its size and change time, and frozen so that no caller can alter the shared copy. A file that fails to parse
// is not kept, so it is read again next time.
const parsedReadings = new Map<string, { size: number; mtimeMs: number; snapshot: LiveSnapshot | undefined }>();
const freeze = <T>(value: T): T => {
  if (value && typeof value === "object" && !Object.isFrozen(value)) { Object.freeze(value); for (const v of Object.values(value)) freeze(v); }
  return value;
};

function readArchivedReading(root: string, name: string): LiveSnapshot | undefined {
  const file = join(root, name), stat = statSync(file), kept = parsedReadings.get(file);
  if (kept && kept.size === stat.size && kept.mtimeMs === stat.mtimeMs) return kept.snapshot;
  const parsed = reading.parse(JSON.parse(readFileSync(file, "utf8")));
  const snapshot = name === `${parsed.fetchedAt.replaceAll(":", "-")}.json` ? freeze(parsed) as LiveSnapshot : undefined;
  parsedReadings.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, snapshot });
  return snapshot;
}

/** Called only after the entire broker read passes withIBKRClient's connectivity guard. */
export function keepAccountReading(snapshot: LiveSnapshot): void {
  reading.parse(snapshot);
  mkdirSync(dir(), { recursive: true, mode: 0o700 }); chmodSync(dir(), 0o700);
  const file = join(dir(), `${snapshot.fetchedAt.replaceAll(":", "-")}.json`), temp = `${file}.${crypto.randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(snapshot), { mode: 0o600, flag: "wx" });
  try { linkSync(temp, file); chmodSync(file, 0o600); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  finally { unlinkSync(temp); }
}

/** The pin wins; otherwise only a retained statement's unambiguous identity establishes scope. */
export function establishedAccount(statementAccount?: string, scopedRoot = false): string | undefined {
  if (scopedRoot) return statementAccount;
  return config().ibkr.account || statementAccount;
}

export type AccountReadingReadOpts = { dataDir?: string; warnOnCorrupt?: boolean; nowMs?: number };

/** Read newest first so the ordinary last-reading path keeps its short circuit. */
function* accountReadingRows(statementAccount?: string, warnings?: string[], from = "", through = "9999", opts?: AccountReadingReadOpts): Generator<LiveSnapshot> {
  // A New York day can extend into the following UTC date used by the filenames.
  const root = dir(opts?.dataDir), files = readingFiles(root, from, through).reverse();
  if (!files.length) return;
  const account = establishedAccount(statementAccount, opts?.dataDir !== undefined);
  if (!account) {
    warnings?.push("Saved live reading ignored: no unambiguous account identity is established.");
    return;
  }
  const nowMs = opts?.nowMs ?? Date.now();
  for (const name of files) {
    try {
      const s = readArchivedReading(root, name);
      if (!s) {
        if (opts?.warnOnCorrupt) warnings?.push(`Saved live reading ignored: filename ${name} does not match fetchedAt.`);
        continue;
      }
      if (s.account !== account) {
        const warning = "Saved live reading ignored: account identity does not match.";
        if (!warnings?.includes(warning)) warnings?.push(warning);
        continue;
      }
      if (Date.parse(s.fetchedAt) > nowMs) continue;
      yield s;
    } catch {
      /* An incomplete/corrupt record cannot certify a live reading. */
      if (opts?.warnOnCorrupt) warnings?.push(`Saved live reading ignored: corrupt or unreadable file ${name}.`);
    }
  }
}

/** Validated readings for one established account, in chronological order. */
export function savedAccountReadings(statementAccount?: string, from?: string, utcThrough?: string, opts?: AccountReadingReadOpts): LiveSnapshot[] {
  return [...accountReadingRows(statementAccount, undefined, from, utcThrough, opts)].reverse();
}

export function lastAccountReading(statementAccount?: string, warnings?: string[], opts?: AccountReadingReadOpts): LiveSnapshot | undefined {
  return accountReadingRows(statementAccount, warnings, "", "9999", opts).next().value;
}

// Native primary-listing codes already recognized by the desk's US price fallback.
// SMART is a routing venue; absent/foreign primary listings do not establish a US session.
const US_PRIMARY_LISTINGS = new Set(["NASDAQ", "NYSE", "ARCA", "AMEX", "BATS", "IEX", "ISLAND"]);
export function isUSPrimaryListing(primaryExchange?: string): boolean {
  return US_PRIMARY_LISTINGS.has(primaryExchange?.trim().toUpperCase() ?? "");
}

export const statementDate = (date: string) => date.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3").slice(0, 10);
/** A completed statement covers its full reporting day, including after-hours activity.
 * An intraday/after-close reading cannot establish that it follows same-day coverage. */
export function readingNewerThanStatement(s: LiveSnapshot, asOf?: string): boolean {
  if (!asOf) return true;
  const clock = sessionClock(s.fetchedAt), date = statementDate(asOf);
  return clock.date > date;
}

// The same fill appears in every reading of its day, so the site converted the same few
// hundred times thousands of times per visit, each with a new time-zone
// formatter. The answer depends only on the text: keep it.
const fillInstants = new Map<string, string | null>();
const zoneClocks = new Map<string, Intl.DateTimeFormat>();
/** IB execution timestamps carry an explicit IANA zone, or use YYYYMMDD-HH:mm:ss UTC.
 * A local wall clock without a zone cannot establish a New York trading date. */
export function readingFillInstant(fill: Pick<LiveFill, "time">): string | null {
  let at = fillInstants.get(fill.time);
  if (at !== undefined) return at;
  at = fillInstantOf(fill.time);
  if (fillInstants.size >= 200_000) fillInstants.clear();
  fillInstants.set(fill.time, at);
  return at;
}

function fillInstantOf(time: string): string | null {
  if (/[T ]\d{2}:\d{2}.*(?:Z|[+-]\d{2}:?\d{2})$/.test(time) && Number.isFinite(Date.parse(time))) return new Date(time).toISOString();
  const m = time.match(/^(\d{4})(\d{2})(\d{2})([ -])(\d{2}):(\d{2}):(\d{2})(?:\s+(\S+))?$/);
  if (!m) return null;
  const zone = m[8] ?? (m[4] === "-" ? "UTC" : undefined);
  if (!zone) return null;
  const wall = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[5]), Number(m[6]), Number(m[7]));
  if (new Date(wall).toISOString() !== `${m[1]}-${m[2]}-${m[3]}T${m[5]}:${m[6]}:${m[7]}.000Z`) return null;
  try {
    const clock = zoneClocks.get(zone) ?? new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
    zoneClocks.set(zone, clock);
    const local = (at: number) => {
      const p = Object.fromEntries(clock.formatToParts(new Date(at)).map(p => [p.type, p.value]));
      return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
    };
    let at = wall;
    for (let i = 0; i < 3; i++) at += wall - local(at);
    // Reject nonexistent or ambiguous DST wall clocks rather than invent their instant.
    if (local(at) !== wall || local(at - 3600e3) === wall || local(at + 3600e3) === wall) return null;
    return new Date(at).toISOString();
  } catch { return null; }
}

export function readingFillDate(fill: LiveFill): string | null {
  const at = readingFillInstant(fill);
  return at ? sessionClock(at).date : null;
}

export function datedReadingFills(s: LiveSnapshot) {
  return s.fills.map(fill => {
    const date = readingFillDate(fill);
    return { ...fill, date, ...(!date ? { dateUnavailable: "Execution timezone or timestamp unavailable; trading date unknown." } : {}) };
  });
}

type DatedFill = ReturnType<typeof datedReadingFills>[number];
const fillCache = new Map<string, { signature: string; account?: string; fetchedAt?: string; fills: DatedFill[] }>();

/** Only consumers of recent executions scan their archive. Keep the projection, so a
 * view refresh reads full JSON only for a new or changed file. */
export function recentAccountFills(latest: LiveSnapshot, from: string) {
  const root = dir(), account = establishedAccount(latest.account), now = new Date().toISOString();
  const latestName = `${latest.fetchedAt.replaceAll(":", "-")}.json`;
  const names = new Set(readingFiles(root, from, now.slice(0, 10)));
  for (const path of fillCache.keys()) if (!path.startsWith(`${root}/`) || !names.has(path.slice(root.length + 1))) fillCache.delete(path);
  const projections: { fetchedAt: string; fills: DatedFill[] }[] = [];
  let foundLatest = false;
  if (account) for (const name of names) {
    const path = join(root, name);
    try {
      const s = statSync(path), signature = `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
      let row = fillCache.get(path);
      if (row?.signature !== signature) {
        let saved: ReturnType<typeof readArchivedReading>;
        try { saved = name === latestName ? latest : readArchivedReading(root, name); } catch { /* Keep an invalid file out until it changes. */ }
        row = { signature, account: saved?.account, fetchedAt: saved?.fetchedAt, fills: saved ? datedReadingFills(saved) : [] };
        fillCache.set(path, row);
      }
      if (row.account === account && row.fetchedAt && row.fetchedAt <= now) {
        projections.push({ fetchedAt: row.fetchedAt, fills: row.fills });
        if (name === latestName) foundLatest = true;
      }
    } catch { /* The file may have disappeared after scanning the archive. */ }
  }
  // Preserve the live witness when archiving failed or the latest book predates the window.
  if (!foundLatest) projections.push({ fetchedAt: latest.fetchedAt, fills: datedReadingFills(latest) });
  return mergeReadingFills(projections.sort((a, b) => a.fetchedAt.localeCompare(b.fetchedAt)).map(row => row.fills));
}

/** Keep each native execution once. For legacy readings, retain the greatest observed
 * multiplicity of an identical row rather than counting every replay as a new trade. */
export function combinedReadingFills(readings: LiveSnapshot[]) {
  return mergeReadingFills(readings.map(datedReadingFills));
}

const legacyFillKeys = new WeakMap<DatedFill, string>();
function mergeReadingFills(readings: DatedFill[][]) {
  const combined = new Map<string, DatedFill>();
  for (const fills of readings) {
    const counts = new Map<string, number>();
    for (const fill of fills) {
      if (fill.execId) {
        const key = `id:${fill.execId}`;
        if (fill.date || !combined.get(key)?.date) combined.set(key, fill);
        continue;
      }
      let row = legacyFillKeys.get(fill);
      if (row === undefined) {
        row = JSON.stringify([readingFillInstant(fill) ?? fill.time, fill.conId, fill.symbol, fill.underlying, fill.secType, fill.side, fill.quantity, fill.price, fill.currency]);
        legacyFillKeys.set(fill, row);
      }
      const occurrence = (counts.get(row) ?? 0) + 1;
      counts.set(row, occurrence);
      combined.set(`legacy:${row}:${occurrence}`, fill);
    }
  }
  return [...combined.values()];
}

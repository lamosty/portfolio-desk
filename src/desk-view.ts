import { osFlock } from "./flock";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, openSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { ownedText, safeRoot } from "./idea-journal";

export const DESK_VIEW_FILE = "desk-view.json";
export const DESK_VIEW_LOCK_FILE = "desk-view.lock";

export class DeskViewBusyError extends Error {
  constructor(message = "Desk view store lock is busy.") { super(message); }
}

const sleepSync = (ms: number) => { if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;

function openOwnedLockFile(dir: string, filename: string): number {
  const lockPath = join(dir, filename);
  if (existsSync(lockPath)) {
    const st = lstatSync(lockPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`${filename} must be a regular owned file.`);
    }
  }
  const fd = openSync(lockPath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid?.()) {
      throw new Error(`${filename} is not an owned regular file.`);
    }
    return fd;
  } catch (e) {
    closeSync(fd);
    throw e;
  }
}

/** Exclusive interprocess OS flock on desk-view.lock; released automatically by the kernel on crash. */
export function withDeskViewLock<T>(root: string, fn: () => T, waitMs = 3000): T {
  const dir = safeRoot(root);
  const fd = openOwnedLockFile(dir, DESK_VIEW_LOCK_FILE);
  const deadline = performance.now() + Math.max(0, waitMs);
  try {
    while (osFlock(fd, LOCK_EX | LOCK_NB) !== 0) {
      if (performance.now() >= deadline) throw new DeskViewBusyError(`${DESK_VIEW_LOCK_FILE} is busy.`);
      sleepSync(10);
    }
    try { return fn(); } finally { osFlock(fd, LOCK_UN); }
  } finally { closeSync(fd); }
}

const validDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(s => {
  try { return new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s; } catch { return false; }
}, "Invalid calendar date");
const validIso = z.string().refine(s => Number.isFinite(Date.parse(s)) && /(?:Z|[+-]\d{2}:\d{2})$/.test(s), "Invalid timestamp");
const symbolText = z.string().regex(/^[A-Z0-9^][A-Z0-9.^=\-]{0,31}$/);
const shortLine = (max = 240) => z.string().min(1).max(max).refine(s => !/[\r\n]/.test(s), "Must be one line");

export const deskViewHoldingSchema = z.object({
  symbol: symbolText,
  stance: z.enum(["hold", "add", "trim"]),
  test: shortLine(260).optional(),
  testDate: validDate.optional(),
  /** Whether the company has announced the date. Without a mark the date reads as estimated. Releases before this field
   * refuse a store that holds it, so it is written only once the rollback release can read it too. */
  testDateStatus: z.enum(["confirmed", "estimated"]).optional(),
}).strict();

export const deskViewSignSchema = z.object({
  id: shortLine(64),
  on: z.boolean(),
  summary: shortLine(240),
  symbols: z.array(symbolText).min(1).max(60),
  updatedAt: validDate,
  name: shortLine(120).optional(),
  since: validDate.optional(),
  tripped: shortLine(260).optional(),
  clears: shortLine(260).optional(),
  source: shortLine(260).optional(),
}).strict();

export const deskViewOutsideSchema = z.object({
  id: shortLine(96),
  kind: z.enum(["date", "event", "results"]).optional(),
  date: validDate.optional(),
  from: validDate.optional(),
  to: validDate.optional(),
  title: shortLine(180),
  who: shortLine(120).optional(),
  what: shortLine(200).optional(),
  status: z.enum(["confirmed", "expected", "window"]).optional(),
  symbol: symbolText.optional(),
  symbols: z.array(symbolText).min(1).max(30).optional(),
  bears: z.array(symbolText).min(1).max(20).optional(),
  bet: shortLine(64).optional(),
  source: z.string().url(),
  read: validDate,
}).strict().superRefine((o, ctx) => {
  if (!(o.bears !== undefined && o.bears.length > 0) && !o.bet) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Outside date must name bears[] or bet" });
  }
  if (o.kind === "results") {
    if (!o.symbol && !o.symbols?.length) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Outside results entry must include symbol or symbols[]" });
  } else if (!o.date && !(o.from && o.to && o.from <= o.to)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Outside date entry must include date or valid from..to window" });
  }
});

export const deskViewResultSchema = z.object({
  asOf: validDate,
  weekPct: z.number().finite(),
  ytdPct: z.number().finite(),
  sp500WeekPct: z.number().finite(),
  sp500YtdPct: z.number().finite(),
  ndxWeekPct: z.number().finite(),
  ndxYtdPct: z.number().finite(),
}).strict();

export const deskViewSchema = z.object({
  version: z.literal(1),
  updatedAt: validIso,
  view: z.object({
    asOf: validDate,
    risk: shortLine(200),
    fact: shortLine(260),
    nextEuro: shortLine(200),
  }).strict(),
  holdings: z.array(deskViewHoldingSchema),
  signs: z.array(deskViewSignSchema),
  outside: z.array(deskViewOutsideSchema),
  result: deskViewResultSchema.optional(),
}).strict().superRefine((dv, ctx) => {
  const unique = <T>(name: string, rows: T[], keyOf: (row: T) => string) => {
    const seen = new Set<string>();
    for (let i = 0; i < rows.length; i++) {
      const k = keyOf(rows[i]!);
      if (seen.has(k)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [name, i], message: `Duplicate ${name} key "${k}".` });
      seen.add(k);
    }
  };
  unique("holdings", dv.holdings, r => r.symbol);
  unique("signs", dv.signs, r => r.id);
  unique("outside", dv.outside, r => r.id);
});

export type DeskView = z.infer<typeof deskViewSchema>;
export type DeskViewHolding = z.infer<typeof deskViewHoldingSchema>;
export type DeskViewSign = z.infer<typeof deskViewSignSchema>;
export type DeskViewOutside = z.infer<typeof deskViewOutsideSchema>;
export type DeskViewResult = z.infer<typeof deskViewResultSchema>;
export type ReadDeskViewResult = { ok: true; data: DeskView; generation: string } | { ok: false; error: string };

/** Owned atomic JSON write (0600, O_NOFOLLOW, fsync file, atomic rename, fsync parent dir). */
export function writeOwnedJsonAtomic(root: string, filename: string, payload: string) {
  const dir = safeRoot(root);
  const tmp = join(dir, `.${filename}.${process.pid}.${crypto.randomUUID()}.tmp`);
  const target = join(dir, filename);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid?.()) throw new Error("Temp file is not an owned regular file.");
    writeFileSync(fd, payload, "utf8");
    fsyncSync(fd);
  } finally { closeSync(fd); }
  renameSync(tmp, target);
  const dfd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(dfd); } finally { closeSync(dfd); }
}

export function readDeskView(root: string): ReadDeskViewResult {
  try {
    const dir = safeRoot(root), file = join(dir, DESK_VIEW_FILE);
    if (!existsSync(file)) return { ok: false, error: "desk-view.json is missing." };
    const text = ownedText(file);
    return { ok: true, data: deskViewSchema.parse(JSON.parse(text)), generation: new Bun.CryptoHasher("sha256").update(text).digest("hex") };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "desk-view.json could not be read." };
  }
}

export function writeDeskView(root: string, view: DeskView): DeskView {
  const valid = deskViewSchema.parse(view);
  writeOwnedJsonAtomic(root, DESK_VIEW_FILE, JSON.stringify(valid) + "\n");
  return valid;
}

export function writeDeskViewLocked(root: string, view: DeskView, waitMs = 3000, expectedGeneration?: string): DeskView {
  return withDeskViewLock(root, () => {
    const file = join(safeRoot(root), DESK_VIEW_FILE);
    let exists = false;
    try { lstatSync(file); exists = true; }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    if (exists || expectedGeneration !== undefined) {
      const current = readDeskView(root);
      if (!current.ok || expectedGeneration === undefined || current.generation !== expectedGeneration) {
        throw new Error("Desk view already exists or its generation changed; read it again before replacing it.");
      }
    }
    return writeDeskView(root, view);
  }, waitMs);
}

export function updateDeskView(
  root: string,
  mutate: (current: DeskView) => DeskView,
  opts: { waitMs?: number } = {},
): DeskView {
  return withDeskViewLock(root, () => {
    const cur = readDeskView(root);
    if (!cur.ok) throw new Error(`Cannot update ${DESK_VIEW_FILE}: ${cur.error}`);
    const next = deskViewSchema.parse(mutate(structuredClone(cur.data)));
    writeOwnedJsonAtomic(root, DESK_VIEW_FILE, JSON.stringify(next) + "\n");
    return next;
  }, opts.waitMs ?? 3000);
}

export function setDeskViewStance(
  current: DeskView,
  patch: Partial<DeskView["view"]>,
  now = new Date().toISOString(),
): DeskView {
  return {
    ...current,
    updatedAt: now,
    view: {
      asOf: patch.asOf ?? current.view.asOf,
      risk: patch.risk ?? current.view.risk,
      fact: patch.fact ?? current.view.fact,
      nextEuro: patch.nextEuro ?? current.view.nextEuro,
    },
  };
}

/** A date nobody marked was never checked against the company, so it reads as estimated. */
export const testDateMark = (holding: Pick<DeskViewHolding, "testDateStatus">) => holding.testDateStatus ?? "estimated";

export function upsertDeskViewHolding(
  current: DeskView,
  holding: DeskViewHolding,
  now = new Date().toISOString(),
): DeskView {
  const sym = holding.symbol.toUpperCase();
  if (holding.testDateStatus !== undefined && holding.testDate === undefined) throw new Error(`${sym} has no test date to mark as ${holding.testDateStatus}.`);
  const next: DeskViewHolding = {
    symbol: sym,
    stance: holding.stance,
    ...(holding.test !== undefined ? { test: holding.test } : {}),
    ...(holding.testDate !== undefined ? { testDate: holding.testDate } : {}),
    ...(holding.testDateStatus !== undefined ? { testDateStatus: holding.testDateStatus } : {}),
  };
  const rest = current.holdings.filter(h => h.symbol !== sym);
  return { ...current, updatedAt: now, holdings: [...rest, next] };
}

export function removeDeskViewHolding(current: DeskView, symbol: string, now = new Date().toISOString()): DeskView {
  const sym = symbol.toUpperCase();
  if (!current.holdings.some(h => h.symbol === sym)) throw new Error(`Holding ${sym} not found in ${DESK_VIEW_FILE}.`);
  return { ...current, updatedAt: now, holdings: current.holdings.filter(h => h.symbol !== sym) };
}

export function upsertDeskViewSign(current: DeskView, sign: DeskViewSign, now = new Date().toISOString()): DeskView {
  const rest = current.signs.filter(s => s.id !== sign.id);
  return { ...current, updatedAt: now, signs: [...rest, sign] };
}

export function turnOffDeskViewSign(
  current: DeskView,
  id: string,
  ended: string,
  now = new Date().toISOString(),
): DeskView {
  const existing = current.signs.find(s => s.id === id);
  if (!existing) throw new Error(`Sign "${id}" not found in ${DESK_VIEW_FILE}.`);
  const updated: DeskViewSign = { ...existing, on: false, updatedAt: ended };
  return { ...current, updatedAt: now, signs: current.signs.map(s => s.id === id ? updated : s) };
}

export function upsertDeskViewOutside(current: DeskView, entry: DeskViewOutside, now = new Date().toISOString()): DeskView {
  const rest = current.outside.filter(o => o.id !== entry.id);
  return { ...current, updatedAt: now, outside: [...rest, entry] };
}

export function removeDeskViewOutside(current: DeskView, id: string, now = new Date().toISOString()): DeskView {
  if (!current.outside.some(o => o.id === id)) throw new Error(`Outside entry "${id}" not found in ${DESK_VIEW_FILE}.`);
  return { ...current, updatedAt: now, outside: current.outside.filter(o => o.id !== id) };
}

export function setDeskViewResult(current: DeskView, result: DeskViewResult, now = new Date().toISOString()): DeskView {
  return { ...current, updatedAt: now, result };
}

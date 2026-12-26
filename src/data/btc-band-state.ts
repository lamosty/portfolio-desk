import { dlopen, FFIType } from "bun:ffi";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { config } from "../config";
import type { BtcBandFit } from "../calc/btc-bands";
import type { BandLedger } from "../calc/btc-band-rule";
import { latestFitSunday, type BandCurrent } from "../btc-band-runner";

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(d => Number.isFinite(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d);
const amount = z.number().finite().nonnegative();
const action = z.object({ kind: z.enum(["sale", "buyback"]), percentile: z.number().gt(0).lt(100), fraction: z.number().positive() });
const ledgerSchema = z.object({ version: z.literal(1), startsOn: date, baseCurrency: z.string().regex(/^[A-Z]{3}$/), saleCashBase: amount,
  entries: z.array(z.object({ fitSunday: date, noticeAt: z.iso.datetime(), action, sliceBase: amount,
    products: z.array(z.object({ symbol: z.string().min(1), currency: z.string().min(1), conId: z.number().optional(), name: z.string(), listing: z.string(), units: amount, valueBase: amount, overOneYearUnits: amount.optional() })),
    tradingDates: z.array(date).length(5), scheduledByWeek: z.array(z.object({ week: date, through: date, amountBase: amount })),
    delivery: z.enum(["reserved", "sent", "failed"]), status: z.enum(["pending", "matched", "lapsed"]), appliedBase: amount, noteFile: z.string().optional(),
    allocations: z.array(z.object({ tradeId: z.string(), date, valueBase: amount })).optional() }))
}).refine(l => new Set(l.entries.map(e => e.fitSunday)).size === l.entries.length);

/** fsync the reservation before a sender can run. Atomic rename alone protects
 * JSON integrity but does not make the at-most-once delivery boundary durable. */
export function writeBandPrivate(path: string, value: unknown): void {
  const tmp = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  try { writeFileSync(fd, JSON.stringify(value) + "\n"); fsyncSync(fd); }
  finally { closeSync(fd); }
  renameSync(tmp, path);
  const directory = openSync(join(path, ".."), "r");
  try { fsyncSync(directory); } finally { closeSync(directory); }
}
export function readBandLedger(dir: string, baseCurrency: string): BandLedger {
  const path = join(dir, "ledger.json");
  try {
    if (!existsSync(path)) {
      const startsOn = config().btcBandRule?.startsOn ?? latestFitSunday(new Date().toISOString());
      return { version: 1, startsOn: date.parse(startsOn), baseCurrency, saleCashBase: 0, entries: [] };
    }
    return ledgerSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  }
  catch { throw new Error("Bitcoin band rule: private sale-cash ledger is invalid; no notice sent."); }
}
export function saveBandFit(dir: string, fit: BtcBandFit, lotReconciliation?: unknown): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "history.json"), history = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as (BtcBandFit & { lotReconciliation?: unknown })[] : [];
  if (!Array.isArray(history) || history.some(row => !row || typeof row.fitSunday !== "string")) throw new Error("Bitcoin band rule: private fit history is invalid.");
  let row = history.find(row => row.fitSunday === fit.fitSunday);
  if (!row) { row = { ...fit }; history.push(row); }
  if (lotReconciliation !== undefined) row.lotReconciliation = lotReconciliation;
  writeBandPrivate(path, history);
  writeBandPrivate(join(dir, "fit.json"), fit);
}
function openLockLibrary() {
  return dlopen(process.platform === "darwin" ? "libc.dylib" : "libc.so.6", { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
}
let lockLibrary: ReturnType<typeof openLockLibrary> | undefined;
// Read-only views import this module too; only a runner taking a lock needs libc.
function getLockLibrary() { return lockLibrary ??= openLockLibrary(); }
const LOCK_EX = 2, LOCK_NB = 4;
export type BandRunUnlock = (() => void) & { recoveredDeadLock: boolean };

export function bandRunLock(dir: string): BandRunUnlock {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "run.lock");
  // Never unlink the guard: every contender must lock the same inode while
  // checking or replacing the PID file. The kernel releases it on process death.
  const guard = openSync(join(dir, "run.guard"), "a", 0o600);
  const blocked = () => new Error("Bitcoin band rule: another run or an unreadable lock owner exists; no notice sent.");
  try {
    if (getLockLibrary().symbols.flock(guard, LOCK_EX | LOCK_NB) !== 0) throw blocked();
    let fd: number, recoveredDeadLock = false;
    try { fd = openSync(path, "wx", 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let owner: number;
      try {
        const text = readFileSync(path, "utf8").trim();
        if (!/^[1-9]\d*$/.test(text) || !Number.isSafeInteger(Number(text))) throw blocked();
        owner = Number(text);
      } catch { throw blocked(); }
      try { process.kill(owner, 0); throw blocked(); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw blocked(); }
      const replacement = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
      fd = openSync(replacement, "wx", 0o600);
      try { writeFileSync(fd, `${process.pid}\n`); fsyncSync(fd); }
      finally { closeSync(fd); }
      // Replacement has no missing-file gap, even for an older runner that
      // does not yet know about the guard.
      renameSync(replacement, path);
      recoveredDeadLock = true;
      fd = -1;
    }
    if (fd !== -1) {
      try { writeFileSync(fd, `${process.pid}\n`); fsyncSync(fd); }
      finally { closeSync(fd); }
    }
    let released = false;
    return Object.assign(() => {
      if (released) return;
      released = true;
      try { unlinkSync(path); } finally { closeSync(guard); }
    }, { recoveredDeadLock });
  } catch (error) {
    closeSync(guard);
    throw error;
  }
}

export function saveBandCurrent(dir: string, current: BandCurrent): void { writeBandPrivate(join(dir, "current.json"), current); }

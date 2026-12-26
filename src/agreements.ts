import { osFlock } from "./flock";
import { createHash } from "node:crypto";
import {
  appendFileSync, closeSync, constants, existsSync, fstatSync, fsyncSync, ftruncateSync,
  lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  AGREEMENTS_ACTIVATE_JOURNAL, AGREEMENTS_ROLLBACK_JOURNAL,
  bookLevelKey, type BookPlanStep, type SourcedLevel,
} from "./agreement-types";
import { ownedText, safeRoot } from "./idea-journal";
import {
  hasPendingAgreementsTransition, withLevelWatchLock, type LoadedLevels, type LoadedPlan,
} from "./level-watch";

export { AGREEMENTS_ACTIVATE_JOURNAL, AGREEMENTS_ROLLBACK_JOURNAL, hasPendingAgreementsTransition };
export const AGREEMENTS_FILE = "agreements.json";
export const AGREEMENTS_PENDING_FILE = "agreements.json.pending";
export const AGREEMENTS_HISTORY_FILE = "agreements-history.jsonl";
export const AGREEMENTS_LOCK_FILE = "agreements.lock";
export const AGREEMENTS_MAX_BYTES = 24_576;
export const AGREEMENTS_TRANSITION_ERROR_FILE = "agreements-transition-error.json";

/**
 * Every file that decides whether agreements.json is the record and what it says: the store and its uncommitted
 * write, the history readAgreements checks it against, both legacy transition journals, the rolled-back copy and a
 * recorded transition failure. Caches built from agreement-backed content (the state rebuild) stamp each of these
 * by content, so a reader that would now refuse or read something else never gets a cached answer.
 * The lock file is left out on purpose: it only makes a reader wait, it never changes what the reader decides.
 */
export const AGREEMENTS_AUTHORITY_FILES: readonly string[] = [
  AGREEMENTS_FILE, AGREEMENTS_PENDING_FILE, AGREEMENTS_HISTORY_FILE, AGREEMENTS_ACTIVATE_JOURNAL,
  AGREEMENTS_ROLLBACK_JOURNAL, `${AGREEMENTS_FILE}.rolled-back`, AGREEMENTS_TRANSITION_ERROR_FILE,
];

export class AgreementsConflictError extends Error {
  constructor(public expected: number, public actual: number) {
    super(`Agreements revision conflict: expected ${expected}, found ${actual}.`);
  }
}
export class AgreementsBusyError extends Error {
  constructor(message = "Agreements store lock is busy.") { super(message); }
}
export class AgreementsAssentError extends Error {
  constructor(message = "Changing an owner agreement requires non-empty ownerWords and source.") { super(message); }
}
export class AgreementsCeilingError extends Error {
  constructor(public bytes: number) {
    super(`Agreements store exceeds ${AGREEMENTS_MAX_BYTES}-byte ceiling (${bytes} bytes).`);
  }
}
export class AgreementsRecoveryError extends Error {
  constructor(message: string) { super(`Agreements recovery refused: ${message}`); }
}
export class AgreementsTransitionPendingError extends Error {
  constructor(message = "An agreements rollback or activation transition journal is present; inspect and resolve manually before resuming.") {
    super(message);
  }
}

const tagSchema = z.enum(["owner", "desk"]);
const validDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(s => {
  try { return new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s; } catch { return false; }
}, "Invalid calendar date");
const validIso = z.string().refine(s => Number.isFinite(Date.parse(s)) && /(?:Z|[+-]\d{2}:\d{2})$/.test(s), "Invalid timestamp");
const symbolText = z.string().regex(/^[A-Z0-9^][A-Z0-9.^=\-]{0,31}$/);
const currencyCode = z.string().regex(/^[A-Z]{3}$/);
const shortLine = (max = 200) => z.string().min(1).max(max).refine(s => !/[\r\n]/.test(s), "Must be one line");

export const agreementPotSchema = z.object({
  pot: z.literal("play"), tag: tagSchema, capPct: z.number().positive().max(100), moveAbovePct: z.number().positive().max(100),
}).strict().refine(p => p.moveAbovePct >= p.capPct, "moveAbovePct must be >= capPct");

export const agreementBetSchema = z.object({
  id: shortLine(64), name: shortLine(80), tag: tagSchema,
  symbols: z.array(symbolText).min(1).max(30),
  capPct: z.number().positive().max(100).optional(),
  mode: z.enum(["hard", "new-money-only"]).optional(),
}).strict();

export const agreementLabelSchema = z.object({
  symbol: symbolText, tag: tagSchema,
  label: z.enum(["core", "conviction", "new-money", "trade", "cash"]),
  call: shortLine(300),
}).strict();

export const agreementLevelSchema = z.object({
  id: shortLine(120), tag: tagSchema, kind: z.enum(["alert", "sell-line"]),
  symbol: symbolText, op: z.enum(["below", "above", "dropPct", "risePct"]),
  level: z.number().finite().positive(), basis: z.enum(["touch", "close"]),
  note: shortLine(600), until: validDate.optional(), phone: z.literal(false).optional(),
}).strict().refine(l => l.op !== "dropPct" || l.level < 100, "dropPct must be < 100");

export const agreementEventSchema = z.object({
  id: shortLine(120), tag: tagSchema, type: z.literal("sec_registration"), company: shortLine(120), note: shortLine(600), until: validDate,
}).strict();

export const agreementPlanStepSchema = z.object({
  id: shortLine(120), tag: tagSchema, title: shortLine(300), date: validDate,
  condition: shortLine(1000), state: z.enum(["waiting", "next", "gate", "done"]),
  agreed: validDate.optional(), sizePctNav: z.number().finite().nonnegative().max(100).optional(),
  cashAfterPct: z.number().finite().min(-100).max(100).optional(), cashMaxPct: z.number().finite().nonnegative().max(100).optional(),
  symbol: symbolText.optional(), ideaId: shortLine(120).optional(),
  check: shortLine(200).optional(), review: shortLine(200).optional(), verdict: z.enum(["agree", "disagree"]).optional(),
}).strict();

export const agreementStressSchema = z.object({
  subject: shortLine(40), tag: tagSchema, class: z.enum(["crypto", "index", "stock", "theme"]),
  symbols: z.array(symbolText).min(1).max(20), note: shortLine(600), until: validIso,
}).strict();

export const agreementFundSchema = z.object({
  symbol: symbolText, currency: currencyCode.optional(), tag: tagSchema, name: shortLine(80),
  split: z.record(z.string(), z.number().finite().positive()).refine(s => {
    const entries = Object.entries(s);
    return entries.length >= 1 && entries.length <= 12
      && entries.every(([k]) => /^[A-Z]{3}$/.test(k) || k === "OTHER")
      && Math.abs(entries.reduce((a, [, v]) => a + v, 0) - 100) <= 1;
  }, "Invalid fund currency split"),
  hedged: currencyCode.optional(), source: z.string().url(), read: validDate,
}).strict();

export const standingPlanOverrideSchema = z.object({
  planId: shortLine(96), tag: tagSchema, status: z.enum(["active", "paused"]),
  since: validDate, words: shortLine(500), source: shortLine(200),
}).strict();

/** The override for one standing plan. An override's `planId` field holds either the plan's id
 *  (configured, or the derived `legacy-<hash>`) or, for a plan that standing-plans.json gives no
 *  `planId`, the plan's name: that is how the owner names it, and the release gate already
 *  accepts either key. The id wins over the name. The name is only a key while it names one
 *  plan, the plan has no configured id and no plan has that name as its id: a configured id
 *  stays the only handle its plan has, and one override key never reaches two plans. */
export function standingPlanOverrideFor<T extends { planId: string }>(overrides: readonly T[], plan: { id: string | null | undefined; name: string; configuredId: boolean }, allNames: readonly string[], allIds: readonly (string | null | undefined)[]): T | undefined {
  const nameIsKey = !plan.configuredId && allNames.filter(n => n === plan.name).length === 1 && !allIds.includes(plan.name);
  return (plan.id ? overrides.find(o => o.planId === plan.id) : undefined)
    ?? (nameIsKey ? overrides.find(o => o.planId === plan.name) : undefined);
}

export const agreementRuleSchema = z.object({
  id: shortLine(96), tag: tagSchema,
  kind: z.enum(["unarmed_sell_line", "switch_action", "new_money_cap", "holding_limit", "cash_cap", "alarm_window", "satoshi_rule", "owner_policy"]),
  date: validDate, symbols: z.array(symbolText).max(30).optional(),
  summary: shortLine(500), until: validDate.optional(),
}).strict();

export const agreementsStoreSchema = z.object({
  version: z.literal(1),
  revision: z.number().int().nonnegative(),
  updatedAt: validIso,
  pots: z.array(agreementPotSchema),
  bets: z.array(agreementBetSchema),
  labels: z.array(agreementLabelSchema),
  levels: z.array(agreementLevelSchema),
  events: z.array(agreementEventSchema),
  plan: z.array(agreementPlanStepSchema),
  stress: z.array(agreementStressSchema),
  fundMap: z.array(agreementFundSchema),
  standingPlanOverrides: z.array(standingPlanOverrideSchema),
  rules: z.array(agreementRuleSchema),
}).strict().superRefine((store, ctx) => {
  const unique = <T>(name: string, rows: T[], keyOf: (row: T) => string, label = "key") => {
    const seen = new Set<string>();
    for (let i = 0; i < rows.length; i++) {
      const k = keyOf(rows[i]!);
      if (seen.has(k)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [name, i], message: `Duplicate ${name} ${label} "${k}".` });
      seen.add(k);
    }
  };
  unique("pots", store.pots, r => r.pot);
  unique("bets", store.bets, r => r.id);
  unique("labels", store.labels, r => r.symbol);
  unique("levels", store.levels, r => r.id, "id");
  unique("levels", store.levels, r => bookLevelKey(r), "watcher key");
  unique("events", store.events, r => r.id);
  unique("plan", store.plan, r => r.id);
  unique("stress", store.stress, r => r.subject);
  unique("fundMap", store.fundMap, r => `${r.symbol}:${r.currency ?? ""}`);
  unique("standingPlanOverrides", store.standingPlanOverrides, r => r.planId);
  unique("rules", store.rules, r => r.id);
});

export type AgreementsStore = z.infer<typeof agreementsStoreSchema>;
export type AgreementOp = "init" | "migrate" | "activate" | "add" | "replace" | "remove" | "broaden" | "renew" | "cancel";
export type AgreementsHistoryEntry = {
  revision: number;
  txId: string;
  at: string;
  actor: string;
  op: AgreementOp;
  id: string;
  touchedOwner: boolean;
  ownerWords?: string;
  source?: string;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  archived?: unknown[];
  expectedBookFingerprint?: string;
  expectedRetainedFingerprints?: Record<string, string>;
  stageId?: string;
  bookRoot?: string;
  bookFenceFingerprints?: Record<string, string>;
  manifestDigest?: string;
  commitHash: string;
};

export function emptyAgreementsStore(now = new Date().toISOString()): AgreementsStore {
  return {
    version: 1, revision: 0, updatedAt: now,
    pots: [], bets: [], labels: [], levels: [], events: [], plan: [], stress: [], fundMap: [], standingPlanOverrides: [], rules: [],
  };
}

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const sleepSync = (ms: number) => { if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;

function openOwnedLockFile(dir: string, filename: string): number {
  const lockPath = join(dir, filename);
  if (existsSync(lockPath)) {
    const st = lstatSync(lockPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new AgreementsRecoveryError(`${filename} must be a regular owned file.`);
    }
  }
  const fd = openSync(lockPath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid?.()) {
      throw new AgreementsRecoveryError(`${filename} is not an owned regular file.`);
    }
    return fd;
  } catch (e) {
    closeSync(fd);
    throw e;
  }
}

function withOwnedFlock<T>(dir: string, filename: string, fn: () => T, waitMs = 3000): T {
  const fd = openOwnedLockFile(dir, filename);
  const deadline = performance.now() + Math.max(0, waitMs);
  try {
    while (osFlock(fd, LOCK_EX | LOCK_NB) !== 0) {
      if (performance.now() >= deadline) throw new AgreementsBusyError(`${filename} is busy.`);
      sleepSync(10);
    }
    try { return fn(); } finally { osFlock(fd, LOCK_UN); }
  } finally { closeSync(fd); }
}

function isAgreementsLockHeld(dir: string): boolean {
  const lockPath = join(dir, AGREEMENTS_LOCK_FILE);
  if (!existsSync(lockPath)) return false;
  let fd: number | undefined;
  try {
    fd = openOwnedLockFile(dir, AGREEMENTS_LOCK_FILE);
    if (osFlock(fd, LOCK_EX | LOCK_NB) === 0) {
      osFlock(fd, LOCK_UN);
      return false;
    }
    return true;
  } catch { return false; }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** Exclusive interprocess OS flock on an owned regular file; released automatically by the kernel on process crash. */
export function withAgreementsLock<T>(root: string, fn: () => T, waitMs = 3000): T {
  return withOwnedFlock(safeRoot(root), AGREEMENTS_LOCK_FILE, fn, waitMs);
}

function fsyncDir(dir: string) {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function writeOwnedAtomicFile(file: string, content: string) {
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid?.()) throw new Error("Target file is not an owned regular file.");
    writeFileSync(fd, content, "utf8");
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

function appendOwnedHistoryRaw(root: string, rawChunk: string) {
  const file = join(root, AGREEMENTS_HISTORY_FILE);
  const fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid?.()) throw new Error("History file is not an owned regular file.");
    appendFileSync(fd, rawChunk, "utf8");
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

function truncateOwnedHistory(root: string, byteLength: number) {
  const file = join(root, AGREEMENTS_HISTORY_FILE);
  const fd = openSync(file, constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid?.()) throw new AgreementsRecoveryError("History file is not an owned regular file.");
    ftruncateSync(fd, byteLength);
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

function parseHistoryEntry(line: string): AgreementsHistoryEntry | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(line); } catch { return undefined; }
  const row = parsed as AgreementsHistoryEntry;
  if (!row || typeof row !== "object" || typeof row.revision !== "number" || typeof row.commitHash !== "string"
    || typeof row.op !== "string" || typeof row.touchedOwner !== "boolean") {
    return undefined;
  }
  return row;
}

function inspectHistoryFile(root: string): { rows: AgreementsHistoryEntry[]; hasTornTail: boolean; validBytes: number } {
  const file = join(root, AGREEMENTS_HISTORY_FILE);
  if (!existsSync(file)) return { rows: [], hasTornTail: false, validBytes: 0 };
  const text = ownedText(file);
  if (!text) return { rows: [], hasTornTail: false, validBytes: 0 };

  const endsWithNewline = text.endsWith("\n");
  const rawLines = text.split("\n");
  if (endsWithNewline) rawLines.pop();

  const rows: AgreementsHistoryEntry[] = [];
  let validBytes = 0;
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]!;
    const isLast = i === rawLines.length - 1;
    if (isLast && !endsWithNewline) return { rows, hasTornTail: true, validBytes };
    const row = parseHistoryEntry(line);
    if (!row) {
      if (isLast) return { rows, hasTornTail: true, validBytes };
      throw new AgreementsRecoveryError("agreements-history.jsonl contains invalid JSON before the tail.");
    }
    if (row.revision !== rows.length + 1) {
      throw new AgreementsRecoveryError(`history revision gap at entry ${rows.length + 1} (found ${row.revision}).`);
    }
    rows.push(row);
    validBytes += Buffer.byteLength(line + "\n", "utf8");
  }
  return { rows, hasTornTail: false, validBytes };
}

export function readAgreementsHistory(root: string): AgreementsHistoryEntry[] {
  const dir = safeRoot(root);
  const inspected = inspectHistoryFile(dir);
  if (inspected.hasTornTail) throw new AgreementsRecoveryError("agreements-history.jsonl has an incomplete or corrupt trailing line.");
  return inspected.rows;
}

function parseStoreFile(file: string): { store: AgreementsStore; raw: string } {
  const raw = ownedText(file);
  const bytes = Buffer.byteLength(raw, "utf8");
  if (bytes > AGREEMENTS_MAX_BYTES) throw new AgreementsCeilingError(bytes);
  const store = agreementsStoreSchema.parse(JSON.parse(raw));
  return { store, raw };
}

type RecoveryAction =
  | "clean"
  | "discarded-orphan"
  | "rolled-forward"
  | "repaired-torn-history";

function recoverUnderLock(root: string): { action: RecoveryAction; revision: number; detail?: string } {
  const rbPath = join(root, AGREEMENTS_ROLLBACK_JOURNAL);
  const actPath = join(root, AGREEMENTS_ACTIVATE_JOURNAL);
  const storePath = join(root, AGREEMENTS_FILE);
  const pendingPath = join(root, AGREEMENTS_PENDING_FILE);

  // Leftover legacy transition journals always fail closed now that the Book is archived.
  if (existsSync(rbPath) || existsSync(actPath)) {
    const kind = existsSync(rbPath) ? "rollback" : "activate";
    throw new AgreementsTransitionPendingError(
      `Leftover legacy ${kind} journal present; inspect and resolve manually before resuming.`,
    );
  }

  const inspected = inspectHistoryFile(root);
  const history = inspected.rows;
  const lastHist = history.at(-1), histRev = lastHist?.revision ?? 0;
  const hasStore = existsSync(storePath), hasPending = existsSync(pendingPath);
  const parsedStore = hasStore ? parseStoreFile(storePath) : undefined;
  const storeRev = parsedStore?.store.revision ?? 0;

  if (inspected.hasTornTail) {
    if (histRev !== storeRev) {
      throw new AgreementsRecoveryError(`cannot repair torn history tail: store revision ${storeRev} != last valid history ${histRev}.`);
    }
    if (lastHist && (!parsedStore || sha256(parsedStore.raw) !== lastHist.commitHash)) {
      throw new AgreementsRecoveryError("cannot repair torn history tail: agreements.json hash does not match last valid history entry.");
    }
    truncateOwnedHistory(root, inspected.validBytes);
    if (hasPending) unlinkSync(pendingPath);
    fsyncDir(root);
    return { action: "repaired-torn-history", revision: storeRev };
  }

  if (hasPending) {
    if (histRev > storeRev) {
      let pending: { store: AgreementsStore; raw: string };
      try { pending = parseStoreFile(pendingPath); }
      catch { throw new AgreementsRecoveryError("pending commit file is corrupt while history is ahead of agreements.json."); }
      if (sha256(pending.raw) !== lastHist!.commitHash || pending.store.revision !== histRev) {
        throw new AgreementsRecoveryError("pending commit hash or revision does not match agreements-history.jsonl.");
      }
      renameSync(pendingPath, storePath);
      fsyncDir(root);
      return { action: "rolled-forward", revision: histRev };
    }
    if (histRev === storeRev) {
      if (lastHist && (!parsedStore || sha256(parsedStore.raw) !== lastHist.commitHash)) {
        throw new AgreementsRecoveryError("agreements.json content hash does not match history commitHash.");
      }
      unlinkSync(pendingPath);
      fsyncDir(root);
      return { action: "discarded-orphan", revision: storeRev };
    }
    throw new AgreementsRecoveryError(`store revision ${storeRev} is ahead of history revision ${histRev}.`);
  }

  if (histRev !== storeRev) {
    throw new AgreementsRecoveryError(`history revision ${histRev} diverges from store revision ${storeRev} with no pending commit.`);
  }
  if (lastHist && (!parsedStore || sha256(parsedStore.raw) !== lastHist.commitHash)) {
    throw new AgreementsRecoveryError("agreements.json content hash does not match latest history commitHash.");
  }
  return { action: "clean", revision: storeRev };
}

/** Recovers interrupted writes or torn history tails under coordinated locks (level-watch.lock then agreements.lock). */
export function recoverAgreements(root: string, waitMs = 3000) {
  const dir = safeRoot(root);
  return withLevelWatchLock(dir, () => recoverAgreementsHoldingLevelWatch(dir, waitMs), waitMs);
}

/** Same recovery for a caller that ALREADY holds `level-watch.lock`. Never call it without holding level-watch.lock. */
export function recoverAgreementsHoldingLevelWatch(root: string, waitMs = 3000) {
  const dir = safeRoot(root);
  return withOwnedFlock(dir, AGREEMENTS_LOCK_FILE, () => recoverUnderLock(dir), waitMs);
}

function indexRecords(store: AgreementsStore): Map<string, { tag: "owner" | "desk"; canonical: string; raw: unknown }> {
  const out = new Map<string, { tag: "owner" | "desk"; canonical: string; raw: unknown }>();
  const put = (key: string, row: { tag: "owner" | "desk" }) => out.set(key, { tag: row.tag, canonical: JSON.stringify(row), raw: row });
  for (const r of store.pots) put(`pots:${r.pot}`, r);
  for (const r of store.bets) put(`bets:${r.id}`, r);
  for (const r of store.labels) put(`labels:${r.symbol}`, r);
  for (const r of store.levels) put(`levels:${r.id}`, r);
  for (const r of store.events) put(`events:${r.id}`, r);
  for (const r of store.plan) put(`plan:${r.id}`, r);
  for (const r of store.stress) put(`stress:${r.subject}`, r);
  for (const r of store.fundMap) put(`fundMap:${r.symbol}:${r.currency ?? ""}`, r);
  for (const r of store.standingPlanOverrides) put(`standingPlanOverrides:${r.planId}`, r);
  for (const r of store.rules) put(`rules:${r.id}`, r);
  return out;
}

function diffStores(before: AgreementsStore, after: AgreementsStore) {
  const prev = indexRecords(before), next = indexRecords(after);
  const diffBefore: Record<string, unknown> = {}, diffAfter: Record<string, unknown> = {};
  let touchedOwner = false;
  for (const [k, b] of prev) {
    const a = next.get(k);
    if (!a || a.canonical !== b.canonical) {
      diffBefore[k] = b.raw;
      if (a) diffAfter[k] = a.raw;
      if (b.tag === "owner" || a?.tag === "owner") touchedOwner = true;
    }
  }
  for (const [k, a] of next) {
    if (!prev.has(k)) {
      diffAfter[k] = a.raw;
      if (a.tag === "owner") touchedOwner = true;
    }
  }
  return { diffBefore, diffAfter, touchedOwner };
}

export type ReadAgreementsResult = { ok: true; data: AgreementsStore } | { ok: false; error: string };

/** Strictly read-only, fail-closed reader: fails closed on legacy transition journals, schema errors, revision divergence, or hash tampering. */
export function readAgreements(root: string): ReadAgreementsResult {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const dir = safeRoot(root), storePath = join(dir, AGREEMENTS_FILE);
      const tr = hasPendingAgreementsTransition(dir);
      if (tr.pending) {
        if (attempt < 5 && isAgreementsLockHeld(dir)) { sleepSync(20); continue; }
        return { ok: false, error: `Interrupted agreements ${tr.kind} journal (${tr.file}) present; manual recovery required before resuming readers.` };
      }
      if (!existsSync(storePath)) return { ok: false, error: "agreements.json is missing." };
      const { store, raw } = parseStoreFile(storePath);
      const history = readAgreementsHistory(dir);
      const lastHist = history.at(-1);
      const histRev = lastHist?.revision ?? 0;
      if (histRev !== store.revision) {
        if (attempt < 5 && histRev === store.revision + 1 && isAgreementsLockHeld(dir)) { sleepSync(20); continue; }
        return { ok: false, error: `agreements store revision (${store.revision}) does not match history (${histRev}); recovery required.` };
      }
      if (lastHist && sha256(raw) !== lastHist.commitHash) {
        if (attempt < 5 && isAgreementsLockHeld(dir)) { sleepSync(20); continue; }
        return { ok: false, error: "agreements.json content hash does not match latest committed history; recovery required." };
      }
      return { ok: true, data: store };
    } catch (e) {
      if (attempt < 5) {
        try { if (isAgreementsLockHeld(safeRoot(root))) { sleepSync(20); continue; } } catch { /* fall through */ }
      }
      return { ok: false, error: e instanceof Error ? e.message : "agreements.json could not be read." };
    }
  }
  return { ok: false, error: "agreements store remained inconsistent while locked." };
}

export type WriteAgreementsOptions = {
  expectedRevision: number;
  actor: string;
  op: AgreementOp;
  id: string;
  ownerWords?: string;
  source?: string;
  now?: string;
  archived?: unknown[];
  crashAfter?: "pending" | "torn-history" | "history";
};

/**
 * The canonical id of a level: its watcher key (symbol, op, level, basis, until), cut with a digest past
 * the id's 120-character limit. The migration names every level by it, and the store's write tool refuses
 * a level it adds or changes under any other id, so an id always says which line it is.
 */
export function agreementLevelId(l: Parameters<typeof bookLevelKey>[0]): string {
  const rawKey = bookLevelKey(l);
  return rawKey.length <= 120 ? rawKey : `${rawKey.slice(0, 100)}#${sha256(rawKey).slice(0, 16)}`;
}

/** Every level a write adds or changes carries its canonical id; levels left exactly as they were keep theirs. */
function assertCanonicalLevelIds(current: AgreementsStore, next: AgreementsStore) {
  const before = new Map(current.levels.map(l => [l.id, JSON.stringify(l)]));
  for (const l of next.levels) {
    if (before.get(l.id) === JSON.stringify(l)) continue;
    const want = agreementLevelId(l);
    if (l.id !== want) throw new Error(`Level "${l.id}" must carry the id built from its fields: ${want}.`);
  }
}

function commitUnderLock(root: string, current: AgreementsStore, nextUnstamped: AgreementsStore, opts: WriteAgreementsOptions,
  guard?: (current: AgreementsStore, next: AgreementsStore) => void): AgreementsStore {
  if (current.revision !== opts.expectedRevision) throw new AgreementsConflictError(opts.expectedRevision, current.revision);
  const at = opts.now ?? new Date().toISOString();
  const next: AgreementsStore = agreementsStoreSchema.parse({
    ...nextUnstamped, version: 1, revision: current.revision + 1, updatedAt: at,
  });
  guard?.(current, next);
  const payload = JSON.stringify(next) + "\n";
  const bytes = Buffer.byteLength(payload, "utf8");
  if (bytes > AGREEMENTS_MAX_BYTES) throw new AgreementsCeilingError(bytes);

  const { diffBefore, diffAfter, touchedOwner } = diffStores(current, next);
  const hasWords = typeof opts.ownerWords === "string" && opts.ownerWords.trim().length > 0;
  const hasSource = typeof opts.source === "string" && opts.source.trim().length > 0;
  const allowBootstrap = opts.op === "migrate" && current.revision === 0 && hasSource;
  if (touchedOwner && !allowBootstrap && (!hasWords || !hasSource)) {
    throw new AgreementsAssentError(`Mutation "${opts.op}" on owner agreement "${opts.id}" requires non-empty ownerWords and source.`);
  }

  const pendingPath = join(root, AGREEMENTS_PENDING_FILE), storePath = join(root, AGREEMENTS_FILE);
  writeOwnedAtomicFile(pendingPath, payload);
  fsyncDir(root);
  if (opts.crashAfter === "pending") throw new Error("Simulated crash after pending write.");

  const entry: AgreementsHistoryEntry = {
    revision: next.revision, txId: crypto.randomUUID(), at, actor: opts.actor, op: opts.op, id: opts.id, touchedOwner,
    ...(hasWords ? { ownerWords: opts.ownerWords!.trim() } : {}),
    ...(hasSource ? { source: opts.source!.trim() } : {}),
    before: diffBefore, after: diffAfter,
    ...(opts.archived?.length ? { archived: opts.archived } : {}),
    commitHash: sha256(payload),
  };
  const serializedEntry = JSON.stringify(entry) + "\n";
  if (opts.crashAfter === "torn-history") {
    appendOwnedHistoryRaw(root, serializedEntry.slice(0, Math.max(12, Math.floor(serializedEntry.length / 2))));
    throw new Error("Simulated crash mid-history append.");
  }
  appendOwnedHistoryRaw(root, serializedEntry);
  if (opts.crashAfter === "history") throw new Error("Simulated crash after history append.");

  renameSync(pendingPath, storePath);
  fsyncDir(root);
  return next;
}

export function initAgreements(root: string, initial: AgreementsStore, opts: { actor: string; source: string; ownerWords?: string; now?: string; op?: "init" | "migrate"; archived?: unknown[] }): AgreementsStore {
  return withAgreementsLock(root, () => {
    const dir = safeRoot(root);
    recoverUnderLock(dir);
    if (existsSync(join(dir, AGREEMENTS_FILE))) throw new AgreementsConflictError(0, parseStoreFile(join(dir, AGREEMENTS_FILE)).store.revision);
    const empty = emptyAgreementsStore(opts.now);
    return commitUnderLock(dir, empty, initial, {
      expectedRevision: 0, actor: opts.actor, op: opts.op ?? "init", id: "bootstrap",
      ownerWords: opts.ownerWords, source: opts.source, now: opts.now, archived: opts.archived,
    });
  });
}

export function writeAgreements(root: string, mutate: (current: AgreementsStore) => AgreementsStore, opts: WriteAgreementsOptions): AgreementsStore {
  if (opts.op === "init" || opts.op === "migrate" || opts.op === "activate") {
    throw new AgreementsAssentError(`writeAgreements does not allow op "${opts.op}"; use initAgreements.`);
  }
  return withAgreementsLock(root, () => {
    const dir = safeRoot(root);
    recoverUnderLock(dir);
    const storePath = join(dir, AGREEMENTS_FILE);
    const store = existsSync(storePath) ? parseStoreFile(storePath).store : emptyAgreementsStore(opts.now);
    if (store.revision !== opts.expectedRevision) throw new AgreementsConflictError(opts.expectedRevision, store.revision);
    const next = mutate(structuredClone(store));
    return commitUnderLock(dir, store, next, opts, assertCanonicalLevelIds);
  });
}

/** Release-checker gate: enforces byte ceiling, schema, unbroken history, content hash, no unfinished transition journals, and owner assent-quote invariant. */
export function checkAgreementsReleaseGate(root: string): { ok: boolean; bytes: number; revision: number; errors: string[] } {
  const errors: string[] = [];
  let bytes = 0, revision = 0;
  try {
    const dir = safeRoot(root), storePath = join(dir, AGREEMENTS_FILE);
    if (existsSync(join(dir, AGREEMENTS_ROLLBACK_JOURNAL))) errors.push("Unfinished agreements-rollback.journal.json present.");
    if (existsSync(join(dir, AGREEMENTS_ACTIVATE_JOURNAL))) errors.push("Unfinished agreements-activate.journal.json present.");
    if (!existsSync(storePath)) return { ok: false, bytes: 0, revision: 0, errors: [...errors, "agreements.json is missing."] };
    const raw = ownedText(storePath);
    bytes = Buffer.byteLength(raw, "utf8");
    if (bytes > AGREEMENTS_MAX_BYTES) errors.push(`agreements.json exceeds ${AGREEMENTS_MAX_BYTES} bytes (${bytes}).`);
    const store = agreementsStoreSchema.parse(JSON.parse(raw));
    revision = store.revision;
    if (existsSync(join(dir, AGREEMENTS_PENDING_FILE))) errors.push("Uncommitted agreements.json.pending file present.");
    const history = readAgreementsHistory(dir);
    const lastHist = history.at(-1);
    if ((lastHist?.revision ?? 0) !== store.revision) errors.push(`History revision (${lastHist?.revision ?? 0}) does not match store revision (${store.revision}).`);
    else if (lastHist && lastHist.commitHash !== sha256(raw)) errors.push("agreements.json content hash does not match latest history commitHash.");
    for (const h of history) {
      const beforeOwner = Object.values(h.before).some(v => !!v && typeof v === "object" && (v as { tag?: string }).tag === "owner");
      const afterOwner = Object.values(h.after).some(v => !!v && typeof v === "object" && (v as { tag?: string }).tag === "owner");
      const touchesOwner = h.touchedOwner || beforeOwner || afterOwner;
      if ((h.op === "migrate" || h.op === "activate") && h.revision === 1) {
        if (!h.source?.trim()) errors.push("Revision 1 migration/activation entry is missing source.");
      } else if (touchesOwner) {
        if (!h.ownerWords?.trim() || !h.source?.trim()) {
          errors.push(`Revision ${h.revision} (${h.op} ${h.id}) modifies an owner agreement without ownerWords and source assent.`);
        }
      }
    }
  } catch (e) {
    errors.push(e instanceof Error ? e.message : "Release gate check failed.");
  }
  return { ok: errors.length === 0, bytes, revision, errors };
}

export function readAgreementsActivationError(root: string): string | undefined {
  const path = join(root, AGREEMENTS_TRANSITION_ERROR_FILE);
  if (!existsSync(path)) return undefined;
  try {
    const message = JSON.parse(readFileSync(path, "utf8")).message;
    return typeof message === "string" ? message : "Activation abandoned; its record is unreadable.";
  } catch { return "Activation abandoned; its record is unreadable."; }
}

/** Projects structured active owner rules, bet caps and plan overrides into concise strings for ordinary answers. */
export function activePolicyLines(store: AgreementsStore): string[] {
  const out: string[] = [];
  for (const b of store.bets) {
    if (b.capPct !== undefined) out.push(`${b.name}: ${b.capPct}% cap (${b.mode ?? "hard"})`);
  }
  for (const o of store.standingPlanOverrides) {
    if (o.status === "paused") out.push(`Plan ${o.planId} paused since ${o.since}: "${o.words}"`);
  }
  for (const r of store.rules) out.push(`[${r.kind}] ${r.summary}`);
  return out;
}

/** Fail-closed level loader seam for runLevelPoll() and verifyAlarmCutover(). */
export function agreementsLevelsLoader(root: string): () => LoadedLevels {
  return () => {
    const res = readAgreements(root);
    if (!res.ok) return { ok: false, errors: [{ path: AGREEMENTS_FILE, block: 0, message: res.error }] };
    const levels: SourcedLevel[] = res.data.levels.map(l => ({
      symbol: l.symbol, op: l.op, level: l.level, basis: l.basis, note: l.note,
      ...(l.until ? { until: l.until } : {}), ...(l.phone === false ? { phone: false as const } : {}),
      sources: [AGREEMENTS_FILE],
    }));
    return { ok: true, levels };
  };
}

/** Fail-closed waiting-plan loader seam for runLevelPoll(). */
export function agreementsPlanLoader(root: string): () => LoadedPlan {
  return () => {
    const res = readAgreements(root);
    if (!res.ok) return { ok: false, errors: [{ path: AGREEMENTS_FILE, block: 0, message: res.error }] };
    const plan: BookPlanStep[] = res.data.plan.map(({ tag: _, ...step }) => step);
    return { ok: true, plan };
  };
}

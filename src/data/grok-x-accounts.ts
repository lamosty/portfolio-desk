import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { historyBars, type Bar } from "./bars";
import {
  acquireGrokXLock, ensureGrokXStore, GROK_X_DEFAULT_MAX_FOLLOWED, grokXDir, localIsoDate, statusLink,
  type GrokRunRecord,
} from "./grok-x";
import { scoreSources, sourceCalls } from "../source-direction";

export const GROK_X_MAX_TRIALS = 5;
export const GROK_X_MIN_AGAINST = 2;
export const GROK_X_TRIAL_DAYS = 28;
export const GROK_X_DROP_COOLDOWN_DAYS = 180;

export type AccountSide = "against" | "with" | "mixed";
export type AccountAddedBy = "discovery" | "surfaced" | "owner" | "config";
export type AccountStatus = "trial" | "kept" | "dropped" | "muted";
export type AccountVerdict = {
  decidedAt: string;
  outcome: "kept" | "dropped";
  newToDeskClaims: number;
  gradedCalls5d: number;
  rightCalls5d: number;
  hitRate5dPct: number | null;
  reason: string;
};
export type AccountPrevious = {
  status: AccountStatus;
  startedAt: string;
  reviewAt: string;
  droppedAt?: string;
  mutedAt?: string;
  verdict?: AccountVerdict;
};
export type GrokAccountRecord = {
  handle: string;
  side: AccountSide;
  why: string;
  sample: string[];
  addedBy: AccountAddedBy;
  startedAt: string;
  reviewAt: string;
  status: AccountStatus;
  droppedAt?: string;
  mutedAt?: string;
  verdict?: AccountVerdict;
  previous?: AccountPrevious;
};
type AccountsFile = { version: 1; accounts: GrokAccountRecord[] };

const SIDES: readonly AccountSide[] = ["against", "with", "mixed"];
const ADDED_BY: readonly AccountAddedBy[] = ["discovery", "surfaced", "owner", "config"];
const MANUAL_ADDED_BY: readonly AccountAddedBy[] = ["discovery", "surfaced", "owner"];
const STATUSES: readonly AccountStatus[] = ["trial", "kept", "dropped", "muted"];

export const grokAccountsFile = (root: string) => join(grokXDir(root), "accounts.json");

export function normalizeHandle(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const h = raw.trim().replace(/^@/, "");
  return /^[A-Za-z0-9_]{1,15}$/.test(h) ? h : undefined;
}

const OWN_STATUS = /^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})\/status(?:es)?\/(\d{1,20})(?:[/?#].*)?$/;
/** Normalises an X status link and checks that it explicitly belongs to `handle` (never /i/status or another handle). */
export function ownStatusLink(handle: string, raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const m = raw.trim().match(OWN_STATUS);
  if (!m || m[1]!.toLowerCase() !== handle.toLowerCase()) return undefined;
  return `https://x.com/${m[1]}/status/${m[2]}`;
}

const validIso = (v: unknown): v is string => typeof v === "string" && Number.isFinite(Date.parse(v));

function validVerdict(v: unknown): v is AccountVerdict {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const r = v as Record<string, unknown>;
  return validIso(r.decidedAt)
    && (r.outcome === "kept" || r.outcome === "dropped")
    && typeof r.newToDeskClaims === "number"
    && typeof r.gradedCalls5d === "number"
    && typeof r.rightCalls5d === "number"
    && (r.hitRate5dPct === null || typeof r.hitRate5dPct === "number")
    && typeof r.reason === "string";
}

function validPrevious(v: unknown): v is AccountPrevious {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const r = v as Record<string, unknown>;
  return STATUSES.includes(r.status as AccountStatus)
    && validIso(r.startedAt)
    && validIso(r.reviewAt)
    && (r.droppedAt === undefined || validIso(r.droppedAt))
    && (r.mutedAt === undefined || validIso(r.mutedAt))
    && (r.verdict === undefined || validVerdict(r.verdict))
    && r.previous === undefined;
}

function validRecord(v: unknown): v is GrokAccountRecord {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const r = v as Record<string, unknown>;
  return !!normalizeHandle(r.handle)
    && SIDES.includes(r.side as AccountSide)
    && typeof r.why === "string"
    && Array.isArray(r.sample) && r.sample.every(s => typeof s === "string")
    && ADDED_BY.includes(r.addedBy as AccountAddedBy)
    && validIso(r.startedAt)
    && validIso(r.reviewAt)
    && STATUSES.includes(r.status as AccountStatus)
    && (r.droppedAt === undefined || validIso(r.droppedAt))
    && (r.mutedAt === undefined || validIso(r.mutedAt))
    && (r.verdict === undefined || validVerdict(r.verdict))
    && (r.previous === undefined || validPrevious(r.previous));
}

function cloneAccountRecord(a: GrokAccountRecord): GrokAccountRecord {
  return {
    ...a,
    sample: [...a.sample],
    ...(a.verdict ? { verdict: { ...a.verdict } } : {}),
    ...(a.previous ? {
      previous: {
        ...a.previous,
        ...(a.previous.verdict ? { verdict: { ...a.previous.verdict } } : {}),
      },
    } : {}),
  };
}

function toPrevious(a: GrokAccountRecord): AccountPrevious {
  return {
    status: a.status,
    startedAt: a.startedAt,
    reviewAt: a.reviewAt,
    ...(a.droppedAt ? { droppedAt: a.droppedAt } : {}),
    ...(a.mutedAt ? { mutedAt: a.mutedAt } : {}),
    ...(a.verdict ? { verdict: { ...a.verdict } } : {}),
  };
}

/** Reads ~/.oml-desk/grok-x/accounts.json. Missing (ENOENT) returns []; unreadable or invalid throws naming the file. */
export function readGrokAccounts(root: string): GrokAccountRecord[] {
  const file = grokAccountsFile(root);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error(`Account store ${file} is unreadable: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
  }
  let raw: AccountsFile;
  try {
    raw = JSON.parse(text) as AccountsFile;
  } catch {
    throw new Error(`Account store ${file} is unreadable (invalid JSON).`);
  }
  if (!raw || raw.version !== 1 || !Array.isArray(raw.accounts) || !raw.accounts.every(validRecord)) {
    throw new Error(`Account store ${file} is unreadable (invalid account records).`);
  }
  return raw.accounts.map(cloneAccountRecord);
}

/** Atomic mode-600 write of accounts.json. Callers must hold the grok-x lock. */
export function writeGrokAccounts(root: string, accounts: GrokAccountRecord[]): void {
  ensureGrokXStore(root);
  const file = grokAccountsFile(root), tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const payload: AccountsFile = { version: 1, accounts };
  writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  chmodSync(file, 0o600);
}

/** Runs `fn` under the existing grok-x run lock. Throws if another grok-x process holds the lock. */
export function withGrokAccountsLock<T>(root: string, fn: () => T): T {
  ensureGrokXStore(root);
  const unlock = acquireGrokXLock(root);
  if (!unlock) throw new Error("Grok X lock is busy; try again once the running job finishes.");
  try { return fn(); } finally { unlock(); }
}

// ---- Effective followed set, cap rule and trial helpers.

/** Followed = config handles + kept accounts - muted/trial accounts, deduplicated without case. */
export function effectiveFollowedHandles(configHandles: string[], accounts: GrokAccountRecord[]): string[] {
  const excluded = new Set(accounts.filter(a => a.status === "muted" || a.status === "trial").map(a => a.handle.toLowerCase()));
  const seen = new Set<string>(), out: string[] = [];
  const push = (h: string) => {
    const clean = normalizeHandle(h);
    if (!clean) return;
    const key = clean.toLowerCase();
    if (excluded.has(key) || seen.has(key)) return;
    seen.add(key);
    out.push(clean);
  };
  for (const h of configHandles) push(h);
  for (const a of accounts) if (a.status === "kept") push(a.handle);
  return out;
}

export function activeTrialAccounts(accounts: GrokAccountRecord[]): GrokAccountRecord[] {
  return accounts.filter(a => a.status === "trial");
}

export function trialSideMap(accounts: GrokAccountRecord[]): Record<string, AccountSide> {
  const out: Record<string, AccountSide> = {};
  for (const a of accounts) if (a.status === "trial") out[a.handle.toLowerCase()] = a.side;
  return out;
}

/** Handles dropped within the last 180 days (cannot re-enter discovery or candidates). */
export function recentlyDroppedHandles(accounts: GrokAccountRecord[], now: number): Set<string> {
  const cutoff = now - GROK_X_DROP_COOLDOWN_DAYS * 864e5;
  const out = new Set<string>();
  for (const a of accounts) {
    if (a.status !== "dropped") continue;
    const droppedAt = Date.parse(a.droppedAt ?? a.verdict?.decidedAt ?? a.startedAt);
    if (Number.isFinite(droppedAt) && droppedAt >= cutoff) out.add(a.handle.toLowerCase());
  }
  return out;
}

/** All handles excluded from new candidates / discovery: followed, on trial, muted, or dropped in the last 180 days. */
export function excludedCandidateHandles(configHandles: string[], accounts: GrokAccountRecord[], now: number): Set<string> {
  const out = new Set<string>(effectiveFollowedHandles(configHandles, accounts).map(h => h.toLowerCase()));
  for (const a of accounts) if (a.status === "trial" || a.status === "muted") out.add(a.handle.toLowerCase());
  for (const h of recentlyDroppedHandles(accounts, now)) out.add(h);
  return out;
}


const singleLine = (s: string, max = 300) => {
  const t = s.trim();
  return t.length > 0 && t.length <= max && !/[\r\n]/.test(t) ? t : undefined;
};

/** Adds an account to the store (trial by default; --status kept allowed only with --by owner). */
export function addAccountRecord(
  accounts: GrokAccountRecord[],
  configHandles: string[],
  input: { handle: string; side: AccountSide; why: string; addedBy: AccountAddedBy; sample?: string[]; status?: "trial" | "kept" },
  now = Date.now(),
): { accounts: GrokAccountRecord[]; record: GrokAccountRecord } {
  const handle = normalizeHandle(input.handle);
  if (!handle) throw new Error(`Invalid X handle: ${input.handle}`);
  if (!SIDES.includes(input.side)) throw new Error("Side must be against, with, or mixed.");
  if (!MANUAL_ADDED_BY.includes(input.addedBy)) throw new Error("addedBy must be discovery, surfaced, or owner.");
  const why = singleLine(input.why, 400);
  if (!why) throw new Error("Reason (--why) must be a non-empty single line.");
  const status = input.status ?? "trial";
  if (status === "kept" && input.addedBy !== "owner") {
    throw new Error("--status kept is allowed only with --by owner.");
  }

  const sample: string[] = [];
  for (const link of input.sample ?? []) {
    const norm = statusLink(link);
    if (!norm) throw new Error(`Sample link is not a valid X status link: ${link}`);
    if (!sample.includes(norm.link)) sample.push(norm.link);
  }

  const key = handle.toLowerCase();
  const next = accounts.map(cloneAccountRecord);
  const existingIdx = next.findIndex(a => a.handle.toLowerCase() === key);
  const existing = existingIdx >= 0 ? next[existingIdx] : undefined;
  const followed = new Set(effectiveFollowedHandles(configHandles, next).map(h => h.toLowerCase()));
  const inConfig = configHandles.some(h => normalizeHandle(h)?.toLowerCase() === key);

  if (existing?.status === "muted" && input.addedBy !== "owner") {
    throw new Error(`@${existing.handle} is muted by the cap; only --by owner can re-add it.`);
  }
  if (existing?.status === "dropped" && recentlyDroppedHandles(next, now).has(key) && input.addedBy !== "owner") {
    throw new Error(`@${existing.handle} was dropped within the last ${GROK_X_DROP_COOLDOWN_DAYS} days; only --by owner can re-add it.`);
  }

  if (status === "trial") {
    if (existing?.status === "trial") throw new Error(`@${handle} is already on trial.`);
    if (followed.has(key)) throw new Error(`@${handle} is already followed.`);
    const activeCount = activeTrialAccounts(next).length;
    if (activeCount >= GROK_X_MAX_TRIALS) {
      throw new Error(`Trial cap reached (${GROK_X_MAX_TRIALS} active trials); drop or review one first.`);
    }
  } else {
    if (!followed.has(key) && !inConfig && existing?.status !== "kept" && existing?.status !== "muted") {
      throw new Error(`--status kept requires @${handle} to already be in the followed list.`);
    }
  }

  const startedAt = new Date(now).toISOString();
  const reviewAt = new Date(now + GROK_X_TRIAL_DAYS * 864e5).toISOString();
  const record: GrokAccountRecord = {
    handle,
    side: input.side,
    why,
    sample,
    addedBy: input.addedBy,
    startedAt,
    reviewAt,
    status,
    ...(existing && input.addedBy === "owner" ? { previous: toPrevious(existing) } : {}),
  };
  if (existingIdx >= 0) next[existingIdx] = record;
  else next.push(record);
  return { accounts: next, record };
}

export function dropAccountRecord(accounts: GrokAccountRecord[], rawHandle: string, now = Date.now()): { accounts: GrokAccountRecord[]; record: GrokAccountRecord } {
  const handle = normalizeHandle(rawHandle);
  if (!handle) throw new Error(`Invalid X handle: ${rawHandle}`);
  const key = handle.toLowerCase();
  const idx = accounts.findIndex(a => a.handle.toLowerCase() === key);
  if (idx < 0) throw new Error(`@${handle} is not in accounts.json.`);
  const existing = accounts[idx]!;
  if (existing.status === "muted") {
    throw new Error(`@${existing.handle} is muted by the cap; already out of the reads.`);
  }
  if (existing.status === "dropped") {
    throw new Error(`@${existing.handle} is already dropped${existing.droppedAt ? ` (on ${existing.droppedAt.slice(0, 10)})` : ""}.`);
  }
  if (existing.status !== "trial" && existing.status !== "kept") {
    throw new Error(`@${existing.handle} cannot be dropped from status ${existing.status}.`);
  }
  const next = accounts.map(cloneAccountRecord);
  const updated: GrokAccountRecord = { ...next[idx]!, status: "dropped", droppedAt: new Date(now).toISOString() };
  next[idx] = updated;
  return { accounts: next, record: updated };
}

/** Enforces grokX.maxFollowed by muting the weakest followed account(s): fewest 28-day "fact" items,
 *  ties broken by fewest items overall. Explicitly protected and newly kept handles are never muted;
 *  contrarian handles neither count toward maxFollowed nor are ever muted. */
export function applyFollowedCap(
  accounts: GrokAccountRecord[],
  configHandles: string[],
  runs: GrokRunRecord[],
  maxFollowed = GROK_X_DEFAULT_MAX_FOLLOWED,
  protectedHandles: Iterable<string> = [],
  now = Date.now(),
  timeZone = "UTC",
  contrarianHandles: Iterable<string> = [],
): { accounts: GrokAccountRecord[]; muted: string[] } {
  const next = accounts.map(cloneAccountRecord);
  const neverMute = new Set<string>();
  for (const h of protectedHandles) neverMute.add(h.toLowerCase());
  const contrarian = new Set<string>();
  for (const h of contrarianHandles) {
    const clean = normalizeHandle(h);
    if (clean) contrarian.add(clean.toLowerCase());
  }

  const cutoff = now - GROK_X_TRIAL_DAYS * 864e5;
  const facts = new Map<string, number>(), total = new Map<string, number>();
  for (const r of runs) {
    if (r.noSave) continue;
    if (Date.parse(r.startedAt) < cutoff) continue;
    for (const item of r.items) {
      const k = item.handle.toLowerCase();
      total.set(k, (total.get(k) ?? 0) + 1);
      if (item.kind === "fact") facts.set(k, (facts.get(k) ?? 0) + 1);
    }
  }

  const muted: string[] = [];
  const nowIso = new Date(now).toISOString();
  const mutedDay = localIsoDate(now, timeZone);
  while (true) {
    const followed = effectiveFollowedHandles(configHandles, next).filter(h => !contrarian.has(h.toLowerCase()));
    if (followed.length <= maxFollowed) break;
    const candidates = followed.filter(h => !neverMute.has(h.toLowerCase()));
    if (!candidates.length) break;
    candidates.sort((a, b) => {
      const ka = a.toLowerCase(), kb = b.toLowerCase();
      return (facts.get(ka) ?? 0) - (facts.get(kb) ?? 0)
        || (total.get(ka) ?? 0) - (total.get(kb) ?? 0)
        || ka.localeCompare(kb);
    });
    const weakest = candidates[0]!;
    const key = weakest.toLowerCase();
    const idx = next.findIndex(a => a.handle.toLowerCase() === key);
    if (idx >= 0) {
      next[idx] = { ...next[idx]!, status: "muted", mutedAt: nowIso };
    } else {
      next.push({
        handle: weakest,
        side: "mixed",
        why: `followed list; muted by the cap on ${mutedDay}`,
        sample: [],
        addedBy: "config",
        startedAt: nowIso,
        reviewAt: nowIso,
        status: "muted",
        mutedAt: nowIso,
      });
    }
    muted.push(weakest);
  }
  return { accounts: next, muted };
}

// ---- Candidates from the last 28 days' surfaced lists (no Grok run).

export type SurfacedCandidate = { handle: string; factCount: number; totalCount: number; sample: string[]; latestAt: string };

/** Ranks handles in the last 28 days of run records' `surfaced` lists by how often they surfaced first
 *  with a fact post, excluding followed, active trial, and recently dropped (180d) handles. */
export function surfacedCandidates(
  runs: GrokRunRecord[],
  configHandles: string[],
  accounts: GrokAccountRecord[],
  now = Date.now(),
  limit = 5,
): SurfacedCandidate[] {
  const cutoff = now - GROK_X_TRIAL_DAYS * 864e5;
  const excluded = excludedCandidateHandles(configHandles, accounts, now);
  type Acc = { handle: string; seenLinks: Set<string>; factLinks: { link: string; postedAt: string }[]; otherLinks: { link: string; postedAt: string }[]; factCount: number; totalCount: number; latestAt: string };
  const map = new Map<string, Acc>();

  for (const r of runs) {
    if (r.noSave) continue;
    if (Date.parse(r.startedAt) < cutoff) continue;
    for (const s of r.surfaced ?? []) {
      const clean = normalizeHandle(s.handle);
      if (!clean) continue;
      const key = clean.toLowerCase();
      if (excluded.has(key)) continue;
      const norm = statusLink(s.link);
      if (!norm) continue;
      let acc = map.get(key);
      if (!acc) {
        acc = { handle: clean, seenLinks: new Set(), factLinks: [], otherLinks: [], factCount: 0, totalCount: 0, latestAt: s.postedAt };
        map.set(key, acc);
      }
      if (acc.seenLinks.has(norm.statusId)) continue;
      acc.seenLinks.add(norm.statusId);
      acc.totalCount++;
      if (s.postedAt > acc.latestAt) acc.latestAt = s.postedAt;
      if (s.kind === "fact") {
        acc.factCount++;
        acc.factLinks.push({ link: norm.link, postedAt: s.postedAt });
      } else {
        acc.otherLinks.push({ link: norm.link, postedAt: s.postedAt });
      }
    }
  }

  return [...map.values()]
    .filter(a => a.factCount > 0)
    .sort((a, b) => b.factCount - a.factCount || b.totalCount - a.totalCount || b.latestAt.localeCompare(a.latestAt) || a.handle.toLowerCase().localeCompare(b.handle.toLowerCase()))
    .slice(0, limit)
    .map(a => {
      const sortedFacts = a.factLinks.sort((x, y) => y.postedAt.localeCompare(x.postedAt)).map(x => x.link);
      const sortedOther = a.otherLinks.sort((x, y) => y.postedAt.localeCompare(x.postedAt)).map(x => x.link);
      return {
        handle: a.handle,
        factCount: a.factCount,
        totalCount: a.totalCount,
        sample: [...sortedFacts, ...sortedOther].slice(0, 3),
        latestAt: a.latestAt,
      };
    });
}

// ---- In-memory call scoring & 28-day trial review (Items 9 and 10).

export type TrialClaimRow = { voice: string; published: string; claims: { newToDesk: boolean; evidence: string }[] };

/** Reads logged voice claims directly from `<root>/voices/claims.jsonl` for the trial keep test. */
export function readTrialClaimRows(root: string): TrialClaimRow[] {
  const file = join(root, "voices", "claims.jsonl");
  if (!existsSync(file)) return [];
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch { return []; }
  const out: TrialClaimRow[] = [];
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      const row = JSON.parse(t) as Record<string, unknown>;
      if (typeof row?.voice === "string" && typeof row.published === "string" && Array.isArray(row.claims)) {
        const claims = row.claims
          .filter((c): c is { newToDesk: boolean; evidence: string } => !!c && typeof c === "object" && typeof (c as Record<string, unknown>).newToDesk === "boolean" && typeof (c as Record<string, unknown>).evidence === "string");
        out.push({ voice: row.voice, published: row.published, claims });
      }
    } catch { /* Skip torn lines. */ }
  }
  return out;
}

/** Converts a trial account's stored grok-x calls into rows in the shape `sourceCalls` reads. */
export function trialCallRows(handle: string, runs: GrokRunRecord[], sinceIso: string): Record<string, unknown>[] {
  const key = handle.toLowerCase();
  const sinceMs = Date.parse(sinceIso) - 24 * 3600e3;
  const rows: Record<string, unknown>[] = [];
  for (const r of runs) {
    if (r.noSave) continue;
    for (const item of r.items) {
      if (!item.trial || item.handle.toLowerCase() !== key || !item.calls?.length) continue;
      if (Date.parse(item.postedAt) < sinceMs) continue;
      for (const call of item.calls) {
        rows.push({
          account: item.handle,
          ticker: call.ticker,
          direction: call.direction,
          postTimeUtc: item.postedAt,
          postId: item.statusId,
          conditional: call.conditional,
          market: "US",
          eligible: true,
        });
      }
    }
  }
  return rows;
}

/** Scores a trial account's calls strictly in memory with sourceCalls + scoreSources. Never calls saveSourceScores. */
export function scoreTrialCalls5d(
  handle: string,
  runs: GrokRunRecord[],
  sinceIso: string,
  readBars: (symbol: string) => Bar[] = historyBars,
  asOf = new Date().toISOString(),
): { gradedCalls5d: number; rightCalls5d: number; hitRate5dPct: number | null } {
  const rows = trialCallRows(handle, runs, sinceIso);
  if (!rows.length) return { gradedCalls5d: 0, rightCalls5d: 0, hitRate5dPct: null };
  const calls = sourceCalls(rows, []);
  if (!calls.length) return { gradedCalls5d: 0, rightCalls5d: 0, hitRate5dPct: null };
  const scores = scoreSources(calls, readBars, asOf);
  const key = handle.toLowerCase();
  const ownCases = scores.cases.filter(c => c.source === key);
  let gradedCalls5d = 0, rightCalls5d = 0;
  for (const c of ownCases) {
    const w = c.windows[5];
    if (w?.status === "graded") {
      gradedCalls5d++;
      if ((w.signedPct ?? 0) > 0) rightCalls5d++;
    }
  }
  const hitRate5dPct = gradedCalls5d > 0 ? Math.round((rightCalls5d / gradedCalls5d) * 1000) / 10 : null;
  return { gradedCalls5d, rightCalls5d, hitRate5dPct };
}

export type ReviewDecision = { handle: string; outcome: "kept" | "dropped"; verdict: AccountVerdict };
export type ReviewResult = { accounts: GrokAccountRecord[]; decisions: ReviewDecision[]; muted: string[]; capacityIssue?: string };

/** Reviews every active trial at or past its 28-day reviewAt. Keeps if it logged >=1 newToDesk claim with
 *  evidence, or >=5 graded 5-session calls with >50% right; otherwise drops. Applies the followed cap on keeps. */
export function reviewTrialAccounts(o: {
  accounts: GrokAccountRecord[];
  configHandles: string[];
  runs: GrokRunRecord[];
  claimRows: TrialClaimRow[];
  maxFollowed?: number;
  /** Protect against automatic muting only. Does not follow or unmute anyone. */
  pinnedHandles?: Iterable<string>;
  contrarianHandles?: Iterable<string>;
  readBars?: (symbol: string) => Bar[];
  now?: number;
  timeZone?: string;
}): ReviewResult {
  const now = o.now ?? Date.now(), nowIso = new Date(now).toISOString();
  const readBars = o.readBars ?? historyBars;
  let next = o.accounts.map(cloneAccountRecord);
  const decisions: ReviewDecision[] = [];
  const newlyKept: string[] = [], deferred: string[] = [];
  const pins = Array.from(o.pinnedHandles ?? [], h => h.trim().replace(/^@/, "").toLowerCase());
  const contra = Array.from(o.contrarianHandles ?? [], h => h.trim().replace(/^@/, "").toLowerCase());
  const cap = o.maxFollowed ?? GROK_X_DEFAULT_MAX_FOLLOWED;
  const counted = () => effectiveFollowedHandles(o.configHandles, next).map(h => h.toLowerCase()).filter(h => !contra.includes(h));
  const initially = new Set(counted());

  for (let i = 0; i < next.length; i++) {
    const acc = next[i]!;
    if (acc.status !== "trial" || Date.parse(acc.reviewAt) > now) continue;
    const voiceId = `x-${acc.handle.toLowerCase()}`;
    const sinceMs = Date.parse(acc.startedAt) - 24 * 3600e3;
    let newToDeskClaims = 0;
    for (const row of o.claimRows) {
      if (row.voice !== voiceId || Date.parse(row.published) < sinceMs) continue;
      for (const c of row.claims) {
        if (c.newToDesk && c.evidence.trim().length > 0) newToDeskClaims++;
      }
    }
    const { gradedCalls5d, rightCalls5d, hitRate5dPct } = scoreTrialCalls5d(acc.handle, o.runs, acc.startedAt, readBars, nowIso);
    const keepByClaim = newToDeskClaims >= 1;
    const keepByCalls = gradedCalls5d >= 5 && rightCalls5d > gradedCalls5d / 2;
    const outcome: "kept" | "dropped" = keepByClaim || keepByCalls ? "kept" : "dropped";
    const reason = keepByClaim && keepByCalls
      ? `${newToDeskClaims} new-to-desk claim(s) with evidence and ${rightCalls5d}/${gradedCalls5d} (${hitRate5dPct}%) 5-session calls right`
      : keepByClaim
        ? `${newToDeskClaims} new-to-desk claim(s) with evidence`
        : keepByCalls
          ? `${rightCalls5d}/${gradedCalls5d} (${hitRate5dPct}%) 5-session calls right`
          : `0 new-to-desk claims with evidence and ${rightCalls5d}/${gradedCalls5d} 5-session calls right`;

    const verdict: AccountVerdict = { decidedAt: nowIso, outcome, newToDeskClaims, gradedCalls5d, rightCalls5d, hitRate5dPct, reason };
    if (outcome === "kept") {
      next[i] = { ...acc, status: "kept", verdict };
    } else {
      next[i] = { ...acc, status: "dropped", droppedAt: nowIso, verdict };
    }
    // A configured handle can also reappear when a trial is dropped.
    // Do not admit a transition which cannot fit even after all eligible mutes.
    const key = acc.handle.toLowerCase(), projected = counted();
    if (projected.includes(key)) {
      const protectedKeys = new Set([...pins, ...newlyKept.map(h => h.toLowerCase())]);
      if (outcome === "kept") protectedKeys.add(key);
      if (projected.filter(h => protectedKeys.has(h)).length > cap) {
        next[i] = acc;
        deferred.push(acc.handle);
        continue;
      }
    }
    if (outcome === "kept") newlyKept.push(acc.handle);
    decisions.push({ handle: acc.handle, outcome, verdict });
  }

  let muted: string[] = [];
  if (counted().some(h => !initially.has(h))) {
    const capped = applyFollowedCap(next, o.configHandles, o.runs, o.maxFollowed ?? GROK_X_DEFAULT_MAX_FOLLOWED,
      [...newlyKept, ...pins], now, o.timeZone ?? "UTC", contra);
    next = capped.accounts;
    muted = capped.muted;
  }
  const total = counted().length;
  const issue = [deferred.length ? `Review deferred at the follow limit (${cap}): ${deferred.map(h => "@" + h).join(", ")}.` : "",
    total > cap ? `The effective list already has ${total} counted follows for ${cap} slots.` : ""].filter(Boolean).join(" ");
  return { accounts: next, decisions, muted, ...(issue ? { capacityIssue: issue } : {}) };
}

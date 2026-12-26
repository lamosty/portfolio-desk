import { osFlock } from "./flock";
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { AgreementsStore } from "./agreements";
import { deskTimeZone } from "./config";
import { sessionClock } from "./data/volume";
import { writeOwnedJsonAtomic } from "./desk-view";
import { ownedText, safeRoot } from "./idea-journal";

export const BOOK_STATE_FILE = "book-state.json";
const BOOK_STATE_LOCK_FILE = "book-state.lock";

export type SourceGeneration = { path: string; mtimeMs: number; size: number; sha256Prefix: string };
export type CashCurrencyRow = {
  currency: string;
  endingCash: number;
  settledCash: number | null;
  fxToBase: number | null;
  fxDate: string;
};
export type RawPosition = {
  symbol: string;
  assetCategory: "STK" | "ETF" | "OPT" | "FOP" | "CASH" | "OTHER";
  subCategory?: string;
  currency: string;
  qty: number;
  markPrice: number | null;
  valueBase: number | null;
  fxToBase?: number | null;
};
export type RawLot = {
  symbol: string;
  qty: number;
  openDate: string | null;
  holdingPeriodDate?: string | null;
  costBasisBase: number | null;
  unrealizedPnlBase: number | null;
  proven?: boolean;
};
export type RawClosedLot = { symbol: string; openedDate: string; closedDate: string; realizedBase: number };
export type RawOption = {
  symbol: string;
  contract: string;
  putCall: "C" | "P";
  strike: number;
  expiry: string;
  qty: number;
  multiplier?: number;
  currency?: string;
  fxToBase?: number | null;
  valueBase: number | null;
  underlyingPrice?: number;
  underlyingAsOf?: string;
};
export type RawFill = {
  execId: string;
  symbol: string;
  contract?: string;
  putCall?: "C" | "P";
  strike?: number;
  expiry?: string;
  side: "BUY" | "SELL";
  qty: number;
  price: number;
  currency: string;
  fxToBase: number | null;
  executedAt: string;
  action?: "trade" | "bust" | "correction";
  cancelsExecId?: string;
  account?: string;
  secType?: string;
  multiplier?: number;
  conId?: string;
  /** True only when the broker explicitly tagged this execution as an option assignment leg (e.g. Flex code="A"). */
  assignmentLeg?: boolean;
};
export type RawRestingOrder = {
  orderId: string;
  permId?: string;
  symbol: string;
  side: "BUY" | "SELL";
  qty: number;
  limitPrice?: number;
  placedAt: string;
};
export type RawSplit = { symbol: string; date: string; effectiveAt?: string; ratio: number };
export type RawAssignment = {
  id: string;
  date: string;
  effectiveAt?: string;
  underlying: string;
  contract: string;
  putCall?: "C" | "P";
  strike?: number;
  expiry?: string;
  contracts?: number;
  sharesDelta: number;
  currency?: string;
  fxToBase?: number | null;
  cashDeltaNative?: number;
  cashDeltaBase?: number;
  markPrice?: number;
  linkedExecId?: string;
  conId?: string;
  /** Producer representation kind so two distinct same-source broker events never collapse together. */
  sourceKind?: "eae" | "opt-code-a" | "stk-code-a" | "merged";
  brokerId?: string;
  proven?: boolean;
};
export type BookLot = {
  symbol: string;
  qty: number;
  openDate: string | null;
  holdingPeriodDate: string | null;
  costBasisBase: number | null;
  unrealizedPnlBase: number | null;
  crosses1yDate: string | null;
  over1y: boolean | null;
  proven: boolean;
};
export type BookExecution = {
  execId: string;
  symbol: string;
  contract?: string;
  side: "BUY" | "SELL";
  qty: number;
  price: number;
  currency: string;
  executedAt: string;
  nyDate: string;
  kind: "trade" | "bust" | "correction" | "split" | "assignment";
  deltaApplied: boolean;
  cancelsExecId?: string;
  account?: string;
  secType?: string;
  multiplier?: number;
  conId?: string;
};

export type BookStateInputs = {
  now: string;
  dataDir?: string;
  account: {
    status?: "ok" | "unavailable";
    src: "reading" | "statement" | "unavailable";
    asOf: string | null;
    stmtAsOf?: string;
    base: string;
    navBase: number | null;
    excessLiquidityBase?: number | null;
  };
  cashByCurrency: CashCurrencyRow[];
  positions: RawPosition[];
  lots: RawLot[];
  closedLotsYtd: RawClosedLot[] | null;
  options: RawOption[];
  fills: RawFill[];
  knownExecIds?: string[];
  restingOrders: RawRestingOrder[];
  splits: RawSplit[];
  assignments: RawAssignment[];
  wealthHigh?: { highNavBase: number; highDate: string; latestAsOf: string } | null;
  fundMap: AgreementsStore["fundMap"];
  techSymbols?: string[];
  sourceWarnings?: string[];
};

export type BookPosition = RawPosition & {
  weightPct: number | null;
  valuationStatus: "ok" | "unavailable";
  isStub: boolean;
  reconciliation: "ok" | "unproven";
  reconciliationNote?: string;
  lots: BookLot[];
  tax: {
    unrlU1yBase: number | null;
    unrlO1yBase: number | null;
    unrlU1yPctNav: number | null;
    unrlO1yPctNav: number | null;
    o1ySharePct: number | null;
    next1y?: string;
  };
};

export type BookOption = {
  symbol: string;
  contract: string;
  putCall: "C" | "P";
  strike: number;
  expiry: string;
  qty: number;
  multiplier: number;
  currency?: string;
  valueBase: number | null;
  weightPct: number | null;
  valuationStatus: "ok" | "unavailable";
  underlyingPrice?: number;
  underlyingAsOf?: string;
  moneyness: "ITM" | "OTM" | "ATM" | "unknown";
  capitalPctNav?: number;
  o1yShareRisk: boolean;
  expired: boolean;
};

export type BookState = {
  version: 1;
  buildId: string;
  sourceDigest: string;
  builtAt: string;
  sourceGenerations: SourceGeneration[];
  account: {
    status: "ok" | "unavailable";
    src: "reading" | "statement" | "unavailable";
    asOf: string | null;
    stmtAsOf?: string;
    base: string;
    navBase: number | null;
    totalCashBase: number | null;
    unsettledCashBase: number | null;
    excessLiquidityBase: number | null;
    borrowingPct: number | null;
    fillsApplied: number;
    cashByCurrency: Array<CashCurrencyRow & { unsettledCash: number | null }>;
    expCcy: Record<string, number>;
    expCcyComplete: boolean;
    unvaluedPositions: number;
    /** The holdings left out of the partial currency exposure (and so of any total built on it). */
    unvaluedSymbols?: string[];
    unmappedFunds: { count: number; pctNav: number; symbols: string[] };
  };
  positions: BookPosition[];
  options: BookOption[];
  restingOrders: RawRestingOrder[];
  executions: BookExecution[];
  tax: {
    status: "ok" | "unproven";
    asOf?: string;
    lotPnlBasis: "live-mark" | "statement" | "unproven";
    ytdTaxableRealizedBase: number | null;
    ytdTaxableRealizedPctNav: number | null;
    unrlU1yPctNav: number | null;
    unrlO1yPctNav: number | null;
    shortCallO1yRisk: string[];
  };
  survival: {
    borrowPct: number | null;
    excessLiqPct: number | null;
    ddFromHighPct: number | null;
    highDate: string | null;
    wealthAsOf: string | null;
    stress: Array<{ label: string; impactPctNav: number | null; status?: "ok" | "unavailable"; unvaluedSymbols?: string[] }>;
  };
  warnings: string[];
};

const r2 = (n: number) => Math.round(n * 100) / 100;
const sleepSync = (ms: number) => { if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;

/** The calendar day in the desk's own zone, the same day the projection's alarm and lot dates use. */
export function deskDate(iso: string, dataDir?: string): string {
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: deskTimeZone(dataDir), year: "numeric", month: "2-digit", day: "2-digit" });
  const p = Object.fromEntries(fmt.formatToParts(new Date(iso)).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

export function nySessionDateOf(dateOrIso: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateOrIso)) return dateOrIso;
  return sessionClock(dateOrIso).date;
}

export function addOneCalendarYear(ymd: string): string {
  const [y, m, d] = ymd.split("-").map(Number) as [number, number, number];
  const ny = y + 1, leap = (ny % 4 === 0 && ny % 100 !== 0) || ny % 400 === 0;
  return m === 2 && d === 29 && !leap ? `${ny}-03-01` : `${String(ny).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

export function computeSourceDigest(gens: SourceGeneration[]): string {
  return createHash("sha256").update(JSON.stringify(gens), "utf8").digest("hex").slice(0, 24);
}

export function statSourceGenerations(paths: string[]): SourceGeneration[] {
  const unique = [...new Set(paths)].sort((a, b) => a.localeCompare(b));
  return unique.filter(p => existsSync(p)).map(p => {
    const st = statSync(p);
    return {
      path: p,
      mtimeMs: st.mtimeMs,
      size: st.size,
      sha256Prefix: createHash("sha256").update(ownedText(p), "utf8").digest("hex").slice(0, 16),
    };
  });
}

export function readWithConsistentSources<T>(
  pathsOrDiscover: string[] | (() => string[]),
  load: () => T,
  maxRetries = 3,
): { value: T; sourceGenerations: SourceGeneration[] } {
  const discover = typeof pathsOrDiscover === "function" ? pathsOrDiscover : () => pathsOrDiscover;
  const same = (a: SourceGeneration[], b: SourceGeneration[]) => a.length === b.length
    && a.every((x, i) => x.path === b[i]!.path && x.mtimeMs === b[i]!.mtimeMs && x.size === b[i]!.size && x.sha256Prefix === b[i]!.sha256Prefix);
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    const before = statSourceGenerations(discover());
    const value = load();
    const after = statSourceGenerations(discover());
    if (same(before, after)) return { value, sourceGenerations: after };
  }
  throw new Error(`Source files changed during read after ${maxRetries} attempts.`);
}

type TimelineEvent =
  | { kind: "fill"; ms: number; nyDate: string; seq: number; fill: RawFill; coveredByPos: boolean; coveredByLots: boolean }
  | { kind: "split"; ms: number; nyDate: string; seq: number; split: RawSplit; coveredByPos: boolean; coveredByLots: boolean }
  | { kind: "assignment"; ms: number; nyDate: string; seq: number; assignment: RawAssignment; coveredByPos: boolean; coveredByLots: boolean };

/** Deduplicates alternate broker representations (OptionEAE, OPT code="A", STK code="A") strictly 1-to-1
 * while NEVER collapsing two distinct assignments carrying different broker IDs or same-source rows. */
function deduplicateAssignments(raw: RawAssignment[]): {
  assignments: RawAssignment[];
  ambiguous: Array<{ symbol: string; reason: string }>;
  /** Share fills of representations dropped from an ambiguous group: their effect is carried by the kept rows. */
  heldExecIds: Set<string>;
} {
  type Slot = {
    row: RawAssignment;
    sources: Set<string>;
    ids: Set<string>;
  };
  const inferKind = (a: RawAssignment): string => {
    if (a.sourceKind) return a.sourceKind;
    if (a.linkedExecId && !a.putCall) return "stk-code-a";
    if (a.putCall && !a.linkedExecId) return "eae";
    return "merged";
  };
  const mergeInto = (target: Slot, a: RawAssignment, kind: string) => {
    const e = target.row;
    if (!e.putCall && a.putCall) e.putCall = a.putCall;
    if (e.contracts === undefined && a.contracts !== undefined) e.contracts = a.contracts;
    if ((!e.contract || e.contract === e.underlying) && a.contract && a.contract !== a.underlying) e.contract = a.contract;
    if (!e.linkedExecId && a.linkedExecId) e.linkedExecId = a.linkedExecId;
    if (!e.effectiveAt && a.effectiveAt) e.effectiveAt = a.effectiveAt;
    if (!e.conId && a.conId) e.conId = a.conId;
    if (e.cashDeltaNative === undefined && a.cashDeltaNative !== undefined) e.cashDeltaNative = a.cashDeltaNative;
    if (e.cashDeltaBase === undefined && a.cashDeltaBase !== undefined) e.cashDeltaBase = a.cashDeltaBase;
    if (e.markPrice === undefined && a.markPrice !== undefined) e.markPrice = a.markPrice;
    if (e.proven === false && a.proven !== false) e.proven = true;
    target.sources.add(kind);
    if (a.id) target.ids.add(a.id);
    if (a.brokerId) target.ids.add(a.brokerId);
  };

  let slots: Slot[] = [];
  const ambiguous: Array<{ symbol: string; reason: string }> = [];
  const heldExecIds = new Set<string>();

  // Rows are taken in a canonical order, so the broker file's row order never changes which rows merge
  // or which fields a merge keeps.
  const canonical = raw.map(a => ({ a, key: JSON.stringify(a) })).sort((x, y) => x.key < y.key ? -1 : x.key > y.key ? 1 : 0).map(x => x.a);
  for (const a of canonical) {
    const kind = inferKind(a);

    // 1. Exact identity match (same non-empty linkedExecId OR same non-empty id/brokerId).
    const exact = slots.find(s =>
      (Boolean(a.linkedExecId) && s.row.linkedExecId === a.linkedExecId)
      || (Boolean(a.id) && s.ids.has(a.id) && s.row.date === a.date && s.row.underlying === a.underlying)
      || (a.brokerId !== undefined && a.brokerId !== "" && s.ids.has(a.brokerId) && s.row.date === a.date && s.row.underlying === a.underlying),
    );
    if (exact) {
      mergeInto(exact, a, kind);
      continue;
    }
    const ids = new Set<string>();
    if (a.id) ids.add(a.id);
    if (a.brokerId) ids.add(a.brokerId);
    slots.push({ row: { ...a }, sources: new Set([kind]), ids });
  }

  // 2. Cross-source 1-to-1 pairing, done on the whole set rather than as rows arrive. Two representations merge
  //    only when they pair uniquely: the same effectiveAt with exactly one partner on each side, or each being the
  //    other's only possible partner. A row never takes its time or cash from a leg it was not uniquely paired with.
  //    NEVER merge two records with different non-empty linkedExecId, or two records of the same sourceKind.
  const compatible = (x: Slot, y: Slot): boolean => {
    if (x === y) return false;
    const e = x.row, a = y.row;
    if ([...y.sources].some(k => x.sources.has(k))) return false;
    const full = (s: Slot) => s.sources.has("merged") || (s.sources.has("opt-code-a") && s.sources.has("stk-code-a"));
    if ((x.sources.has("merged") && full(y)) || (y.sources.has("merged") && full(x))) return false;
    if (e.linkedExecId && a.linkedExecId && e.linkedExecId !== a.linkedExecId) return false;
    if (e.conId && a.conId && e.conId !== a.conId) return false;
    if (e.date !== a.date || e.underlying !== a.underlying || e.sharesDelta !== a.sharesDelta) return false;
    if (e.strike !== undefined && a.strike !== undefined && Math.abs(e.strike - a.strike) >= 1e-4) return false;
    if (e.contract && a.contract && e.contract !== e.underlying && a.contract !== a.underlying && e.contract !== a.contract) return false;
    return true;
  };
  const hasContract = (s: Slot) => Boolean(s.row.contract && s.row.contract !== s.row.underlying);
  const slotKey = (s: Slot) => `${hasContract(s) ? 0 : 1}|${s.row.effectiveAt ?? "~"}|${s.row.brokerId ?? "~"}|${s.row.id}|${[...s.sources].sort().join("+")}`;
  const partnersOf = (s: Slot) => slots.filter(o => compatible(s, o));
  for (let changed = true; changed;) {
    changed = false;
    slots.sort((x, y) => slotKey(x).localeCompare(slotKey(y)));
    for (const x of slots) {
      const partners = partnersOf(x);
      if (partners.length === 0) continue;
      let pick: Slot | undefined;
      const t = x.row.effectiveAt;
      if (t) {
        const sameTime = partners.filter(y => y.row.effectiveAt === t);
        if (sameTime.length === 1 && partnersOf(sameTime[0]!).filter(z => z.row.effectiveAt === t).length === 1) pick = sameTime[0];
      }
      if (!pick && partners.length === 1 && partnersOf(partners[0]!).length === 1) pick = partners[0];
      if (!pick) continue;
      // The option-side slot keeps its own fields; the other only fills what it lacks.
      const [target, other] = slotKey(x) <= slotKey(pick) ? [x, pick] : [pick, x];
      for (const k of other.sources) mergeInto(target, other.row, k);
      for (const id of other.ids) target.ids.add(id);
      slots = slots.filter(s => s !== other);
      changed = true;
      break;
    }
  }

  // 3. What still has a possible partner cannot be paired uniquely. Each such group keeps one representation per
  //    assignment, never guessed: the rows of the source kind with the most rows (option-side rows first on a tie),
  //    each with only its own time. The other rows are dropped and their linked share fills held back, so nothing
  //    counts twice, and the whole group is unproven. The result is the same in every arrival order.
  const seen = new Set<Slot>();
  for (const start of [...slots]) {
    if (seen.has(start) || partnersOf(start).length === 0) continue;
    const group: Slot[] = [];
    for (const queue = [start]; queue.length > 0;) {
      const s = queue.pop()!;
      if (seen.has(s)) continue;
      seen.add(s);
      group.push(s);
      queue.push(...partnersOf(s).filter(o => !seen.has(o)));
    }
    const sig = (s: Slot) => [...s.sources].sort().join("+");
    const counts = new Map<string, Slot[]>();
    for (const s of group) counts.set(sig(s), [...(counts.get(sig(s)) ?? []), s]);
    const keep = [...counts.values()].sort((x, y) => y.length - x.length
      || Number(x.some(hasContract) ? 0 : 1) - Number(y.some(hasContract) ? 0 : 1)
      || sig(x[0]!).localeCompare(sig(y[0]!)))[0]!;
    for (const s of group) {
      if (keep.includes(s)) { s.row.proven = false; continue; }
      if (s.row.linkedExecId) heldExecIds.add(s.row.linkedExecId);
      slots = slots.filter(o => o !== s);
    }
    ambiguous.push({
      symbol: start.row.underlying,
      reason: `Ambiguous equal-term assignment group on ${start.row.date} (${group.length} broker rows that cannot be paired uniquely); reconciliation unproven.`,
    });
  }

  // Flag ambiguous unlinked multi-assignment groups where representation counts diverge (e.g. 2 EAE rows but only 1 unlinked STK row).
  const byGroup = new Map<string, Slot[]>();
  for (const s of slots) {
    const k = `${s.row.date}|${s.row.underlying}|${s.row.sharesDelta}`;
    const arr = byGroup.get(k) ?? [];
    arr.push(s);
    byGroup.set(k, arr);
  }
  for (const [, group] of byGroup) {
    if (group.length < 2) continue;
    const anyLinked = group.some(s => Boolean(s.row.linkedExecId));
    const allLinked = group.every(s => Boolean(s.row.linkedExecId));
    const hasMixedSources = new Set(group.map(s => [...s.sources].sort().join("+"))).size > 1;
    if ((anyLinked && !allLinked) || hasMixedSources) {
      for (const s of group) {
        if (!s.row.linkedExecId) s.row.proven = false;
      }
      ambiguous.push({
        symbol: group[0]!.row.underlying,
        reason: `Ambiguous unlinked multi-assignment group on ${group[0]!.row.date} (${group.length} slots with mismatched broker leg coverage); reconciliation unproven.`,
      });
    }
  }

  return { assignments: slots.map(s => s.row), ambiguous, heldExecIds };
}

export function reconcileBookState(inputs: BookStateInputs, sourceGenerations: SourceGeneration[] = []): BookState {
  const warnings = [...(inputs.sourceWarnings ?? [])];
  const accountStatus: "ok" | "unavailable" = inputs.account.status === "unavailable"
    || inputs.account.src === "unavailable"
    || inputs.account.asOf === null
    || inputs.account.navBase === null
    || !Number.isFinite(inputs.account.navBase)
    || inputs.account.navBase <= 0
    ? "unavailable"
    : "ok";
  const navBase = accountStatus === "ok" ? inputs.account.navBase! : null;
  const baseCcy = inputs.account.base;
  const todayDesk = deskDate(inputs.now, inputs.dataDir);
  const todayNy = sessionClock(inputs.now).date;

  const stmtCut = inputs.account.stmtAsOf ?? (inputs.account.asOf ? nySessionDateOf(inputs.account.asOf) : "");
  const readingCutMs = inputs.account.asOf ? Date.parse(inputs.account.asOf) : NaN;
  const knownExecs = new Set(inputs.knownExecIds ?? []);

  const fxLookup = new Map<string, number>([[baseCcy, 1]]);
  for (const c of inputs.cashByCurrency) {
    if (c.currency === baseCcy) fxLookup.set(c.currency, 1);
    else if (c.fxToBase !== null && Number.isFinite(c.fxToBase) && c.fxToBase > 0) fxLookup.set(c.currency, c.fxToBase);
  }
  for (const p of inputs.positions) {
    if (p.currency === baseCcy) fxLookup.set(p.currency, 1);
    else if (p.fxToBase !== undefined && p.fxToBase !== null && Number.isFinite(p.fxToBase) && p.fxToBase > 0 && !fxLookup.has(p.currency)) {
      fxLookup.set(p.currency, p.fxToBase);
    }
  }
  const resolveFx = (currency: string, explicit?: number | null): number | null => {
    if (currency === baseCcy) return 1;
    if (explicit !== undefined && explicit !== null && Number.isFinite(explicit) && explicit > 0) return explicit;
    return fxLookup.get(currency) ?? null;
  };

  const posMap = new Map<string, RawPosition>(inputs.positions.map(p => [p.symbol, { ...p }]));
  const lotMap = new Map<string, RawLot[]>();
  for (const l of inputs.lots) {
    const a = lotMap.get(l.symbol) ?? [];
    a.push({ ...l });
    lotMap.set(l.symbol, a);
  }
  const optList = inputs.options.map(o => ({ ...o, multiplier: o.multiplier ?? 100 }));
  const cashByCcyMap = new Map<string, CashCurrencyRow>(
    inputs.cashByCurrency.map(c => [c.currency, { ...c, fxToBase: c.currency === baseCcy ? 1 : c.fxToBase }]),
  );
  let cashMissingFx = false;

  const applyNativeCashDelta = (currency: string, deltaNative: number, explicitFx?: number | null, dateStr = todayNy) => {
    if (!Number.isFinite(deltaNative) || deltaNative === 0) return;
    const fx = resolveFx(currency, explicitFx);
    if (fx === null) {
      cashMissingFx = true;
      warnings.push(`Missing FX rate for ${currency} -> ${baseCcy}; cash reconciliation incomplete.`);
    }
    const row = cashByCcyMap.get(currency);
    if (row) {
      row.endingCash = r2(row.endingCash + deltaNative);
      if (row.fxToBase === null && fx !== null) row.fxToBase = fx;
    } else if (cashByCcyMap.size > 0) {
      cashByCcyMap.set(currency, { currency, endingCash: r2(deltaNative), settledCash: 0, fxToBase: fx, fxDate: dateStr });
    }
  };

  const dedupedFills: RawFill[] = [];
  const seenExecIds = new Set<string>();
  for (const f of inputs.fills) {
    if (seenExecIds.has(f.execId)) continue;
    seenExecIds.add(f.execId);
    dedupedFills.push(f);
  }
  const fillById = new Map(dedupedFills.map(f => [f.execId, f]));

  const isCoveredByPos = (eventMs: number, nyDate: string, execId?: string): boolean => {
    if (execId && knownExecs.has(execId)) return true;
    if (accountStatus === "unavailable") return true;
    if (inputs.account.src === "reading") return Number.isFinite(readingCutMs) ? eventMs <= readingCutMs : true;
    return stmtCut ? nyDate <= stmtCut : true;
  };
  const isCoveredByLots = (nyDate: string, execId?: string): boolean => {
    if (execId && knownExecs.has(execId)) return true;
    if (!stmtCut) return true;
    return nyDate <= stmtCut;
  };

  const cancelledUncoveredIds = new Set<string>();
  const nettedBustIds = new Set<string>();
  for (const f of dedupedFills) {
    if (f.action === "bust" && f.cancelsExecId) {
      const orig = fillById.get(f.cancelsExecId);
      if (orig) {
        const origCovered = isCoveredByPos(Date.parse(orig.executedAt), nySessionDateOf(orig.executedAt), orig.execId);
        const bustCovered = isCoveredByPos(Date.parse(f.executedAt), nySessionDateOf(f.executedAt), f.execId);
        if (!origCovered && !bustCovered) {
          cancelledUncoveredIds.add(orig.execId);
          nettedBustIds.add(f.execId);
        }
      }
    }
  }

  // Dedupe assignment representations BEFORE replay AND pre-link explicit assignment share fills strictly 1-to-1.
  const { assignments: normalizedAssignments, ambiguous: ambiguousAssignments, heldExecIds } = deduplicateAssignments(inputs.assignments);
  const linkedAssignmentFillIds = new Set<string>();
  for (const f of dedupedFills) {
    if ((f.action ?? "trade") === "trade" && f.secType !== "OPT" && f.secType !== "FOP" && heldExecIds.has(f.execId)) linkedAssignmentFillIds.add(f.execId);
  }
  const fillConsumedAssignmentIdx = new Set<number>();
  // Pass 1: exact broker linkedExecId matches (strictly 1-to-1).
  for (let ai = 0; ai < normalizedAssignments.length; ai++) {
    const a = normalizedAssignments[ai]!;
    if (!a.linkedExecId) continue;
    const match = dedupedFills.find(f =>
      (f.action ?? "trade") === "trade"
      && f.secType !== "OPT" && f.secType !== "FOP"
      && f.execId === a.linkedExecId
      && !linkedAssignmentFillIds.has(f.execId),
    );
    if (match) {
      linkedAssignmentFillIds.add(match.execId);
      fillConsumedAssignmentIdx.add(ai);
    }
  }
  // Pass 2: broker-tagged assignmentLeg fills not yet linked — pair strictly 1-to-1 with unconsumed assignments.
  // Fills go in time order, so which fill is left unmatched never depends on the file's row order. A pick only
  // holds the fill back; the assignment keeps its own time.
  const byTimeThenId = [...dedupedFills].sort((x, y) => x.executedAt.localeCompare(y.executedAt) || x.execId.localeCompare(y.execId));
  for (const f of byTimeThenId) {
    if ((f.action ?? "trade") !== "trade" || !f.assignmentLeg) continue;
    if (f.secType === "OPT" || f.secType === "FOP") continue;
    if (linkedAssignmentFillIds.has(f.execId)) continue;
    const fNy = nySessionDateOf(f.executedAt);
    const fSigned = f.side === "BUY" ? f.qty : -f.qty;
    const eligible = normalizedAssignments
      .map((a, idx) => ({ a, idx }))
      .filter(({ a, idx }) => !fillConsumedAssignmentIdx.has(idx) && !a.linkedExecId
        && f.symbol === a.underlying && fNy === a.date && fSigned === a.sharesDelta);
    if (eligible.length >= 1) {
      const pick = eligible[0]!;
      linkedAssignmentFillIds.add(f.execId);
      fillConsumedAssignmentIdx.add(pick.idx);
      pick.a.linkedExecId = f.execId;
    } else {
      ambiguousAssignments.push({
        symbol: f.symbol,
        reason: `Unmatched broker assignment share fill ${f.execId} on ${fNy} (${fSigned} shares) has no corresponding option assignment leg; reconciliation unproven.`,
      });
    }
  }

  const timeline: TimelineEvent[] = [];
  let seq = 0;
  for (const f of dedupedFills) {
    const ms = Date.parse(f.executedAt), nyDate = nySessionDateOf(f.executedAt);
    timeline.push({
      kind: "fill", ms: Number.isFinite(ms) ? ms : 0, nyDate, seq: seq++, fill: f,
      coveredByPos: isCoveredByPos(ms, nyDate, f.execId),
      coveredByLots: isCoveredByLots(nyDate, f.execId),
    });
  }
  for (const sp of inputs.splits) {
    if (sp.ratio <= 0) continue;
    const ms = Date.parse(sp.effectiveAt ?? `${sp.date}T00:00:00Z`);
    timeline.push({
      kind: "split", ms: Number.isFinite(ms) ? ms : 0, nyDate: sp.date, seq: seq++, split: sp,
      coveredByPos: isCoveredByPos(ms, sp.date),
      coveredByLots: isCoveredByLots(sp.date),
    });
  }
  for (const a of normalizedAssignments) {
    const ms = Date.parse(a.effectiveAt ?? `${a.date}T20:00:00Z`);
    timeline.push({
      kind: "assignment", ms: Number.isFinite(ms) ? ms : 0, nyDate: a.date, seq: seq++, assignment: a,
      coveredByPos: isCoveredByPos(ms, a.date),
      coveredByLots: isCoveredByLots(a.date),
    });
  }
  timeline.sort((a, b) => a.ms - b.ms || a.seq - b.seq);

  const unprovenSymbols = new Map<string, string>();
  const markUnproven = (sym: string, reason: string) => {
    if (!unprovenSymbols.has(sym)) unprovenSymbols.set(sym, reason);
    warnings.push(`${sym}: ${reason}`);
  };
  for (const amb of ambiguousAssignments) markUnproven(amb.symbol, amb.reason);

  const applyOptionFillDelta = (f: RawFill, signedContracts: number, fx: number | null, nyDate: string, label: string) => {
    const mult = f.multiplier && f.multiplier > 0 ? f.multiplier : 100;
    const contractName = f.contract ?? f.symbol;
    const cashNative = -(signedContracts * f.price * mult);
    applyNativeCashDelta(f.currency, cashNative, fx, nyDate);
    const idx = optList.findIndex(o => o.contract === contractName);
    if (idx >= 0) {
      const opt = optList[idx]!;
      const oldQty = opt.qty;
      const oldVal = opt.valueBase;
      const nextQty = oldQty + signedContracts;
      if (nextQty === 0) optList.splice(idx, 1);
      else {
        opt.qty = nextQty;
        // Preserve SIGNED mark/quantity arithmetic across zero reversals (long->short or short->long)!
        if (oldQty !== 0 && oldVal !== null && Math.sign(oldVal) === Math.sign(oldQty)) {
          const unitMarkBase = oldVal / oldQty;
          opt.valueBase = r2(nextQty * unitMarkBase);
        } else if (f.price > 0 && fx !== null) {
          opt.valueBase = r2(nextQty * f.price * mult * fx);
        } else {
          opt.valueBase = null;
          markUnproven(f.symbol, `Option ${label} (${contractName}) has unproven valuation after quantity update to ${nextQty}.`);
        }
      }
    } else if (f.putCall && f.strike !== undefined && f.expiry) {
      const val = fx !== null && f.price > 0 ? r2(signedContracts * f.price * mult * fx) : null;
      if (val === null) markUnproven(f.symbol, `Option ${label} (${contractName}) opened without provable base valuation.`);
      optList.push({
        symbol: f.symbol,
        contract: contractName,
        putCall: f.putCall,
        strike: f.strike,
        expiry: f.expiry,
        qty: signedContracts,
        multiplier: mult,
        currency: f.currency,
        fxToBase: fx,
        valueBase: val,
      });
    } else {
      markUnproven(f.symbol, `Option ${label} (${contractName}) lacks putCall/strike/expiry to open option contract; not treated as shares.`);
    }
  };

  const executions: BookExecution[] = [];
  let fillsApplied = 0;

  for (const ev of timeline) {
    if (ev.kind === "fill") {
      const f = ev.fill;
      const action = f.action ?? "trade";
      const isOpt = f.secType === "OPT" || f.secType === "FOP";
      const baseExec: Omit<BookExecution, "deltaApplied"> = {
        execId: f.execId,
        symbol: f.symbol,
        ...(f.contract ? { contract: f.contract } : {}),
        side: f.side,
        qty: f.qty,
        price: f.price,
        currency: f.currency,
        executedAt: f.executedAt,
        nyDate: ev.nyDate,
        kind: action,
        ...(f.cancelsExecId ? { cancelsExecId: f.cancelsExecId } : {}),
        ...(f.account ? { account: f.account } : {}),
        ...(f.secType ? { secType: f.secType } : {}),
        ...(f.multiplier !== undefined ? { multiplier: f.multiplier } : {}),
        ...(f.conId ? { conId: f.conId } : {}),
      };

      if (cancelledUncoveredIds.has(f.execId) || nettedBustIds.has(f.execId)) {
        executions.push({ ...baseExec, deltaApplied: false });
        continue;
      }

      // If this share fill is explicitly linked to a normalized assignment event, let the assignment handler apply
      // the share+cash+option legs ONCE (order-independent) while retaining the execution in the ledger!
      if (linkedAssignmentFillIds.has(f.execId)) {
        executions.push({ ...baseExec, deltaApplied: false });
        continue;
      }

      if (ev.coveredByPos && ev.coveredByLots) {
        executions.push({ ...baseExec, deltaApplied: false });
        continue;
      }

      if (action === "bust" || action === "correction") {
        const orig = f.cancelsExecId ? fillById.get(f.cancelsExecId) : undefined;
        if (!orig) {
          markUnproven(f.symbol, `${action} ${f.execId} references unknown original execution ${f.cancelsExecId ?? "(missing)"}; reconciliation unproven.`);
          executions.push({ ...baseExec, deltaApplied: false });
          continue;
        }
        const origIsOpt = orig.secType === "OPT" || orig.secType === "FOP";
        const origSigned = orig.side === "BUY" ? orig.qty : -orig.qty;
        const origFx = resolveFx(orig.currency, orig.fxToBase);

        if (!ev.coveredByPos) {
          if (origIsOpt) {
            applyOptionFillDelta(orig, -origSigned, origFx, ev.nyDate, `${action} reversal`);
          } else {
            const origCashNative = orig.side === "BUY" ? orig.qty * orig.price : -(orig.qty * orig.price);
            applyNativeCashDelta(orig.currency, origCashNative, origFx, ev.nyDate);
            const ex = posMap.get(orig.symbol);
            if (ex) {
              ex.qty -= origSigned;
              const fx = resolveFx(ex.currency, ex.fxToBase ?? origFx);
              if (fx !== null && ex.markPrice !== null) ex.valueBase = r2(ex.qty * ex.markPrice * fx);
              else { ex.valueBase = null; markUnproven(orig.symbol, `Missing mark or FX for ${ex.currency} during ${action} reversal.`); }
            }
          }
          fillsApplied++;
        }
        if (!origIsOpt && origSigned > 0 && !ev.coveredByLots) {
          const lots = lotMap.get(orig.symbol) ?? [];
          const origNy = nySessionDateOf(orig.executedAt);
          const idx = lots.findIndex(l => l.openDate === origNy && Math.abs(l.qty - orig.qty) < 1e-6);
          if (idx >= 0) lots.splice(idx, 1);
          else markUnproven(orig.symbol, `Reversed ${action} could not match original lot cleanly.`);
        } else if (!origIsOpt && origSigned < 0) {
          markUnproven(orig.symbol, `Reversed SELL (${action} ${f.execId}) leaves lot basis unproven until next Flex statement.`);
        }

        if (action === "correction") {
          const corrSigned = f.side === "BUY" ? f.qty : -f.qty;
          const corrFx = resolveFx(f.currency, f.fxToBase);
          if (!ev.coveredByPos) {
            if (isOpt) {
              applyOptionFillDelta(f, corrSigned, corrFx, ev.nyDate, "correction");
            } else {
              applyNativeCashDelta(f.currency, f.side === "BUY" ? -(f.qty * f.price) : f.qty * f.price, corrFx, ev.nyDate);
              const ex = posMap.get(f.symbol);
              if (ex) {
                ex.qty += corrSigned;
                const fx = resolveFx(ex.currency, ex.fxToBase ?? corrFx);
                if (fx !== null && ex.markPrice !== null) ex.valueBase = r2(ex.qty * ex.markPrice * fx);
                else ex.valueBase = null;
              } else if (corrSigned > 0) {
                posMap.set(f.symbol, {
                  symbol: f.symbol, assetCategory: "STK", currency: f.currency, qty: corrSigned,
                  markPrice: f.price, valueBase: corrFx !== null ? r2(corrSigned * f.price * corrFx) : null, fxToBase: corrFx,
                });
              }
            }
          }
          if (!isOpt && corrSigned > 0 && !ev.coveredByLots) {
            const sl = lotMap.get(f.symbol) ?? [];
            sl.push({ symbol: f.symbol, qty: corrSigned, openDate: ev.nyDate, holdingPeriodDate: ev.nyDate, costBasisBase: corrFx !== null ? r2(corrSigned * f.price * corrFx) : null, unrealizedPnlBase: 0, proven: corrFx !== null });
            lotMap.set(f.symbol, sl);
          }
        }
        executions.push({ ...baseExec, deltaApplied: !ev.coveredByPos });
        continue;
      }

      // Ordinary trade execution (OPT/FOP stays in option ledger with multiplier; STK/ETF updates share ledger!)
      const signedQty = f.side === "BUY" ? f.qty : -f.qty;
      const fx = resolveFx(f.currency, f.fxToBase);
      if (fx === null) markUnproven(f.symbol, `Missing FX rate for ${f.currency} on trade ${f.execId}.`);

      if (isOpt) {
        if (!ev.coveredByPos) {
          applyOptionFillDelta(f, signedQty, fx, ev.nyDate, "fill");
          fillsApplied++;
        }
        executions.push({ ...baseExec, deltaApplied: !ev.coveredByPos });
        continue;
      }

      const tradeNative = f.qty * f.price;
      const tradeBase = fx !== null ? tradeNative * fx : null;
      if (!ev.coveredByPos) {
        applyNativeCashDelta(f.currency, f.side === "BUY" ? -tradeNative : tradeNative, fx, ev.nyDate);
        const ex = posMap.get(f.symbol);
        if (ex) {
          ex.qty += signedQty;
          const posFx = resolveFx(ex.currency, ex.fxToBase ?? fx);
          if (posFx !== null && ex.markPrice !== null) ex.valueBase = r2(ex.qty * ex.markPrice * posFx);
          else ex.valueBase = null;
        } else if (signedQty > 0) {
          posMap.set(f.symbol, {
            symbol: f.symbol, assetCategory: "STK", currency: f.currency, qty: signedQty,
            markPrice: f.price, valueBase: tradeBase !== null ? r2(tradeBase) : null, fxToBase: fx,
          });
        }
        fillsApplied++;
      }
      if (!ev.coveredByLots && signedQty > 0) {
        const sl = lotMap.get(f.symbol) ?? [];
        sl.push({
          symbol: f.symbol, qty: signedQty, openDate: ev.nyDate, holdingPeriodDate: ev.nyDate,
          costBasisBase: tradeBase !== null ? r2(tradeBase) : null, unrealizedPnlBase: 0, proven: tradeBase !== null,
        });
        lotMap.set(f.symbol, sl);
      }
      executions.push({ ...baseExec, deltaApplied: !ev.coveredByPos });
      continue;
    }

    if (ev.kind === "split") {
      const sp = ev.split;
      if (!ev.coveredByLots) {
        for (const l of lotMap.get(sp.symbol) ?? []) l.qty *= sp.ratio;
      }
      if (!ev.coveredByPos) {
        const p = posMap.get(sp.symbol);
        if (p) {
          p.qty *= sp.ratio;
          if (p.markPrice !== null) p.markPrice /= sp.ratio;
        }
      }
      if (!ev.coveredByPos || !ev.coveredByLots) {
        executions.push({
          execId: `split:${sp.symbol}:${sp.date}`, symbol: sp.symbol, side: "BUY", qty: sp.ratio, price: 0,
          currency: baseCcy, executedAt: sp.effectiveAt ?? `${sp.date}T00:00:00Z`, nyDate: sp.date,
          kind: "split", deltaApplied: !ev.coveredByPos,
        });
      }
      continue;
    }

    // Normalized assignment event: reduces option contract quantity, applies share+cash legs ONCE, requires real mark for proven valuation!
    const a = ev.assignment;
    if (ev.coveredByPos && ev.coveredByLots) {
      executions.push({
        execId: `asgn:${a.id}`, symbol: a.underlying, side: a.sharesDelta >= 0 ? "BUY" : "SELL",
        qty: Math.abs(a.sharesDelta),
        price: a.strike ?? (a.sharesDelta && a.cashDeltaNative ? Math.abs(a.cashDeltaNative / a.sharesDelta) : 0),
        currency: a.currency ?? baseCcy, executedAt: a.effectiveAt ?? `${a.date}T20:00:00Z`, nyDate: a.date,
        kind: "assignment", deltaApplied: false,
      });
      continue;
    }

    if (a.proven === false) markUnproven(a.underlying, `Assignment ${a.id} (${a.contract}) lacks complete leg proof.`);

    // 1. Reduce matching option contract quantity by assigned contracts ONLY.
    const optIdx = optList.findIndex(o => o.contract === a.contract || (a.putCall && a.strike !== undefined && o.symbol === a.underlying && o.putCall === a.putCall && Math.abs(o.strike - a.strike) < 1e-4 && (!a.expiry || o.expiry === a.expiry)));
    if (optIdx >= 0 && !ev.coveredByPos) {
      const opt = optList[optIdx]!;
      const mult = opt.multiplier || 100;
      const inferredContracts = a.contracts ?? (a.sharesDelta !== 0 && Math.abs(a.sharesDelta) % mult === 0 ? Math.abs(a.sharesDelta) / mult : undefined);
      if (!inferredContracts || inferredContracts <= 0) {
        markUnproven(a.underlying, `Assignment ${a.id} could not determine contract count for ${a.contract}.`);
      } else {
        const beforeAbs = Math.abs(opt.qty);
        const remainingAbs = Math.max(0, beforeAbs - inferredContracts);
        if (remainingAbs === 0) optList.splice(optIdx, 1);
        else {
          const ratio = remainingAbs / beforeAbs;
          opt.qty = opt.qty < 0 ? -remainingAbs : remainingAbs;
          if (opt.valueBase !== null) opt.valueBase = r2(opt.valueBase * ratio);
        }
      }
    }

    // 2. Apply underlying share + native cash delta once (explicitly linked share fills were already held back!).
    const ccy = a.currency ?? baseCcy;
    const fx = resolveFx(ccy, a.fxToBase);
    const cashNative = a.cashDeltaNative !== undefined
      ? a.cashDeltaNative
      : (a.cashDeltaBase !== undefined && fx !== null ? a.cashDeltaBase / fx : undefined);
    const cashBase = a.cashDeltaBase !== undefined
      ? a.cashDeltaBase
      : (cashNative !== undefined && fx !== null ? cashNative * fx : null);

    if (!ev.coveredByPos) {
      if (cashNative !== undefined) applyNativeCashDelta(ccy, cashNative, fx, a.date);
      else markUnproven(a.underlying, `Assignment ${a.id} missing cash delta in native currency.`);

      const existingPos = posMap.get(a.underlying);
      const valuationMark = a.markPrice ?? existingPos?.markPrice ?? null;
      if (existingPos) {
        existingPos.qty += a.sharesDelta;
        const posFx = resolveFx(existingPos.currency, existingPos.fxToBase ?? fx);
        if (posFx !== null && valuationMark !== null) {
          existingPos.markPrice = valuationMark;
          existingPos.valueBase = r2(existingPos.qty * valuationMark * posFx);
        } else {
          existingPos.valueBase = null;
          markUnproven(a.underlying, `Assignment ${a.id} lacked market mark or FX to revalue ${a.underlying}.`);
        }
      } else if (a.sharesDelta > 0) {
        if (valuationMark === null || fx === null) {
          // NEVER silently certify strike cash as market valuation; keep valuation unavailable & unproven!
          markUnproven(a.underlying, `Put assignment ${a.id} created ${a.underlying} without market mark or FX; valuation unproven.`);
          posMap.set(a.underlying, {
            symbol: a.underlying, assetCategory: "STK", currency: ccy, qty: a.sharesDelta,
            markPrice: valuationMark, valueBase: null, fxToBase: fx,
          });
        } else {
          posMap.set(a.underlying, {
            symbol: a.underlying, assetCategory: "STK", currency: ccy, qty: a.sharesDelta,
            markPrice: valuationMark, valueBase: r2(a.sharesDelta * valuationMark * fx), fxToBase: fx,
          });
        }
      } else if (a.sharesDelta < 0) {
        markUnproven(a.underlying, `Call assignment ${a.id} delivered shares for an unheld underlying.`);
      }
    }

    if (!ev.coveredByLots && a.sharesDelta > 0) {
      const sl = lotMap.get(a.underlying) ?? [];
      sl.push({
        symbol: a.underlying, qty: a.sharesDelta, openDate: a.date, holdingPeriodDate: a.date,
        costBasisBase: cashBase !== null ? r2(Math.abs(cashBase)) : null, unrealizedPnlBase: 0, proven: cashBase !== null,
      });
      lotMap.set(a.underlying, sl);
    }

    executions.push({
      execId: `asgn:${a.id}`, symbol: a.underlying, side: a.sharesDelta >= 0 ? "BUY" : "SELL",
      qty: Math.abs(a.sharesDelta),
      price: a.strike ?? (a.sharesDelta && cashNative !== undefined ? Math.abs(cashNative / a.sharesDelta) : 0),
      currency: ccy, executedAt: a.effectiveAt ?? `${a.date}T20:00:00Z`, nyDate: a.date,
      kind: "assignment", deltaApplied: !ev.coveredByPos,
    });
  }

  // Reconcile per-currency cash & totals without inventing FX=1 or settled cash!
  const hasCash = cashByCcyMap.size > 0;
  let anyMissingSettled = false;
  const cashRows = [...cashByCcyMap.values()].map(c => {
    if (c.currency !== baseCcy && (c.fxToBase === null || !(c.fxToBase > 0))) {
      cashMissingFx = true;
      warnings.push(`Missing FX rate for cash currency ${c.currency}; total cash unavailable.`);
    }
    if (c.settledCash === null) {
      anyMissingSettled = true;
      warnings.push(`Settled cash unavailable for ${c.currency}.`);
    }
    return { ...c, unsettledCash: c.settledCash !== null ? r2(c.endingCash - c.settledCash) : null };
  });
  const totalCashBase = hasCash && !cashMissingFx
    ? r2(cashRows.reduce((s, c) => s + c.endingCash * (c.currency === baseCcy ? 1 : c.fxToBase!), 0))
    : null;
  const unsettledCashBase = hasCash && !cashMissingFx && !anyMissingSettled
    ? r2(cashRows.reduce((s, c) => s + (c.unsettledCash ?? 0) * (c.currency === baseCcy ? 1 : c.fxToBase!), 0))
    : null;
  if (!hasCash) warnings.push("Cash balance unavailable in account source.");

  const fundMapBySym = new Map(inputs.fundMap.map(f => [f.symbol, f]));
  const expCcyBase: Record<string, number> = {};
  const addExp = (ccy: string, v: number) => { expCcyBase[ccy] = (expCcyBase[ccy] ?? 0) + v; };
  for (const c of cashRows) {
    const fx = c.currency === baseCcy ? 1 : c.fxToBase;
    if (fx !== null && fx > 0) addExp(c.currency, c.endingCash * fx);
  }

  const unmappedFundSyms: string[] = [];
  let unmappedFundBase = 0;
  let taxUnproven = accountStatus === "unavailable";
  let totalUnrlU1yBase = 0;
  let totalUnrlO1yBase = 0;
  const usingLiveMarks = accountStatus === "ok" && inputs.account.src === "reading"
    && !!inputs.account.stmtAsOf && inputs.account.asOf !== null && nySessionDateOf(inputs.account.asOf) > inputs.account.stmtAsOf;
  const positions: BookPosition[] = [];

  for (const [sym, orphanLots] of lotMap) {
    if (!posMap.has(sym) && orphanLots.some(l => l.qty > 0)) {
      taxUnproven = true;
      warnings.push(`Orphan positive lots remain for absent/sold symbol ${sym}; tax totals unproven.`);
    }
  }

  for (const p of posMap.values()) {
    const valuationAvailable = p.qty === 0 || (p.valueBase !== null && Number.isFinite(p.valueBase) && p.markPrice !== null && Number.isFinite(p.markPrice));
    const valuationStatus: "ok" | "unavailable" = valuationAvailable ? "ok" : "unavailable";
    const weightPct = valuationAvailable && p.valueBase !== null && navBase !== null && navBase > 0
      ? r2((p.valueBase / navBase) * 100)
      : null;
    // A nonzero holding whose valuation is unavailable MUST NEVER be classified as a stub!
    const isStub = p.subCategory === "ESCROW" || (valuationAvailable && p.qty !== 0 && weightPct !== null && Math.abs(weightPct) < 0.05);

    const rawLots = lotMap.get(p.symbol) ?? [];
    let symbolLotMissingProof = false;
    const perShareBase = valuationAvailable && p.qty > 0 && p.valueBase !== null ? p.valueBase / p.qty : null;

    const lots: BookLot[] = rawLots.map(l => {
      const hp = l.holdingPeriodDate ?? l.openDate;
      const hasDates = typeof l.openDate === "string" && typeof hp === "string";
      const hasBasis = l.costBasisBase !== null && Number.isFinite(l.costBasisBase);
      const computedPnl = usingLiveMarks && perShareBase !== null && hasBasis
        ? r2(perShareBase * l.qty - l.costBasisBase!)
        : l.unrealizedPnlBase;
      const hasPnl = computedPnl !== null && Number.isFinite(computedPnl);
      const proven = l.proven !== false && hasDates && hasBasis && hasPnl;
      if (!proven) symbolLotMissingProof = true;
      const crosses1yDate = hp ? addOneCalendarYear(hp) : null;
      return {
        symbol: l.symbol, qty: l.qty, openDate: l.openDate, holdingPeriodDate: hp,
        costBasisBase: l.costBasisBase, unrealizedPnlBase: hasPnl ? computedPnl : null,
        crosses1yDate, over1y: crosses1yDate ? todayDesk >= crosses1yDate : null, proven,
      };
    });

    let reconciliation: "ok" | "unproven" = "ok";
    let reconciliationNote: string | undefined;
    if (!valuationAvailable) {
      reconciliation = "unproven";
      reconciliationNote = `Position valuation unavailable (missing mark price or FX rate for ${p.currency}).`;
      taxUnproven = true;
      warnings.push(`${p.symbol}: ${reconciliationNote}`);
    } else if (unprovenSymbols.has(p.symbol)) {
      reconciliation = "unproven";
      reconciliationNote = unprovenSymbols.get(p.symbol);
      taxUnproven = true;
    } else if (symbolLotMissingProof) {
      reconciliation = "unproven";
      reconciliationNote = "One or more tax lots are missing open date, cost basis, or unrealized P&L.";
      taxUnproven = true;
      warnings.push(`Lot proof incomplete for ${p.symbol}.`);
    } else if (!isStub && (p.assetCategory === "STK" || p.assetCategory === "ETF")) {
      const lotSum = lots.reduce((s, l) => s + l.qty, 0);
      if (p.qty > 0) {
        if (lots.length === 0 || Math.abs(lotSum - p.qty) / p.qty > 0.001) {
          reconciliation = "unproven";
          reconciliationNote = `Lot sum ${lotSum} diverges from position qty ${p.qty}.`;
          taxUnproven = true;
          warnings.push(`Lot reconciliation unproven for ${p.symbol}: ${reconciliationNote}`);
        }
      } else if (lotSum > 0) {
        reconciliation = "unproven";
        reconciliationNote = `Stale positive lots (${lotSum}) remain for position qty ${p.qty}.`;
        taxUnproven = true;
        warnings.push(`Lot reconciliation unproven for ${p.symbol}: ${reconciliationNote}`);
      }
    }

    let u1y = 0, o1y = 0, o1yQty = 0, totalLotQty = 0, next1y: string | undefined;
    const includeLotsInTax = p.qty > 0 && reconciliation === "ok";
    if (includeLotsInTax) {
      for (const l of lots) {
        if (!l.proven || l.unrealizedPnlBase === null || l.over1y === null) continue;
        totalLotQty += l.qty;
        if (l.over1y) { o1y += l.unrealizedPnlBase; o1yQty += l.qty; }
        else {
          u1y += l.unrealizedPnlBase;
          if (l.crosses1yDate && l.crosses1yDate > todayDesk && (!next1y || l.crosses1yDate < next1y)) next1y = l.crosses1yDate;
        }
      }
      totalUnrlU1yBase += u1y;
      totalUnrlO1yBase += o1y;
    }

    if (!isStub && p.qty !== 0 && valuationAvailable && p.valueBase !== null) {
      const mapped = fundMapBySym.get(p.symbol);
      if (mapped) {
        for (const [ccy, pct] of Object.entries(mapped.split)) addExp(ccy, p.valueBase * (pct / 100));
      } else {
        addExp(p.currency, p.valueBase);
        if (p.assetCategory === "ETF" || p.subCategory === "ETF") { unmappedFundSyms.push(p.symbol); unmappedFundBase += p.valueBase; }
      }
    }

    positions.push({
      ...p, weightPct, valuationStatus, isStub, reconciliation,
      ...(reconciliationNote ? { reconciliationNote } : {}),
      lots,
      tax: includeLotsInTax
        ? {
            unrlU1yBase: r2(u1y), unrlO1yBase: r2(o1y),
            unrlU1yPctNav: navBase !== null && navBase > 0 ? r2((u1y / navBase) * 100) : null,
            unrlO1yPctNav: navBase !== null && navBase > 0 ? r2((o1y / navBase) * 100) : null,
            o1ySharePct: totalLotQty > 0 ? r2((o1yQty / totalLotQty) * 100) : 0,
            ...(next1y ? { next1y } : {}),
          }
        : { unrlU1yBase: null, unrlO1yBase: null, unrlU1yPctNav: null, unrlO1yPctNav: null, o1ySharePct: null },
    });
  }
  positions.sort((a, b) => (b.weightPct ?? -1) - (a.weightPct ?? -1) || a.symbol.localeCompare(b.symbol));
  if (unmappedFundSyms.length && navBase !== null && navBase > 0) {
    warnings.push(`Unmapped funds (${unmappedFundSyms.length}, ${r2((unmappedFundBase / navBase) * 100)}% NAV): ${unmappedFundSyms.join(", ")}.`);
  }

  const posBySym = new Map(positions.map(p => [p.symbol, p]));
  const shortCallO1yRisk: string[] = [];
  const options: BookOption[] = [];
  for (const o of optList) {
    const expired = o.expiry < todayNy;
    if (expired) warnings.push(`Expired option still present: ${o.contract} (expired ${o.expiry}).`);
    const moneyness: BookOption["moneyness"] = o.underlyingPrice === undefined ? "unknown"
      : Math.abs(o.underlyingPrice - o.strike) < 1e-6 ? "ATM"
      : (o.putCall === "C" ? o.underlyingPrice > o.strike : o.underlyingPrice < o.strike) ? "ITM" : "OTM";

    let capitalPctNav: number | undefined;
    if (o.putCall === "P" && o.qty < 0 && navBase !== null && navBase > 0) {
      const optCcy = o.currency ?? posBySym.get(o.symbol)?.currency ?? baseCcy;
      const optFx = resolveFx(optCcy, o.fxToBase);
      if (optFx !== null) {
        capitalPctNav = r2((Math.abs(o.qty) * o.strike * o.multiplier * optFx / navBase) * 100);
      } else {
        warnings.push(`Missing FX rate for short put collateral on ${o.contract} (${optCcy}).`);
      }
    }
    const o1yShareRisk = o.putCall === "C" && o.qty < 0 && (posBySym.get(o.symbol)?.tax.o1ySharePct ?? 0) > 0;
    if (o1yShareRisk) shortCallO1yRisk.push(o.contract);
    options.push({
      symbol: o.symbol, contract: o.contract, putCall: o.putCall, strike: o.strike, expiry: o.expiry,
      qty: o.qty, multiplier: o.multiplier,
      ...(o.currency ? { currency: o.currency } : {}),
      valueBase: o.valueBase !== null ? r2(o.valueBase) : null,
      weightPct: o.valueBase !== null && navBase !== null && navBase > 0 ? r2((o.valueBase / navBase) * 100) : null,
      valuationStatus: o.valueBase !== null ? "ok" : "unavailable",
      ...(o.underlyingPrice !== undefined ? { underlyingPrice: o.underlyingPrice } : {}),
      ...(o.underlyingAsOf ? { underlyingAsOf: o.underlyingAsOf } : {}),
      moneyness,
      ...(capitalPctNav !== undefined ? { capitalPctNav } : {}),
      o1yShareRisk,
      expired,
    });
  }

  let ytdTaxableRealizedBase: number | null = null;
  if (inputs.closedLotsYtd === null) {
    taxUnproven = true;
    warnings.push("Closed-lot trade history unavailable or incomplete; YTD taxable realized gain is unproven.");
  } else {
    ytdTaxableRealizedBase = r2(
      inputs.closedLotsYtd
        .filter(c => c.closedDate < addOneCalendarYear(c.openedDate))
        .reduce((s, c) => s + c.realizedBase, 0),
    );
  }

  const expCcy: Record<string, number> = {};
  if (navBase !== null && navBase > 0) {
    for (const [ccy, val] of Object.entries(expCcyBase)) {
      const pct = r2((val / navBase) * 100);
      if (Math.abs(pct) >= 0.05) expCcy[ccy] = pct;
    }
  }

  const borrowingPct = totalCashBase === null || navBase === null || navBase <= 0 ? null : totalCashBase < 0 ? r2((-totalCashBase / navBase) * 100) : 0;
  const excessLiqPct = inputs.account.excessLiquidityBase == null || navBase === null || navBase <= 0 ? null : r2((inputs.account.excessLiquidityBase / navBase) * 100);
  const ddFromHighPct = inputs.wealthHigh && inputs.wealthHigh.highNavBase > 0 && navBase !== null ? r2(((navBase - inputs.wealthHigh.highNavBase) / inputs.wealthHigh.highNavBase) * 100) : null;
  if (!inputs.wealthHigh) warnings.push("Wealth history unavailable; drawdown from high is null.");

  const unvaluedNonzero = positions.filter(p => p.qty !== 0 && p.valuationStatus === "unavailable");
  const expCcyComplete = unvaluedNonzero.length === 0 && accountStatus === "ok" && totalCashBase !== null;

  const nonStubEquities = positions.filter(p => !p.isStub && (p.assetCategory === "STK" || p.assetCategory === "ETF") && p.qty !== 0);
  const valuedEquities = nonStubEquities.filter(p => p.weightPct !== null);
  const unvaluedEquities = nonStubEquities.filter(p => p.weightPct === null);
  const eqWt = valuedEquities.reduce((s, p) => s + (p.weightPct ?? 0), 0);
  const techSet = inputs.techSymbols?.length ? new Set(inputs.techSymbols) : null;
  const stress: BookState["survival"]["stress"] = [];
  if (techSet) {
    const unvaluedTech = unvaluedEquities.filter(p => techSet.has(p.symbol));
    if (unvaluedTech.length > 0) {
      stress.push({ label: "tech -20%", impactPctNav: null, status: "unavailable", unvaluedSymbols: unvaluedTech.map(p => p.symbol) });
    } else {
      const techWt = valuedEquities.filter(p => techSet.has(p.symbol)).reduce((s, p) => s + (p.weightPct ?? 0), 0);
      stress.push({ label: "tech -20%", impactPctNav: r2(-techWt * 0.2), status: "ok" });
    }
  } else {
    if (unvaluedEquities.length > 0) {
      stress.push({ label: "equities -20%", impactPctNav: null, status: "unavailable", unvaluedSymbols: unvaluedEquities.map(p => p.symbol) });
    } else {
      stress.push({ label: "equities -20%", impactPctNav: r2(-eqWt * 0.2), status: "ok" });
    }
  }
  const unvaluedBtc = unvaluedNonzero.filter(p => p.currency === "BTC" || /^BTC/i.test(p.symbol));
  const unvaluedUsd = unvaluedNonzero.filter(p => p.currency === "USD" || Boolean(fundMapBySym.get(p.symbol)?.split.USD));
  stress.push(
    unvaluedBtc.length > 0
      ? { label: "btc -40%", impactPctNav: null, status: "unavailable", unvaluedSymbols: unvaluedBtc.map(p => p.symbol) }
      : { label: "btc -40%", impactPctNav: r2(-(expCcy.BTC ?? 0) * 0.4), status: "ok" },
    unvaluedUsd.length > 0
      ? { label: "usd -10%", impactPctNav: null, status: "unavailable", unvaluedSymbols: unvaluedUsd.map(p => p.symbol) }
      : { label: "usd -10%", impactPctNav: r2(-(expCcy.USD ?? 0) * 0.1), status: "ok" },
  );

  const buildId = crypto.randomUUID();
  const sourceDigest = computeSourceDigest(sourceGenerations);

  return {
    version: 1, buildId, sourceDigest, builtAt: inputs.now, sourceGenerations,
    account: {
      status: accountStatus,
      src: accountStatus === "ok" ? inputs.account.src : "unavailable",
      asOf: inputs.account.asOf,
      ...(inputs.account.stmtAsOf ? { stmtAsOf: inputs.account.stmtAsOf } : {}),
      base: baseCcy,
      navBase: navBase !== null ? r2(navBase) : null,
      totalCashBase,
      unsettledCashBase,
      excessLiquidityBase: inputs.account.excessLiquidityBase ?? null,
      borrowingPct,
      fillsApplied,
      cashByCurrency: cashRows,
      expCcy,
      expCcyComplete,
      unvaluedPositions: unvaluedNonzero.length,
      ...(unvaluedNonzero.length > 0 ? { unvaluedSymbols: unvaluedNonzero.map(p => p.symbol) } : {}),
      unmappedFunds: {
        count: unmappedFundSyms.length,
        pctNav: navBase !== null && navBase > 0 ? r2((unmappedFundBase / navBase) * 100) : 0,
        symbols: unmappedFundSyms,
      },
    },
    positions, options, restingOrders: inputs.restingOrders, executions,
    tax: {
      status: taxUnproven ? "unproven" : "ok",
      ...(inputs.account.stmtAsOf ? { asOf: inputs.account.stmtAsOf } : {}),
      lotPnlBasis: taxUnproven ? "unproven" : usingLiveMarks ? "live-mark" : "statement",
      ytdTaxableRealizedBase,
      ytdTaxableRealizedPctNav: ytdTaxableRealizedBase !== null && navBase !== null && navBase > 0 ? r2((ytdTaxableRealizedBase / navBase) * 100) : null,
      unrlU1yPctNav: !taxUnproven && navBase !== null && navBase > 0 ? r2((totalUnrlU1yBase / navBase) * 100) : null,
      unrlO1yPctNav: !taxUnproven && navBase !== null && navBase > 0 ? r2((totalUnrlO1yBase / navBase) * 100) : null,
      shortCallO1yRisk,
    },
    survival: {
      borrowPct: borrowingPct, excessLiqPct, ddFromHighPct,
      highDate: inputs.wealthHigh?.highDate ?? null,
      wealthAsOf: inputs.wealthHigh?.latestAsOf ?? null,
      stress,
    },
    warnings,
  };
}

export function withBookStateLock<T>(root: string, fn: () => T, waitMs = 3000): T {
  const dir = safeRoot(root), lockPath = join(dir, BOOK_STATE_LOCK_FILE);
  if (existsSync(lockPath)) {
    const st = lstatSync(lockPath);
    if (st.isSymbolicLink() || !st.isFile()) throw new Error("book-state.lock must be a regular owned file.");
  }
  const fd = openSync(lockPath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid?.()) throw new Error("book-state.lock is not an owned regular file.");
    const deadline = performance.now() + Math.max(0, waitMs);
    while (osFlock(fd, LOCK_EX | LOCK_NB) !== 0) {
      if (performance.now() >= deadline) throw new Error("book-state.lock is busy.");
      sleepSync(10);
    }
    try { return fn(); } finally { osFlock(fd, LOCK_UN); }
  } finally { closeSync(fd); }
}

export function buildBookState(root: string, inputs: BookStateInputs, sourcePaths: string[] | (() => string[]) = []): BookState {
  return withBookStateLock(root, () => {
    const { value, sourceGenerations } = readWithConsistentSources(sourcePaths, () => reconcileBookState({ ...inputs, dataDir: root }));
    const state: BookState = { ...value, sourceGenerations, sourceDigest: computeSourceDigest(sourceGenerations) };
    writeOwnedJsonAtomic(root, BOOK_STATE_FILE, JSON.stringify(state) + "\n");
    return state;
  });
}

// Strict nested serialized schema validation for Layer 1 book-state.json.
const finiteNum = z.number().finite();
const nullableFinite = finiteNum.nullable();
const usableIso = z.string().refine(s => Number.isFinite(Date.parse(s)), "Invalid timestamp");

const bookStateSchema = z.object({
  version: z.literal(1),
  buildId: z.string().min(1),
  sourceDigest: z.string().min(1),
  builtAt: usableIso,
  sourceGenerations: z.array(z.object({ path: z.string().min(1), mtimeMs: finiteNum, size: finiteNum, sha256Prefix: z.string().min(1) })),
  account: z.object({
    status: z.enum(["ok", "unavailable"]),
    src: z.enum(["reading", "statement", "unavailable"]),
    asOf: z.string().nullable(),
    stmtAsOf: z.string().optional(),
    base: z.string().min(1),
    navBase: nullableFinite,
    totalCashBase: nullableFinite,
    unsettledCashBase: nullableFinite,
    excessLiquidityBase: nullableFinite,
    borrowingPct: nullableFinite,
    fillsApplied: finiteNum,
    cashByCurrency: z.array(z.object({
      currency: z.string().min(1),
      endingCash: finiteNum,
      settledCash: nullableFinite,
      fxToBase: nullableFinite,
      fxDate: z.string().min(1),
      unsettledCash: nullableFinite,
    })),
    expCcy: z.record(z.string(), finiteNum),
    expCcyComplete: z.boolean(),
    unvaluedPositions: finiteNum,
    unvaluedSymbols: z.array(z.string()).optional(),
    unmappedFunds: z.object({ count: finiteNum, pctNav: finiteNum, symbols: z.array(z.string()) }),
  }),
  positions: z.array(z.object({
    symbol: z.string().min(1),
    assetCategory: z.enum(["STK", "ETF", "OPT", "FOP", "CASH", "OTHER"]),
    currency: z.string().min(1),
    qty: finiteNum,
    markPrice: nullableFinite,
    valueBase: nullableFinite,
    weightPct: nullableFinite,
    valuationStatus: z.enum(["ok", "unavailable"]),
    isStub: z.boolean(),
    reconciliation: z.enum(["ok", "unproven"]),
    lots: z.array(z.object({
      symbol: z.string().min(1),
      qty: finiteNum,
      openDate: z.string().nullable(),
      holdingPeriodDate: z.string().nullable(),
      costBasisBase: nullableFinite,
      unrealizedPnlBase: nullableFinite,
      crosses1yDate: z.string().nullable(),
      over1y: z.boolean().nullable(),
      proven: z.boolean(),
    })),
    tax: z.object({
      unrlU1yBase: nullableFinite,
      unrlO1yBase: nullableFinite,
      unrlU1yPctNav: nullableFinite,
      unrlO1yPctNav: nullableFinite,
      o1ySharePct: nullableFinite,
    }),
  })),
  options: z.array(z.object({
    symbol: z.string().min(1),
    contract: z.string().min(1),
    putCall: z.enum(["C", "P"]),
    strike: finiteNum,
    expiry: z.string().min(1),
    qty: finiteNum,
    multiplier: finiteNum,
    valueBase: nullableFinite,
    weightPct: nullableFinite,
    valuationStatus: z.enum(["ok", "unavailable"]),
    moneyness: z.enum(["ITM", "OTM", "ATM", "unknown"]),
    o1yShareRisk: z.boolean(),
    expired: z.boolean(),
  })),
  restingOrders: z.array(z.object({
    orderId: z.string().min(1),
    symbol: z.string().min(1),
    side: z.enum(["BUY", "SELL"]),
    qty: finiteNum,
    placedAt: usableIso,
  })),
  executions: z.array(z.object({
    execId: z.string().min(1),
    symbol: z.string().min(1),
    side: z.enum(["BUY", "SELL"]),
    qty: finiteNum,
    price: finiteNum,
    currency: z.string().min(1),
    executedAt: usableIso,
    nyDate: z.string().min(1),
    kind: z.enum(["trade", "bust", "correction", "split", "assignment"]),
    deltaApplied: z.boolean(),
  })),
  tax: z.object({
    status: z.enum(["ok", "unproven"]),
    lotPnlBasis: z.enum(["live-mark", "statement", "unproven"]),
    ytdTaxableRealizedBase: nullableFinite,
    ytdTaxableRealizedPctNav: nullableFinite,
    unrlU1yPctNav: nullableFinite,
    unrlO1yPctNav: nullableFinite,
    shortCallO1yRisk: z.array(z.string()),
  }),
  survival: z.object({
    borrowPct: nullableFinite,
    excessLiqPct: nullableFinite,
    ddFromHighPct: nullableFinite,
    highDate: z.string().nullable(),
    wealthAsOf: z.string().nullable(),
    stress: z.array(z.object({ label: z.string().min(1), impactPctNav: nullableFinite, status: z.enum(["ok", "unavailable"]).optional(), unvaluedSymbols: z.array(z.string()).optional() })),
  }),
  warnings: z.array(z.string()),
});

export function readBookState(root: string): { ok: true; data: BookState } | { ok: false; error: string } {
  try {
    const file = join(safeRoot(root), BOOK_STATE_FILE);
    if (!existsSync(file)) return { ok: false, error: "book-state.json is missing." };
    const parsed: unknown = JSON.parse(ownedText(file));
    const check = bookStateSchema.safeParse(parsed);
    if (!check.success) return { ok: false, error: `book-state.json has invalid shape: ${check.error.issues[0]?.path.join(".") || "root"} ${check.error.issues[0]?.message ?? ""}`.trim() };
    return { ok: true, data: parsed as BookState };
  } catch (e) { return { ok: false, error: e instanceof Error ? e.message : "book-state.json could not be read." }; }
}

export function readBookDetail(root: string, symbol: string):
  | { ok: true; buildId: string; builtAt: string; position: BookPosition | null; options: BookOption[]; executions: BookExecution[]; restingOrders: RawRestingOrder[] }
  | { ok: false; error: string } {
  const state = readBookState(root);
  if (!state.ok) return state;
  const position = state.data.positions.find(p => p.symbol === symbol) ?? null;
  const options = state.data.options.filter(o => o.symbol === symbol);
  const executions = state.data.executions.filter(e => e.symbol === symbol);
  const restingOrders = state.data.restingOrders.filter(r => r.symbol === symbol);
  if (!position && options.length === 0 && executions.length === 0 && restingOrders.length === 0) {
    return { ok: false, error: `Symbol "${symbol}" not found in book-state.json.` };
  }
  return { ok: true, buildId: state.data.buildId, builtAt: state.data.builtAt, position, options, executions, restingOrders };
}

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { activePolicyLines, standingPlanOverrideFor, type AgreementsStore } from "./agreements";
import { BOOK_STATE_FILE, nySessionDateOf, withBookStateLock, type BookState } from "./book-state";
import { bookLevelKey } from "./agreement-types";
import { deskTimeZone } from "./config";
import { sessionClock, settledUSSessionDate, usRegularCloseMinute } from "./data/volume";
import { writeOwnedJsonAtomic, type DeskView, type ReadDeskViewResult } from "./desk-view";
import { ownedText, safeRoot } from "./idea-journal";

export const PROJECTION_FILE = "projection.json";
export const PROJECTION_MAX_BYTES = 10_240;
export const RESULT_PLACEHOLDER = "not available until faults 4 to 6 are fixed";
export const SERIOUS_SEC_FORMS = new Set(["8-K", "6-K", "NT 10-Q", "NT 10-K", "10-Q", "10-K", "SC 13D"]);

export class ProjectionFloorOverflowError extends Error {
  constructor(public bytes: number) {
    super(`projection-floor-over-ceiling: protected floor is ${bytes} bytes (ceiling ${PROJECTION_MAX_BYTES}); alarms and signs are never clipped.`);
  }
}

export type AlarmRuntimeEntry = { armed: boolean; lastTouchDay?: string; pendingClose?: boolean; deliveryFailed?: boolean; noLongerHeld?: boolean };
export type StandingPlanStatus = {
  id: string;
  /** The plan's name, given only when standing-plans.json gives it no `planId`, so an
   *  agreements override keyed by that name still reaches it (standingPlanOverrideFor). */
  name?: string;
  scheduled?: string;
  bought?: boolean;
  /** Exact status from calc/standing-plans.ts (`bought`, `partly bought`, `not bought`, `unknown`, `paused`, `unavailable`). */
  status?: "bought" | "partly bought" | "not bought" | "unknown" | "paused" | "unavailable";
  note?: string;
  error?: string;
};
export type RecentFilingInput = { at: string; symbol?: string; form: string; summary: string };
export type RichProjectionPosition = {
  sym: string;
  wt: number | null;
  role: string;
  stance?: "hold" | "add" | "trim";
  valuationUnavailable?: boolean;
  tax: { u1y: number | null; o1y: number | null; o1yPct: number | null; next1y?: string };
  ev?: string;
  test?: string;
};

export type ProjectionBuildInputs = {
  now: string;
  dataDir?: string;
  trigger: string;
  bookState: BookState;
  agreements: AgreementsStore;
  deskView: ReadDeskViewResult;
  alarmRuntime: { pollAsOf?: string; unavailableReason?: string; levels: Record<string, AlarmRuntimeEntry> };
  earnings: { asOf?: string; resultsDatesAsOf?: string; nextBySymbol: Record<string, string> };
  watchers: {
    standingPlansAsOf?: string;
    standingPlansError?: string;
    standingPlans: StandingPlanStatus[];
    btcBandAsOf?: string;
    btcBandStatus?: "ok" | "waiting" | "error" | "unavailable";
    btcBandSummary?: string;
    oldCoinAsOf?: string;
    oldCoinError?: string;
    oldCoinSummary?: string;
  };
  recentFilings: RecentFilingInput[];
};

export type ProjectionV2 = {
  meta: {
    v: 2;
    buildId: string;
    sourceDigest: string;
    builtAt: string;
    validUntil: string;
    validUntilReason: string;
    sourceStamp: string;
    trigger: string;
    bookRef: string;
    stale: string[];
    warnings: string[];
    overflow: boolean;
    omitted: { holdingDetail?: number; positions?: number; recent?: number; sources?: number; tests?: number; ref?: string };
    sources: Record<string, { asOf: string | null; src: string }>;
  };
  account: {
    status: "ok" | "unavailable";
    src: "reading" | "statement" | "unavailable";
    asOf: string | null;
    stmtAsOf?: string;
    fills: number;
    base: string;
    cashPct: number | null;
    unsettledPct: number | null;
    cashCcy: Record<string, number>;
    expCcy: Record<string, number>;
    expCcyComplete: boolean;
    unvaluedPositions: number;
    unvaluedSymbols?: string[];
    unmappedFunds: { count: number; pctNav: number };
  };
  result: string | NonNullable<DeskView["result"]>;
  view: DeskView["view"] | null;
  survival: { borrowPct: number | null; excessLiqPct: number | null; ddFromHighPct: number | null; highDate: string | null; stress: Array<{ label: string; impactPctNav: number | null; status?: "ok" | "unavailable"; unvaluedSymbols?: string[] }> };
  tax: { status: "ok" | "unproven"; ytdTaxablePctNav: number | null; unrlU1yPctNav: number | null; unrlO1yPctNav: number | null; shortCallO1yRisk: string[] };
  bets: Array<{ id: string; name: string; wt: number | null; valuationUnavailable?: boolean; capPct?: number; mode?: string; overCap?: boolean }>;
  playPot: { used: number | null; cap: number | null; room: number | null; move: number | null; status: "ok" | "over-cap" | "move-out" | "unavailable"; reason?: string };
  positions: Array<RichProjectionPosition | string>;
  stubs: { n: number; pct: number };
  options: Array<{ sym: string; c: string; exp: string; qty: number; wt: number | null; risk: string; o1yShareRisk?: boolean }>;
  alarms: Array<{ sym: string; cond: string; until?: string; kind: "alert" | "sell-line"; armed: boolean | null; lastTouchDay?: string; pendingClose?: boolean; phone?: false }>;
  plans: Array<{ id: string; status: string; detail: string; asOf?: string }>;
  policy: string[];
  signs: Array<{ id: string; summary: string; symbols: string[] }> | null;
  // No outside-calendar rows here: whats_new.outsideDates carries every one of them whole from desk-view.json, and
  // the copy here was cut to a few rows most days to fit the ceiling.
  // Fills and SEC filings only: whats_new.notes carries the last 25 hours of notes whole, and note rows here took
  // about a fifth of the ceiling.
  recent: Array<{ at: string; kind: "fill" | "filing"; sym?: string; text: string }>;
};

const r1 = (n: number) => Math.round(n * 10) / 10;
const r2 = (n: number) => Math.round(n * 100) / 100;
const DAY_MS = 86_400_000, MIN_MS = 60_000;
const tzFmts = new Map<string, Intl.DateTimeFormat>();

/** The desk's calendar day for the alarm end-date test, the same day the projection's alarms use. */
export function alarmDay(ms: number, dataDir?: string): string {
  return tzClock(ms, deskTimeZone(dataDir)).date;
}

/** A line past its end date is hidden unless a close check it owes is still pending. The projection's alarms and the
 * symbol tool share this, since stage keeps expired lines in agreements.json as records the watcher skips. */
export function expiredLevelHidden(until: string | undefined, rt: { pendingClose?: boolean } | undefined, today: string): boolean {
  return Boolean(until && until < today) && !rt?.pendingClose;
}

function tzClock(ms: number, tz: string): { date: string; minute: number } {
  let fmt = tzFmts.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    });
    tzFmts.set(tz, fmt);
  }
  const p = Object.fromEntries(fmt.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, minute: Number(p.hour) * 60 + Number(p.minute) };
}

const addDaysYmd = (ymd: string, d: number) => new Date(Date.parse(`${ymd}T12:00:00Z`) + d * DAY_MS).toISOString().slice(0, 10);
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${a}T12:00:00Z`) - Date.parse(`${b}T12:00:00Z`)) / DAY_MS);

export function wallClockToUtcMs(ymd: string, minuteOfDay: number, timeZone: string): number {
  let guess = Date.parse(`${ymd}T00:00:00Z`) + minuteOfDay * MIN_MS;
  for (let i = 0; i < 3; i++) {
    const got = tzClock(guess, timeZone), delta = daysBetween(ymd, got.date) * 1440 + (minuteOfDay - got.minute);
    if (delta === 0) break;
    guess += delta * MIN_MS;
  }
  return guess;
}

export function nextUsRegularOpenMs(nowMs: number): number | undefined {
  const ny = tzClock(nowMs, "America/New_York");
  if (usRegularCloseMinute(ny.date) !== undefined && ny.minute < 570) return wallClockToUtcMs(ny.date, 570, "America/New_York");
  for (let i = 1; i <= 14; i++) {
    const d = addDaysYmd(ny.date, i);
    if (usRegularCloseMinute(d) !== undefined) return wallClockToUtcMs(d, 570, "America/New_York");
  }
  return undefined;
}

function settledSessionsBehind(asOfDate: string, latestSettled: string): number {
  if (asOfDate >= latestSettled) return 0;
  let count = 0;
  for (let d = addDaysYmd(asOfDate, 1); d <= latestSettled && count < 20; d = addDaysYmd(d, 1)) {
    if (usRegularCloseMinute(d) !== undefined || d > "2028-12-31") count++;
  }
  return count;
}

type ResolvedOutside = { id: string; startDate: string; endDate: string; title: string; bears?: string[]; bet?: string; isResults: boolean };

function resolveOutsideEntries(dv: DeskView | null, nextEarnings: Record<string, string>): ResolvedOutside[] {
  if (!dv) return [];
  const out: ResolvedOutside[] = [];
  for (const o of dv.outside) {
    if (!((o.bears?.length ?? 0) > 0 || !!o.bet)) continue;
    let startDate: string | undefined;
    let endDate: string | undefined;
    if (o.kind === "results") {
      const syms = o.symbols ?? (o.symbol ? [o.symbol] : []);
      for (const sym of syms) {
        const earned = nextEarnings[sym] ?? o.date;
        if (earned) {
          out.push({
            id: `${o.id}:${sym}`, startDate: earned, endDate: earned,
            title: syms.length > 1 ? `${sym}: ${o.title}` : o.title,
            ...(o.bears ? { bears: o.bears } : {}),
            ...(o.bet ? { bet: o.bet } : {}),
            isResults: true,
          });
        }
      }
      continue;
    } else if (o.from && o.to) {
      startDate = o.from;
      endDate = o.to;
    } else if (o.date) {
      startDate = o.date;
      endDate = o.date;
    }
    if (!startDate || !endDate) continue;
    out.push({
      id: o.id, startDate, endDate, title: o.title,
      ...(o.bears ? { bears: o.bears } : {}),
      ...(o.bet ? { bet: o.bet } : {}),
      isResults: false,
    });
  }
  return out;
}

function computeFreshness(
  inputs: ProjectionBuildInputs,
  recentItems: ProjectionV2["recent"],
  next1yDates: string[],
  resolvedOutside: ResolvedOutside[],
) {
  const nowMs = Date.parse(inputs.now), stale: string[] = [], deadlines: Array<{ ms: number; reason: string }> = [];
  const add = (ms: number | undefined, reason: string) => { if (ms !== undefined && Number.isFinite(ms) && ms > nowMs) deadlines.push({ ms, reason }); };

  // The level watcher polls 07:00 to 23:00 in the desk's own zone (src/level-watch.ts inLevelWindow), so its window is read there too.
  const zone = deskTimeZone(inputs.dataDir), desk = tzClock(nowMs, zone);
  if (desk.minute >= 420 && desk.minute < 1380) {
    const winEnd = wallClockToUtcMs(desk.date, 1380, zone);
    add(winEnd, "alarms:desk-close");
    if (inputs.alarmRuntime.unavailableReason) {
      stale.push(`alarms unavailable (${inputs.alarmRuntime.unavailableReason})`);
    } else {
      const pollMs = inputs.alarmRuntime.pollAsOf ? Date.parse(inputs.alarmRuntime.pollAsOf) : NaN;
      if (!Number.isFinite(pollMs) || nowMs >= pollMs + 15 * MIN_MS) stale.push("alarms stale (>15m in the desk's alarm window)");
      else add(pollMs + 15 * MIN_MS, "alarms:desk-15m");
    }
  } else {
    if (inputs.alarmRuntime.unavailableReason) stale.push(`alarms unavailable (${inputs.alarmRuntime.unavailableReason})`);
    add(wallClockToUtcMs(desk.minute < 420 ? desk.date : addDaysYmd(desk.date, 1), 420, zone), "alarms:desk-open");
  }

  const ny = sessionClock(inputs.now), todayClose = usRegularCloseMinute(ny.date), latestSettled = settledUSSessionDate(inputs.now);
  add(wallClockToUtcMs(addDaysYmd(ny.date, 1), 0, "America/New_York"), "ny-calendar:midnight");
  if (inputs.bookState.account.status === "unavailable" || !inputs.bookState.account.asOf) {
    stale.push("account unavailable");
  } else if (todayClose !== undefined && ny.minute >= 570 && ny.minute < todayClose) {
    const accMs = Date.parse(inputs.bookState.account.asOf);
    if (inputs.bookState.account.src !== "reading" || !Number.isFinite(accMs) || nowMs >= accMs + 15 * MIN_MS) stale.push("account stale (>15m in NY session)");
    else add(accMs + 15 * MIN_MS, "account:ny-regular-15m");
    add(wallClockToUtcMs(ny.date, todayClose, "America/New_York"), "ny-session:close");
  } else {
    if (settledSessionsBehind(nySessionDateOf(inputs.bookState.account.asOf), latestSettled) > 1) stale.push("account stale (>1 settled NY session)");
    add(nextUsRegularOpenMs(nowMs), "ny-session:open");
  }
  if (todayClose !== undefined && ny.minute < 1020) add(wallClockToUtcMs(ny.date, 1020, "America/New_York"), "ny-session:settled-cutoff");

  const ttl = (asOf: string | undefined, ms: number, staleMsg: string, reason: string, isDate = false, required = false) => {
    if (!asOf) {
      if (required) stale.push(staleMsg);
      return;
    }
    const exp = (isDate || /^\d{4}-\d{2}-\d{2}$/.test(asOf) ? Date.parse(`${asOf.slice(0, 10)}T00:00:00Z`) : Date.parse(asOf)) + ms;
    if (!Number.isFinite(exp) || nowMs >= exp) stale.push(staleMsg); else add(exp, reason);
  };
  if (inputs.deskView.ok) {
    ttl(inputs.deskView.data.view.asOf, 8 * DAY_MS, "desk view stale (>8d)", "desk-view:8d", true, true);
    if (inputs.deskView.data.result) ttl(inputs.deskView.data.result.asOf, 8 * DAY_MS, "result stale (>8d)", "result:8d", true, false);
  } else stale.push("desk view stale (unavailable)");

  if (!inputs.bookState.survival.wealthAsOf) stale.push("wealth drawdown stale (unavailable)");
  else if (settledSessionsBehind(nySessionDateOf(inputs.bookState.survival.wealthAsOf), latestSettled) > 2) stale.push("wealth drawdown stale (>2 NY sessions)");

  if (!inputs.bookState.account.stmtAsOf) stale.push("tax/flex statement stale (unavailable)");
  else if (settledSessionsBehind(nySessionDateOf(inputs.bookState.account.stmtAsOf), latestSettled) > 2) stale.push("tax/flex statement stale (>2 NY sessions)");

  const nyWday = new Date(`${ny.date}T12:00:00Z`).getUTCDay();
  if (nyWday >= 1 && nyWday <= 5) {
    ttl(inputs.earnings.asOf, 36 * 3_600_000, "earnings dates stale (>36h weekday)", "earnings:36h", false, true);
    if (resolvedOutside.some(o => o.isResults)) {
      ttl(inputs.earnings.resultsDatesAsOf ?? inputs.earnings.asOf, 36 * 3_600_000, "outside results refresh stale (>36h weekday)", "outside-results:36h", false, true);
    }
  }

  if (inputs.watchers.standingPlansError) stale.push(`standing-plans error (${inputs.watchers.standingPlansError})`);
  else ttl(inputs.watchers.standingPlansAsOf, 2 * DAY_MS, "standing-plans stale (>2d)", "standing-plans:2d", false, inputs.watchers.standingPlans.length > 0);

  if (inputs.watchers.btcBandStatus === "error" || inputs.watchers.btcBandStatus === "unavailable") {
    stale.push(`btc-band ${inputs.watchers.btcBandStatus}`);
  } else {
    ttl(inputs.watchers.btcBandAsOf, 8 * DAY_MS, "btc-band stale (>8d)", "btc-band:8d", false, Boolean(inputs.watchers.btcBandSummary));
  }

  if (inputs.watchers.oldCoinError) stale.push(`old-coin-watch error (${inputs.watchers.oldCoinError})`);
  else ttl(inputs.watchers.oldCoinAsOf, 30 * MIN_MS, "old-coin-watch stale (>30m)", "old-coin:30m", false, true);
  // The rebuild doesn't track that watch's file (state-rebuild.ts says why), so a stale or error line is looked at again.
  add(nowMs + 30 * MIN_MS, "old-coin:recheck");

  const staleOpt = inputs.bookState.options.find(o => !o.underlyingAsOf || settledSessionsBehind(nySessionDateOf(o.underlyingAsOf), latestSettled) > 1);
  if (staleOpt) stale.push(`option underlying price stale (${staleOpt.contract})`);

  for (const l of inputs.agreements.levels) if (l.until) add(wallClockToUtcMs(addDaysYmd(l.until, 1), 0, zone), "alarm:until");
  for (const e of inputs.agreements.events) add(wallClockToUtcMs(addDaysYmd(e.until, 1), 0, "America/New_York"), "event:until");
  for (const o of inputs.bookState.options) if (o.expiry >= ny.date) add(wallClockToUtcMs(addDaysYmd(o.expiry, 1), 0, "America/New_York"), "option:expiry");
  for (const s of inputs.agreements.stress) add(Date.parse(s.until), "stress:until");
  for (const d of next1yDates) add(wallClockToUtcMs(d, 0, zone), "lot:1y-crossing");
  const recentWinMs = (nyWday === 1 ? 36 : 24) * 3_600_000;
  for (const r of recentItems) add(Date.parse(r.at) + recentWinMs, "recent:24h");

  deadlines.sort((a, b) => a.ms - b.ms);
  const best = deadlines[0] ?? { ms: nowMs + 15 * MIN_MS, reason: "fallback:15m" };
  return { stale, validUntil: new Date(best.ms).toISOString(), validUntilReason: best.reason };
}

const fmtSigned = (v: number | null) => v === null ? "?" : `${v >= 0 ? "+" : ""}${r1(v)}`;
const compactLine = (p: RichProjectionPosition) =>
  `${p.sym}:${p.wt === null ? "?" : `${r1(p.wt)}%`},${p.role},${p.stance ?? "-"},u${fmtSigned(p.tax.u1y)}/o${fmtSigned(p.tax.o1y)}${p.ev ? `,${p.ev.slice(5)}` : ""}`;
const compactLineWithTest = (p: RichProjectionPosition) => p.test ? `${compactLine(p)} | test: ${p.test}` : compactLine(p);

export function buildProjection(inputs: ProjectionBuildInputs): ProjectionV2 {
  const { bookState, agreements } = inputs;
  const warnings = [...bookState.warnings], nowMs = Date.parse(inputs.now), nyToday = sessionClock(inputs.now).date, deskToday = alarmDay(nowMs, inputs.dataDir), latestSettled = settledUSSessionDate(inputs.now);
  if (!inputs.deskView.ok) warnings.push(`desk-view.json unavailable: ${inputs.deskView.error}`);
  const dv = inputs.deskView.ok ? inputs.deskView.data : null;

  const labelBySym = new Map(agreements.labels.map(l => [l.symbol, l]));
  const dvHoldBySym = new Map((dv?.holdings ?? []).map(h => [h.symbol, h]));
  const genuine = bookState.positions.filter(p => !p.isStub && p.qty !== 0), stubList = bookState.positions.filter(p => p.isStub);
  const heldSyms = new Set(genuine.map(p => p.symbol)), assignedToBet = new Set<string>(), next1yDates: string[] = [];

  const richPositions: RichProjectionPosition[] = genuine.map(p => {
    const lbl = labelBySym.get(p.symbol), dvh = dvHoldBySym.get(p.symbol);
    if (!lbl) warnings.push(`Unlabelled holding: ${p.symbol}`);
    const ev = p.assetCategory === "STK" ? inputs.earnings.nextBySymbol[p.symbol] : undefined;
    if (p.tax.next1y) next1yDates.push(p.tax.next1y);
    return {
      sym: p.symbol,
      wt: p.weightPct !== null ? r2(p.weightPct) : null,
      role: lbl?.label ?? "unlabelled",
      ...(dvh ? { stance: dvh.stance } : {}),
      ...(p.valuationStatus === "unavailable" ? { valuationUnavailable: true } : {}),
      tax: {
        u1y: p.tax.unrlU1yPctNav !== null ? r2(p.tax.unrlU1yPctNav) : null,
        o1y: p.tax.unrlO1yPctNav !== null ? r2(p.tax.unrlO1yPctNav) : null,
        o1yPct: p.tax.o1ySharePct !== null ? r1(p.tax.o1ySharePct) : null,
        ...(p.tax.next1y ? { next1y: p.tax.next1y } : {}),
      },
      ...(ev ? { ev } : {}),
      ...(dvh?.test ? { test: dvh.test } : {}),
    };
  });

  const nav = bookState.account.navBase;
  const cashPct = bookState.account.totalCashBase !== null && nav !== null && nav > 0 ? r2((bookState.account.totalCashBase / nav) * 100) : null;
  const unsettledPct = bookState.account.unsettledCashBase !== null && nav !== null && nav > 0 ? r2((bookState.account.unsettledCashBase / nav) * 100) : null;
  const posBySym = new Map(genuine.map(p => [p.symbol, p]));
  // NEVER count null weights as 0 in bets or play pot!
  const bets: ProjectionV2["bets"] = agreements.bets.map(b => {
    for (const s of b.symbols) assignedToBet.add(s);
    const missingVal = b.symbols.some(s => (s === "CASH" && cashPct === null) || (posBySym.get(s)?.weightPct === null));
    if (missingVal) {
      return {
        id: b.id, name: b.name, wt: null, valuationUnavailable: true,
        ...(b.capPct !== undefined ? { capPct: b.capPct } : {}),
        ...(b.mode ? { mode: b.mode } : {}),
      };
    }
    const wt = r2(b.symbols.reduce((sum, s) => sum + (s === "CASH" ? (cashPct ?? 0) : (posBySym.get(s)?.weightPct ?? 0)), 0));
    return { id: b.id, name: b.name, wt, ...(b.capPct !== undefined ? { capPct: b.capPct } : {}), ...(b.mode ? { mode: b.mode } : {}), ...(b.capPct !== undefined && wt > b.capPct ? { overCap: true } : {}) };
  });
  const unassigned = genuine.filter(p => !assignedToBet.has(p.symbol)).map(p => p.symbol);
  if (unassigned.length) warnings.push(`unassignedBet: ${unassigned.slice(0, 5).join(", ")}${unassigned.length > 5 ? ` (+${unassigned.length - 5})` : ""}`);

  const playCfg = agreements.pots.find(p => p.pot === "play");
  const tradePositions = genuine.filter(p => labelBySym.get(p.symbol)?.label === "trade");
  const unvaluedTrade = tradePositions.filter(p => p.weightPct === null);
  const playUsed = unvaluedTrade.length > 0 ? null : r2(tradePositions.reduce((s, p) => s + (p.weightPct ?? 0), 0));
  const playPot: ProjectionV2["playPot"] = unvaluedTrade.length > 0
    ? {
        used: null,
        cap: playCfg?.capPct ?? null,
        room: null,
        move: playCfg?.moveAbovePct ?? null,
        status: "unavailable",
        reason: `Unvalued trade holding(s): ${unvaluedTrade.map(p => p.symbol).join(", ")}`,
      }
    : !playCfg
      ? { used: playUsed, cap: null, room: null, move: null, status: "unavailable" }
      : {
          used: playUsed,
          cap: playCfg.capPct,
          room: r2(Math.max(0, playCfg.capPct - playUsed!)),
          move: playCfg.moveAbovePct,
          status: playUsed! > playCfg.moveAbovePct ? "move-out" : playUsed! > playCfg.capPct ? "over-cap" : "ok",
        };

  const options = bookState.options.map(o => {
    const uStale = !o.underlyingAsOf || settledSessionsBehind(nySessionDateOf(o.underlyingAsOf), latestSettled) > 1;
    const risk = uStale ? "price stale" : o.capitalPctNav !== undefined ? `${o.moneyness} col ${o.capitalPctNav}%` : o.moneyness;
    return { sym: o.symbol, c: o.contract, exp: o.expiry, qty: o.qty, wt: o.weightPct, risk, ...(o.o1yShareRisk ? { o1yShareRisk: true } : {}) };
  });

  const alarmRuntimeUnavailable = Boolean(inputs.alarmRuntime.unavailableReason);
  if (alarmRuntimeUnavailable) warnings.push(`Alarm runtime state unavailable: ${inputs.alarmRuntime.unavailableReason}`);
  const alarms: ProjectionV2["alarms"] = [];
  for (const l of agreements.levels) {
    const rt = inputs.alarmRuntime.levels[bookLevelKey(l)] ?? inputs.alarmRuntime.levels[l.id];
    if (expiredLevelHidden(l.until, rt, deskToday)) continue;
    if (l.kind === "sell-line" && (!heldSyms.has(l.symbol) || rt?.noLongerHeld)) warnings.push(`noLongerHeld sell-line: ${l.symbol}`);
    if (rt?.deliveryFailed) warnings.push(`Alarm delivery failed: ${l.symbol}`);
    alarms.push({
      sym: l.symbol, cond: `${l.op} ${l.level} (${l.basis})`,
      ...(l.until ? { until: l.until } : {}), kind: l.kind,
      armed: alarmRuntimeUnavailable ? null : (rt?.armed ?? true),
      ...(rt?.lastTouchDay ? { lastTouchDay: rt.lastTouchDay } : {}),
      ...(rt?.pendingClose ? { pendingClose: true } : {}),
      ...(l.phone === false ? { phone: false as const } : {}),
    });
  }

  const planNames = inputs.watchers.standingPlans.flatMap(sp => sp.name ? [sp.name] : []), planIds = inputs.watchers.standingPlans.map(sp => sp.id);
  const plans: ProjectionV2["plans"] = inputs.watchers.standingPlans.map(sp => {
    const ov = standingPlanOverrideFor(agreements.standingPlanOverrides, { id: sp.id, name: sp.name ?? "", configuredId: sp.name === undefined }, planNames, planIds), asOf = inputs.watchers.standingPlansAsOf;
    if (sp.error) return { id: sp.id, status: "unavailable", detail: sp.error, ...(asOf ? { asOf } : {}) };
    if (ov?.status === "paused" && deskToday >= ov.since) return { id: sp.id, status: "paused", detail: `Paused since ${ov.since}: "${ov.words}"`, ...(asOf ? { asOf } : {}) };
    const status = sp.status ?? (sp.bought ? "bought" : "not bought");
    const detail = sp.note ?? (status === "bought" ? `Bought (${sp.scheduled ?? "this week"})` : `Status ${status} (${sp.scheduled ?? "this week"})`);
    return { id: sp.id, status, detail, ...(asOf ? { asOf } : {}) };
  });
  if (inputs.watchers.standingPlansError && plans.length === 0) {
    plans.push({ id: "standing-plans", status: "unavailable", detail: inputs.watchers.standingPlansError });
  }
  if (inputs.watchers.btcBandSummary || inputs.watchers.btcBandStatus) {
    const bStatus = inputs.watchers.btcBandStatus ?? "ok";
    plans.push({
      id: "btc-band",
      status: bStatus === "error" ? "error" : bStatus === "unavailable" ? "unavailable" : bStatus === "waiting" ? "waiting" : "active",
      detail: inputs.watchers.btcBandSummary ?? `btc-band status: ${bStatus}`,
      ...(inputs.watchers.btcBandAsOf ? { asOf: inputs.watchers.btcBandAsOf } : {}),
    });
  }
  if (inputs.watchers.oldCoinSummary || inputs.watchers.oldCoinError) {
    plans.push({
      id: "old-coin-watch",
      status: inputs.watchers.oldCoinError ? "error" : "active",
      detail: inputs.watchers.oldCoinError ?? inputs.watchers.oldCoinSummary!,
      ...(inputs.watchers.oldCoinAsOf ? { asOf: inputs.watchers.oldCoinAsOf } : {}),
    });
  }

  // Outside rows are no longer projected; they only decide whether the results-date refresh can go stale.
  const resolvedOutside = resolveOutsideEntries(dv, inputs.earnings.nextBySymbol);

  const winMs = (new Date(`${nyToday}T12:00:00Z`).getUTCDay() === 1 ? 36 : 24) * 3_600_000;
  const recent: ProjectionV2["recent"] = [
    ...bookState.executions.filter(ex => nowMs - Date.parse(ex.executedAt) <= winMs).map(ex => ({
      at: ex.executedAt, kind: "fill" as const, sym: ex.symbol,
      text: `${ex.kind} ${ex.side} ${ex.qty} ${ex.contract ?? ex.symbol} @ ${ex.price}`,
    })),
    ...inputs.recentFilings.filter(f => SERIOUS_SEC_FORMS.has(f.form) && nowMs - Date.parse(f.at) <= winMs).map(f => ({
      at: f.at, kind: "filing" as const, ...(f.symbol ? { sym: f.symbol } : {}), text: `${f.form}: ${f.summary}`,
    })),
  ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));

  const { stale, validUntil, validUntilReason } = computeFreshness(inputs, recent, next1yDates, resolvedOutside);
  const cashCcy = Object.fromEntries(bookState.account.cashByCurrency.map(c => [c.currency, r2(c.endingCash)]));
  const sourceStamp = createHash("sha256").update(JSON.stringify({
    digest: bookState.sourceDigest, accAsOf: bookState.account.asOf, agRev: agreements.revision,
    dvAt: dv?.updatedAt ?? null, pollAsOf: inputs.alarmRuntime.pollAsOf ?? null,
  })).digest("hex").slice(0, 16);

  const proj: ProjectionV2 = {
    meta: {
      v: 2, buildId: bookState.buildId, sourceDigest: bookState.sourceDigest, builtAt: inputs.now,
      validUntil, validUntilReason, sourceStamp, trigger: inputs.trigger, bookRef: BOOK_STATE_FILE,
      stale, warnings, overflow: false, omitted: {},
      sources: {
        account: { asOf: bookState.account.asOf, src: bookState.account.src },
        deskView: { asOf: dv?.view.asOf ?? null, src: "desk-view.json" },
        result: { asOf: dv?.result?.asOf ?? null, src: dv?.result ? "desk-view.json" : "placeholder" },
        wealth: { asOf: bookState.survival.wealthAsOf, src: "wealth" },
        tax: { asOf: bookState.tax.asOf ?? null, src: "flex-lots" },
        earnings: { asOf: inputs.earnings.asOf ?? null, src: "earnings" },
        alarms: { asOf: inputs.alarmRuntime.pollAsOf ?? null, src: "level-watch" },
        plans: { asOf: inputs.watchers.standingPlansAsOf ?? null, src: "watchers" },
        signs: { asOf: dv?.updatedAt ?? null, src: "desk-view.json" },
        recent: { asOf: inputs.now, src: "fills+sec" },
      },
    },
    account: {
      status: bookState.account.status, src: bookState.account.src, asOf: bookState.account.asOf,
      ...(bookState.account.stmtAsOf ? { stmtAsOf: bookState.account.stmtAsOf } : {}),
      fills: bookState.account.fillsApplied, base: bookState.account.base, cashPct, unsettledPct, cashCcy,
      expCcy: bookState.account.expCcy,
      expCcyComplete: bookState.account.expCcyComplete,
      unvaluedPositions: bookState.account.unvaluedPositions,
      ...(bookState.account.unvaluedSymbols?.length ? { unvaluedSymbols: bookState.account.unvaluedSymbols } : {}),
      unmappedFunds: { count: bookState.account.unmappedFunds.count, pctNav: bookState.account.unmappedFunds.pctNav },
    },
    result: dv?.result ?? RESULT_PLACEHOLDER,
    view: dv?.view ?? null,
    survival: {
      borrowPct: bookState.survival.borrowPct, excessLiqPct: bookState.survival.excessLiqPct,
      ddFromHighPct: bookState.survival.ddFromHighPct, highDate: bookState.survival.highDate, stress: bookState.survival.stress,
    },
    tax: {
      status: bookState.tax.status, ytdTaxablePctNav: bookState.tax.ytdTaxableRealizedPctNav,
      unrlU1yPctNav: bookState.tax.unrlU1yPctNav, unrlO1yPctNav: bookState.tax.unrlO1yPctNav, shortCallO1yRisk: bookState.tax.shortCallO1yRisk,
    },
    bets, playPot, positions: richPositions,
    stubs: { n: stubList.length, pct: r2(stubList.reduce((s, p) => s + (p.weightPct ?? 0), 0)) },
    options, alarms, plans, policy: activePolicyLines(agreements),
    signs: dv ? dv.signs.filter(s => s.on).map(s => ({ id: s.id, summary: s.summary, symbols: s.symbols })) : null,
    // A copy: the trimming below pops from it, while computeFreshness above read the full list.
    recent: [...recent],
  };

  const fileBytes = (p: ProjectionV2) => Buffer.byteLength(JSON.stringify(p) + "\n", "utf8");
  if (fileBytes(proj) <= PROJECTION_MAX_BYTES) return proj;
  // Each holding's business test is the one per-holding line whats_new has no other bulk source for (symbol gives it
  // one ticker at a time), so compact lines keep it, and every other trim below runs before any test is left out.
  proj.positions = richPositions.map(compactLineWithTest);
  proj.meta.omitted = { holdingDetail: richPositions.length, ref: `${BOOK_STATE_FILE}#positions` };
  if (fileBytes(proj) <= PROJECTION_MAX_BYTES) return proj;
  // Source stamps are read by no tool; the problems they would show are already in meta.stale.
  const sourceCount = Object.keys(proj.meta.sources).length;
  proj.meta.sources = {};
  proj.meta.omitted.sources = sourceCount;
  if (fileBytes(proj) <= PROJECTION_MAX_BYTES) return proj;
  // A busy news day can fill `recent` past the byte ceiling on its own.
  // Leave out its oldest rows (it is sorted newest first) before declaring overflow, which stops the health
  // sweep and, past the floor, breaks whats_new. The full feed stays in the sources it is built from.
  let droppedRecent = 0;
  while (proj.recent.length > 0 && fileBytes(proj) > PROJECTION_MAX_BYTES) {
    proj.recent.pop();
    proj.meta.omitted.recent = ++droppedRecent;
  }
  if (fileBytes(proj) <= PROJECTION_MAX_BYTES) return proj;
  // Last before overflow: leave out tests from the smallest holdings up (positions are sorted largest first).
  let droppedTests = 0;
  for (let i = richPositions.length - 1; i >= 0 && fileBytes(proj) > PROJECTION_MAX_BYTES; i--) {
    if (!richPositions[i]!.test) continue;
    proj.positions[i] = compactLine(richPositions[i]!);
    proj.meta.omitted.tests = ++droppedTests;
  }
  if (fileBytes(proj) <= PROJECTION_MAX_BYTES) return proj;
  proj.meta.overflow = true;
  if (!proj.meta.warnings.includes("projection-overflow")) proj.meta.warnings.push("projection-overflow");
  let droppedPos = 0;
  while (proj.positions.length > 0 && fileBytes(proj) > PROJECTION_MAX_BYTES) {
    proj.positions.pop();
    proj.meta.omitted.positions = ++droppedPos;
    proj.meta.omitted.ref = `${BOOK_STATE_FILE}#positions`;
  }
  if (fileBytes(proj) <= PROJECTION_MAX_BYTES) return proj;
  throw new ProjectionFloorOverflowError(fileBytes(proj));
}

export function isProjectionPaired(proj: ProjectionV2, book: BookState): boolean {
  return proj.meta.buildId === book.buildId && proj.meta.sourceDigest === book.sourceDigest;
}

export function isProjectionFresh(proj: ProjectionV2, nowMs = Date.now(), expectedSourceStamp?: string): boolean {
  if (expectedSourceStamp !== undefined && proj.meta.sourceStamp !== expectedSourceStamp) return false;
  const until = Date.parse(proj.meta.validUntil);
  return Number.isFinite(until) && nowMs < until;
}

export function writeProjection(root: string, proj: ProjectionV2): number {
  const payload = JSON.stringify(proj) + "\n";
  const len = Buffer.byteLength(payload, "utf8");
  if (len > PROJECTION_MAX_BYTES) throw new ProjectionFloorOverflowError(len);
  withBookStateLock(root, () => writeOwnedJsonAtomic(root, PROJECTION_FILE, payload));
  return len;
}

// Strict nested serialized schema validation for Layer 2 projection.json.
const pFinite = z.number().finite();
const pNullableFinite = pFinite.nullable();
const pUsableIso = z.string().refine(s => Number.isFinite(Date.parse(s)), "Invalid timestamp");

const projectionV2Schema = z.object({
  meta: z.object({
    v: z.literal(2),
    buildId: z.string().min(1),
    sourceDigest: z.string().min(1),
    builtAt: pUsableIso,
    validUntil: pUsableIso,
    validUntilReason: z.string().min(1),
    sourceStamp: z.string().min(1),
    trigger: z.string().min(1),
    bookRef: z.string().min(1),
    stale: z.array(z.string()),
    warnings: z.array(z.string()),
    overflow: z.boolean(),
    omitted: z.object({ holdingDetail: pFinite.optional(), positions: pFinite.optional(), recent: pFinite.optional(), sources: pFinite.optional(), tests: pFinite.optional(), ref: z.string().optional() }),
    sources: z.record(z.string(), z.object({ asOf: z.string().nullable(), src: z.string().min(1) })),
  }),
  account: z.object({
    status: z.enum(["ok", "unavailable"]),
    src: z.enum(["reading", "statement", "unavailable"]),
    asOf: z.string().nullable(),
    fills: pFinite,
    base: z.string().min(1),
    cashPct: pNullableFinite,
    unsettledPct: pNullableFinite,
    cashCcy: z.record(z.string(), pFinite),
    expCcy: z.record(z.string(), pFinite),
    expCcyComplete: z.boolean(),
    unvaluedPositions: pFinite,
    unvaluedSymbols: z.array(z.string()).optional(),
    unmappedFunds: z.object({ count: pFinite, pctNav: pFinite }),
  }),
  result: z.union([z.string(), z.object({ asOf: z.string().min(1), weekPct: pFinite, ytdPct: pFinite, sp500WeekPct: pFinite, sp500YtdPct: pFinite, ndxWeekPct: pFinite, ndxYtdPct: pFinite })]),
  view: z.object({ asOf: z.string().min(1), risk: z.string().min(1), fact: z.string().min(1), nextEuro: z.string().min(1) }).nullable(),
  survival: z.object({
    borrowPct: pNullableFinite, excessLiqPct: pNullableFinite, ddFromHighPct: pNullableFinite,
    highDate: z.string().nullable(),
    stress: z.array(z.object({ label: z.string().min(1), impactPctNav: pNullableFinite, status: z.enum(["ok", "unavailable"]).optional(), unvaluedSymbols: z.array(z.string()).optional() })),
  }),
  tax: z.object({
    status: z.enum(["ok", "unproven"]),
    ytdTaxablePctNav: pNullableFinite, unrlU1yPctNav: pNullableFinite, unrlO1yPctNav: pNullableFinite,
    shortCallO1yRisk: z.array(z.string()),
  }),
  bets: z.array(z.object({ id: z.string().min(1), name: z.string().min(1), wt: pNullableFinite, valuationUnavailable: z.boolean().optional() })),
  playPot: z.object({ used: pNullableFinite, cap: pNullableFinite, room: pNullableFinite, move: pNullableFinite, status: z.enum(["ok", "over-cap", "move-out", "unavailable"]), reason: z.string().optional() }),
  positions: z.array(z.union([
    z.string().min(1),
    z.object({
      sym: z.string().min(1), wt: pNullableFinite, role: z.string().min(1),
      tax: z.object({ u1y: pNullableFinite, o1y: pNullableFinite, o1yPct: pNullableFinite }),
    }),
  ])),
  stubs: z.object({ n: pFinite, pct: pFinite }),
  options: z.array(z.object({ sym: z.string().min(1), c: z.string().min(1), exp: z.string().min(1), qty: pFinite, wt: pNullableFinite, risk: z.string().min(1) })),
  alarms: z.array(z.object({ sym: z.string().min(1), cond: z.string().min(1), kind: z.enum(["alert", "sell-line"]), armed: z.boolean().nullable() })),
  plans: z.array(z.object({ id: z.string().min(1), status: z.string().min(1), detail: z.string().min(1) })),
  policy: z.array(z.string()),
  signs: z.array(z.object({ id: z.string().min(1), summary: z.string().min(1), symbols: z.array(z.string()) })).nullable(),
  // "note" is still accepted so a projection.json written before note rows were dropped reads until its next rebuild.
  recent: z.array(z.object({ at: pUsableIso, kind: z.enum(["fill", "filing", "note"]), text: z.string().min(1) })),
});

export function readProjection(root: string, nowMs = Date.now()): { ok: true; data: ProjectionV2; fresh: boolean } | { ok: false; error: string } {
  try {
    const file = join(safeRoot(root), PROJECTION_FILE);
    if (!existsSync(file)) return { ok: false, error: "projection.json is missing." };
    const raw = ownedText(file);
    const bytes = Buffer.byteLength(raw, "utf8");
    if (bytes > PROJECTION_MAX_BYTES) return { ok: false, error: `projection.json exceeds ${PROJECTION_MAX_BYTES}-byte ceiling (${bytes} B).` };
    const data: unknown = JSON.parse(raw);
    const check = projectionV2Schema.safeParse(data);
    if (!check.success) return { ok: false, error: `projection.json has invalid shape: ${check.error.issues[0]?.path.join(".") || "root"} ${check.error.issues[0]?.message ?? ""}`.trim() };
    const valid = data as ProjectionV2;
    return { ok: true, data: valid, fresh: isProjectionFresh(valid, nowMs) };
  } catch (e) { return { ok: false, error: e instanceof Error ? e.message : "projection.json could not be read." }; }
}

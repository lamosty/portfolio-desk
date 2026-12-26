// Three-driver split: how much of a return came from the market (S&P 500), the tech tilt
// (Nasdaq 100 minus S&P 500) and bitcoin, and how much is left for picks and timing.
//
// Three drivers separate broad market exposure, the Nasdaq's additional move and bitcoin.
// More drivers would make the attribution harder to read and distinguish.
//
// Method: ordinary least squares of daily simple returns on the three driver returns with an
// intercept. A period's driver points are sensitivity x the driver's compounded period return
// (tilt = Nasdaq period return minus S&P 500 period return); the leftover is the target's own
// compounded return minus those points. Its 95% margin combines daily noise over the period's
// days with the uncertainty in the sensitivities times the drivers' moves. A leftover inside
// the margin cannot be told from zero, and the line must say so.

import { expectedHistorySessions, PUBLISHED_CALENDAR, usRegularCloseMinute } from "../data/volume";

export const DRIVER_KEYS = ["market", "tilt", "bitcoin"] as const;
export type DriverKey = typeof DRIVER_KEYS[number];
export type Sensitivities = Record<DriverKey, number>;
export type Close = { date: string; close: number };
/** One day: the target's simple return and the three driver returns, all as fractions. */
export type DriverDay = { date: string; y: number } & Sensitivities;
export type DriverFit = {
  days: number; from: string; through: string;
  betas: Sensitivities; alphaDaily: number;
  /** Share of the target's day-to-day variance the three drivers explain, 0 to 1. */
  r2: number; residualSd: number;
  /** Covariance of the three sensitivities (rows/cols in DRIVER_KEYS order). */
  betaCov: number[][];
};
export type DriverSeries = { market: Close[]; nasdaq: Close[]; bitcoin: Close[] };
export type PeriodSplit = {
  from: string; through: string; days: number;
  totalPct: number; marketPts: number; tiltPts: number; bitcoinPts: number; leftoverPts: number;
  /** 95% margin of error of the leftover, in points. */
  marginPts: number; leftoverClear: boolean;
  drivers: { marketPct: number; nasdaqPct: number; bitcoinPct: number };
};

/** At least this many daily returns before any sensitivity is reported. */
export const MIN_FIT_DAYS = 20;
const Z95 = 1.96;

/** Last close on or before a date. Bars are sorted ascending. */
export function closeOnOrBefore(rows: Close[], date: string): Close | undefined {
  let lo = 0, hi = rows.length - 1, found: Close | undefined;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid]!.date <= date) { found = rows[mid]; lo = mid + 1; } else hi = mid - 1;
  }
  return found;
}

/** Only a calendar-confirmed closure permits substituting the preceding session. */
function sessionClose(rows: Close[], date: string): Close | undefined {
  while (date >= "2026-01-01" && date <= "2028-12-31" && usRegularCloseMinute(date) === undefined)
    date = new Date(Date.parse(date) - 864e5).toISOString().slice(0, 10);
  const bar = closeOnOrBefore(rows, date);
  return bar?.date === date && bar.close > 0 ? bar : undefined;
}

/** Return between the expected session closes; a missing open-session bar is unavailable. */
export function periodReturn(rows: Close[], from: string, through: string): number | undefined {
  const a = sessionClose(rows, from), b = sessionClose(rows, through);
  if (!a || !b) return undefined;
  return b.close / a.close - 1;
}

/** Driver returns for each interval between consecutive target dates. An interval is
 * dropped when either endpoint is missing, so a stale or missing price never
 * reads as a zero move. */
export function driverDays(target: { date: string; prevDate: string; y: number }[], drivers: DriverSeries): DriverDay[] {
  const out: DriverDay[] = [];
  for (const t of target) {
    // Only the published calendar can prove a missing session; before it, exact bars on both ends suffice.
    if (t.date >= PUBLISHED_CALENDAR.first && t.date <= PUBLISHED_CALENDAR.last) {
      const sessions = expectedHistorySessions([], t.date, t.prevDate).filter(d => d > t.prevDate);
      if (sessions.length !== 1 || sessions[0] !== t.date) continue;
    }
    const m = periodReturn(drivers.market, t.prevDate, t.date), n = periodReturn(drivers.nasdaq, t.prevDate, t.date), b = periodReturn(drivers.bitcoin, t.prevDate, t.date);
    if (m === undefined || n === undefined || b === undefined || !Number.isFinite(t.y)) continue;
    out.push({ date: t.date, y: t.y, market: m, tilt: n - m, bitcoin: b });
  }
  return out;
}

/** Consecutive close-to-close returns, each tagged with its starting date. */
export function closeReturns(rows: Close[]): { date: string; prevDate: string; y: number }[] {
  const out: { date: string; prevDate: string; y: number }[] = [];
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1]!, b = rows[i]!;
    if (a.close > 0 && b.close > 0) out.push({ date: b.date, prevDate: a.date, y: b.close / a.close - 1 });
  }
  return out;
}

/** Gauss-Jordan inverse with partial pivoting; undefined when singular. */
function invert(m: number[][]): number[][] | undefined {
  const n = m.length, a = m.map((row, i) => [...row, ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0))]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(a[r]![c]!) > Math.abs(a[p]![c]!)) p = r;
    if (Math.abs(a[p]![c]!) < 1e-14) return undefined;
    [a[c], a[p]] = [a[p]!, a[c]!];
    const pivot = a[c]![c]!;
    for (let j = 0; j < 2 * n; j++) a[c]![j]! /= pivot;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = a[r]![c]!;
      if (f) for (let j = 0; j < 2 * n; j++) a[r]![j]! -= f * a[c]![j]!;
    }
  }
  return a.map(row => row.slice(n));
}

/** OLS of the target on the three drivers with an intercept. */
export function fitDrivers(days: DriverDay[], minDays = MIN_FIT_DAYS): DriverFit | undefined {
  const n = days.length, k = DRIVER_KEYS.length + 1;
  if (n < Math.max(minDays, k + 2)) return undefined;
  const x = days.map(d => [1, d.market, d.tilt, d.bitcoin]);
  const xtx = Array.from({ length: k }, (_, i) => Array.from({ length: k }, (_, j) => x.reduce((s, r) => s + r[i]! * r[j]!, 0)));
  const xty = Array.from({ length: k }, (_, i) => x.reduce((s, r, t) => s + r[i]! * days[t]!.y, 0));
  const inv = invert(xtx);
  if (!inv) return undefined;
  const coef = inv.map(row => row.reduce((s, v, j) => s + v * xty[j]!, 0));
  const fitted = x.map(r => r.reduce((s, v, j) => s + v * coef[j]!, 0));
  const mean = days.reduce((s, d) => s + d.y, 0) / n;
  const sse = days.reduce((s, d, t) => s + (d.y - fitted[t]!) ** 2, 0);
  const sst = days.reduce((s, d) => s + (d.y - mean) ** 2, 0);
  const s2 = sse / (n - k);
  if (!Number.isFinite(s2) || !coef.every(Number.isFinite)) return undefined;
  return {
    days: n, from: days[0]!.date, through: days.at(-1)!.date,
    betas: { market: coef[1]!, tilt: coef[2]!, bitcoin: coef[3]! }, alphaDaily: coef[0]!,
    r2: sst > 0 ? Math.max(0, 1 - sse / sst) : 0, residualSd: Math.sqrt(s2),
    betaCov: [1, 2, 3].map(i => [1, 2, 3].map(j => s2 * inv[i]![j]!)),
  };
}

const compound = (xs: number[]) => xs.reduce((f, x) => f * (1 + x), 1) - 1;
const r1 = (x: number) => Math.round(x * 10) / 10;

/** Split one period with sensitivities fitted elsewhere (usually a longer window ending at
 * the period's end). `period` holds the target and driver daily returns inside the period. */
export function splitPeriod(period: DriverDay[], fit: Pick<DriverFit, "betas" | "residualSd" | "betaCov">, totalPct?: number): PeriodSplit | undefined {
  if (!period.length) return undefined;
  const total = totalPct !== undefined ? totalPct / 100 : compound(period.map(d => d.y));
  const market = compound(period.map(d => d.market));
  const nasdaq = compound(period.map(d => d.market + d.tilt));
  const bitcoin = compound(period.map(d => d.bitcoin));
  const move: Sensitivities = { market, tilt: nasdaq - market, bitcoin };
  const pts = (key: DriverKey) => fit.betas[key] * move[key] * 100;
  const explained = DRIVER_KEYS.reduce((s, key) => s + pts(key), 0);
  const leftover = total * 100 - explained;
  const v = DRIVER_KEYS.map(key => move[key] * 100);
  const betaVar = v.reduce((s, vi, i) => s + v.reduce((t, vj, j) => t + vi * vj * fit.betaCov[i]![j]!, 0), 0);
  const margin = Z95 * Math.sqrt((fit.residualSd * 100) ** 2 * period.length + Math.max(0, betaVar));
  return {
    from: period[0]!.date, through: period.at(-1)!.date, days: period.length,
    totalPct: r1(total * 100), marketPts: r1(pts("market")), tiltPts: r1(pts("tilt")), bitcoinPts: r1(pts("bitcoin")),
    leftoverPts: r1(leftover), marginPts: r1(margin), leftoverClear: Math.abs(leftover) > margin,
    drivers: { marketPct: r1(market * 100), nasdaqPct: r1(nasdaq * 100), bitcoinPct: r1(bitcoin * 100) },
  };
}

const signed = (x: number) => `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(x).toFixed(1)}`;

/** "You −3.1%. Market +0.9, tech tilt −1.2, bitcoin −0.8, your picks and timing −2.0 (± 3.4, can't be told from zero)." */
export function splitLine(s: PeriodSplit, label = "You"): string {
  const left = `your picks and timing ${signed(s.leftoverPts)}`;
  const margin = s.leftoverClear ? ` (± ${s.marginPts.toFixed(1)})` : ` (± ${s.marginPts.toFixed(1)}, can't be told from zero)`;
  return `${label} ${signed(s.totalPct)}%. Market ${signed(s.marketPts)}, tech tilt ${signed(s.tiltPts)}, bitcoin ${signed(s.bitcoinPts)}, ${left}${margin}.`;
}

/** Weighted sum of holdings' sensitivities. Cash and anything without a reading count as zero
 * and are reported separately by the caller. */
export function portfolioSensitivities(items: { weight: number; betas: Sensitivities }[]): Sensitivities {
  const out: Sensitivities = { market: 0, tilt: 0, bitcoin: 0 };
  for (const item of items) for (const key of DRIVER_KEYS) out[key] += item.weight * item.betas[key];
  return out;
}

const r2d = (x: number) => Math.round(x * 100) / 100;
export const roundSensitivities = (s: Sensitivities): Sensitivities => ({ market: r2d(s.market), tilt: r2d(s.tilt), bitcoin: r2d(s.bitcoin) });

/** What the same money would have made in a mix of the drivers with these sensitivities,
 * between two dates. Undefined when an expected driver close is missing,
 * so a gap never grades as "the drivers didn't move". */
export function mixReturn(betas: Sensitivities, drivers: DriverSeries, from: string, through: string): number | undefined {
  const move = (rows: Close[]) => periodReturn(rows, from, through);
  const m = move(drivers.market), n = move(drivers.nasdaq), b = move(drivers.bitcoin);
  if (m === undefined || n === undefined || b === undefined) return undefined;
  return betas.market * m + betas.tilt * (n - m) + betas.bitcoin * b;
}

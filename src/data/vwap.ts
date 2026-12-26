import { candleSessions, get, type EarningsRow } from "./marketdata";
import { sessionClock } from "./volume";

export type VwapCandle = { time: string; high?: number; low?: number; close?: number; volume?: number };
const positive = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;
const volume = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
const rounded = (n: number) => Math.round(n * 10000) / 10000;

/** Accumulate regular-session minute typical prices. Unknown inputs invalidate the whole window. */
export function vwapSession(candles: VwapCandle[], date: string, initial = { weighted: 0, volume: 0 }) {
  const rows = new Map<string, VwapCandle>();
  for (const r of candles) {
    if (!Number.isFinite(Date.parse(r.time))) continue;
    const clock = sessionClock(r.time);
    if (clock.date === date && clock.minute >= 570 && clock.minute < 960) rows.set(r.time, r);
  }
  let weighted = initial.weighted, accumulatedVolume = initial.volume;
  const ordered = [...rows.values()].sort((a, b) => a.time.localeCompare(b.time));
  const valid = ordered.length > 0 && ordered.every((r) => positive(r.high) && positive(r.low) && positive(r.close) && r.low <= r.close && r.close <= r.high && volume(r.volume));
  const series: { time: string; close: number; vwap: number | null; volume: number }[] = [];
  if (valid) for (const r of ordered) {
    weighted += (r.high! + r.low! + r.close!) / 3 * r.volume!;
    accumulatedVolume += r.volume!;
    series.push({ time: r.time, close: r.close!, vwap: accumulatedVolume > 0 ? rounded(weighted / accumulatedVolume) : null, volume: r.volume! });
  }
  const missingMinutes = ordered.slice(1).reduce((n, r, i) => n + Math.max(0, Math.round((Date.parse(r.time) - Date.parse(ordered[i]!.time)) / 60_000) - 1), 0);
  return { date, from: ordered[0]?.time ?? null, through: ordered.at(-1)?.time ?? null,
    vwap: valid && accumulatedVolume > 0 ? rounded(weighted / accumulatedVolume) : null,
    volume: valid ? accumulatedVolume : null, bars: ordered.length, missingMinutes, series,
    ...(!valid ? { unavailable: "No regular-session candles, or a candle has missing/invalid OHLC or volume." } : accumulatedVolume === 0 ? { unavailable: "Zero observed volume." } : {}),
    accumulator: { weighted, volume: accumulatedVolume } };
}

async function priceCandles(symbol: string, date: string, now: string) {
  const current = date === sessionClock(now).date;
  // Identical request to the existing RVOL provider: shared transport, budget, and disk cache.
  const c = await get(`/v1/stocks/candles/1/${encodeURIComponent(symbol)}/`, { from: date, to: date, extended: "true", adjustsplits: "true", adjustdividends: "false" }, { mode: false, ttlOpenMin: current ? 5 : 360, ttlClosedMin: current ? 5 : 360 });
  let rows: VwapCandle[] = (c.t ?? []).flatMap((t, i) => typeof t === "number" && Number.isFinite(t) ? [{ time: new Date(t * 1000).toISOString(), high: c.h?.[i] as number | undefined, low: c.l?.[i] as number | undefined, close: c.c?.[i] as number | undefined, volume: c.v?.[i] as number | undefined }] : []).sort((a, b) => a.time.localeCompare(b.time));
  rows = rows.filter((r) => Date.parse(r.time) + 60_000 <= Date.parse(now));
  // Delayed current feeds can still expose a partial last bar; omit it during the session.
  const omittedNewest = current && sessionClock(now).minute < 976 && rows.length > 0;
  if (omittedNewest) rows = rows.slice(0, -1);
  return { rows, omittedNewest };
}

export async function symbolVwap(symbol: string, anchor: string | undefined, earnings: EarningsRow[] | undefined) {
  const now = new Date().toISOString(), today = sessionClock(now).date;
  let anchorDate = anchor, anchorEvidence: unknown;
  if (anchor === "earnings") {
    const row = earnings?.filter((r) => r.reportDate <= today && r.reportedEPS !== undefined).sort((a, b) => b.reportDate.localeCompare(a.reportDate))[0];
    if (!row) return { unavailable: "No dated reported earnings for the requested earnings anchor.", costEstimate: { maxNewCredits: 0 } };
    const afterClose = ["after market close", "after close"].includes(row.reportTime ?? "");
    if (!afterClose && !["before market open", "before open"].includes(row.reportTime ?? "")) return { unavailable: "Earnings report time unknown; pass an explicit YYYY-MM-DD anchor to avoid anchoring before the release.", costEstimate: { maxNewCredits: 0 } };
    anchorDate = afterClose ? new Date(Date.parse(row.reportDate) + 864e5).toISOString().slice(0, 10) : row.reportDate;
    anchorEvidence = { reportDate: row.reportDate, reportTime: row.reportTime, fiscal: row.fiscal, basis: "First regular session on/after release (after-close releases start the following trading session); provider earnings date/time." };
  }
  if (anchorDate && (!/^\d{4}-\d{2}-\d{2}$/.test(anchorDate) || !Number.isFinite(Date.parse(anchorDate)) || new Date(anchorDate).toISOString().slice(0, 10) !== anchorDate || anchorDate > today)) throw new Error("VWAP anchor must be a valid date no later than today, or earnings.");
  const from = anchorDate ?? new Date(Date.parse(today) - 14 * 864e5).toISOString().slice(0, 10);
  const dates = [...new Set(await candleSessions(symbol, from, today))].filter((d) => d >= from && d <= today).sort();
  // Probe today's session even when its daily candle is not yet available. No-data holidays
  // leave the previous dated session visible, never labelled today's VWAP.
  const current = await priceCandles(symbol, today, now);
  if (vwapSession(current.rows, today).bars > 0 && !dates.includes(today)) dates.push(today);
  const session = dates.at(-1);
  const selected = anchorDate ? dates : session ? [session] : [];
  const costEstimate = { maxNewRequests: 2 + selected.filter((d) => d !== today).length, maxNewCredits: Math.max(1, Math.ceil(dates.length / 1000)) + 1 + selected.filter((d) => d !== today).length,
    note: "One session-calendar query (one credit/1000 daily bars) plus one minute-candle query per date, including today's availability probe. <=960 minute bars/day, one credit/date; disk cache hits cost zero. Base symbol earnings may cost one separately." };
  if (!session) return { unavailable: "No dated regular-session candles.", costEstimate };
  let accumulator = { weighted: 0, volume: 0 }, broken = false;
  let intraday: ReturnType<typeof vwapSession> | undefined, anchored: ReturnType<typeof vwapSession> | undefined;
  const history: { date: string; vwap: number | null; through: string | null; bars: number; missingMinutes: number }[] = [];
  const failures: { date: string; reason: string }[] = [];
  let omittedNewest = false;
  for (const date of selected) {
    try {
      const result = date === today ? current : await priceCandles(symbol, date, now);
      const own = vwapSession(result.rows, date);
      if (own.unavailable) { broken = true; failures.push({ date, reason: own.unavailable }); }
      const cumulative = vwapSession(result.rows, date, accumulator);
      if (!broken) accumulator = cumulative.accumulator;
      history.push({ date, vwap: broken ? null : cumulative.vwap, through: cumulative.through, bars: own.bars, missingMinutes: own.missingMinutes });
      if (date === session) { intraday = own; anchored = cumulative; omittedNewest = result.omittedNewest; }
    } catch (e) { broken = true; failures.push({ date, reason: (e as Error).message }); }
  }
  const { accumulator: ignored, series, ...currentView } = intraday ?? vwapSession([], session);
  return { source: "MarketData one-minute OHLCV candles", session, asOf: currentView.through,
    method: "Approximate VWAP = sum(((high+low+close)/3) × volume) / sum(volume), using NY regular-session minutes [09:30,16:00), split-adjusted and not dividend-adjusted. Not exact trade VWAP. Provider candles can be delayed. Missing minute intervals are reported; they may be no-trade intervals. Unknown prices/volume or a failed anchor session make anchored VWAP unavailable.",
    intraday: currentView,
    ...(anchorDate ? { anchored: { requestedDate: anchor, startSession: selected[0] ?? null, through: currentView.through, vwap: broken ? null : anchored?.vwap ?? null, volume: broken ? null : accumulator.volume, history, ...(anchorEvidence ? { earnings: anchorEvidence } : {}), ...(broken ? { unavailable: "Anchor window contains missing/invalid session data; no partial-window VWAP." } : {}) } } : {}),
    series: series.map((r, i) => ({ ...r, ...(anchorDate ? { anchoredVwap: broken ? null : anchored?.series[i]?.vwap ?? null } : {}) })),
    historyResolution: "One endpoint per historical session; one-minute points for the latest session. Timestamps are candle starts; values include that completed minute.", omittedNewest, failures, costEstimate };
}

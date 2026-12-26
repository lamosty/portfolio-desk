import { sessionClock } from "../data/volume";

export type ReportDate = { acceptedAt: string; date: string; timing: "before_open" | "after_close" | "ambiguous"; accession: string };
export type ReportStore = { symbol: string; cik: string; collectedAt: string; since: string; sources: { url: string; fetchedAt: string }[]; reports: ReportDate[]; warnings: string[] };
export type Close = { date: string; close: number; complete?: boolean };

/** Acceptance is a release-time proxy, and may lag the actual company release.
 * Earliest acceptance wins even if ambiguous; a later filing cannot repair it. */
export function reportDates(pages: Record<string, unknown>[]): ReportDate[] {
  const rows: ReportDate[] = [];
  for (const page of pages) {
    const p = ((page.filings as any)?.recent ?? page) as Record<string, unknown[]>;
    for (let i = 0; i < (p.form?.length ?? 0); i++) {
      if (p.form![i] !== "8-K" || !String(p.items?.[i] ?? "").split(/[,;\s]+/).includes("2.02")) continue;
      const acceptedAt = String(p.acceptanceDateTime?.[i] ?? "");
      // Never guess the zone of a legacy timestamp.
      if (!/(Z|[+-]\d\d:\d\d)$/.test(acceptedAt) || !Number.isFinite(Date.parse(acceptedAt))) continue;
      const { date, minute } = sessionClock(acceptedAt);
      rows.push({ acceptedAt: new Date(acceptedAt).toISOString(), date,
        timing: minute < 570 ? "before_open" : minute >= 960 ? "after_close" : "ambiguous", accession: String(p.accessionNumber?.[i] ?? "") });
    }
  }
  const days = new Map<string, ReportDate>();
  for (const row of rows.sort((a, b) => a.acceptedAt.localeCompare(b.acceptedAt) || a.accession.localeCompare(b.accession))) if (!days.has(row.date)) days.set(row.date, row);
  return [...days.values()];
}

export function quantile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const xs = [...values].sort((a, b) => a - b), at = (xs.length - 1) * p, lo = Math.floor(at), hi = Math.ceil(at);
  return xs[lo]! + (xs[hi]! - xs[lo]!) * (at - lo);
}

/** Session axis is independent of the stock, so a missing stock close cannot
 * silently become a multi-day reaction. asOf is an exclusive NY date cutoff. */
export function reportMoves(reports: ReportDate[], bars: Close[], sessionDates: string[], asOf: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf) || new Date(asOf).toISOString().slice(0, 10) !== asOf) throw new Error("asOf must be a valid YYYY-MM-DD date.");
  const sessions = [...new Set(sessionDates.filter(d => d < asOf))].sort();
  const prices = new Map(bars.filter(b => b.date < asOf && b.complete !== false && Number.isFinite(b.close) && b.close > 0).map(b => [b.date, b.close]));
  const reactions: { date: string; acceptedAt: string; from: string; through: string; move: number }[] = [];
  let ambiguous = 0, unavailable = 0;
  // Defensively de-duplicate legacy stores too.
  const unique = [...reports].sort((a, b) => a.acceptedAt.localeCompare(b.acceptedAt)).filter((r, i, xs) => !xs.slice(0, i).some(x => x.date === r.date));
  for (const r of unique.filter(r => r.date < asOf)) {
    const index = sessions.findIndex(d => d >= r.date), onSession = index >= 0 && sessions[index] === r.date;
    if (onSession && r.timing === "ambiguous") { ambiguous++; continue; }
    if (index < 0 || r.date < (sessions[0] ?? "")) { unavailable++; continue; }
    const after = onSession && r.timing === "before_open" ? index : onSession ? index + 1 : index;
    const before = after - 1, from = sessions[before], through = sessions[after];
    if (!from || !through || !prices.has(from) || !prices.has(through)) { unavailable++; continue; }
    reactions.push({ date: r.date, acceptedAt: r.acceptedAt, from, through, move: prices.get(through)! / prices.get(from)! - 1 });
  }
  const signed = reactions.map(r => r.move), abs = signed.map(Math.abs), n = signed.length;
  const direction = (up: boolean) => {
    const moves = signed.filter(m => up ? m > 0 : m < 0).map(Math.abs);
    return { n: moves.length, medianPct: pct(quantile(moves, .5)), p75Pct: pct(quantile(moves, .75)),
      reached: [5, 10, 15, 20, 25].map(thresholdPct => { const count = signed.filter(m => (up ? m : -m) >= thresholdPct / 100 - 1e-12).length; return { thresholdPct, count, ratePct: n ? 100 * count / n : null }; }) };
  };
  return { asOf, n, meanAbsPct: n ? 100 * abs.reduce((a, b) => a + b, 0) / n : null,
    medianAbsPct: pct(quantile(abs, .5)), p75AbsPct: pct(quantile(abs, .75)), up: direction(true), down: direction(false), ambiguous, unavailable, reactions };
}
const pct = (x: number | null) => x === null ? null : x * 100;

/** The fixed backtest rule applies EVERY signed move, including losing moves.
 * It is a scenario proxy for expiry value, not an expiry-return forecast. */
export function reportHistoryValue(moves: number[], spot: number, strike: number, side: "call" | "put") {
  if (moves.length < 8) return null;
  return moves.reduce((sum, m) => sum + Math.max(0, side === "call" ? spot * (1 + m) - strike : strike - spot * (1 + m)), 0) / moves.length;
}

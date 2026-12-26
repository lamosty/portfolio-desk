import { historyBars } from "../data/bars";
import { breadthHistory, MIN_BREADTH_COVERAGE } from "./breadth";

export const REGIME_SYMBOLS = ["SPY", "RSP", "IWM", "TLT"];
export type RegimeArgs = { breadthMaxPct?: number; spyHighWithinPct?: number; spySma50WithinPct?: number; from?: string; to?: string };

/** Same eligible counts and dated SMA50 windows as market; never refresh providers. */
export function breadthRegimeEvents(members: string[], calendar: string[], args: RegimeArgs) {
  const breadthMaxPct = args.breadthMaxPct ?? 30;
  if (!Number.isFinite(breadthMaxPct) || breadthMaxPct < 0 || breadthMaxPct > 100 ||
    [args.spyHighWithinPct, args.spySma50WithinPct].some((n) => n !== undefined && (!Number.isFinite(n) || n < 0 || n > 100)))
    throw new Error("Regime percentages must be between 0 and 100.");
  const unique = [...new Set(members)], histories = new Map(unique.map((s) => [s, historyBars(s)]));
  const memberHistory = [...histories].map(([symbol, rows]) => ({ symbol, sessions: rows.length, from: rows[0]?.date ?? null, to: rows.at(-1)?.date ?? null }));
  const rows: ReturnType<typeof breadthHistory>["history"] = [];
  // Market bounds a request to 120 rows. Reuse that calculator in chunks with
  // its full 252-session warmup, rather than changing its public bound.
  for (let start = 0; start < calendar.length; start += 120) {
    const end = Math.min(calendar.length, start + 120);
    rows.push(...breadthHistory(unique, histories, calendar.slice(Math.max(0, start - 252), end), end - start).history);
  }
  const spy = historyBars("SPY"), byDate = new Map(spy.map((b) => [b.date, b]));
  const aligned = calendar.map((d) => byDate.get(d));
  const events: { date: string; evidence: { above50d: number; above50dDenominator: number; pctAbove50d: number; spyClose: number | null;
    spySma50: number | null; spyVsSma50Pct: number | null; spyBelowSma50: boolean | null; spyHigh252: number | null; spyFromHighPct: number | null; clusterStart: string } }[] = [];
  let latestSpy: Omit<typeof events[number]["evidence"], "above50d" | "above50dDenominator" | "pctAbove50d" | "clusterStart"> | undefined;
  let lastEventIndex = -2, clusterStart = "", evaluableFrom: string | null = null, evaluableTo: string | null = null, evaluableSessions = 0;
  const rounded = (n: number | null) => n === null ? null : Math.round(n * 10000) / 10000;
  for (let i = 0; i < calendar.length; i++) {
    const row = rows[i]!, date = calendar[i]!, close = aligned[i]?.close ?? null;
    const recent = aligned.slice(Math.max(0, i - 49), i + 1);
    let total = 0, correction = 0;
    for (const b of recent) {
      const value = (b?.close ?? 0) - correction, next = total + value;
      correction = (next - total) - value; total = next;
    }
    const sma50 = recent.length === 50 && recent.every((b) => b) ? total / 50 : null;
    const year = aligned.slice(Math.max(0, i - 251), i + 1);
    // A closing-price substitute would change the requested distance from the high.
    const high252 = year.length === 252 && year.every((b) => b?.high !== undefined) ? Math.max(...year.map((b) => b!.high!)) : null;
    const vsSma50 = close !== null && sma50 !== null ? (close / sma50 - 1) * 100 : null;
    const fromHigh = close !== null && high252 !== null ? (close / high252 - 1) * 100 : null;
    const state = { spyClose: close, spySma50: rounded(sma50), spyVsSma50Pct: rounded(vsSma50),
      spyBelowSma50: close !== null && sma50 !== null ? close * 50 < total : null, spyHigh252: high252, spyFromHighPct: rounded(fromHigh) };
    if (i === calendar.length - 1) latestSpy = state;
    if (!row.coverage50d.sufficient || (args.spyHighWithinPct !== undefined && fromHigh === null) || (args.spySma50WithinPct !== undefined && vsSma50 === null)) continue;
    evaluableFrom ??= date; evaluableTo = date; evaluableSessions++;
    // Compare counts, not the rounded display percentage. Boundaries are inclusive.
    if (row.above50d * 100 > breadthMaxPct * row.above50dDenominator ||
      (args.spyHighWithinPct !== undefined && (close! < high252! * (1 - args.spyHighWithinPct / 100) || close! > high252!)) ||
      (args.spySma50WithinPct !== undefined && Math.abs(close! - sma50!) > sma50! * args.spySma50WithinPct / 100)) continue;
    if (i !== lastEventIndex + 1) clusterStart = date;
    lastEventIndex = i;
    if ((args.from && date < args.from) || (args.to && date > args.to)) continue;
    events.push({ date, evidence: { above50d: row.above50d, above50dDenominator: row.above50dDenominator, pctAbove50d: row.pctAbove50d!, ...state, clusterStart } });
  }
  const eligible = rows.filter((r) => r.coverage50d.sufficient), denominators = eligible.map((r) => r.above50dDenominator);
  return { events, parameters: { breadthMaxPct, spyHighWithinPct: args.spyHighWithinPct ?? null, spySma50WithinPct: args.spySma50WithinPct ?? null },
    coverage: { universe: "desk themed universe, not an exchange-wide board", universeMembers: unique.length, minimum50dCoverage: MIN_BREADTH_COVERAGE, membersWithBars: memberHistory.filter((h) => h.sessions).length,
      calendarSessions: calendar.length, breadthEligibleSessions: eligible.length, breadthFrom: eligible[0]?.asOf ?? null, breadthTo: eligible.at(-1)?.asOf ?? null,
      evaluableSessions, evaluableFrom, evaluableTo, above50dDenominator: { min: denominators.length ? Math.min(...denominators) : null, max: denominators.length ? Math.max(...denominators) : null, latest: rows.at(-1)?.above50dDenominator ?? 0 },
      latest: rows.at(-1) ? { ...latestSpy, asOf: rows.at(-1)!.asOf, above50d: rows.at(-1)!.above50d, above50dDenominator: rows.at(-1)!.above50dDenominator, pctAbove50d: rows.at(-1)!.pctAbove50d } : null },
    memberHistory, spyHistory: { symbol: "SPY", sessions: spy.length, from: spy[0]?.date ?? null, to: spy.at(-1)?.date ?? null } };
}

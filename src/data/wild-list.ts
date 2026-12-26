import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config";
import { nextWildWeek, shiftDate, ticketColumns, wildCandidate } from "../calc/wild-list";
import { reportMoves } from "../calc/report-moves";
import { historyBars, nonUSHistory } from "./bars";
import { cachedEarnings, wildChain, type EarningsRow } from "./marketdata";
import { earningsDateEvidence } from "./earnings";
import { readReportDates, reportSymbols } from "./report-dates";
import { sessionClock } from "./volume";
import type { wildScoreboard } from "../wild";

export type WildListArgs = { from?: string; to?: string; limit?: number; offset?: number };
export function calendarStoredAt(symbol: string): string | undefined {
  try {
    const raw = JSON.parse(readFileSync(join(config().dataDir, "cache", "earnings", `${symbol.toUpperCase().replace(/[^A-Z0-9-]/g, "_")}.json`), "utf8"));
    const at = raw.fetchedAt ?? raw.fetched;
    return typeof at === "string" && Number.isFinite(Date.parse(at)) ? at : undefined;
  } catch { return undefined; }
}
export function wildCalendar(symbols: string[], from: string, to: string, at: string) {
  const candidates: { symbol: string; row: EarningsRow }[] = [], missing: string[] = [], stale: string[] = [], invalid: string[] = [];
  const storedTimes: string[] = [];
  for (const symbol of symbols) {
    let rows: EarningsRow[];
    try { rows = cachedEarnings(symbol); } catch { invalid.push(symbol); continue; }
    if (!rows.length) { missing.push(symbol); continue; }
    const storedAt = calendarStoredAt(symbol);
    if (storedAt) storedTimes.push(storedAt);
    if (!storedAt || Date.parse(at) - Date.parse(storedAt) > 7 * 864e5) stale.push(symbol);
    for (const row of rows.filter(r => r.reportDate >= from && r.reportDate <= to)) candidates.push({ symbol, row });
  }
  const unique = new Map<string, typeof candidates[number]>();
  for (const c of candidates) {
    const key = `${c.symbol}:${c.row.reportDate}`, previous = unique.get(key);
    if (!previous || c.row.dateStatus === "confirmed" && previous.row.dateStatus !== "confirmed") unique.set(key, c);
  }
  return { candidates: [...unique.values()].sort((a, b) => a.row.reportDate.localeCompare(b.row.reportDate) || a.symbol.localeCompare(b.symbol)), gaps: { missing, stale, invalid },
    coverage: { source: "Stored MarketData per-symbol earnings plus saved issuer confirmations; no broad calendar endpoint in the desk", symbols: symbols.length,
      withStoredCalendar: symbols.length - missing.length - invalid.length, missing: missing.length, stale: stale.length, invalid: invalid.length,
      missingExamples: missing.slice(0, 12), staleExamples: stale.slice(0, 12), thin: missing.length + invalid.length > symbols.length / 4,
      oldestFetchedAt: storedTimes.sort()[0] ?? null, newestFetchedAt: storedTimes.at(-1) ?? null,
      oldestAgeDays: storedTimes.length ? Math.round((Date.parse(at) - Date.parse(storedTimes[0]!)) / 864e5 * 10) / 10 : null,
      note: "Missing or stale calendars can hide candidates; absence is not proof of no results. Dates remain confirmed or estimated. Calendar discovery spends no credits." } };
}

export async function buildWildList(args: WildListArgs, record: ReturnType<typeof wildScoreboard>, at = new Date().toISOString()) {
  const cfg = config(), today = sessionClock(at).date, defaults = nextWildWeek(today);
  const from = args.from ?? defaults.from, to = args.to ?? (args.from ? shiftDate(from, 4) : defaults.to), limit = args.limit ?? 5, offset = args.offset ?? 0;
  for (const d of [from, to]) if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !Number.isFinite(Date.parse(d)) || new Date(d).toISOString().slice(0, 10) !== d) throw new Error("Window must use valid YYYY-MM-DD dates.");
  if (from > to || Date.parse(to) - Date.parse(from) > 31 * 864e5 || from < today) throw new Error("Use a future window of at most 32 calendar days.");
  if (!Number.isInteger(limit) || limit < 1 || limit > 10) throw new Error("limit must be 1 to 10.");
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("offset must be a non-negative integer.");
  const calendar = wildCalendar(reportSymbols(), from, to, at), sessions = historyBars(cfg.benchmark).map(b => b.date);
  const candidates: Record<string, unknown>[] = []; let creditsSpent = 0, stopped = false;
  const seen = new Set<string>();
  for (const candidate of calendar.candidates.slice(offset)) {
    if (candidates.length >= limit) break;
    const { symbol, row } = candidate, identity = `${symbol}:${row.reportDate}`;
    if (seen.has(identity)) continue; seen.add(identity);
    const base = { symbol, report: earningsDateEvidence(row), calendarFetchedAt: calendarStoredAt(symbol) ?? row.fetchedAt ?? row.dateConfirmation?.recordedAt ?? row.updated ?? null };
    try {
      if (stopped) { candidates.push({ ...base, unavailable: "Provider work stopped after an earlier failure; rerun after resolving the budget or source." }); continue; }
      const bars = historyBars(symbol);
      if (nonUSHistory(bars)) throw new Error("Stored history is not a verified US USD identity.");
      const store = readReportDates(symbol), history = reportMoves(store?.reports ?? [], bars, sessions, today);
      let chain: Awaited<ReturnType<typeof wildChain>>;
      try { chain = await wildChain(symbol, shiftDate(row.reportDate, 1), shiftDate(row.reportDate, 25), n => { creditsSpent += n; }); }
      catch { stopped = true; candidates.push({ ...base, unavailable: "Cached chain unavailable or budget reserve refused the request; no retry." }); continue; }
      candidates.push({ ...base, chainFetchedAt: chain.fetchedAt, reportsCollectedAt: store?.collectedAt ?? null, barsThrough: bars.at(-1)?.date ?? null,
        reportsFetchedAt: store?.sources.map(s => s.fetchedAt).sort()[0] ?? null,
        ...wildCandidate(chain.rows, row.reportDate, history, at, cfg.riskFreeRate, bars, cfg.wildBets.maxTicketUsd), reportWarnings: store?.warnings ?? ["No stored SEC report dates; run the private collector."] });
    } catch (e) {
      candidates.push({ ...base, unavailable: e instanceof Error && /^(No standard|Missing or inconsistent|Stored history|Expiry)/.test(e.message) ? e.message : "Stored report history or option calculation unavailable." });
    }
    // A bounded answer is a tool contract, not a request to spend on hidden rows.
    // The five-candidate fixture gains 3,529 bytes with shared logging templates;
    // preserve the old 10 KB allowance plus that growth and 171 bytes of margin.
    if (JSON.stringify(candidates).length > 13_700) break;
  }
  const result = { at, window: { from, to }, status: "untested: no proven edge until the first results season is graded", warning: "Most of these tickets expire worthless.",
    record: { month: record.month, enabled: record.enabled, maxTicketUsd: cfg.wildBets.maxTicketUsd, owner: record.owner, desk: record.desk },
    coverage: { ...calendar.coverage, candidates: calendar.candidates.length, offset, shown: candidates.length, omitted: Math.max(0, calendar.candidates.length - candidates.length),
      nextOffset: offset + candidates.length < calendar.candidates.length ? offset + candidates.length : null },
    creditsSpent, ticketColumns, candidates,
    method: "Research scenarios, not orders. One cached both-side MarketData chain per shown candidate, through the shared reserve budget. First listed expiry strictly after the report within ten US sessions. Nearest listed OTM strikes to 10/15/20/25%, so the same contract may repeat. Prices and history value are USD per share; multiply by 100 per standard contract. Payoff multiples are gross intrinsic divided by positive ask, not profit. Directional scenarios use only past moves in that direction. History value averages intrinsic over every signed past report reaction; minimum eight reactions known before the NY as-of date. History value divided by ask is information only and never a buy or cheapness signal; report moves are a proxy, not measured report-to-expiry returns. Market odds use bet-card risk-neutral terminal probability and its volatility selection, not a forecast. SEC acceptance can lag release; intraday acceptance on session days is excluded, earliest duplicate per issuer/NY date wins. Non-session releases use previous-to-next session closes. No archive chain prices or inferred split factors are used. Budget is paper-ledger premium spend in the local month, not broker executions." };
  const dir = join(cfg.dataDir, "wild-lists"); mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = `${at.replace(/[:.]/g, "-")}.json`; writeFileSync(join(dir, file), JSON.stringify({ ...result, coverageGaps: calendar.gaps }), { mode: 0o600 });
  return { ...result, stored: `wild-lists/${file}` };
}

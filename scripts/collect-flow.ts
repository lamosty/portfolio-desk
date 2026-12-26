import { randomUUID } from "node:crypto";
import { flowFlags, nextFlowSessions, FLOW_RULE_VERSION, type FlowReport } from "../src/calc/flow";
import { appendFlow, flowSweeps } from "../src/data/flow";
import { reportSymbols, savedHoldingSymbols } from "../src/data/report-dates";
import { readWatchlist, watchlistSymbols } from "../src/data/watchlist";
import { calendarStoredAt, wildCalendar } from "../src/data/wild-list";
import { cachedEarnings, flowChain } from "../src/data/marketdata";
import { historyBars, nonUSHistory } from "../src/data/bars";
import { sessionClock, usRegularCloseMinute } from "../src/data/volume";
import { sessionInstant } from "../src/price-watch-model";
import { symbolFailureReason } from "./collector-failure";

/** Stored calendars only. A collector failure is not a no-flag observation.
 * Each completed symbol is appended immediately so timeout/cap recovery does
 * not lose earlier sweeps or spend on them again that day. */
export async function collectFlow(args: { symbols?: string[]; creditCap?: number; now?: number } = {}) {
  const now = args.now ?? Date.now(), at = new Date(now).toISOString(), clock = sessionClock(at), date = clock.date;
  const close = usRegularCloseMinute(date), creditCap = args.creditCap ?? 400;
  if (close === undefined || clock.minute < close) throw new Error("Flow collection runs only after a US session close.");
  if (!Number.isSafeInteger(creditCap) || creditCap < 0) throw new Error("credit cap must be a non-negative integer.");
  const snapshotAt = new Date(sessionInstant(date, close)).toISOString();
  const sessions = nextFlowSessions(date, 10), nextTwo = sessions.slice(0, 2);
  const calendar = wildCalendar(reportSymbols(), nextTwo[0]!, nextTwo[1]!, at);
  const names = [...new Set(args.symbols ?? [...calendar.candidates.map(c => c.symbol), ...watchlistSymbols(readWatchlist()), ...savedHoldingSymbols()])]
    .map(s => s.toUpperCase()).filter(s => /^[A-Z][A-Z0-9.-]{0,14}$/.test(s)).sort();
  const runId = randomUUID(), done = new Set(flowSweeps(date).map(s => s.symbol));
  let creditsSpent = 0, swept = 0, flagged = 0, controls = 0, skipped = 0, attempted = 0, failed = 0, consecutiveFailures = 0, stopReason: string | undefined;
  appendFlow({ type: "run", runId, at, date, ruleVersion: FLOW_RULE_VERSION, creditCap, names, calendarCoverage: calendar.coverage });
  const skip = (symbol: string, reason: string) => { skipped++; appendFlow({ type: "skip", runId, at: new Date().toISOString(), date, symbol, reason, ruleVersion: FLOW_RULE_VERSION }); };
  for (const symbol of names) {
    if (done.has(symbol)) { skip(symbol, "Already swept successfully on this date and rule version."); continue; }
    if (stopReason) { attempted++; failed++; skip(symbol, stopReason); continue; }
    if (creditsSpent >= creditCap) { skip(symbol, "Run credit cap reached."); continue; }
    if (nonUSHistory(historyBars(symbol))) { skip(symbol, "Stored identity is not US USD; no chain requested."); continue; }
    let reports: FlowReport[], calendarComplete: boolean;
    try {
      const rows = cachedEarnings(symbol), storedAt = calendarStoredAt(symbol), upcoming = rows.filter(r => r.reportDate >= date && r.reportedEPS === undefined);
      calendarComplete = upcoming.some(r => r.dateSource === "issuer") || !!storedAt && now - Date.parse(storedAt) <= 7 * 864e5 && upcoming.length > 0;
      reports = rows.filter(r => r.reportDate >= date && r.reportDate <= sessions.at(-1)!).map(r => ({ date: r.reportDate,
        status: r.dateStatus ?? "estimated", timing: r.reportTime, source: r.dateSource, recordedAt: storedAt }));
    } catch { skip(symbol, "Stored calendar invalid; no chain requested."); continue; }
    let chain: Awaited<ReturnType<typeof flowChain>>;
    attempted++;
    try {
      chain = await flowChain(symbol, date, sessions.at(-1)!, {
        beforeRequest() { if (creditsSpent + 1 > creditCap) throw new Error("Flow credit cap reached."); },
        onCredits(n) { creditsSpent += n; },
      });
      consecutiveFailures = 0;
    } catch (error) {
      const reason = symbolFailureReason(error);
      failed++;
      if (!reason) stopReason = "Provider work stopped after an earlier failure.";
      else if (++consecutiveFailures >= 3) stopReason = "Stopped after three consecutive symbol failures.";
      skip(symbol, reason ? `${reason}${stopReason ? ` ${stopReason}` : ""}` : "Budget reserve or provider failure; no retry.");
      continue;
    }
    try {
      if (!chain.fetchedAt || Date.parse(chain.fetchedAt) < Date.parse(`${date}T00:00:00Z`)
        || sessionClock(chain.fetchedAt).date !== date || sessionClock(chain.fetchedAt).minute < close) {
        failed++;
        skip(symbol, "No after-close chain snapshot for this session; not a control."); continue;
      }
      const measured = flowFlags(symbol, date, chain.rows, reports, snapshotAt, calendarComplete);
      if (!measured.evaluable) { failed++; skip(symbol, "No usable same-session contracts; not a control."); continue; }
      const control = measured.flags.length === 0;
      appendFlow({ type: "sweep", runId, at: new Date().toISOString(), date, symbol, ruleVersion: FLOW_RULE_VERSION,
        chainFetchedAt: chain.fetchedAt, snapshotAt, reports, calendarComplete, ...measured, control });
      swept++; flagged += measured.flags.length; controls += Number(control); done.add(symbol);
    } catch { failed++; skip(symbol, "Chain inputs invalid or inconsistent; not a control."); }
  }
  const result = { type: "end", runId, at: new Date().toISOString(), date, ruleVersion: FLOW_RULE_VERSION, creditsSpent, swept, flagged, controls, skipped } as const;
  appendFlow(result);
  // A run where most requested chains failed (or were stopped by a failure) is a
  // broken collector, not a quiet day: skip rows alone do not establish an absence of flow.
  if (failed > 0 && failed * 2 > attempted) {
    const error = { type: "error", runId, at: new Date().toISOString(), date, ruleVersion: FLOW_RULE_VERSION,
      reason: `${failed} of ${attempted} requested symbols failed; no usable flow for this session.`, failed, attempted } as const;
    appendFlow(error);
    return { ...result, error: error.reason };
  }
  return result;
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2), i = args.indexOf("--credit-cap");
    const result = await collectFlow({ creditCap: i < 0 ? undefined : Number(args[i + 1]) });
    console.log(JSON.stringify(result));
    if ("error" in result) { console.error(`Private flow collection failed: ${result.error}`); process.exitCode = 1; }
  } catch { console.error("Private flow collection failed; saved observations retained."); process.exitCode = 1; }
}

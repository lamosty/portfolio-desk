import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { wealthComparators } from "../wealth";
import { config } from "../config";
import { williamsScoreboard } from "../data/weekly-history";
import { archiveScoreboard } from "../archive";
import { wealthScoreboard } from "../wealth";
import { bars, historyBars, withBarHistoryCache, type Bar } from "../data/bars";
import { grade, isDeskCall, nyDate, recordByKind, RECORD_BY_KIND_METHOD, refusalSummary, resolvePendingEntries, summarize, type Graded, type RiskMix } from "../grade";
import { effortSummary, readSessionCounts } from "../effort";
import { stockSensitivities, usdDrivers } from "../drivers";
import { actedOn, addDays, periodMirror, type MirrorPeriod } from "../mirror";
import { checkNoteLookup, entryGatedIdeas, linkIdeas, retainGradeHistory, originOf, readIdeas, readNotes, type Idea } from "../store";
import { wildScoreboard } from "../wild";
import { buildWildList } from "../data/wild-list";
import { dailyHistory, tradeHistory } from "./shared";
import { withCachedData } from "../data/access";
import { jobBaseline } from "../job-publication";
import { ownerPostWeek } from "../paste-sweep";
import { ownerPostOrigins, ownerPostsLine } from "../owner-posts";
import { ownerTrade, reconcileOwnerFill, savedTradeEvidence } from "../fill-evidence";
import { diaryScoreboard } from "../diary";


/** Each call's own three-driver sensitivities, from desk history before its entry. Memoized
 * per run: one history read per symbol and one fit per symbol and entry date. */
function scoreboardRiskMix(): RiskMix {
  const history = new Map<string, Bar[]>(), fits = new Map<string, ReturnType<typeof stockSensitivities>>();
  const read = (s: string) => { if (!history.has(s)) history.set(s, historyBars(s)); return history.get(s)!; };
  const series = usdDrivers(read);
  return { series, reading: (symbol, before) => {
    const key = `${symbol}|${before}`;
    if (!fits.has(key)) fits.set(key, stockSensitivities(symbol, before, read, series));
    return fits.get(key);
  } };
}

/** Counterfactual holds share the retained observations, without requiring an executed sale. */
function gradeObservation(i: Idea, riskMix?: RiskMix, ownerFillRequired = false, recordHorizon = false): Graded {
  try {
    const evidence = retainGradeHistory(i, bars(i.symbol), bars(config().benchmark));
    const end = evidence.gap?.after;
    const result = grade(i, (s) => (s === config().benchmark ? evidence.benchmark : evidence.stock).filter((b) => !end || b.date <= end), riskMix, { ownerFillRequired, recordHorizon });
    if (evidence.gap && !result.pendingEntry && result.option?.status !== "settled") {
      return { ...result, nowPct: undefined, nowVsBenchPct: undefined, benchNowPct: undefined,
        ungraded: `${evidence.gap.reason}; retained diagnostics through ${end}` };
    }
    return result;
  } catch (e) {
    return { id: i.id, symbol: i.symbol, action: i.action, source: i.source, origin: originOf(i), model: i.model ?? "unknown", amends: i.amends, rootId: i.rootId, createdAt: i.createdAt, kind: "stock", sessions: 0, checkpoints: {}, ungraded: `grading failed: ${(e as Error).message}` };
  }
}

/** One retained-evidence grading path for scoreboard and the weekly wild record. */
function gradeLedger(ideas: Idea[], acted?: (idea: Idea) => ReturnType<typeof actedOn>) {
  const riskMix = scoreboardRiskMix(), fills = savedTradeEvidence();
  return resolvePendingEntries(ideas.map(i => {
    if (ownerTrade(i)) i = { ...i, ownerFill: reconcileOwnerFill(i, fills) };
    return { ...gradeObservation(i, riskMix, true), acted: acted?.(i) };
  }));
}

function kindRecords(ideas: Idea[], graded: Graded[]) {
  // The whole price history, not the recent bars other reads use: an old finished call never leaves the record.
  return withCachedData(() => recordByKind(ideas, graded, nyDate(new Date().toISOString()), historyBars, i => gradeObservation(i, undefined, false, true)));
}

let recordMemo: { key: string; value: ReturnType<typeof recordByKind> } | undefined;

function recordFileStamp(file: string) {
  const stat = statSync(file, { throwIfNoEntry: false });
  return [file, stat?.size, stat?.mtimeMs, stat?.ctimeMs];
}
function recordDirectoryStamp(dir: string) {
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [dir];
  return [dir, ...readdirSync(dir).filter(name => name.endsWith(".json")).sort().map(name => recordFileStamp(join(dir, name)))];
}

/** Record reads on cards must not append decision observations or refresh bar caches. */
export function savedRecordByKind() {
  const { dataDir, omlDir, benchmark } = config();
  // Directory mtimes alone miss overwrites of an existing saved horizon or price file.
  const key = JSON.stringify([recordFileStamp(join(dataDir, "ideas.jsonl")), nyDate(new Date().toISOString()), benchmark,
    recordFileStamp(join(dataDir, "standing-plans.json")), recordDirectoryStamp(join(dataDir, "grades")),
    recordDirectoryStamp(join(dataDir, "market-history")), recordDirectoryStamp(join(omlDir, "data", "market-history")),
    recordDirectoryStamp(join(dataDir, "cache", "bars"))]);
  if (recordMemo?.key === key) return recordMemo.value;
  const value = withCachedData(() => withBarHistoryCache(() => {
    // Keep family entry evidence, but omit poster research, driver fits, review-note
    // lookup and execution reconciliation: none supplies this decision record.
    const ideas = entryGatedIdeas(linkIdeas(readIdeas())).filter(i => isDeskCall(i) || originOf(i) === "owner");
    const graded = ideas.map(i => gradeObservation(i, undefined, false, true));
    return kindRecords(ideas, graded);
  }));
  recordMemo = { key, value };
  return value;
}

export function pastedPostsWeeklyLine(dataDir: string, ideas: Idea[], now: number, scores?: ReturnType<typeof summarize>["byOrigin"]) {
  try {
    const week = ownerPostWeek(jobBaseline(dataDir)?.liveDataDir ?? dataDir, now), origins = ownerPostOrigins(week.rows);
    const byOrigin = scores ?? withCachedData(() => summarize(gradeLedger(entryGatedIdeas(linkIdeas(ideas))
      .filter(idea => origins.has(originOf(idea))))).byOrigin);
    return ownerPostsLine(week, byOrigin);
  } catch { return "The owner’s weekly post record is unavailable."; }
}

export async function wildList(args: import("../data/wild-list").WildListArgs) {
  const evidence = savedTradeEvidence();
  const ideas = entryGatedIdeas(linkIdeas(readIdeas())).filter(i => i.bucket === "wild").map(i => ({ ...i, ownerFill: reconcileOwnerFill(i, evidence) }));
  return buildWildList(args, wildScoreboard(ideas, gradeLedger(ideas), config().wildBets, new Date().toISOString()));
}

export async function scoreboard(args: { source?: "live" | "archive"; limit?: number; origin?: string; model?: string; persona?: string; period?: MirrorPeriod; detail?: boolean }) {
  if (args.source === "archive") {
    if (args.period) throw new Error("period selects actual live trading; omit it for the archive paper scoreboard.");
    return archiveScoreboard(args);
  }
  if (args.model || args.persona) throw new Error("model/persona filters require source=archive.");
  const evidence = savedTradeEvidence();
  const ideas = entryGatedIdeas(linkIdeas(readIdeas())).map(i => ownerTrade(i) || i.bucket === "wild" ? { ...i, ownerFill: reconcileOwnerFill(i, evidence) } : i);
  const first = ideas.reduce((m, i) => (i.createdAt < m ? i.createdAt : m), new Date().toISOString());
  const hist = await tradeHistory(args.period ? "" : addDays(first, -3));
  const { trades, coveredUntil } = hist;
  const graded = gradeLedger(ideas, i => actedOn(i, trades, coveredUntil));
  const shown = args.origin ? graded.filter((g) => g.origin === originOf({ origin: args.origin })) : graded;
  const summary = summarize(shown, graded, checkNoteLookup());
  return {
    ...(args.origin ? { filteredTo: originOf({ origin: args.origin }) } : {}),
    ...(args.period ? { ownerTrading: periodMirror({ ...hist, period: args.period, detail: args.detail, today: nyDate(new Date().toISOString()), history: historyBars }) } : {}),
    ...(hist.tradeMerge && !args.period ? { fillMerge: hist.tradeMerge } : {}),
    wealth: await wealthScoreboard(),
    benchmarkHistory: dailyHistory(config().benchmark, args.detail),
    comparatorHistories: [...new Set([wealthComparators().primary.symbol, wealthComparators().nasdaq.symbol, wealthComparators().secondary.symbol])].map(symbol => ({ symbol, dailyHistory: dailyHistory(symbol, args.detail) })),
    summary,
    byKind: kindRecords(args.origin ? ideas.filter(i => originOf(i) === originOf({ origin: args.origin })) : ideas, graded),
    byKindMethod: RECORD_BY_KIND_METHOD,
    diary: diaryScoreboard(),
    // QQQ, not a euro-listed Nasdaq 100 fund: its bars share US dates with the names and carry no currency move.
    refusals: refusalSummary(ideas, graded, nyDate(new Date().toISOString()), bars),
    effort: effortSummary(ideas, readNotes(config().dataDir), readSessionCounts(config().dataDir)),
    patterns: { williamsR14w: williamsScoreboard() },
    ownerPostsWeekly: pastedPostsWeeklyLine(config().dataDir, ideas, Date.now(), args.origin ? undefined : summary.byOrigin),
    wild: wildScoreboard(ideas, graded, config().wildBets, new Date().toISOString()),
    recent: shown.slice(-(args.limit ?? 20)).reverse().map(row => ({ ...row, dailyHistory: dailyHistory(row.symbol, args.detail) })),
    tradeDataThrough: coveredUntil,
    method:
      "Hypothetical idea results, not account performance. Shares and the configured benchmark start at the first common close on a New York date after logging, including legacy records; logged quotes are reference only. A conditional entry uses the close of the first full later session that intersects its level or inclusive band, never a reconstructed intraday fill; a missing required high/low leaves the entry or exit condition unknown. Checkpoints and now are hold-to-close diagnostics; horizon return is separate. Exit observations do not imply an executed stop; gaps can exceed the loss at the exit level. Decision observations are retained outside the scanner cache; unavailable historical evidence stays ungraded. Options show expiry payoff on risk, not actual execution P&L; crossed/invalid/stale option price bases stay ungraded. Conditional option reference legs remain pending; only the first newly priced amendment represents that call in averages. Owner holds and other explicit amendments stay outside return averages; calls without amends remain independent. Missing model = unknown. Trade matches are candidates by direction/date window only: timing and causality unverified.",
  };
}

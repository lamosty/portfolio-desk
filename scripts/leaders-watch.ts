import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../src/config";
import { verifiedThemeBar } from "../src/calc/theme-strength";
import { settledUSSessionDate } from "../src/data/volume";
import { DEFAULT_LEADERS_THRESHOLDS, leadersEngine, leadersSummary, leadersThresholds, loadLeadersInput, markLeadersFlags, readLeadersSessions, saveLeadersSession,
  type LeadersInput, type LeadersRow, type LeadersSession, type LeadersThresholds } from "../src/leaders";

const date = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
type Options = { replay?: string; seed: boolean; through?: string; thresholds?: string; cases?: string; out?: string };
function parse(args: string[]): Options {
  const out: Options = { seed: false };
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!;
    if (key === "--seed") { out.seed = true; continue; }
    if (!["--replay", "--through", "--thresholds", "--cases", "--out"].includes(key) || !args[i + 1] || args[i + 1]!.startsWith("--")) throw new Error("Use --replay FROM --out DIR [--through TO] [--thresholds FILE] [--cases FILE], --seed, or no arguments.");
    const value = args[++i]!;
    if (key === "--replay") out.replay = value;
    if (key === "--through") out.through = value;
    if (key === "--thresholds") out.thresholds = value;
    if (key === "--cases") out.cases = value;
    if (key === "--out") out.out = value;
  }
  if (out.seed && out.replay || (out.thresholds || out.through || out.cases || out.out) && !out.replay) throw new Error("Date ranges, threshold overrides, study cases and the output folder are replay-only; seed is separate.");
  if (out.replay && !date(out.replay) || out.through && !date(out.through)) throw new Error("Invalid replay date.");
  return out;
}
type Dependencies = { input?: LeadersInput; dataDir?: string; proofDir?: string; now?: string };
type Point = { date: string; close: number; sessionIndex: number };
type Leg = { start: Point; end: Point; direction: "buy" | "sell"; open: boolean; big: boolean; excessQqq?: number };

/** Hindsight target only, using the reversal thresholds below. The open final
 * leg ends at the latest close, not at an unconfirmed earlier high or low. */
export function leadersMoveLegs(points: Point[], reversalPct: number, stock: boolean, qqq: Map<string, number>): Leg[] {
  if (points.length < 2) return [];
  const legs: Leg[] = [], r = reversalPct / 100;
  let low = points[0]!, high = low, start = low, extreme = low, direction: "buy" | "sell" | undefined;
  const add = (a: Point, b: Point, direction: "buy" | "sell", open: boolean) => {
    if (a.date === b.date) return;
    const move = (b.close / a.close - 1) * 100, aQqq = qqq.get(a.date), bQqq = qqq.get(b.date);
    const excessQqq = aQqq && bQqq ? move - (bQqq / aQqq - 1) * 100 : undefined;
    const big = b.sessionIndex - a.sessionIndex >= 15 && excessQqq !== undefined && (direction === "buy" ? move >= (stock ? 40 : 20) && excessQqq >= (stock ? 20 : 10) : move <= -(stock ? 30 : 15) && excessQqq <= -(stock ? 20 : 10));
    legs.push({ start: a, end: b, direction, open, big, excessQqq });
  };
  for (const p of points.slice(1)) {
    if (!direction) {
      if (p.close < low.close) low = p;
      if (p.close > high.close) high = p;
      if (p.close >= low.close * (1 + r)) { direction = "buy"; start = low; extreme = p; }
      else if (p.close <= high.close * (1 - r)) { direction = "sell"; start = high; extreme = p; }
    } else if (direction === "buy") {
      if (p.close >= extreme.close) extreme = p;
      else if (p.close <= extreme.close * (1 - r)) { add(start, extreme, direction, false); start = extreme; extreme = p; direction = "sell"; }
    } else {
      if (p.close <= extreme.close) extreme = p;
      else if (p.close >= extreme.close * (1 + r)) { add(start, extreme, direction, false); start = extreme; extreme = p; direction = "buy"; }
    }
  }
  if (direction) add(start, points.at(-1)!, direction, true);
  return legs;
}
const number = (n: number | undefined, digits = 2) => n === undefined || !Number.isFinite(n) ? "unavailable" : n.toFixed(digits);
const rules = ["top3", "jump", "leader", "riser", "steady-riser", "rs-high", "accumulation", "trend-regain", "laggard", "steady-faller", "rs-low", "distribution", "trend-break", "held-bottom", "held-breadth", "extreme"];

function missingCondition(rule: string, row: LeadersRow | undefined, t: LeadersThresholds): string {
  if (!row) return "No saved pre-news row.";
  const m = row.metrics, n = number;
  switch (rule) {
    case "top3": return `Rank ${n(m.rank60d, 0)}; needs <= ${t.topRank}, QQQ excess ${n(m.excessQqq60d)} and SPY excess ${n(m.excessSpy60d)} both > 0.`;
    case "jump": return `Weekly jump ${n(m.rankChange1w, 0)}; needs >= ${t.jumpPlaces}, with rank ${n(m.rank20d, 0)} in top half of ${n(m.rankedGroups, 0)}.`;
    case "leader": return `Percentile ${n(m.percentile60d, 1)}; needs >= ${t.leaderPercentile}, own-group excess ${n(m.groupExcess60d)} > 0.`;
    case "riser": return `Five-session percentile change ${n(m.percentileChange5, 1)}, level ${n(m.percentile60d, 1)}; default needs >= ${t.riserPoints5} and >= ${t.riserPercentile}. Variant lookback ${t.riserSessions} sessions.`;
    case "laggard": return `Percentile ${n(m.percentile60d, 1)}; needs <= ${t.laggardPercentile}, or own-group excess ${n(m.groupExcess60d)} <= -${t.laggardGroupGap}.`;
    case "steady-riser": case "steady-faller": return `Weekly marks, newest first: ${(m.percentileWeeklyMarks ?? m.rank60dWeeklyMarks ?? []).map(v => v === null ? "unavailable" : n(v, 1)).join(", ") || "unavailable"}; all ${t.steadyMarks} must improve/worsen strictly, by ${row.kind === "group" ? t.steadyGroupPlaces : t.steadyStockPoints} total.`;
    case "rs-high": {
      const fixed = row.groupBasis === "fund", lookback = fixed ? t.rsLookback : t.rsHighLookback, gap = fixed ? t.rsPriceGapPct : t.rsHighPriceGapPct;
      return `Needs strength-line high over ${lookback} sessions${lookback > 126 ? " (126 fallback)" : ""}${gap ? ` and price gap >= ${gap}%` : ", with no price-gap rule"}. Recorded qualifying line window: ${n(m.rsHighWindow, 0)}. Price history must cover 252 sessions.`;
    }
    case "rs-low": return `Needs strength-line low over ${t.rsLookback} sessions (126 fallback) and mirrored price gap >= ${t.rsPriceGapPct}%. Recorded qualifying line window: ${n(m.rsLowWindow, 0)}.`;
    case "accumulation": case "distribution": return `Up/down volume over 50 sessions ${n(m.volumeRatio50)}; needs ${rule === "accumulation" ? `>= ${t.accumulationRatio}` : `<= ${t.distributionRatio}`}. Variant window ${t.accumulationWindow}.`;
    case "trend-regain": case "trend-break": return `Close ${n(m.close)}, 200-day average ${n(m.sma200)}; needs first crossing after ${t.trendPriorSessions} opposite closes${row.kind === "cross-asset" ? `, or weekly crossing (weekly ${n(m.weeklyClose)}, 20-week average ${n(m.sma20w)})` : ""}.`;
    case "held-bottom": return `${row.held ? "Held group" : "No holdings in group"}; rank ${n(m.rank60d, 0)} of ${n(m.rankedGroups, 0)}, needs bottom third.`;
    case "held-breadth": return `${row.held ? "Held group" : "No holdings in group"}; breadth change ${n(m.breadth50dChange20)} points, needs <= -${t.heldBreadthDrop}.`;
    case "extreme": return `20-day percentile ${n(m.return20dPercentile5y, 1)}, needs < ${t.extremeLowPercentile} or > ${t.extremeHighPercentile}, with three years of history; actual span since ${m.returnHistoryFrom ?? "unavailable"}, ${m.historyPercentileSessions ?? 0} eligible returns.`;
    default: return "No new occurrence in this move window.";
  }
}

/** A replay's study cases come from a file the caller names (`--cases`), kept outside the repository:
 * which moves a study measures is the installation's own research. `context` is the paragraph that
 * explains the cases' dates; `cutoff` counts only flags strictly before the `news` date. A `group:`
 * id matches a group key in any case. */
export type LeadersStudyCase = { title: string; id: string; news: string; stock: boolean; direction: "buy" | "sell"; cutoff?: boolean };
export type LeadersStudy = { context?: string; cases: LeadersStudyCase[] };
export function readLeadersStudy(file: string): LeadersStudy {
  const raw = JSON.parse(readFileSync(file, "utf8")) as LeadersStudy;
  if (!raw || !Array.isArray(raw.cases) || raw.context !== undefined && typeof raw.context !== "string"
    || raw.cases.some(c => !c || typeof c.title !== "string" || !c.title.trim() || !/^(stock|group|cross-asset):\S+$/.test(c.id ?? "") || !date(c.news ?? "")
      || typeof c.stock !== "boolean" || !["buy", "sell"].includes(c.direction) || c.cutoff !== undefined && typeof c.cutoff !== "boolean"))
    throw new Error("Study cases file is invalid: expected { context?, cases: [{ title, id: stock:|group:|cross-asset:KEY, news: YYYY-MM-DD, stock, direction: buy|sell, cutoff? }] }.");
  return raw;
}
function resolveCases(study: LeadersStudy, input: LeadersInput): LeadersStudyCase[] {
  return study.cases.map(c => {
    if (!c.id.startsWith("group:")) return c;
    const group = input.groups.find(g => g.key.toLowerCase() === c.id.slice(6).toLowerCase());
    return group ? { ...c, id: `group:${group.key}` } : c;
  });
}

function caseReport(observations: LeadersSession[], input: LeadersInput, from: string, thresholds: LeadersThresholds, cases: LeadersStudyCase[]) {
  const qqq = new Map((input.histories.get("QQQ") ?? []).filter(verifiedThemeBar).map(b => [b.date, b.close]));
  const pointsByRow = new Map<string, Point[]>();
  const flagged = new Map<string, { date: string; row: LeadersRow }[]>();
  observations.forEach((s, sessionIndex) => { for (const row of s.rows) {
    const id = `${row.kind}:${row.key}`;
    if (row.metrics.close !== undefined) { if (!pointsByRow.has(id)) pointsByRow.set(id, []); pointsByRow.get(id)!.push({ date: s.asOf, close: row.metrics.close, sessionIndex }); }
    if (row.flags.some(f => f.isNew)) { if (!flagged.has(id)) flagged.set(id, []); flagged.get(id)!.push({ date: s.asOf, row }); }
  } });
  // A cross-asset case uses its native daily closes, weekends included.
  for (const c of cases.filter(c => c.id.startsWith("cross-asset:"))) {
    const asset = input.assets.find(a => a.key === c.id.slice(12));
    if (asset) pointsByRow.set(c.id, asset.bars.filter(b => b.date <= observations.at(-1)!.asOf && b.complete !== false && Number.isFinite(b.close) && b.close > 0)
      .map(b => ({ date: b.date, close: b.close, sessionIndex: observations.findLastIndex(s => s.asOf <= b.date) })));
  }
  if (!cases.length) return { markdown: "No study cases were given (`--cases FILE`), so no case legs were measured.\n", cases: [] };
  const paragraphs: string[] = ["Case legs and first flags use the entire saved history, independently of the replay start. A cross-asset case uses its native daily closes, including weekends.\n"], summaries: unknown[] = [];
  for (const c of cases) {
    const points = pointsByRow.get(c.id) ?? [], legs = leadersMoveLegs(points, c.stock ? 20 : 10, c.stock, qqq);
    const observedNews = points.findLast(p => p.date <= c.news);
    const leg = observedNews ? legs.find(l => l.direction === c.direction && l.start.date <= observedNews.date && l.end.date >= observedNews.date)
      ?? legs.filter(l => l.direction === c.direction && l.start.date <= observedNews.date).at(-1) : undefined;
    paragraphs.push(`## ${c.title}\n`);
    if (!leg) { paragraphs.push("No complete move leg is available from the saved local bars. No prices or flags were filled in.\n"); summaries.push({ case: c.title, unavailable: true }); continue; }
    const endIndex = observations.findLastIndex(s => s.asOf <= c.news);
    const eligible = (flagged.get(c.id) ?? []).filter(x => x.date >= (observations[Math.max(0, leg.start.sessionIndex - 20)]?.asOf ?? from) && x.date <= leg.end.date && (!c.cutoff || x.date < c.news));
    const latest = observations.findLast(s => s.asOf < c.news)?.rows.find(r => `${r.kind}:${r.key}` === c.id);
    const priceBasis = c.id.startsWith("group:") ? "synthetic group index, compounded median daily member return" : "USD close";
    paragraphs.push(`${c.cutoff ? "Flag cutoff" : "News session"}: ${c.news}. Move: ${leg.start.date} at ${number(leg.start.close)} to ${leg.end.date} at ${number(leg.end.close)} (${priceBasis}). ${leg.open ? "The end is the latest close of the still-open leg." : "The end is the confirmed peak or trough."} The move ${leg.big ? "qualifies" : "does not qualify"} as big under the reversal rule. The observed leg points ${leg.direction === "buy" ? "up" : "down"}.\n`);
    paragraphs.push(`Only ${c.direction === "buy" ? "buy-side" : "sell-side"} flags measure earliness for this ${c.direction === "buy" ? "rise" : "fall"}. Negative weeks mean the flag arrived after news. When news is not yet a settled session, weeks use the latest stored session.${c.cutoff ? ` Flags are explicitly cut off before ${c.news}.` : ""}\n`);
    paragraphs.push("| Rule | First matching flag in the move window | Close | Move still ahead | Weeks before news | If missed: last pre-news condition |\n|---|---|---:|---:|---:|---|");
    const perRule: unknown[] = [];
    for (const rule of rules) {
      const sell = ["laggard", "steady-faller", "rs-low", "distribution", "trend-break", "held-bottom", "held-breadth"].includes(rule);
      if (rule !== "extreme" && (sell ? "sell" : "buy") !== c.direction) continue;
      const expected = c.id.startsWith("stock:") ? !["top3", "jump", "held-bottom", "held-breadth", "extreme"].includes(rule) : c.id.startsWith("group:") ? !["leader", "riser", "laggard", "extreme"].includes(rule) : ["trend-regain", "trend-break", "extreme"].includes(rule);
      if (!expected) continue;
      const hit = eligible.find(x => x.row.flags.some(f => f.flag === rule && f.isNew && f.direction === c.direction));
      const point = hit ? points.find(p => p.date === hit.date) : undefined;
      const share = point && leg.end.close !== leg.start.close ? (leg.end.close - point.close) / (leg.end.close - leg.start.close) * 100 : undefined;
      const index = hit ? observations.findIndex(s => s.asOf === hit.date) : -1;
      const weeks = index >= 0 ? (endIndex - index) / 5 : undefined;
      const missedReason = hit ? "" : missingCondition(rule, latest, thresholds);
      paragraphs.push(`| ${rule} | ${hit?.date ?? "none"} | ${number(point?.close)} | ${share === undefined ? "missed (0%)" : `${number(share, 1)}%`} | ${number(weeks, 1)} | ${missedReason} |`);
      const firstInReplay = (flagged.get(c.id) ?? []).find(x => x.date >= from && x.date < c.news && x.row.flags.some(f => f.flag === rule && f.isNew && f.direction === c.direction));
      perRule.push({ rule, firstInReplay: firstInReplay?.date ?? null, firstInReplayClose: firstInReplay?.row.metrics.close ?? null, firstInMove: hit?.date ?? null, close: point?.close ?? null, shareAheadPct: share ?? 0, weeksEarly: weeks ?? null, ...(hit ? {} : { missedReason }) });
    }
    paragraphs.push("");
    if (latest) {
      const m = latest.metrics;
      paragraphs.push(`Last pre-news measures: 60-day return ${number(m.return60d)}%, excess over QQQ ${number(m.excessQqq60d)} points, own-group excess ${number(m.groupExcess60d)} points, percentile ${number(m.percentile60d, 1)}, rank ${number(m.rank60d, 0)}, weekly rank jump ${number(m.rankChange1w, 0)}, 50-session up/down volume ${number(m.volumeRatio50)}, price below 252-session high ${number(m.priceDrawdown252Pct)}%. Missed means no new matching occurrence inside this move window (and before any explicit cutoff); an older ongoing condition can still be active. Session JSON retains all measures for each date in the replay range.\n`);
    }
    summaries.push({ case: c.title, news: c.news, leg, rules: perRule });
  }
  return { markdown: paragraphs.join("\n"), cases: summaries };
}

function replayReport(observations: LeadersSession[], input: LeadersInput, from: string, through: string, thresholds: LeadersThresholds, output: string, caseObservations: LeadersSession[], study: LeadersStudy, studyCases: LeadersStudyCase[]) {
  const weekly = new Map<string, Map<string, { total: number; new: number }>>();
  for (const s of observations) {
    const day = new Date(`${s.asOf}T12:00:00Z`); day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
    const week = day.toISOString().slice(0, 10), bucket = weekly.get(week) ?? new Map(); weekly.set(week, bucket);
    for (const row of s.rows) for (const flag of row.flags) {
      const key = `${row.kind}|${flag.flag}|${flag.direction}`, count = bucket.get(key) ?? { total: 0, new: 0 };
      count.total++; if (flag.isNew) count.new++; bucket.set(key, count);
    }
  }
  const weeklyRows = [...weekly].flatMap(([week, bucket]) => [...bucket].sort(([a], [b]) => a.localeCompare(b)).map(([key, count]) => { const [kind, flag, direction] = key.split("|"); return { week, kind, flag, direction, ...count }; }));
  const cases = caseReport(caseObservations, input, from, thresholds, studyCases);
  const count = observations.reduce((n, s) => n + s.rows.reduce((n, r) => n + r.flags.filter(f => f.isNew).length, 0), 0);
  const markdown = `# Leaders replay\n\nSaved local bars were replayed from ${from} through ${through}: ${observations.length} settled sessions and ${count} new flag occurrences. Current group members, Favorites and holdings are restated throughout. This is a timing diagnostic, not a passed investment test. No seed, provider request, note, message or live observation was written.\n\nEach session is a compact JSON file under ${output}/leaders. Full flag measures are retained; repeated constituent detail is omitted in replay. The rules are ${JSON.stringify(thresholds) === JSON.stringify(DEFAULT_LEADERS_THRESHOLDS) ? "the default thresholds" : "an explicitly labelled study variant"}. The cross-asset daily collection change is in src/data/collect-bars.ts.\n\n${study.context?.trim() ? `${study.context.trim()} ` : ""}Move boundaries and the 20-session flag window use the reversal rule (20% stock and cross-asset reversal, 10% group reversal), with hindsight only in the reporting.\n\n${cases.markdown}\n## Flags per week\n\nCounts distinguish all flagged row-sessions from new occurrences. The accompanying replay-summary.json contains the same rows for study comparisons.\n\n| Week starting | Kind | Rule | Direction | Flagged sessions | New occurrences |\n|---|---|---|---|---:|---:|\n${weeklyRows.map(r => `| ${r.week} | ${r.kind} | ${r.flag} | ${r.direction} | ${r.total} | ${r.new} |`).join("\n")}\n`;
  return { markdown, summary: { from, through, sessions: observations.length, newFlags: count, membershipBasis: "current members restated", thresholds, weekly: weeklyRows, cases: cases.cases } };
}

export function runLeadersWatch(args: string[], deps: Dependencies = {}) {
  const options = parse(args), now = deps.now ?? deps.input?.now ?? new Date().toISOString(), settled = settledUSSessionDate(now);
  const through = options.through ?? settled;
  if (through > settled || options.replay && options.replay > through) throw new Error("Replay requires an ordered settled date range.");
  const dataDir = deps.dataDir ?? config().dataDir;
  if (!options.replay && !options.seed) {
    const existing = readLeadersSessions(dataDir, settled, 1).find(s => s.asOf === settled);
    if (existing) return { status: "already-observed", ...leadersSummary(existing) };
  }
  const input = deps.input ?? loadLeadersInput(now);
  const ready = (date: string) => ["QQQ", "SPY"].every(symbol => (input.histories.get(symbol) ?? []).some(b => b.date === date && verifiedThemeBar(b)));
  if (!options.replay && !options.seed && !ready(settled)) return { status: "not-ready", asOf: settled };
  const thresholds = options.thresholds ? leadersThresholds(JSON.parse(readFileSync(options.thresholds, "utf8"))) : DEFAULT_LEADERS_THRESHOLDS;
  const engine = leadersEngine(input, thresholds);
  if (options.replay) {
    // The output folder and the study cases are the caller's: research lives outside the repository.
    const proofDir = options.out ?? deps.proofDir;
    if (!proofDir) throw new Error("Replay needs --out DIR for its report and session files.");
    const study: LeadersStudy = options.cases ? readLeadersStudy(options.cases) : { cases: [] };
    const studyCases = resolveCases(study, input);
    mkdirSync(proofDir, { recursive: true, mode: 0o700 });
    const output = join(proofDir, `replay-${options.replay}-${through}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
    mkdirSync(output, { mode: 0o700 });
    const dates = engine.sessions.filter(d => d <= through), first = dates.findIndex(d => d >= options.replay!);
    let previous: LeadersSession[] = []; const observations: LeadersSession[] = [];
    for (const asOf of dates.slice(Math.max(0, first - 5))) {
      const raw = engine.at(asOf, false); if (!raw) continue;
      const session = markLeadersFlags(raw, previous); previous = [...previous, session].slice(-5);
      if (asOf < options.replay!) continue;
      saveLeadersSession(output, session); observations.push(session);
    }
    // Find case legs on the entire saved history. Clipping the zigzag at the
    // replay's start would invent a later start and hide genuinely early flags.
    // Output filtering keeps the full universe in the rank calculations.
    const caseKeys = new Set(studyCases.map(c => c.id));
    const caseObservations: LeadersSession[] = []; previous = [];
    for (const asOf of dates) {
      const raw = engine.at(asOf, false, caseKeys); if (!raw) continue;
      const session = markLeadersFlags(raw, previous); previous = [...previous, session].slice(-5); caseObservations.push(session);
    }
    const report = replayReport(observations, input, options.replay, through, thresholds, output, caseObservations, study, studyCases);
    writeFileSync(join(output, "case-history.json"), JSON.stringify(caseObservations) + "\n", { mode: 0o600 });
    writeFileSync(join(output, "replay-summary.json"), JSON.stringify(report.summary) + "\n", { mode: 0o600 });
    writeFileSync(join(output, "replay.md"), report.markdown, { mode: 0o600 });
    // The requested stable report points to the newest run; immutable observations
    // and each run's own report remain together for comparison after a bug fix.
    writeFileSync(join(proofDir, "replay.md"), report.markdown, { mode: 0o600 });
    return { status: "replayed", asOf: through, sessions: observations.length, newFlags: report.summary.newFlags };
  }
  const dates = options.seed ? engine.sessions.filter(d => d <= settled && ready(d)).slice(-5) : [settled];
  const counts: Record<string, number> = {}; let latest: LeadersSession | undefined;
  let previous = readLeadersSessions(dataDir, dates[0]!, 5).filter(s => s.asOf < dates[0]!);
  if (options.seed) {
    const first = engine.sessions.indexOf(dates[0]!);
    for (const asOf of engine.sessions.slice(Math.max(0, first - 5), first)) {
      const raw = engine.at(asOf, false); if (raw) previous = [...previous, markLeadersFlags(raw, previous)].slice(-5);
    }
  }
  for (const asOf of dates) {
    const raw = engine.at(asOf); if (!raw) continue;
    const result = saveLeadersSession(dataDir, markLeadersFlags(raw, previous));
    previous = [...previous, result.session].slice(-5); counts[result.status] = (counts[result.status] ?? 0) + 1; latest = result.session;
  }
  return latest ? { status: options.seed ? "seeded" : "saved", writes: counts, ...leadersSummary(latest) } : { status: "not-ready", asOf: settled };
}

if (import.meta.main) {
  try { console.log(JSON.stringify(runLeadersWatch(process.argv.slice(2)))); }
  catch { console.error(JSON.stringify({ status: "error", reason: "Leaders could not read or store local evidence; no prices or credentials printed." })); process.exitCode = 1; }
}

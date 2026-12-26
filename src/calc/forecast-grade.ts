// Forecast grader: Brier scores for the lead's dated yes/no forecasts and its shadow models' answers.
// Pure part only: parsing, rule resolution, scoring and text. scripts/forecast-grade.ts reads the files
// and the three data sources. See docs/evaluation.md, "Forecast grades".

export type Op = "<" | "<=" | ">" | ">=";
export type Field = "low" | "high" | "close";
export type SourceRef =
  | { source: "close"; symbol: string; field: Field }
  | { source: "fred"; series: string }
  | { source: "coinbase"; product: string; field: Field };
export type Rule =
  | (SourceRef & { kind: "any"; op: Op; value: number; from: string; to: string; settleDays: number; gapDays: number })
  | (SourceRef & { kind: "on"; op: Op; value: number; date: string; settleDays: number })
  | (SourceRef & { kind: "compare"; op: Op; date: string; than: string; settleDays: number })
  | { kind: "manual" };
export type Question = { run: string; id: string; topic: string; resolves?: string; rule: Rule };
export type Outcome = "yes" | "no" | "void";
export type Mark = { outcome: Outcome; on?: string };
export type Obs = { date: string; value: number };
/** What the grader knows about one source: its observations, or why it has none. */
export type SourceRead = { obs: Obs[] } | { error: string };

/** Data's verdict on one rule. `needsMark` is a data question the data cannot settle. */
export type DataResult =
  | { state: "resolved"; outcome: "yes" | "no"; date: string; early?: boolean }
  | { state: "open"; reason: string; needsMark?: boolean };

export type Resolution =
  | { state: "resolved"; outcome: Outcome; date: string; by: "data" | "mark"; data?: DataResult }
  | { state: "open"; reason: string; toMark?: string; data?: DataResult };

export type Forecasts = Record<string, number>;
export type Run = { name: string; date?: string; forecasters: Record<string, Forecasts> };
export type LedgerRow = { row: number; written: string; prediction: string; odds: number; resolves?: string; outcome: Outcome | "open" | "superseded" };

export const QUESTION_ID = /^Q\d+[a-z]?$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const OPS: readonly Op[] = ["<", "<=", ">", ">="];
const FIELDS: readonly Field[] = ["low", "high", "close"];
const DEFAULT_SETTLE_DAYS = 5;
// How far before `to` the newest observation may sit for an `any` rule to settle as no. Four days covers a
// weekend plus a holiday on a daily series; a larger gap could hide the very day the line was crossed in stale
// data. A weekly series sets `gapDays` 7 in its rule.
const DEFAULT_GAP_DAYS = 4;

export const isDate = (s: unknown): s is string =>
  typeof s === "string" && DATE.test(s) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
export const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
/** "Jan 8 2027"; with weekday "Fri Dec 18 2026". */
export function plainDate(d: string, weekday = false) {
  const t = new Date(`${d}T00:00:00Z`);
  const s = `${MONTHS[t.getUTCMonth()]} ${t.getUTCDate()} ${t.getUTCFullYear()}`;
  return weekday ? `${DAYS[t.getUTCDay()]} ${s}` : s;
}
export const displayName = (f: string) => f === "lead" ? "lead" : f.charAt(0).toUpperCase() + f.slice(1);
export const brier = (odds: number, outcome: "yes" | "no") => (odds / 100 - (outcome === "yes" ? 1 : 0)) ** 2;
const fmt = (x: number) => x.toFixed(3);
const meets = (a: number, op: Op, b: number) => op === "<" ? a < b : op === "<=" ? a <= b : op === ">" ? a > b : a >= b;

// ---------- forecaster files ----------

/** Odds from the first ```json block whose keys all look like question ids; null when no such block. */
export function parseForecastBlock(text: string): { odds: Forecasts; warnings: string[] } | null {
  for (const m of text.matchAll(/```json[^\n]*\n([\s\S]*?)```/g)) {
    let v: unknown;
    try { v = JSON.parse(m[1]!); } catch { continue; }
    if (!v || typeof v !== "object" || Array.isArray(v)) continue;
    const keys = Object.keys(v);
    if (!keys.length || !keys.every(k => QUESTION_ID.test(k))) continue;
    const odds: Forecasts = {}, warnings: string[] = [];
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (typeof x === "number" && Number.isFinite(x) && x >= 0 && x <= 100) odds[k] = x;
      else warnings.push(`${k}: odds ${JSON.stringify(x)} skipped (not a number from 0 to 100)`);
    }
    return { odds, warnings };
  }
  return null;
}

/** Forecaster name for a file in a run folder; null for files that are not forecasts. */
export function forecasterOf(file: string): string | null {
  if (!file.toLowerCase().endsWith(".md")) return null;
  const base = file.slice(0, -3).toLowerCase();
  if (base === "brief") return null;
  if (base === "desk-answer") return "lead";
  return base;
}

// ---------- questions.json and marks.json ----------

function sourceOf(r: Record<string, unknown>): SourceRef | string {
  const field = r.field ?? "close";
  if (r.source === "close" || r.source === "coinbase") {
    const key = r.source === "close" ? "symbol" : "product";
    const name = r[key];
    if (typeof name !== "string" || !name.trim()) return `${r.source} needs a ${key}`;
    if (!FIELDS.includes(field as Field)) return `bad field ${JSON.stringify(r.field)}`;
    return r.source === "close" ? { source: "close", symbol: name.trim(), field: field as Field } : { source: "coinbase", product: name.trim(), field: field as Field };
  }
  if (r.source === "fred") {
    if (typeof r.series !== "string" || !/^[A-Za-z0-9_]+$/.test(r.series)) return "fred needs a series";
    if (r.field !== undefined) return "fred takes no field";
    return { source: "fred", series: r.series };
  }
  return `bad source ${JSON.stringify(r.source)}`;
}

function ruleOf(raw: unknown): Rule | string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "no rule";
  const r = raw as Record<string, unknown>;
  if (r.kind === "manual") return { kind: "manual" };
  if (r.kind !== "any" && r.kind !== "on" && r.kind !== "compare") return `bad kind ${JSON.stringify(r.kind)}`;
  const src = sourceOf(r);
  if (typeof src === "string") return src;
  if (!OPS.includes(r.op as Op)) return `bad op ${JSON.stringify(r.op)}`;
  const settle = r.settleDays ?? DEFAULT_SETTLE_DAYS;
  if (typeof settle !== "number" || !Number.isInteger(settle) || settle < 0) return `bad settleDays ${JSON.stringify(r.settleDays)}`;
  const op = r.op as Op;
  if (r.kind === "compare") {
    if (!isDate(r.date)) return `bad date ${JSON.stringify(r.date)}`;
    if (!isDate(r.than)) return `bad than ${JSON.stringify(r.than)}`;
    return { ...src, kind: "compare", op, date: r.date, than: r.than, settleDays: settle };
  }
  if (typeof r.value !== "number" || !Number.isFinite(r.value)) return `bad value ${JSON.stringify(r.value)}`;
  if (r.kind === "on") {
    if (!isDate(r.date)) return `bad date ${JSON.stringify(r.date)}`;
    return { ...src, kind: "on", op, value: r.value, date: r.date, settleDays: settle };
  }
  if (!isDate(r.from)) return `bad from ${JSON.stringify(r.from)}`;
  if (!isDate(r.to)) return `bad to ${JSON.stringify(r.to)}`;
  if (r.from > r.to) return `from ${r.from} is after to ${r.to}`;
  const gap = r.gapDays ?? DEFAULT_GAP_DAYS;
  if (typeof gap !== "number" || !Number.isInteger(gap) || gap < 0) return `bad gapDays ${JSON.stringify(r.gapDays)}`;
  return { ...src, kind: "any", op, value: r.value, from: r.from, to: r.to, settleDays: settle, gapDays: gap };
}

/** Each bad question is an error naming the run and question; the run's good questions still grade. */
export function parseQuestions(run: string, text: string): { questions: Question[]; errors: string[] } {
  let v: any;
  try { v = JSON.parse(text); } catch { return { questions: [], errors: [`${run}: questions.json is not valid JSON`] }; }
  if (!v || !Array.isArray(v.questions)) return { questions: [], errors: [`${run}: questions.json has no questions list`] };
  const questions: Question[] = [], errors: string[] = [], seen = new Set<string>();
  v.questions.forEach((q: any, i: number) => {
    const id = typeof q?.id === "string" ? q.id : undefined;
    const name = `${run} ${id ?? `question ${i + 1}`}`;
    if (!id || !QUESTION_ID.test(id)) return errors.push(`${name}: bad id ${JSON.stringify(q?.id)}`);
    if (seen.has(id)) return errors.push(`${name}: id appears twice`);
    seen.add(id);
    if (q.topic !== undefined && (typeof q.topic !== "string" || !q.topic.trim())) return errors.push(`${name}: bad topic`);
    if (q.resolves !== undefined && !isDate(q.resolves)) return errors.push(`${name}: bad resolves ${JSON.stringify(q.resolves)}`);
    const rule = ruleOf(q.rule);
    if (typeof rule === "string") return errors.push(`${name}: ${rule}`);
    questions.push({ run, id, topic: (q.topic as string | undefined)?.trim() ?? "other", ...(q.resolves ? { resolves: q.resolves } : {}), rule });
  });
  return { questions, errors };
}

export function parseMarks(run: string, text: string): { marks: Record<string, Mark>; warnings: string[] } {
  let v: unknown;
  try { v = JSON.parse(text); } catch { return { marks: {}, warnings: [`${run}: marks.json is not valid JSON`] }; }
  if (!v || typeof v !== "object" || Array.isArray(v)) return { marks: {}, warnings: [`${run}: marks.json is not an object`] };
  const marks: Record<string, Mark> = {}, warnings: string[] = [];
  for (const [id, m] of Object.entries(v as Record<string, unknown>)) {
    const raw = typeof m === "string" ? m : (m as any)?.outcome;
    const outcome = typeof raw === "string" ? raw.trim().toLowerCase() : undefined;
    const on = typeof m === "object" && m ? (m as any).on : undefined;
    if (outcome !== "yes" && outcome !== "no" && outcome !== "void") { warnings.push(`${run} ${id}: mark ${JSON.stringify(m)} skipped (outcome is yes, no or void)`); continue; }
    if (on !== undefined && !isDate(on)) { warnings.push(`${run} ${id}: mark date ${JSON.stringify(on)} skipped (YYYY-MM-DD)`); continue; }
    marks[id] = on ? { outcome, on } : { outcome };
  }
  return { marks, warnings };
}

// ---------- the ledger ----------

const cells = (line: string) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map(c => c.trim());

/** Rows of the lead's predictions table. Pointer rows (Odds not a number) are skipped silently. */
export function parseLedger(text: string): { rows: LedgerRow[]; warnings: string[] } {
  const lines = text.split(/\r?\n/), warnings: string[] = [], rows: LedgerRow[] = [];
  const want = ["written", "prediction", "odds", "resolves", "outcome"];
  const start = lines.findIndex(l => l.trim().startsWith("|") && want.every(w => cells(l).map(c => c.toLowerCase()).includes(w)));
  if (start < 0) return { rows, warnings: text.trim() ? ["predictions.md: no table with Written, Prediction, Odds, Resolves and Outcome columns"] : [] };
  const head = cells(lines[start]!).map(c => c.toLowerCase());
  const col = Object.fromEntries(want.map(w => [w, head.indexOf(w)])) as Record<string, number>;
  let n = 0;
  for (const line of lines.slice(start + 1)) {
    if (!line.trim().startsWith("|")) break;
    const c = cells(line);
    if (c.every(x => /^:?-+:?$/.test(x))) continue;
    n++;
    const oddsCell = c[col.odds!] ?? "", m = /^(\d+(?:\.\d+)?)\s*%?$/.exec(oddsCell);
    if (!m) continue;
    const odds = Number(m[1]);
    if (odds > 100) { warnings.push(`ledger row ${n}: odds ${oddsCell} skipped (not from 0 to 100)`); continue; }
    const rawOutcome = (c[col.outcome!] ?? "").toLowerCase();
    let outcome: LedgerRow["outcome"] = "open";
    if (rawOutcome === "yes" || rawOutcome === "no" || rawOutcome === "void" || rawOutcome === "open") outcome = rawOutcome;
    // The lead never edits odds; a changed view is a new row and the old one reads "superseded <time>".
    // Only the standing row is scored, so a superseded one is neither graded nor listed to mark.
    else if (rawOutcome.startsWith("superseded")) outcome = "superseded";
    else warnings.push(`ledger row ${n}: outcome ${JSON.stringify(c[col.outcome!] ?? "")} read as open`);
    const resolves = c[col.resolves!] ?? "";
    rows.push({ row: n, written: c[col.written!] ?? "", prediction: c[col.prediction!] ?? "", odds, ...(isDate(resolves) ? { resolves } : {}), outcome });
  }
  return { rows, warnings };
}

// ---------- resolving rules ----------

export const sourceKey = (r: Exclude<Rule, { kind: "manual" }>) =>
  r.source === "close" ? `close:${r.symbol}:${r.field}` : r.source === "fred" ? `fred:${r.series}` : `coinbase:${r.product}:${r.field}`;
/** The earliest observation date a rule needs. */
export const ruleStart = (r: Exclude<Rule, { kind: "manual" }>) =>
  r.kind === "any" ? r.from : r.kind === "on" ? r.date : r.date < r.than ? r.date : r.than;

/** Resolve one data rule from sorted or unsorted observations; observations dated after today are ignored. */
export function resolveRule(rule: Exclude<Rule, { kind: "manual" }>, read: SourceRead, today: string): DataResult {
  if ("error" in read) return { state: "open", reason: read.error };
  const obs = read.obs.filter(o => o.date <= today && Number.isFinite(o.value)).sort((a, b) => a.date.localeCompare(b.date));
  if (!obs.length) return { state: "open", reason: rule.source === "close" ? "no stored closes" : "no observations yet" };
  const settled = (d: string) => today > addDays(d, rule.settleDays);
  if (rule.kind === "any") {
    const hit = obs.find(o => o.date >= rule.from && o.date <= rule.to && meets(o.value, rule.op, rule.value));
    if (hit) return { state: "resolved", outcome: "yes", date: hit.date, early: hit.date < rule.to };
    const newest = obs.at(-1)!.date;
    if (newest >= rule.to) return { state: "resolved", outcome: "no", date: rule.to };
    if (settled(rule.to)) {
      if (newest >= addDays(rule.to, -rule.gapDays)) return { state: "resolved", outcome: "no", date: rule.to };
      return { state: "open", reason: `needs a mark: newest observation ${newest}, more than ${rule.gapDays} days before ${rule.to}`, needsMark: true };
    }
    return { state: "open", reason: today < rule.from ? `starts ${rule.from}` : `not yet met; runs to ${rule.to}` };
  }
  const at = (d: string) => obs.find(o => o.date === d);
  const dates = rule.kind === "on" ? [rule.date] : [rule.than, rule.date];
  const last = dates.reduce((a, b) => a > b ? a : b);
  for (const d of dates) {
    if (at(d)) continue;
    if (settled(d)) return { state: "open", reason: `needs a mark: no observation on ${d}`, needsMark: true };
    return { state: "open", reason: today < d ? `due ${d}` : `waiting for the ${d} observation` };
  }
  const ok = rule.kind === "on" ? meets(at(rule.date)!.value, rule.op, rule.value) : meets(at(rule.date)!.value, rule.op, at(rule.than)!.value);
  return { state: "resolved", outcome: ok ? "yes" : "no", date: last };
}

const ruleDate = (q: Question) => q.resolves ?? (q.rule.kind === "any" ? q.rule.to : q.rule.kind === "on" || q.rule.kind === "compare" ? q.rule.date : undefined);

/** A mark wins over data; a manual question without a mark waits, listed to mark once past its due date. */
export function resolveQuestion(q: Question, mark: Mark | undefined, read: SourceRead | undefined, today: string, runDate?: string): Resolution {
  // The script reads no data for a window that has not started, so say when it starts instead.
  const data: DataResult | undefined = q.rule.kind === "manual" ? undefined
    : !read && ruleStart(q.rule) > today ? { state: "open", reason: `starts ${ruleStart(q.rule)}` }
    : resolveRule(q.rule, read ?? { error: "no data read" }, today);
  if (mark) return { state: "resolved", outcome: mark.outcome, by: "mark", date: mark.on ?? ruleDate(q) ?? runDate ?? today, ...(data ? { data } : {}) };
  if (!data) {
    const due = q.resolves;
    return { state: "open", reason: due ? `manual, due ${due}` : "manual, no due date", ...(due && today > due ? { toMark: `due ${plainDate(due)}` } : {}) };
  }
  if (data.state === "resolved") return { state: "resolved", outcome: data.outcome, by: "data", date: data.date, data };
  return { state: "open", reason: data.reason, ...(data.needsMark ? { toMark: data.reason.replace(/^needs a mark: /, "") } : {}), data };
}

// ---------- grading ----------

export type Graded = { question: Question; resolution: Resolution; odds: Forecasts; scores: Record<string, number> };
export type Grade = {
  today: string;
  forecasters: string[];
  graded: Graded[];
  ledger: { rows: LedgerRow[]; scores: { row: LedgerRow; score: number }[] };
  toMark: string[];
  errors: string[];
  warnings: string[];
  firstDate?: string;
};
export type RunInput = { name: string; date?: string; questions: Question[]; marks: Record<string, Mark>; forecasters: Record<string, Forecasts> };

/** Lead first, then alphabetical: the stable order that ties keep. */
export const baseOrder = (names: Iterable<string>) => [...new Set(names)].sort((a, b) => a === "lead" ? -1 : b === "lead" ? 1 : a.localeCompare(b));

export function grade(input: { today: string; runs: RunInput[]; reads: Map<string, SourceRead>; ledger: LedgerRow[]; errors?: string[]; warnings?: string[] }): Grade {
  const { today } = input, errors = [...(input.errors ?? [])], warnings = [...(input.warnings ?? [])], graded: Graded[] = [], toMark: string[] = [];
  const names = new Set<string>();
  for (const run of input.runs) {
    const ids = new Set(run.questions.map(q => q.id));
    for (const [f, odds] of Object.entries(run.forecasters)) {
      names.add(f);
      const missing = Object.keys(odds).filter(id => !ids.has(id));
      if (missing.length) warnings.push(`${run.name} ${displayName(f)}: ${missing.join(", ")} not in questions.json, not graded`);
    }
    for (const id of Object.keys(run.marks)) if (!ids.has(id)) warnings.push(`${run.name}: mark for ${id}, which is not in questions.json`);
    for (const q of run.questions) {
      const read = q.rule.kind === "manual" ? undefined : input.reads.get(sourceKey(q.rule));
      const resolution = resolveQuestion(q, run.marks[q.id], read, today, run.date);
      const odds: Forecasts = {}, scores: Record<string, number> = {};
      for (const [f, o] of Object.entries(run.forecasters)) if (o[q.id] !== undefined) {
        odds[f] = o[q.id]!;
        if (resolution.state === "resolved" && resolution.outcome !== "void") scores[f] = brier(o[q.id]!, resolution.outcome);
      }
      if (resolution.state === "open" && resolution.toMark) toMark.push(`${q.run} ${q.id} (${resolution.toMark})`);
      graded.push({ question: q, resolution, odds, scores });
    }
  }
  const scores = input.ledger.filter(r => r.outcome === "yes" || r.outcome === "no").map(row => ({ row, score: brier(row.odds, row.outcome as "yes" | "no") }));
  for (const r of input.ledger) if (r.outcome === "open" && r.resolves && today > r.resolves) toMark.push(`ledger row ${r.row} (due ${plainDate(r.resolves)})`);
  const dates = input.runs.map(r => r.date).filter((d): d is string => !!d).sort();
  const ledgerDates = input.ledger.map(r => r.written.slice(0, 10)).filter(isDate).sort();
  return { today, forecasters: baseOrder(names), graded, ledger: { rows: input.ledger, scores }, toMark, errors, warnings,
    ...(dates[0] ?? ledgerDates[0] ? { firstDate: dates[0] ?? ledgerDates[0] } : {}) };
}

type Score = { mean: number; count: number };
function meanOf(xs: number[]): Score | undefined { return xs.length ? { mean: xs.reduce((a, b) => a + b, 0) / xs.length, count: xs.length } : undefined; }

const isResolved = (g: Graded, by?: string) => g.resolution.state === "resolved" && g.resolution.outcome !== "void" && (!by || g.resolution.date <= by);
const counted = (g: Graded) => !(g.resolution.state === "resolved" && g.resolution.outcome === "void");

/** Each forecaster's mean Brier over shadow questions resolved (by a date when given). */
export function scoresBy(g: Grade, filter: (x: Graded) => boolean = () => true, by?: string): Map<string, Score | undefined> {
  const out = new Map<string, Score | undefined>();
  for (const f of g.forecasters) out.set(f, meanOf(g.graded.filter(x => isResolved(x, by) && filter(x) && x.scores[f] !== undefined).map(x => x.scores[f]!)));
  return out;
}

/** Best first; forecasters without a scored answer go last, in base order. */
export function ranked(s: Map<string, Score | undefined>): [string, Score | undefined][] {
  const rows = [...s.entries()];
  return [...rows.filter(([, v]) => v).sort((a, b) => a[1]!.mean - b[1]!.mean), ...rows.filter(([, v]) => !v)];
}
const scoreText = ([f, v]: [string, Score | undefined], none = "none resolved yet") => v ? `${displayName(f)} ${fmt(v.mean)} (${v.count})` : `${displayName(f)} ${none}`;

export function summaryLine(g: Grade): string {
  const total = g.graded.filter(counted).length, resolved = g.graded.filter(x => isResolved(x)).length;
  const rank = ranked(scoresBy(g));
  const ledgerTotal = g.ledger.rows.filter(r => r.outcome !== "void" && r.outcome !== "superseded").length, ledgerMean = meanOf(g.ledger.scores.map(s => s.score));
  const parts = [
    `shadow questions ${resolved} of ${total} resolved; best first ${rank.length
      ? rank.map(r => scoreText(r, g.graded.some(x => x.odds[r[0]] !== undefined) ? "none resolved yet" : "no answers yet")).join(", ")
      : "no forecasters yet"}`,
    `lead's ledger ${g.ledger.scores.length} of ${ledgerTotal} resolved${ledgerMean ? `, score ${fmt(ledgerMean.mean)}` : ""}`,
    `to mark: ${g.toMark.length ? g.toMark.join(", ") : "none"}`,
  ];
  if (g.errors.length) parts.push(`${g.errors.length} input error${g.errors.length > 1 ? "s" : ""}, see --detail`);
  return `Forecasts to ${plainDate(g.today, true)}: ${parts.join("; ")}; a 50% guess scores 0.250.`;
}

function describe(g: Graded): string {
  const r = g.resolution;
  if (r.state === "open") return `open, ${r.reason}`;
  if (r.outcome === "void") return `void by mark on ${r.date}`;
  const early = r.by === "data" && r.data?.state === "resolved" && r.data.early ? " (early yes)" : "";
  let s = `${r.outcome} by ${r.by} on ${r.date}${early}`;
  if (r.by === "mark" && r.data?.state === "resolved" && r.data.outcome !== r.outcome) s += `; the data says ${r.data.outcome} on ${r.data.date}`;
  return s;
}

export function detailText(g: Grade): string {
  const out: string[] = [summaryLine(g), "", "Questions"];
  for (const x of g.graded) {
    out.push(`${x.question.run} ${x.question.id} [${x.question.topic}]: ${describe(x)}`);
    const fs = baseOrder(Object.keys(x.odds));
    out.push(fs.length ? `  ${fs.map(f => `${displayName(f)} ${x.odds[f]}%${x.scores[f] !== undefined ? ` scores ${fmt(x.scores[f]!)}` : ""}`).join(", ")}` : "  no forecasts");
  }
  const topics = [...new Set(g.graded.map(x => x.question.topic))].sort();
  out.push("", "By topic");
  for (const t of topics) out.push(`${t}: ${ranked(scoresBy(g, x => x.question.topic === t)).map(r => scoreText(r, "none")).join(", ")}`);
  out.push("", "Pairs, on resolved questions both answered");
  for (let i = 0; i < g.forecasters.length; i++) for (let j = i + 1; j < g.forecasters.length; j++) {
    const a = g.forecasters[i]!, b = g.forecasters[j]!;
    const both = g.graded.filter(x => isResolved(x) && x.scores[a] !== undefined && x.scores[b] !== undefined);
    if (!both.length) { out.push(`${displayName(a)} and ${displayName(b)}: none in common yet`); continue; }
    const sa = meanOf(both.map(x => x.scores[a]!))!.mean, sb = meanOf(both.map(x => x.scores[b]!))!.mean;
    const wins = both.filter(x => x.scores[a]! < x.scores[b]!).length, losses = both.filter(x => x.scores[a]! > x.scores[b]!).length;
    out.push(`${displayName(a)} ${fmt(sa)} against ${displayName(b)} ${fmt(sb)} on ${both.length}; ${displayName(a)} closer on ${wins}, ${displayName(b)} closer on ${losses}, level on ${both.length - wins - losses}`);
  }
  out.push("", "Lead's ledger");
  if (!g.ledger.rows.length) out.push("no rows with odds");
  for (const r of g.ledger.rows) {
    const s = g.ledger.scores.find(x => x.row === r);
    out.push(`row ${r.row}: ${r.prediction} at ${r.odds}%, resolves ${r.resolves ?? "no date"}, ${r.outcome}${s ? ` scores ${fmt(s.score)}` : ""}`);
  }
  if (g.errors.length) out.push("", "Errors", ...g.errors);
  if (g.warnings.length) out.push("", "Warnings", ...g.warnings);
  return out.join("\n");
}

/** Fridays on or after the first date through today. */
export function fridays(first: string, today: string): string[] {
  const out: string[] = [];
  let d = first;
  while (new Date(`${d}T00:00:00Z`).getUTCDay() !== 5) d = addDays(d, 1);
  for (; d <= today; d = addDays(d, 7)) out.push(d);
  return out;
}

/** One row per Friday, rebuilt from resolution dates: shadow scores, then the lead's ledger. */
export function weeksText(g: Grade): string {
  if (!g.firstDate) return "No forecasts yet.";
  const days = fridays(g.firstDate, g.today);
  if (!days.length) return `No Friday yet since ${plainDate(g.firstDate)}.`;
  return days.map(d => {
    const shadow = ranked(scoresBy(g, () => true, d)).map(r => scoreText(r, "none")).join(", ");
    const led = meanOf(g.ledger.scores.filter(s => s.row.resolves ? s.row.resolves <= d : true).map(s => s.score));
    return `${plainDate(d, true)}: ${shadow || "no forecasters"}; ledger ${led ? `${fmt(led.mean)} (${led.count})` : "none"}`;
  }).join("\n");
}

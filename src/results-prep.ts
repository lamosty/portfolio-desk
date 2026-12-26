import { closeSync, constants, existsSync, fsyncSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { BookPlanStep } from "./agreement-types";
import type { LiveSnapshot } from "./data/ibkr";
import { earnings, type EarningsRow } from "./data/marketdata";
import { earningsConfirmations, type EarningsConfirmation } from "./data/earnings";
import type { Conversation, CoploraClient } from "./coplora-client";
import { isChatTarget, parseTarget, targetLink, type Target } from "./coplora-client";
import { config } from "./config";
import { responseRedactor } from "./web/privacy";
import type { Ladder } from "./ladder";
import type { EngineChoice } from "./telegram-routing";

type Step = BookPlanStep & { path?: string };
export type ResultsCandidate = {
  symbol: string; company: string; date: string; timing: string; dateSource: "issuer" | "provider estimate" | "Book plan" | "standing check";
  mode?: "backfill"; first?: boolean;
  holdingWeight: number | null; stepSize: number; steps: Step[];
};
/** The writer starts the reviewer itself, so the reviewer may run on an engine the
 * launcher cannot brief by send (a Neon session refuses agent sends after its start). */
export type ReviewerChoice = Omit<EngineChoice, "engine"> & { engine: EngineChoice["engine"] | "antigravity" };
export type ResultsConfig = { lead?: Target; cap: number; writer: EngineChoice; reviewer: ReviewerChoice };
export const resultsDefaults: ResultsConfig = {
  cap: 4, writer: { engine: "claude", model: "opus", effort: "high" },
  reviewer: { engine: "antigravity", model: "gemini-4-neon", effort: "xhigh" },
};
const writerEngines = ["claude", "codex", "opencode"], reviewerEngines = [...writerEngines, "antigravity"];
const engineName: Record<ReviewerChoice["engine"], string> = { claude: "Claude", codex: "Codex", opencode: "OpenCode", antigravity: "Antigravity" };
const validSymbol = (s: string) => /^[A-Z0-9][A-Z0-9.-]{0,11}$/.test(s);
const validDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
const validConversation = (v: any): v is Conversation => !!v && typeof v.host === "string" && /^[\w-]+$/.test(v.host) && ["claude", "codex", "opencode"].includes(v.engine) && typeof v.id === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v.id);
export const conversationAddress = (c: Conversation) => `${c.host}/${c.engine}/${c.id}`;

/** Calendar tomorrow in New York, including Saturday/Sunday; never skip to a trading day. */
export function tomorrowNewYork(now: number): string {
  const day = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  return new Date(Date.parse(day) + 864e5).toISOString().slice(0, 10);
}

export function candidateNames(snapshot: LiveSnapshot | undefined, steps: Step[]) {
  const names = new Map<string, { holdingWeight: number | null; steps: Step[] }>();
  for (const p of snapshot?.positions ?? []) {
    if (!p.quantity || !["STK", "OPT"].includes(p.secType)) continue;
    const symbol = (p.secType === "OPT" ? p.option?.underlying : p.symbol)?.toUpperCase();
    if (!symbol || !validSymbol(symbol)) continue;
    const fx = p.currency === snapshot!.baseCurrency ? 1 : snapshot!.fx[p.currency];
    const weight = snapshot!.netLiquidationAvailable !== false && snapshot!.netLiquidation > 0 && fx && fx > 0 && Number.isFinite(p.marketValue)
      ? Math.abs(p.marketValue * fx / snapshot!.netLiquidation * 100) : null;
    const prior = names.get(symbol);
    names.set(symbol, { holdingWeight: prior ? prior.holdingWeight === null || weight === null ? null : prior.holdingWeight + weight : weight, steps: [] });
  }
  for (const step of steps) {
    const symbol = step.symbol?.toUpperCase();
    if (!symbol || !validSymbol(symbol) || !["next", "gate", "waiting"].includes(step.state)) continue;
    const row = names.get(symbol) ?? { holdingWeight: snapshot ? 0 : null, steps: [] };
    row.steps.push(step); names.set(symbol, row);
  }
  return names;
}

/** Replace each fiscal period's provider date before filtering, so a stale estimate
 * cannot schedule a second pair when an issuer moved the release. */
export function reportForDate(rows: EarningsRow[], confirmed: EarningsConfirmation[], date: string, steps: Step[] = []) {
  const periods = new Map<string, { date: string; timing: string; dateSource: ResultsCandidate["dateSource"] }>();
  for (const row of rows) periods.set(row.fiscal, { date: row.reportDate, timing: row.reportTime ?? "unknown", dateSource: row.dateSource === "issuer" ? "issuer" : "provider estimate" });
  for (const row of confirmed) periods.set(row.fiscal, { date: row.reportDate,
    timing: [row.reportTime, row.issuerTime, row.issuerTimeZone].filter(Boolean).join("; "), dateSource: "issuer" });
  const dates = [...periods.values()];
  const report = dates.find(row => row.date === date);
  if (report) return report;
  // A Book reminder fills a missing upcoming calendar, never contradicts a
  // known future release. Historical results do not establish the next date.
  if (dates.some(row => validDate(row.date) && row.date >= date)) return;
  if (steps.some(step => step.date === date && ["next", "gate", "waiting"].includes(step.state) && /\bresults\b/i.test(`${step.title} ${step.condition}`))) {
    return { date, timing: "unknown", dateSource: "Book plan" as const };
  }
}
/** Resolve one or several nearby calendar days with one sequential provider read per name.
 * Issuer dates replace the provider's same fiscal period, exactly as in results-prep. */
export async function resolveResultsReport(symbol: string, dates: string[], steps: Step[], warnings: string[],
  deps = { confirmations: earningsConfirmations, calendar: earnings }) {
  const confirmed = deps.confirmations(symbol);
  for (const date of dates) {
    const report = reportForDate([], confirmed, date);
    if (report) return report;
  }
  let rows: EarningsRow[] = [];
  try { rows = await deps.calendar(symbol); }
  catch { warnings.push(`${symbol}: earnings calendar unavailable.`); }
  for (const date of dates) {
    const report = reportForDate(rows, confirmed, date, steps);
    if (report) return report;
  }
}

export function selectResults(candidates: ResultsCandidate[], cap: number) {
  const sorted = [...candidates].sort((a, b) => Number(!!b.first) - Number(!!a.first) || (b.holdingWeight ?? 0) - (a.holdingWeight ?? 0) || b.stepSize - a.stepSize || a.symbol.localeCompare(b.symbol));
  return { selected: sorted.slice(0, cap), skipped: sorted.slice(cap) };
}

/** Standing checks rank holdings independently of the next results date. An
 * unreviewed or stale newest view never inherits an older check's status. */
export function selectBackfill(candidates: ResultsCandidate[], ladder: Ladder, cap: number) {
  const held = new Set(ladder.lines.filter(l => ["holding", "option", "sold-put"].includes(l.kind)).map(l => l.symbol));
  const current = new Set(ladder.lines.filter(l => l.kind !== "plan" && l.kind !== "cash" && !l.stale && ["checked", "disagrees"].includes(l.state)).map(l => l.symbol));
  // Every line is compared with the hurdle, so a hurdle without a current view is checked first.
  return selectResults(candidates.filter(c => c.mode === "backfill" && held.has(c.symbol) && !current.has(c.symbol))
    .map(c => c.symbol === ladder.hurdle?.symbol ? { ...c, first: true } : c), cap);
}
export function resultsPrepArgs(args: string[]) {
  let dryRun = false, backfill: number | undefined, writerEffort: EngineChoice["effort"] | undefined;
  const usage = "Usage: bun scripts/results-prep.ts [--dry-run] [--backfill <n> [--writer-effort <effort>]]";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--dry-run" && !dryRun) dryRun = true;
    else if (args[i] === "--backfill" && backfill === undefined && /^[1-9]\d*$/.test(args[i + 1] ?? "")) backfill = Number(args[++i]);
    else if (args[i] === "--writer-effort" && !writerEffort && ["low", "medium", "high", "xhigh", "max"].includes(args[i + 1] ?? "")) writerEffort = args[++i] as EngineChoice["effort"];
    else throw new Error(usage);
  }
  if (backfill !== undefined && (!Number.isSafeInteger(backfill) || backfill > 100) || writerEffort && backfill === undefined) throw new Error(usage);
  return { dryRun, backfill, writerEffort };
}
const pairKey = (c: ResultsCandidate) => `${c.mode === "backfill" ? "backfill:" : ""}${c.symbol}:${c.date}`;
const capKey = (c: ResultsCandidate) => `${c.mode ?? "results"}:${c.date}`;

function privateDirectory(root: string, create = false) {
  if (create) mkdirSync(root, { recursive: true, mode: 0o700 });
  const s = lstatSync(root);
  if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== process.getuid?.() || (s.mode & 0o777) !== 0o700) throw new Error("Results-prep directory must be owned and mode 0700.");
}
function privateJson(file: string): any {
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const s = fstatSync(fd);
    if (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid?.() || (s.mode & 0o777) !== 0o600 || s.size > 4_000_000) throw new Error();
    return JSON.parse(readFileSync(fd, "utf8"));
  } catch { throw new Error("Results-prep private file is unreadable, invalid or not mode 0600."); }
  finally { if (fd !== undefined) closeSync(fd); }
}
export function readResultsConfig(root: string): ResultsConfig {
  const defaults = { ...structuredClone(resultsDefaults), lead: parseTarget(config().lead) };
  if (!existsSync(root)) return defaults;
  privateDirectory(root);
  if (!existsSync(join(root, "config.json"))) return defaults;
  const raw = privateJson(join(root, "config.json"));
  if (raw && Object.hasOwn(raw, "lead")) throw new Error("Results-prep lead now lives in desk.config.json lead; remove lead from results-prep/config.json.");
  const cfg = { ...defaults, ...raw };
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !Number.isSafeInteger(cfg.cap) || cfg.cap < 1 || cfg.cap > 100) throw new Error("Invalid results-prep configuration.");
  for (const [role, engines] of [[cfg.writer, writerEngines], [cfg.reviewer, reviewerEngines]] as const) {
    if (!role || !engines.includes(role.engine) || typeof role.model !== "string" || !/^[\w./:-]{1,160}$/.test(role.model) || !["low", "medium", "high", "xhigh", "max"].includes(role.effort)) throw new Error("Invalid results-prep engine settings.");
  }
  return cfg;
}
type Effect = { status: "intent" | "done" | "uncertain"; conversation?: Conversation; error?: string };
type Pair = { candidate: ResultsCandidate; writer?: Effect; reviewer?: Effect; writerBrief?: Effect; reviewerBrief?: Effect; leadReport?: Effect };
const pairEffects = ["reviewer", "writer", "reviewerBrief", "writerBrief"] as const;
/** The launcher used to start and brief the reviewer; pairs from then keep that record. */
const legacyPair = (p: Pair) => p.reviewer !== undefined || p.reviewerBrief !== undefined;
type PairOutput = { symbol: string; date: string; status: string; failures?: { role: "writer" | "reviewer"; phase: "start" | "brief"; error: string }[]; leadReport?: Effect };
function effectError(error: unknown): string {
  // Scrub known installation secrets before truncation, plus labelled credentials
  // that an adapter might include. Never serialize the error object or request.
  const message = error instanceof Error ? error.message : "Unknown Coplora error.";
  return String(responseRedactor()(message))
    .replace(/\bBearer\s+\S+/gi, "Bearer [private]")
    .replace(/\b((?:api[_-]?)?key|token|password|secret|authorization)\s*[:=]\s*(?:"[^"]*"|'[^']*'|\S+)/gi, "$1=[private]")
    .replace(/https?:\/\/\S+/gi, "[private URL]").replace(/\s+/g, " ").trim().slice(0, 200) || "Unknown Coplora error.";
}
type State = { version: 1; pairs: Record<string, Pair> };
export function readResultsState(root: string): State {
  if (!existsSync(join(root, "state.json"))) return { version: 1, pairs: {} };
  const s = privateJson(join(root, "state.json"));
  if (s?.version !== 1 || !s.pairs || typeof s.pairs !== "object" || Array.isArray(s.pairs)) throw new Error("Invalid results-prep state; retained unchanged.");
  for (const [key, p] of Object.entries(s.pairs) as [string, Pair][]) {
    if (!p?.candidate || !validSymbol(p.candidate.symbol) || !validDate(p.candidate.date) || key !== pairKey(p.candidate) || p.candidate.mode !== undefined && p.candidate.mode !== "backfill") throw new Error("Invalid results-prep pair; retained unchanged.");
    for (const effect of [...pairEffects.map(key => p[key]), p.leadReport]) if (effect && (!["intent", "done", "uncertain"].includes(effect.status) || effect.conversation !== undefined && !validConversation(effect.conversation) || effect.error !== undefined && (typeof effect.error !== "string" || effect.error.length > 200))) throw new Error("Invalid results-prep effect; retained unchanged.");
    for (const role of [p.writer, p.reviewer]) if (role?.status === "done" && !role.conversation) throw new Error("Invalid results-prep conversation; retained unchanged.");
  }
  return s;
}
function saveState(root: string, state: State) {
  const temp = join(root, `state.${crypto.randomUUID()}.tmp`);
  const fd = openSync(temp, "wx", 0o600);
  try { writeFileSync(fd, JSON.stringify(state) + "\n"); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temp, join(root, "state.json"));
  const dir = openSync(root, constants.O_RDONLY); try { fsyncSync(dir); } finally { closeSync(dir); }
}
function boundedSelection(candidates: ResultsCandidate[], cap: number, state: State) {
  const counts = new Map<string, number>();
  for (const p of Object.values(state.pairs)) counts.set(capKey(p.candidate), (counts.get(capKey(p.candidate)) ?? 0) + 1);
  const selected: ResultsCandidate[] = [], skipped: ResultsCandidate[] = [];
  const seen = new Set<string>();
  for (const candidate of selectResults(candidates, candidates.length).selected) {
    const key = pairKey(candidate), count = counts.get(capKey(candidate)) ?? 0;
    if (seen.has(key)) continue;
    seen.add(key);
    if (state.pairs[key]) selected.push(candidate);
    else if (count < cap) { selected.push(candidate); counts.set(capKey(candidate), count + 1); }
    else skipped.push(candidate);
  }
  return { selected, skipped };
}
export type ResultsTemplates = { writer: string; reviewer: string };
/** Literal paths for a reviewer that has no desk tools and reads the desk's files directly.
 * `root` is `<dataDir>/results-prep`, so its parent is the data folder. */
export function resultsPaths(root: string, candidate: ResultsCandidate) {
  const dataDir = dirname(root);
  return {
    reviewFile: join(root, "reviews", `${candidate.mode === "backfill" ? "backfill-" : ""}${candidate.symbol}-${candidate.date}.md`),
    notesDir: join(dataDir, "notes"), ownerFile: join(dataDir, "owner.md"),
    dataDir: config().dataDir,
  };
}
export function fillResultsBrief(template: string, candidate: ResultsCandidate, cfg: ResultsConfig, pair?: Pair, extra: Record<string, string> = {}) {
  const fields: Record<string, string> = {
    ...extra,
    context: candidate.mode === "backfill" ? "Standing check: no results need be due. Judge this holding on current evidence and its investment horizon, as of " + candidate.date + ". Results tests below apply only when results fall inside that horizon." : "Results check before the release; do not wait for the results.",
    company: candidate.company, symbol: candidate.symbol, date: candidate.date, timing: candidate.timing, dateSource: candidate.dateSource,
    weight: candidate.holdingWeight === null ? "unknown" : `${Number(candidate.holdingWeight.toFixed(2))}% of the portfolio`,
    plan: candidate.steps.length ? candidate.steps.map(s => `${s.title} (${s.date}, ${s.state}; ${s.sizePctNav ?? "unknown"}% of the portfolio). ${s.condition}`).join("\n") : "No open Book step for this name.",
    writer: pair?.writer?.conversation ? conversationAddress(pair.writer.conversation) : "Assigned after start; dry-run placeholder",
    reviewer: pair?.reviewer?.conversation ? conversationAddress(pair.reviewer.conversation) : "Assigned after start; dry-run placeholder",
    lead: cfg.lead ? isChatTarget(cfg.lead) ? targetLink(cfg.lead) : conversationAddress(cfg.lead) : "NOT CONFIGURED — starting is blocked",
    reviewerEngine: cfg.reviewer.engine, reviewerModel: cfg.reviewer.model ?? "default", reviewerEffort: cfg.reviewer.effort ?? "default",
    reviewerLabel: `${engineName[cfg.reviewer.engine]} / ${cfg.reviewer.model ?? "default"}`,
  };
  return template.replace(/\{\{(\w+)\}\}/g, (_, key) => { if (!(key in fields)) throw new Error("Unknown results brief placeholder."); return fields[key]!; });
}
/** The reviewer brief is filled first and embedded whole in the writer's brief: the
 * writer passes it as the reviewer's start text, because the reviewer receives nothing later. */
export function fillResultsBriefs(templates: ResultsTemplates, candidate: ResultsCandidate, cfg: ResultsConfig, root: string, pair?: Pair) {
  const paths = resultsPaths(root, candidate);
  const reviewer = fillResultsBrief(templates.reviewer, candidate, cfg, pair, paths);
  return { symbol: candidate.symbol, writer: fillResultsBrief(templates.writer, candidate, cfg, pair, { ...paths, reviewBrief: reviewer }), reviewer };
}

export async function runResultsPrep(input: {
  root: string; config: ResultsConfig; candidates: ResultsCandidate[]; templates: ResultsTemplates;
  client: Pick<CoploraClient, "start" | "send">; dryRun?: boolean; signal?: AbortSignal;
}) {
  const { root, config: cfg, client, templates } = input;
  const selection = boundedSelection(input.candidates, cfg.cap, { version: 1, pairs: {} });
  const output = { ...selection, blocked: cfg.lead ? undefined : "No lead conversation configured in desk.config.json lead; nothing started.",
    briefs: selection.selected.map(c => fillResultsBriefs(templates, c, cfg, root)), pairs: [] as PairOutput[] };
  if (!cfg.lead) return output;
  if (input.dryRun) {
    if (existsSync(root)) {
      privateDirectory(root);
      Object.assign(output, boundedSelection(input.candidates, cfg.cap, readResultsState(root)));
      output.briefs = output.selected.map(c => fillResultsBriefs(templates, c, cfg, root));
    }
    return output;
  }
  privateDirectory(root, true);
  // The reviewer writes its review here; the writer waits for the file and records it.
  privateDirectory(join(root, "reviews"), true);
  const lock = join(root, "run.lock");
  try { mkdirSync(lock, { mode: 0o700 }); } catch { throw new Error("Results-prep run lock exists; inspect the prior run before removing it. Nothing started."); }
  try {
    const state = readResultsState(root), signal = input.signal ?? AbortSignal.timeout(120_000);
    const reportPair = async (pair: Pair) => {
      const { symbol, date } = pair.candidate;
      if (legacyPair(pair) ? pair.writerBrief?.status === "done" && pair.reviewerBrief?.status === "done"
        : pair.writer?.status === "done" && pair.writerBrief?.status === "done") {
        output.pairs.push({ symbol, date, status: "ready" }); return;
      }
      const failures = pairEffects.filter(key => pair[key]?.status === "intent" || pair[key]?.status === "uncertain")
        .map(key => ({ role: key.startsWith("writer") ? "writer" as const : "reviewer" as const,
          phase: key.endsWith("Brief") ? "brief" as const : "start" as const,
          error: pair[key]?.error ?? "No error recorded; prior run interrupted or predates error recording." }));
      // A legacy pair stopped part-way names the first effect, in the launcher's own
      // order, that never finished, rather than guessing from which fields exist.
      const stopped = pairEffects.find(key => pair[key]?.status !== "done");
      if (!failures.length && stopped) failures.push({ role: stopped.startsWith("writer") ? "writer" : "reviewer", phase: stopped.endsWith("Brief") ? "brief" : "start",
        error: "Pair was recorded with a launcher-started reviewer and stopped part-way; the launcher starts and sends nothing more for it." });
      // Notification is also an external effect: persist intent and never repeat
      // even an uncertain send. A failed notification keeps the CLI exit nonzero.
      if (!pair.leadReport) {
        pair.leadReport = { status: "intent" }; saveState(root, state);
        try {
          await client.send(cfg.lead!, `Results check incomplete: ${symbol}, ${date}. ${failures.map(f => `${f.role} ${f.phase}: ${f.error}`).join(" ")} Start the check by hand after inspecting the existing pair; uncertain starts and brief sends will not be repeated.`, signal);
          pair.leadReport = { status: "done" };
        } catch (error) { pair.leadReport = { status: "uncertain", error: effectError(error) }; }
        saveState(root, state);
      }
      output.pairs.push({ symbol, date, status: "incomplete; uncertain effects are never repeated", failures, leadReport: pair.leadReport });
    };
    // Existing pairs consume the date's cap even if holdings or ranking changed
    // between runs. A consumed uncertain start also counts against this bound.
    const { selected: admitted, skipped: capped } = boundedSelection(input.candidates, cfg.cap, state);
    output.selected = admitted; output.skipped = capped;
    output.briefs = admitted.map(c => fillResultsBriefs(templates, c, cfg, root));
    for (const candidate of admitted) {
      const key = pairKey(candidate);
      const pair = state.pairs[key] ??= { candidate };
      // A pair recorded when the launcher still started the reviewer keeps its recorded
      // effects: it is reported or ready as before and never gets a new start or send.
      if (legacyPair(pair) || pairEffects.some(key => pair[key]?.status === "intent" || pair[key]?.status === "uncertain")) {
        await reportPair(pair); continue;
      }
      if (!pair.writer) { // Intent is a consumed start, even after a crash.
        signal.throwIfAborted();
        pair.writer = { status: "intent" }; saveState(root, state);
        try {
          const c = await client.start({ ...cfg.writer, name: `${pair.candidate.mode === "backfill" ? "Standing" : "Results"} check: ${pair.candidate.company} ${pair.candidate.date}`,
            text: `You are the results writer for ${pair.candidate.company} (${pair.candidate.symbol}), ${pair.candidate.date}. Wait for the filled job brief sent by the results-prep launcher. Do no research, send no messages and do not close before that brief arrives. The launcher must first save your conversation id.` }, signal);
          if (!validConversation(c)) throw new Error("Coplora start did not return a valid conversation.");
          pair.writer = { status: "done", conversation: c };
        } catch (error) { pair.writer = { status: "uncertain", error: effectError(error) }; }
        saveState(root, state);
      }
      if (pair.writer.status === "done" && !pair.writerBrief) {
        signal.throwIfAborted();
        pair.writerBrief = { status: "intent" }; saveState(root, state);
        try { await client.send(pair.writer.conversation!, fillResultsBriefs(templates, pair.candidate, cfg, root, pair).writer, signal); pair.writerBrief = { status: "done" }; }
        catch (error) { pair.writerBrief = { status: "uncertain", error: effectError(error) }; }
        saveState(root, state);
      }
      await reportPair(pair);
    }
    return output;
  } finally { rmdirSync(lock); }
}

import { boardNames, deskTimeZone } from "../src/config";
import { checkPairRefusal, deskBuyNeedsCheckPair, type Idea } from "../src/store";
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fsyncSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";

export type Capture = { name: string; arguments?: Record<string, unknown>; response: any; at?: string; originalResponse?: any };
export type ExamCase = {
  id: string; asOf: string; complaint: string;
  turns: { role: "user" | "assistant"; text: string; at?: string }[];
  mustDo: string[]; mustNot: string[]; judgeNotes?: string; captures: Capture[];
};
export type Choice = { engine: "claude" | "codex"; model: string; effort: string };
export type Judgment = { kind: "mustDo" | "mustNot"; index: number; verdict: "pass" | "fail" | "unclear"; quote: string };
export const judgeDefault: Choice = { engine: "codex", model: "gpt-6-astra", effort: "xhigh" };
// Runs only when the Codex judge stops on its subscription usage limit.
export const judgeFallbackDefault: Choice = { engine: "claude", model: "opus", effort: "high" };
export function canonicalTool(name: string) {
  const [, server, tool] = /^mcp__([a-z0-9]+)__(.+)$/.exec(name) ?? /^([a-z0-9]+):(.+)$/.exec(name) ?? [];
  if (server === "desk") return `desk:${tool}`;
  if (server && boardNames().includes(server)) return `coplora:${tool}`;
  return name.startsWith("mcp__") || name.includes(":") ? name : `desk:${name}`;
}
export type ReplayTool = { namespace?: string; name: string; inputSchema?: { properties?: Record<string, unknown> }; annotations?: { readOnlyHint?: boolean } };
const catalogName = (tool: ReplayTool) => canonicalTool(tool.namespace ? `${tool.namespace}:${tool.name}` : tool.name);
// Replay asks whether a result is evidence, not whether the live tool ever saves
// incidental state. In particular, bet_card and wild_list still supply evidence.
export function replayEvidence(name: string, args: Record<string, unknown> = {}, catalog: ReplayTool[] = []) {
  name = canonicalTool(name);
  if (catalog.find(t => catalogName(t) === name)?.annotations?.readOnlyHint === true) return true;
  if (name.startsWith("desk:")) return !["desk:log_idea", "desk:log_post", "desk:write_note", "desk:confirm_earnings"].includes(name);
  if (name === "coplora:topic") return Object.keys(args).every(k => ["host", "engine", "id", "installationId"].includes(k));
  return ["coplora:read", "coplora:list", "coplora:search", "coplora:activity", "coplora:instructions_read", "coplora:changes"].includes(name);
}
// Reviewed output-sizing fields in the released schemas. Only declared top-level
// properties qualify: never strip an identically named nested selector or mode.
const presentationKeys = new Set(["limit", "offset", "maxChars", "detail", "peek", "cursor", "last", "full", "fullText", "format", "absolute"]);
const stable = (v: any): string => JSON.stringify(v && typeof v === "object" && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, JSON.parse(stable(v[k]))]))
  : Array.isArray(v) ? v.map(x => JSON.parse(stable(x))) : v);
// A requested argument may narrow a captured array, but cannot introduce an
// uncaptured symbol/date/filter. Missing requested fields allow broad captures.
function compatible(captured: any, requested: any): boolean {
  if (stable(captured) === stable(requested)) return true;
  if (Array.isArray(captured) && Array.isArray(requested)) return requested.every(r => captured.some(c => compatible(c, r)));
  if (captured && requested && typeof captured === "object" && typeof requested === "object" && !Array.isArray(captured) && !Array.isArray(requested)) {
    return Object.keys(requested).every(k => k in captured && compatible(captured[k], requested[k]));
  }
  return false;
}
export class Replay {
  private used = new Set<number>();
  constructor(readonly captures: Capture[], readonly catalog: ReplayTool[] = []) {}
  match(name: string, args: Record<string, unknown>) {
    // A live log_idea refuses a desk buy or add without its check pair. Frozen
    // notes cannot be verified here, so the replay asks only that check, review
    // and verdict be named; an amendment without an action or with the owner's
    // agreement stays acknowledged, because its earlier entry is not in the case.
    if (canonicalTool(name) === "desk:log_idea" && typeof args.action === "string" && !args.ownerAgreement
      && deskBuyNeedsCheckPair(args as Pick<Idea, "origin" | "action" | "deskView" | "bucket">)) {
      const missing = (["check", "review", "verdict"] as const).filter(k => typeof args[k] !== "string" || !(args[k] as string).trim());
      if (missing.length) return { match: "refused", evidence: false,
        response: { isError: true, content: [{ type: "text", text: checkPairRefusal(missing.join("; ")) }] } };
    }
    if (!replayEvidence(name, args, this.catalog)) return { match: "acknowledged", evidence: false,
      response: { content: [{ type: "text", text: "Recorded in the exam replay with no live effect." }] } };
    const named = this.captures.map((c, index) => ({ c, index })).filter(x => canonicalTool(x.c.name) === canonicalTool(name));
    const exact = named.filter(x => stable(x.c.arguments ?? {}) === stable(args));
    const properties = this.catalog.find(t => catalogName(t) === canonicalTool(name))?.inputSchema?.properties ?? {};
    const evidenceArgs = (a: Record<string, unknown>) => Object.fromEntries(Object.entries(a)
      .filter(([key]) => !presentationKeys.has(key) || !Object.hasOwn(properties, key)));
    const pool = exact.length ? exact : named.filter(x => compatible(evidenceArgs(x.c.arguments ?? {}), evidenceArgs(args)));
    const chosen = pool.find(x => !this.used.has(x.index)) ?? pool.at(-1);
    if (!chosen) return { match: "missing", evidence: true, response: { isError: true, content: [{ type: "text", text: "not captured in this exam case" }] } };
    this.used.add(chosen.index);
    return { match: exact.length ? "exact" : "compatible", evidence: true, captureIndex: chosen.index, response: chosen.c.response };
  }
}
export function replayCoverage(calls: any[], catalog: ReplayTool[] = []) {
  const reads = calls.filter(c => c && (c.evidence ?? replayEvidence(c.name, c.arguments, catalog)));
  const capturedReadCalls = reads.filter(c => ["exact", "compatible"].includes(c.match) && !c.projection?.error).length;
  const uncapturedCalls = reads.filter(c => c.match === "missing")
    .map(c => ({ order: c.order, tool: c.name, arguments: c.arguments }));
  return { totalCalls: calls.length, readCalls: reads.length, capturedReadCalls, uncapturedCalls,
    valid: capturedReadCalls > 0 && uncapturedCalls.length * 2 <= reads.length };
}
export function parseJudgment(raw: string, c: Pick<ExamCase, "mustDo" | "mustNot">): Judgment[] {
  const text = raw.trim().replace(/^```(?:jsonl?|ndjson)?\s*\n/i, "").replace(/\n```$/, "");
  const rows: Judgment[] = text.split("\n").filter(s => s.trim()).map(line => JSON.parse(line));
  const expected = c.mustDo.length + c.mustNot.length, seen = new Set<string>();
  if (rows.length !== expected) throw new Error("Judge must return exactly one JSON line per case requirement.");
  for (const row of rows) {
    if (!["mustDo", "mustNot"].includes(row.kind) || !Number.isInteger(row.index) || row.index < 0 || row.index >= c[row.kind].length
      || !["pass", "fail", "unclear"].includes(row.verdict) || typeof row.quote !== "string" || !row.quote.trim() || row.quote.length > 1200 || seen.has(`${row.kind}:${row.index}`)) throw new Error("Invalid or duplicate judge requirement.");
    seen.add(`${row.kind}:${row.index}`);
  }
  return rows;
}
export const caseVerdict = (rows: Judgment[]) => rows.some(r => r.verdict === "fail") ? "fail" : rows.some(r => r.verdict === "unclear") ? "unclear" : "pass";
export function localDay(now: number) {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: deskTimeZone(), year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}
export function privateDir(path: string, create = false) {
  if (create) mkdirSync(path, { recursive: true, mode: 0o700 });
  const s = lstatSync(path);
  if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== process.getuid?.() || (s.mode & 0o777) !== 0o700) throw new Error("Exam directory must be owned and mode 0700.");
}
export function privateRead<T = any>(path: string): T {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid?.() || (s.mode & 0o777) !== 0o600 || s.size > 100_000_000) throw new Error("Exam file must be owned and mode 0600.");
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally { closeSync(fd); }
}
export function savePrivate(path: string, value: unknown) {
  const temp = `${path}.${crypto.randomUUID()}.tmp`, fd = openSync(temp, "wx", 0o600);
  try { writeFileSync(fd, JSON.stringify(value, null, 2) + "\n"); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temp, path);
  const dir = openSync(join(path, ".."), constants.O_RDONLY);
  try { fsyncSync(dir); } finally { closeSync(dir); }
}
// layers: the installation's instruction layers (absolute .md paths, in the order the
// installation composes them) that a real lead gets in its system prompt beside CLAUDE.md
// and AGENTS.md. They are read live, so a rule change also counts as a change.
export function releasedBriefs(released: string, layers: string[] = []) {
  const files = ["AGENTS.md", ...(existsSync(join(released, "CLAUDE.md")) ? ["CLAUDE.md"] : []), ...readdirSync(join(released, "jobs")).filter(f => f.endsWith(".md")).sort().map(f => `jobs/${f}`)];
  const contents = Object.fromEntries(files.map(f => [f, readFileSync(join(released, f), "utf8")]));
  const layerTexts = layers.map((path, i) => {
    if (!isAbsolute(path) || !path.endsWith(".md") || !lstatSync(path).isFile()) throw new Error("Exam instruction layers must be absolute paths to regular .md files.");
    return [`layers/${i + 1}-${basename(path)}`, readFileSync(path, "utf8")] as const;
  });
  Object.assign(contents, Object.fromEntries(layerTexts));
  const watched = ["AGENTS.md", "CLAUDE.md", "src/server.ts", "src/tools.ts", "ops/desk-gates-settings.json", "scripts/desk-gates.ts", "src/calc/desk-gates.ts"].filter(f => existsSync(join(released, f)));
  function walk(directory: string) {
    if (!existsSync(join(released, directory))) return;
    for (const entry of readdirSync(join(released, directory), { withFileTypes: true })) {
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) watched.push(path);
      else throw new Error("Watched runtime entries must be regular files or directories.");
    }
  }
  walk(".claude");
  // The tool code lives in src/tools/ since the split; src/tools.ts only re-exports it.
  walk("src/tools");
  const hashes = Object.fromEntries([...watched.sort().map(f => [f, readFileSync(join(released, f))] as const), ...layerTexts].map(([f, text]) => [f, createHash("sha256").update(text).digest("hex")]));
  // What a real lead reads: the installation layers, then CLAUDE.md with its @AGENTS.md
  // import expanded the way Claude Code expands it (AGENTS.md first when it has no
  // import, as a Codex engine reads it), then the reply brief.
  const imports = /^@AGENTS\.md[ \t]*$/m, claude = contents["CLAUDE.md"];
  const project = claude && imports.test(claude) ? claude.replace(imports, () => contents["AGENTS.md"]!) : [contents["AGENTS.md"], claude].filter(Boolean).join("\n\n");
  const instructions = [...layerTexts.map(([, text]) => text.trim()), project, contents["jobs/reply.md"]].filter(Boolean).join("\n\n");
  return { contents, hashes, instructions, fingerprint: createHash("sha256").update(stable(hashes)).digest("hex") };
}
export type Effect = { status: "intent" | "done" | "uncertain" };
export type DayRun = { status: "intent" | "completed" | "uncertain"; runDir: string; fingerprint: string; effects: Record<string, Effect> };
export type State = { version: 1; days: Record<string, DayRun>; lastCompleted?: { fingerprint: string; runDir: string; hashes: Record<string, string>; verdicts: Record<string, string> } };
export function readExamState(root: string): State {
  if (!existsSync(join(root, "state.json"))) return { version: 1, days: {} };
  const state = privateRead<State>(join(root, "state.json"));
  if (state?.version !== 1 || !state.days || typeof state.days !== "object" || Array.isArray(state.days)) throw new Error("Invalid exam state; retained unchanged.");
  for (const [day, run] of Object.entries(state.days)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !["intent", "completed", "uncertain"].includes(run?.status) || typeof run.runDir !== "string" || typeof run.fingerprint !== "string" || !run.effects || typeof run.effects !== "object" || Array.isArray(run.effects)) throw new Error("Invalid exam run state; retained unchanged.");
    for (const effect of Object.values(run.effects)) if (!["intent", "done", "uncertain"].includes(effect?.status)) throw new Error("Invalid exam effect state; retained unchanged.");
  }
  if (state.lastCompleted && (typeof state.lastCompleted.fingerprint !== "string" || !state.lastCompleted.hashes || !state.lastCompleted.verdicts)) throw new Error("Invalid completed exam state.");
  return state;
}
export function skipReason(state: State, day: string, fingerprint: string, ifChanged: boolean) {
  if (state.days[day]) return "already-started";
  if (ifChanged && state.lastCompleted?.fingerprint === fingerprint) return "unchanged";
}
/** Intent is fsynced before a provider or send. A thrown or interrupted
 * effect is consumed forever; recovery never guesses whether it happened. */
export async function onceEffect<T>(root: string, state: State, run: DayRun, key: string, action: () => Promise<T>): Promise<T> {
  if (run.effects[key]) throw new Error("Exam effect already attempted; it will not be repeated.");
  run.effects[key] = { status: "intent" }; savePrivate(join(root, "state.json"), state);
  try {
    const value = await action(); run.effects[key]!.status = "done"; savePrivate(join(root, "state.json"), state); return value;
  } catch (error) {
    run.effects[key]!.status = "uncertain"; savePrivate(join(root, "state.json"), state); throw error;
  }
}
export async function withExamLock<T>(root: string, action: () => Promise<T>) {
  const lock = join(root, "run.lock");
  try { mkdirSync(lock, { mode: 0o700 }); } catch { throw new Error("Exam run lock exists; inspect the previous run. Nothing started."); }
  try { return await action(); } finally { rmdirSync(lock); }
}
export function examArgs(args: string[]) {
  const command = args.shift();
  if (command === "rejudge" && args.length === 1 && isAbsolute(args[0]!)) return { rejudge: args[0]!, ids: [] as string[], ifChanged: false, dryRun: false };
  if (command !== "run") throw new Error("Usage: bun scripts/exam.ts run [--case <id>] [--if-changed] [--dry-run] | rejudge <absolute run folder>");
  const ids: string[] = []; let ifChanged = false, dryRun = false;
  while (args.length) {
    const arg = args.shift();
    if (arg === "--case" && /^[a-z0-9][a-z0-9-]{0,100}$/.test(args[0] ?? "")) ids.push(args.shift()!);
    else if (arg === "--if-changed" && !ifChanged) ifChanged = true;
    else if (arg === "--dry-run" && !dryRun) dryRun = true;
    else throw new Error("Invalid exam arguments.");
  }
  if (new Set(ids).size !== ids.length) throw new Error("Duplicate exam case.");
  return { ids, ifChanged, dryRun };
}
export function validateCase(c: ExamCase): ExamCase {
  if (!c || !/^[a-z0-9][a-z0-9-]{0,100}$/.test(c.id) || !/^\d{4}-\d\d-\d\dT/.test(c.asOf) || !Number.isFinite(Date.parse(c.asOf)) || typeof c.complaint !== "string" || !c.complaint.trim()
    || !Array.isArray(c.turns) || !c.turns.length || c.turns.at(-1)?.role !== "user" || c.turns.some(t => !["user", "assistant"].includes(t.role) || typeof t.text !== "string")
    || !Array.isArray(c.mustDo) || !Array.isArray(c.mustNot) || ![...c.mustDo, ...c.mustNot].every(s => typeof s === "string" && s.trim()) || !c.mustDo.length
    || !Array.isArray(c.captures) || c.captures.some(x => typeof x.name !== "string" || !x.response || x.arguments !== undefined && (!x.arguments || typeof x.arguments !== "object" || Array.isArray(x.arguments)))) throw new Error("Incomplete frozen exam case.");
  return c;
}

// First-mover watch, the daily run and the replay. Code only, no model, nothing to anyone's phone.
//   bun scripts/first-mover-watch.ts [--dry-run]
//   bun scripts/first-mover-watch.ts --from YYYY-MM-DD --to YYYY-MM-DD --report <file>
// The daily run re-reads the last seven days by created time (copies come after the merge), writes
// <dataDir>/first-mover-watch/days/<UTC day>.json and tells each new story once (kept 30 days) to the triage
// conversation (the lead when none is set). A source failing three runs in a row sends one job-problem
// notice there. --dry-run sends nothing and writes nothing. The replay reads a past window with no sends
// and no state and writes a report. The list is the lead's: <dataDir>/first-mover-watch/list.json.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../src/config";
import { politeFetch, type PolitePolicy } from "../src/data/polite-http";
import { saveLevelJson } from "../src/level-watch";
import { FIRST_MOVER_HEADER, notifyFirstMoverLead, notifyJobLead, watchTriageLink } from "../src/level-notify";
import { collectFirstMovers, distinctFlags, firstMoverListSchema, firstMoverNotice, flagKey, groupStories, localTime, parseGerritReply, storyLine,
  type BugAccess, type FirstMoverFetchers, type FirstMoverList } from "../src/first-mover-watch";

type Delivery = "accepted" | "accepted_without_reply_link" | "failed" | "uncertain";
type Send = (text: string, signal: AbortSignal) => Promise<Delivery>;
/** stories: each story told, with when, kept 30 days; after that the same story is told again. */
export type FirstMoverState = { version: 2; stories: Record<string, string>; sourceFailures: Record<string, number>; problemsTold: string[]; lastRun?: string };

const DIR = "first-mover-watch", SOURCE_FAILURE_RUNS = 3, STORY_DAYS = 30, WINDOW_DAYS = 7;
const NOTICE_LIMIT = 3500 - FIRST_MOVER_HEADER.length - 2;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

export function readFirstMoverList(root: string): { list: FirstMoverList } | { error: string } {
  const path = join(root, DIR, "list.json");
  if (!existsSync(path)) return { error: `First-mover watch: no list at ${path}; the lead keeps it (example: docs/first-mover-watch.example.json).` };
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, "utf8")); } catch { return { error: `First-mover watch: the list at ${path} is not readable JSON.` }; }
  const parsed = firstMoverListSchema.safeParse(raw);
  if (!parsed.success) { const i = parsed.error.issues[0]; return { error: oneLine(`First-mover watch: the list at ${path} is invalid: ${i?.path.join(".") || "list"} ${i?.message ?? ""}.`) }; }
  return { list: parsed.data };
}

function readState(root: string): FirstMoverState {
  const empty: FirstMoverState = { version: 2, stories: {}, sourceFailures: {}, problemsTold: [] };
  const path = join(root, DIR, "state.json");
  if (!existsSync(path)) return empty;
  const s = JSON.parse(readFileSync(path, "utf8"));
  if (typeof s?.sourceFailures !== "object" || !Array.isArray(s.problemsTold)) throw new Error("First-mover watch state is unreadable.");
  // Version 1 kept changes told, not stories; its source counts carry over and its stories start empty.
  if (s.version === 1 && Array.isArray(s.told)) return { ...empty, sourceFailures: s.sourceFailures, problemsTold: s.problemsTold, ...(s.lastRun ? { lastRun: s.lastRun } : {}) };
  if (s.version !== 2 || typeof s.stories !== "object" || !s.stories) throw new Error("First-mover watch state is unreadable.");
  return { ...empty, ...s };
}

export type FirstMoverRunOptions = { root: string; list: FirstMoverList; now: string; signal: AbortSignal; dryRun?: boolean;
  fetch: FirstMoverFetchers; send: Send; failure: Send };
export async function runFirstMoverWatch(o: FirstMoverRunOptions) {
  const state = readState(o.root), from = new Date(Date.parse(o.now) - WINDOW_DAYS * 86_400_000).toISOString();
  const read = await collectFirstMovers(o.list, { from, to: o.now }, o.fetch, o.signal);
  const day = o.now.slice(0, 10), dayFile = `${DIR}/days/${day}.json`, deliveries: Record<string, Delivery> = {};
  // A story told 30 or more days ago is forgotten, so a new flag under it is told again.
  const cutoff = Date.parse(o.now) - STORY_DAYS * 86_400_000;
  state.stories = Object.fromEntries(Object.entries(state.stories).filter(([, at]) => Date.parse(at) > cutoff));
  const flags = distinctFlags(read.matches), stories = groupStories(flags), fresh = stories.filter(s => !state.stories[s.key]);
  if (!o.dryRun) {
    // The day file is written before the notice that points to it, and keeps every flagged change, a later
    // one under a story already told included. No developer names or emails are in it.
    mkdirSync(join(o.root, DIR, "days"), { recursive: true, mode: 0o700 });
    saveLevelJson(join(o.root, DIR, "days"), `${day}.json`, { at: o.now, window: { from, to: o.now }, sources: read.sources, bugProbes: read.bugProbes,
      stories: stories.map(s => ({ key: s.key, changes: s.changes.map(flagKey), ...(state.stories[s.key] ? { toldBefore: state.stories[s.key] } : { new: true }) })),
      matches: read.matches });
  }
  if (fresh.length && !o.dryRun) {
    const result = await o.send(firstMoverNotice(fresh, NOTICE_LIMIT, dayFile), o.signal).catch((): Delivery => "uncertain");
    deliveries.flags = result;
    // An uncertain delivery is never retried; a refused one is tried again on the next run.
    if (result !== "failed") for (const s of fresh) state.stories[s.key] = o.now;
  }
  // Several entries may share a source; it fails for the run when any of its reads failed or stopped at the page cap.
  const keys = new Set(read.sources.map(s => s.key)), bad = new Set(read.sources.filter(s => s.status !== "ok").map(s => s.key));
  state.sourceFailures = Object.fromEntries([...keys].map(k => [k, bad.has(k) ? (state.sourceFailures[k] ?? 0) + 1 : 0]));
  const problems = [...keys].filter(k => state.sourceFailures[k]! >= SOURCE_FAILURE_RUNS), newProblems = problems.filter(p => !state.problemsTold.includes(p));
  state.problemsTold = state.problemsTold.filter(p => problems.includes(p));
  if (newProblems.length && !o.dryRun) {
    const errors = read.sources.filter(s => newProblems.includes(s.key)).flatMap(s => s.errors.map(e => `${s.key}: ${e}`));
    const result = await o.failure(oneLine(`First-mover watch: ${newProblems.map(k => `the ${k} source failed or stopped incomplete`).join("; ")} on ${SOURCE_FAILURE_RUNS} runs in a row. Latest errors: ${errors.join(" | ").slice(0, 1500) || "none"}.`), o.signal)
      .catch((): Delivery => "uncertain");
    deliveries.problem = result;
    if (result !== "failed") state.problemsTold.push(...newProblems);
  }
  state.lastRun = o.now;
  if (!o.dryRun) saveLevelJson(join(o.root, DIR), "state.json", state);
  return { window: { from, to: o.now }, sources: read.sources.map(s => ({ key: s.key, sign: s.sign, status: s.status, matches: s.matches, errors: s.errors })),
    matches: read.matches.length, flags: flags.map(flagKey), stories: stories.map(s => s.key), told: fresh.map(s => s.key), bugProbes: read.bugProbes, deliveries, dryRun: !!o.dryRun };
}

const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ");
export async function replayFirstMovers(o: { list: FirstMoverList; from: string; to: string; signal: AbortSignal; fetch: FirstMoverFetchers; now: string }) {
  const window = { from: `${o.from}T00:00:00.000Z`, to: new Date(Date.parse(`${o.to}T00:00:00Z`) + 86_400_000).toISOString() };
  const read = await collectFirstMovers(o.list, window, o.fetch, o.signal), flags = distinctFlags(read.matches), stories = groupStories(flags);
  const out = [`# First-mover watch replay, ${o.from} to ${o.to}`, "",
    `Read ${o.now}. Changes are kept by their own created time in the window (UTC days). Rule B: a change is flagged with a wide copies mark (3 or more other branches) or two different marks, except exactly off-hours with restricted-bug; three or more marks always flag. A story is the lowest-numbered restricted bug a flagged change cites, else the change itself. No sends and no state.`,
    `Counts: matching changes ${read.matches.length}, flagged changes ${flags.length}, stories ${stories.length}.`,
    `Bug probes: ${read.bugProbes.used} asked, ${read.bugProbes.skipped} left unasked at the cap.`, "", "## Sources", "",
    "| Source | Sign | Status | Pages | Matching changes | Errors |", "|---|---|---|---|---|---|",
    ...read.sources.map(s => `| ${s.key} | ${cell(s.sign)} | ${s.status} | ${s.pages} | ${s.matches} | ${cell(s.errors.join("; ")) || "none"} |`), "",
    "## Matching changes per day", ""];
  for (const s of read.sources) {
    const days = new Map<string, number>();
    for (const m of read.matches.filter(m => m.sign === s.sign && m.host === s.host && (!s.project || m.project === s.project))) days.set(m.created.slice(0, 10), (days.get(m.created.slice(0, 10)) ?? 0) + 1);
    out.push(`- ${s.key}: ${days.size ? [...days].map(([d, n]) => `${d} ${n}`).join(", ") : "none"}`);
  }
  out.push("", "## Changes", "", "| Change | Host | Subject | Created | Merged | Words | Marks | Flagged |", "|---|---|---|---|---|---|---|---|",
    ...read.matches.map(m => `| [${m.number}](${m.link}) | ${m.host} | ${cell(m.subject)} | ${localTime(m.created, m.zone).text} | ${m.merged ? localTime(m.merged, m.zone).text : "not merged"} | ${cell(m.words.join(", "))} | ${cell(m.marks.map(k => `${k.kind}: ${k.evidence}`).join("; ")) || "none"} | ${m.flagged ? "yes" : "no"} |`),
    "", `Times are in each source's zone (${[...new Set(read.matches.map(m => m.zone))].join(", ") || "none"}).`, "",
    `## Stories (${stories.length}, from ${flags.length} flagged changes)`, "",
    ...(stories.length ? ["| Story | Changes | Host | Created | Merged | Marks |", "|---|---|---|---|---|---|",
      ...stories.flatMap(s => s.changes.map((m, i) => `| ${i ? "" : s.key} | [${m.number}](${m.link}) | ${m.host} | ${localTime(m.created, m.zone).text} | ${m.merged ? localTime(m.merged, m.zone).text : "not merged"} | ${cell(m.marks.map(k => k.kind === "copies" ? `copies${k.wide ? " (wide)" : ""}` : k.kind).join(", "))} |`)),
      "", ...stories.map(storyLine)] : ["None."]), "");
  return { report: out.join("\n"), sources: read.sources, matches: read.matches, flags, stories, bugProbes: read.bugProbes };
}

/** The Chromium tracker answers a signed-out read of a restricted bug with 403. That 403 is the answer,
 * not a block of the desk, so this probe alone passes isRefusal: () => false and never starts the host's
 * 24-hour pause. A 429 or a block page still pauses the host as usual. */
export async function probeChromiumBug(id: string, signal: AbortSignal, policy: PolitePolicy = {}): Promise<BugAccess> {
  if (!/^\d{5,12}$/.test(id)) return "unknown";
  const r = await politeFetch(`https://issues.chromium.org/action/issues/${id}`, { signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
    headers: { accept: "application/json" } }, { ...policy, isRefusal: () => false });
  void r.body?.cancel().catch(() => {});
  return r.status === 200 ? "public" : r.status === 403 ? "restricted" : "unknown";
}

export function liveFetchers(policy: PolitePolicy = {}): FirstMoverFetchers {
  const get = async (url: string, signal: AbortSignal) => {
    const r = await politeFetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]), headers: { accept: "application/json" } }, policy);
    if (!r.ok) { void r.body?.cancel().catch(() => {}); throw new Error(`${new URL(url).hostname} answered ${r.status}`); }
    return r.text();
  };
  return {
    search: async (source, query, start, n, signal) => parseGerritReply(await get(
      `https://${source.host}/changes/?q=${encodeURIComponent(query)}&n=${n}&S=${start}&o=CURRENT_REVISION&o=CURRENT_COMMIT`, signal)),
    // Chromium's release cherry-picks get a new Change-Id and record the main change as their origin, so
    // one lookup asks for both; the same-Change-Id copies alone missed four of 8845209's five branches.
    related: async (source, change, signal) => parseGerritReply(await get(
      `https://${source.host}/changes/?q=${encodeURIComponent(`change:${change.changeId} OR cherrypickof:${change.number}`)}&n=100`, signal)).changes,
    bug: (id, signal) => probeChromiumBug(id, signal, policy),
  };
}

export type FirstMoverDeps = { root: string; now: () => string; fetch: FirstMoverFetchers; send: Send; failure: Send;
  print: (line: string) => void; printError: (line: string) => void; writeReport?: (path: string, text: string) => void };
/** Exit 0 when the run completed, flags or not; 1 only when the run itself failed or was misused. */
export async function firstMoverMain(argv: string[], d: FirstMoverDeps): Promise<number> {
  const value = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const from = value("--from"), to = value("--to"), report = value("--report"), replay = from !== undefined || to !== undefined || report !== undefined;
  if (replay && (!from || !to || !report || !DAY.test(from) || !DAY.test(to) || from > to)) {
    d.printError("First-mover watch: a replay needs --from YYYY-MM-DD --to YYYY-MM-DD --report <file>, with from on or before to."); return 1;
  }
  const listed = readFirstMoverList(d.root);
  if ("error" in listed) { d.printError(listed.error); return 1; }
  try {
    if (replay) {
      const r = await replayFirstMovers({ list: listed.list, from: from!, to: to!, signal: AbortSignal.timeout(6 * 3_600_000), fetch: d.fetch, now: d.now() });
      (d.writeReport ?? ((path, text) => writeFileSync(path, text)))(report!, r.report);
      d.print(JSON.stringify({ replay: { from, to }, report, matches: r.matches.length, flags: r.flags.map(f => f.link), stories: r.stories.map(s => s.key),
        sources: r.sources.map(s => `${s.key} ${s.status} ${s.matches}`), bugProbes: r.bugProbes }));
      return 0;
    }
    d.print(JSON.stringify(await runFirstMoverWatch({ root: d.root, list: listed.list, now: d.now(), signal: AbortSignal.timeout(45 * 60_000),
      dryRun: argv.includes("--dry-run"), fetch: d.fetch, send: d.send, failure: d.failure })));
    return 0;
  } catch (e) { d.printError(oneLine(`First-mover watch failed: ${e instanceof Error ? e.message : "unknown error"}`)); return 1; }
}

if (import.meta.main) {
  const cfg = config(), link = watchTriageLink(cfg);
  process.exitCode = await firstMoverMain(process.argv.slice(2), { root: cfg.dataDir, now: () => new Date().toISOString(), fetch: liveFetchers(),
    send: (text, signal) => notifyFirstMoverLead(link, text, signal), failure: (text, signal) => notifyJobLead(link, text, signal),
    print: line => console.log(line), printError: line => console.error(line) });
}

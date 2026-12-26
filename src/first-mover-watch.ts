// First-mover watch: what the organisations that would have to act first on a warning sign change in
// their own public code review (Gerrit), read once a day by code with no model. A matching change is
// stored with its hurry marks; only a flagged change is told, and a flag leads at most to a why-read.
// Everything here is pure: the fetchers, clock, files and sends are injected by
// scripts/first-mover-watch.ts. Design and sources: docs/news-sources.md, "First-mover watch".
import { z } from "zod";

/** Words that mark an old key being retired. The lead may change a word here. */
export const FIRST_MOVER_DISTRUST_WORDS = ["distrust", "revoke", "revocation", "key rotation", "rotate key", "rotate keys", "old key", "untrusted"] as const;
export const FIRST_MOVER_PAGE_SIZE = 100;
/** A source with more pages than this is recorded as incomplete, never as "nothing found". */
export const FIRST_MOVER_PAGE_CAP = 10;
export const FIRST_MOVER_BUG_PROBES = 20;
export const FIRST_MOVER_COPY_HOURS = 72;
export const FIRST_MOVER_WIDE_BRANCHES = 3;

const validZone = (zone: string) => { try { new Intl.DateTimeFormat("en-US", { timeZone: zone }); return true; } catch { return false; } };
const sourceSchema = z.object({
  kind: z.literal("gerrit"),
  host: z.string().regex(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/),
  project: z.string().min(1).regex(/^[A-Za-z0-9._/-]+$/).optional(),
  mainBranch: z.string().min(1).regex(/^[A-Za-z0-9._/-]+$/),
  zone: z.string().refine(validZone, "unknown time zone"),
  bugTracker: z.literal("chromium").optional(),
}).strict();
// Words go into a quoted Gerrit term, so quotes and backslashes are refused.
const word = z.string().min(1).max(60).regex(/^[^"\\]+$/);
const entrySchema = z.object({
  sign: z.string().min(1).max(200),
  words: z.array(word).min(1).max(30),
  // Acronyms that count only in capitals, as in the key-news watch ("rsa" in lower case is not the algorithm).
  capitalsOnly: z.array(word).optional(),
  sources: z.array(sourceSchema).min(1),
}).strict().refine(e => (e.capitalsOnly ?? []).every(w => e.words.includes(w)), "capitalsOnly must repeat words from the list");
export const firstMoverListSchema = z.object({ entries: z.array(entrySchema).min(1) }).strict();
export type FirstMoverList = z.infer<typeof firstMoverListSchema>;
export type FirstMoverEntry = FirstMoverList["entries"][number];
export type FirstMoverSource = FirstMoverEntry["sources"][number];

export type GerritChange = { number: number; project: string; branch: string; changeId: string; subject: string; message: string;
  status: string; created: string; merged?: string; merge?: boolean; cherryPickOf?: number };
export type MarkKind = "off-hours" | "copies" | "distrust" | "restricted-bug";
export type Mark = { kind: MarkKind; evidence: string; wide?: boolean; branches?: string[]; bugs?: string[] };
export type BugAccess = "public" | "restricted" | "unknown";
export type FirstMoverMatch = { sign: string; host: string; project: string; number: number; link: string; changeId: string; subject: string;
  status: string; created: string; merged?: string; zone: string; words: string[]; bugs: string[]; bugAccess?: Record<string, BugAccess>;
  marks: Mark[]; flagged: boolean; story?: string };
export type SourceReport = { key: string; sign: string; host: string; project?: string; branch: string;
  status: "ok" | "incomplete" | "failed"; errors: string[]; pages: number; matches: number };
export type FirstMoverFetchers = {
  search: (source: FirstMoverSource, query: string, start: number, n: number, signal: AbortSignal) => Promise<{ changes: GerritChange[]; more: boolean }>;
  /** Every change with the same Change-Id or cherry-picked from this one, on any branch. */
  related: (source: FirstMoverSource, change: GerritChange, signal: AbortSignal) => Promise<GerritChange[]>;
  bug: (id: string, signal: AbortSignal) => Promise<BugAccess>;
};

// Same whole-word rule as wordPattern in src/key-news-watch.ts: spaces and hyphens inside a word are
// interchangeable, and a letter or digit may not touch either end.
export function firstMoverWordPattern(w: string, capitalsOnly = false) {
  return new RegExp(`(?<![A-Za-z0-9])${w.split(/[\s-]+/).map(p => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\s-]+")}(?![A-Za-z0-9])`, capitalsOnly ? "" : "i");
}
export function matchedWords(entry: Pick<FirstMoverEntry, "words" | "capitalsOnly">, text: string): string[] {
  const capitals = new Set(entry.capitalsOnly ?? []);
  return entry.words.filter(w => firstMoverWordPattern(w, capitals.has(w)).test(text));
}

/** Gerrit prints UTC as "2026-11-21 05:02:49.000000000". */
export function gerritTime(value: string): string {
  const m = value.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.\d+)?$/);
  if (!m || Number.isNaN(Date.parse(`${m[1]}T${m[2]}Z`))) throw new Error("Gerrit time unreadable");
  return `${m[1]}T${m[2]}Z`;
}

const rawChange = z.object({
  _number: z.number().int().positive(), project: z.string(), branch: z.string(), change_id: z.string(), subject: z.string(),
  status: z.string(), created: z.string(), submitted: z.string().optional(), cherry_pick_of_change: z.number().int().positive().optional(),
  current_revision: z.string().optional(),
  revisions: z.record(z.string(), z.looseObject({ commit: z.looseObject({ message: z.string().optional(), parents: z.array(z.unknown()).optional() }).optional() })).optional(),
  _more_changes: z.boolean().optional(),
}).loose();
/** A Gerrit /changes/ reply. Account fields are never read, so no developer name reaches a record. */
export function parseGerritReply(text: string): { changes: GerritChange[]; more: boolean } {
  if (!text.startsWith(")]}'")) throw new Error("not a Gerrit reply");
  const body = JSON.parse(text.slice(4));
  if (!Array.isArray(body)) throw new Error("Gerrit reply is not a list");
  const changes = body.map(raw => {
    const c = rawChange.parse(raw), rev = c.current_revision ? c.revisions?.[c.current_revision] : Object.values(c.revisions ?? {})[0];
    return { number: c._number, project: c.project, branch: c.branch, changeId: c.change_id, subject: c.subject,
      message: rev?.commit?.message ?? c.subject, status: c.status, created: gerritTime(c.created), merge: (rev?.commit?.parents?.length ?? 0) >= 2,
      ...(c.status === "MERGED" && c.submitted ? { merged: gerritTime(c.submitted) } : {}),
      ...(c.cherry_pick_of_change ? { cherryPickOf: c.cherry_pick_of_change } : {}) };
  });
  return { changes, more: body.length > 0 && body.at(-1)?._more_changes === true };
}

/** Gerrit's after: matches a change's last update, not its creation, so the query only narrows the read;
 * the created-time filter in code decides. A whole day earlier avoids any server time-zone reading. */
export function gerritQuery(entry: FirstMoverEntry, source: FirstMoverSource, from: string): string {
  const day = new Date(Date.parse(from) - 86_400_000).toISOString().slice(0, 10);
  return [source.project ? `project:${source.project}` : "", `branch:${source.mainBranch}`, `after:"${day}"`,
    `(${entry.words.map(w => `message:"${w}"`).join(" OR ")})`].filter(Boolean).join(" ");
}
export const isMainBranch = (branch: string, main: string) => branch === main || branch === `refs/heads/${main}`;
export const sourceKey = (s: FirstMoverSource) => `${s.host}${s.project ? `/${s.project}` : ""}@${s.mainBranch}`;
export const changeLink = (host: string, project: string, number: number) => `https://${host}/c/${project}/+/${number}`;
// Automatic library rolls carry the words of whatever they roll in; leave them out by subject.
export const isAutomaticRoll = (subject: string) => /^Roll /.test(subject);

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
export function localTime(iso: string, zone: string) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "long", month: "short", day: "numeric",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(iso)).map(p => [p.type, p.value]));
  const hour = Number(parts.hour), minute = Number(parts.minute);
  return { weekday: WEEKDAYS.indexOf(parts.weekday!), hour, minute, text: `${parts.weekday!.slice(0, 3)} ${parts.month} ${parts.day} ${parts.hour}:${parts.minute}` };
}
/** Saturday or Sunday, or Friday at or after 17:00, in the source's own zone. */
export function isOffHours(iso: string, zone: string) {
  const t = localTime(iso, zone);
  return t.weekday === 0 || t.weekday === 6 || t.weekday === 5 && t.hour >= 17;
}
export function offHoursMark(change: Pick<GerritChange, "created" | "merged">, zone: string): Mark | undefined {
  const parts = (["created", "merged"] as const).filter(k => change[k] && isOffHours(change[k]!, zone))
    .map(k => `${k} ${localTime(change[k]!, zone).text}`);
  return parts.length ? { kind: "off-hours", evidence: `${parts.join(" and ")} ${zone}` } : undefined;
}
/** Copies on other branches created within 72 hours after the main change merged. A copy keeps the
 * Change-Id or, in Chromium's release cherry-picks, records the main change as its origin. */
export function copiesMark(main: GerritChange, related: GerritChange[], mainBranch: string): Mark | undefined {
  if (!main.merged) return undefined;
  const merged = Date.parse(main.merged), end = merged + FIRST_MOVER_COPY_HOURS * 3_600_000;
  const copies = related.filter(c => c.number !== main.number && !isMainBranch(c.branch, mainBranch)
    && (c.changeId === main.changeId || c.cherryPickOf === main.number) && Date.parse(c.created) >= merged && Date.parse(c.created) <= end);
  if (!copies.length) return undefined;
  const branches = [...new Set(copies.map(c => c.branch.replace(/^refs\/(?:branch-)?heads\//, "")))].sort();
  const first = Math.min(...copies.map(c => Date.parse(c.created))), hours = Math.round((first - merged) / 360_000) / 10;
  const wide = branches.length >= FIRST_MOVER_WIDE_BRANCHES;
  return { kind: "copies", wide, branches,
    evidence: `${wide ? "wide: " : ""}copied to ${branches.length} other branch${branches.length === 1 ? "" : "es"} (${branches.join(", ")}), the first ${hours} hours after the merge` };
}
export function distrustMark(text: string): Mark | undefined {
  const found = FIRST_MOVER_DISTRUST_WORDS.filter(w => firstMoverWordPattern(w).test(text));
  return found.length ? { kind: "distrust", evidence: `says ${found.map(w => `"${w}"`).join(", ")}` } : undefined;
}
/** Chromium bug ids in the Bug: (and its sibling Fixed:) footers; other trackers' prefixes are skipped. */
export function chromiumBugIds(message: string): string[] {
  const ids = [...message.matchAll(/^(?:Bug|Fixed):[ \t]*(.+)$/gim)].flatMap(m => m[1]!.split(/[,\s]+/))
    .map(t => t.match(/^(?:(?:b|chromium):)?(\d{5,12})$/)?.[1]).filter((id): id is string => !!id);
  return [...new Set(ids)];
}
/** Rule B, chosen before its first replay and not tuned after it: a wide copy,
 * or at least two different marks, except exactly off-hours with restricted-bug and nothing else (on
 * Chromium that pair is routine: security work under a closed bug, created on a Friday evening). Three
 * or more marks always flag. The first rule (a wide copy or any two marks) flagged too much in Aug to Oct. */
export function isFlagged(marks: Mark[]) {
  if (marks.some(m => m.kind === "copies" && m.wide)) return true;
  const kinds = new Set(marks.map(m => m.kind));
  if (kinds.size === 2 && kinds.has("off-hours") && kinds.has("restricted-bug")) return false;
  return kinds.size >= 2;
}

/** A flagged change's story: its lowest-numbered restricted bug, or the change itself when it cites none
 * (its copies are marks on it, so they stay part of it). Flagged changes with one story are told once. */
export function storyKey(m: Pick<FirstMoverMatch, "host" | "changeId" | "marks">) {
  const bugs = m.marks.filter(k => k.kind === "restricted-bug").flatMap(k => k.bugs ?? []).sort((a, b) => Number(a) - Number(b) || a.localeCompare(b));
  return bugs.length ? `chromium bug ${bugs[0]}` : `${m.host} change ${m.changeId}`;
}
export type FirstMoverStory = { key: string; changes: FirstMoverMatch[] };
/** Flags grouped by story, each story's changes oldest first, stories by their first change. */
export function groupStories(flags: FirstMoverMatch[]): FirstMoverStory[] {
  const byKey = new Map<string, FirstMoverMatch[]>();
  for (const f of [...flags].sort((a, b) => a.created.localeCompare(b.created) || a.number - b.number)) { const k = f.story ?? storyKey(f); byKey.set(k, [...(byKey.get(k) ?? []), f]); }
  return [...byKey].map(([key, changes]) => ({ key, changes }));
}

/** Read one window for every list entry and source. Hosts are read side by side, the sources on one
 * host one after another; politeFetch paces every host. Errors are recorded per source. */
export async function collectFirstMovers(list: FirstMoverList, window: { from: string; to: string }, fetch: FirstMoverFetchers, signal: AbortSignal,
  bugProbes = FIRST_MOVER_BUG_PROBES) {
  const from = Date.parse(window.from), to = Date.parse(window.to);
  const jobs = list.entries.flatMap(entry => entry.sources.map(source => ({ entry, source })));
  const byHost = new Map<string, typeof jobs>();
  for (const job of jobs) byHost.set(job.source.host, [...(byHost.get(job.source.host) ?? []), job]);
  const sources: SourceReport[] = [], matches: FirstMoverMatch[] = [], changeOf = new Map<FirstMoverMatch, GerritChange>();
  await Promise.all([...byHost.values()].map(async hostJobs => {
    for (const { entry, source } of hostJobs) {
      const report: SourceReport = { key: sourceKey(source), sign: entry.sign, host: source.host, ...(source.project ? { project: source.project } : {}),
        branch: source.mainBranch, status: "ok", errors: [], pages: 0, matches: 0 };
      sources.push(report);
      const found = new Map<number, GerritChange>();
      try {
        const query = gerritQuery(entry, source, window.from);
        for (let more = true; more;) {
          if (report.pages >= FIRST_MOVER_PAGE_CAP) { report.status = "incomplete"; report.errors.push(`page cap of ${FIRST_MOVER_PAGE_CAP} reached`); break; }
          const page = await fetch.search(source, query, report.pages * FIRST_MOVER_PAGE_SIZE, FIRST_MOVER_PAGE_SIZE, signal);
          report.pages++; more = page.more;
          for (const c of page.changes) {
            const created = Date.parse(c.created);
            if (created < from || created >= to || !isMainBranch(c.branch, source.mainBranch) || isAutomaticRoll(c.subject) || c.status === "ABANDONED") continue;
            if (!matchedWords(entry, `${c.subject}\n${c.message}`).length) continue;
            found.set(c.number, c);
          }
        }
      } catch (e) { report.status = "failed"; report.errors.push(`search: ${e instanceof Error ? e.message : "failed"}`); }
      for (const c of [...found.values()].sort((a, b) => a.created.localeCompare(b.created))) {
        const text = `${c.subject}\n${c.message}`, marks: Mark[] = [];
        const off = offHoursMark(c, source.zone); if (off) marks.push(off);
        const distrust = distrustMark(text); if (distrust) marks.push(distrust);
        if (c.merged) {
          // One lookup per merged match; a change still open has no merge for copies to follow.
          try { const copies = copiesMark(c, await fetch.related(source, c, signal), source.mainBranch); if (copies) marks.push(copies); }
          catch (e) { report.status = "failed"; report.errors.push(`copies of ${c.number}: ${e instanceof Error ? e.message : "failed"}`); }
        }
        // Merge and cherry-pick messages carry inherited bug footers, not evidence of fresh urgency.
        const inheritedBugs = c.merge || c.cherryPickOf !== undefined || /^\(cherry picked from commit [a-f0-9]+\)\r?$/im.test(c.message);
        const match: FirstMoverMatch = { sign: entry.sign, host: source.host, project: c.project, number: c.number, link: changeLink(source.host, c.project, c.number),
          changeId: c.changeId, subject: c.subject.replace(/[\x00-\x1f]/g, " ").slice(0, 200), status: c.status, created: c.created,
          ...(c.merged ? { merged: c.merged } : {}), zone: source.zone, words: matchedWords(entry, text),
          bugs: source.bugTracker === "chromium" && !inheritedBugs ? chromiumBugIds(c.message) : [], marks, flagged: false };
        matches.push(match); changeOf.set(match, c); report.matches++;
      }
    }
  }));
  // Bug probes only for changes that already carry a mark, at most bugProbes per run. Changes where a
  // restricted bug would decide the flag go first, then flagged changes (the bug sets their story), then
  // the rest; newest first within each group.
  const restrictedMark: Mark = { kind: "restricted-bug", evidence: "" };
  const rank = (m: FirstMoverMatch) => isFlagged(m.marks) ? 1 : isFlagged([...m.marks, restrictedMark]) ? 0 : 2;
  const probe = matches.filter(m => m.bugs.length && m.marks.length).sort((a, b) => rank(a) - rank(b) || b.created.localeCompare(a.created));
  const answers = new Map<string, BugAccess>(); let used = 0, skipped = 0, stopped = false;
  for (const m of probe) {
    m.bugAccess = {};
    for (const id of m.bugs) {
      if (!answers.has(id)) {
        if (stopped || used >= bugProbes) { skipped++; continue; }
        used++;
        try { answers.set(id, await fetch.bug(id, signal)); }
        catch { answers.set(id, "unknown"); stopped = true; } // a paused or failing tracker is not asked again this run
      }
      m.bugAccess[id] = answers.get(id)!;
    }
    const restricted = m.bugs.filter(id => m.bugAccess![id] === "restricted");
    if (restricted.length) m.marks.push({ kind: "restricted-bug", bugs: restricted, evidence: `bug ${restricted.join(", ")} refused to signed-out readers` });
  }
  for (const m of matches) { m.flagged = isFlagged(m.marks); if (m.flagged) m.story = storyKey(m); }
  sources.sort((a, b) => a.key.localeCompare(b.key) || a.sign.localeCompare(b.sign));
  matches.sort((a, b) => a.created.localeCompare(b.created) || a.host.localeCompare(b.host));
  return { sources, matches, bugProbes: { used, skipped } };
}

export const flagKey = (m: Pick<FirstMoverMatch, "host" | "changeId">) => `${m.host}#${m.changeId}`;
/** One change matched by two signs is one flag naming both. */
export function distinctFlags(matches: FirstMoverMatch[]) {
  const byKey = new Map<string, FirstMoverMatch>();
  for (const m of matches.filter(m => m.flagged)) {
    const seen = byKey.get(flagKey(m));
    if (seen) { if (!seen.sign.split(" / ").includes(m.sign)) byKey.set(flagKey(m), { ...seen, sign: `${seen.sign} / ${m.sign}` }); }
    else byKey.set(flagKey(m), m);
  }
  return [...byKey.values()];
}
export function flagLine(m: FirstMoverMatch) {
  const created = localTime(m.created, m.zone).text, merged = m.merged ? `merged ${localTime(m.merged, m.zone).text}` : "not merged";
  return `- ${m.sign}: ${m.host} change ${m.number}, ${m.link}\n  "${m.subject}". Created ${created}, ${merged} (${m.zone}). Marks: ${m.marks.map(k => `${k.kind} (${k.evidence})`).join("; ")}.`;
}
/** A story's line: its first flagged change, and how many more changes the story has in this run. */
export function storyLine(s: FirstMoverStory) {
  const more = s.changes.length - 1;
  return flagLine(s.changes[0]!) + (more ? `\n  …and ${more} more change${more === 1 ? "" : "s"} in this story (${s.key}).` : "");
}
/** One notice, a line per new story, kept under limit characters; the rest are counted and left in the day file. */
export function firstMoverNotice(stories: FirstMoverStory[], limit: number, dayFile: string): string {
  const head = `${stories.length === 1 ? "One new story" : `${stories.length} new stories`} from the first-mover watch. Each matches a warning sign's words and carries hurry marks; it leads at most to a why-read.`;
  const lines = [head];
  for (let i = 0; i < stories.length; i++) {
    const rest = stories.length - i - 1, tail = rest ? `\n…and ${rest} more, listed in ${dayFile}.` : "";
    const next = [...lines, storyLine(stories[i]!)].join("\n");
    if ((next + tail).length > limit) { lines.push(`…and ${stories.length - i} more, listed in ${dayFile}.`); break; }
    lines.push(storyLine(stories[i]!));
  }
  return lines.join("\n");
}

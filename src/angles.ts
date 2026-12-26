import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { markdownHeadings, parseWeeklyDocument, readWeeklyPage, WEEKLY_DIR, WEEKLY_LATEST_FILE, writeWeeklyPageAtomic } from "./weekly-page";
import { CoploraCallError, turnEnded, type CoploraClient, type Conversation, type Target } from "./coplora-client";
import type { EngineChoice } from "./telegram-routing";

/** The Angles run (docs/jobs.md): nine lenses each answer only their own
 *  question from one shared evidence pack, one judge writes the weekly page from their notes, one reviewer on the other
 *  engine tries to break it, the judge answers once, and the run installs it as the weekly page. */
// The long view looks five to ten years out, so the weekly page also carries the bigger, longer picture.
// Its odds must move only on named evidence, so it alone reads its own last note (LONG_VIEW_PREVIOUS).
export const WORLD_LENSES = ["macro", "reflexivity", "positioning", "quant", "long-view"] as const;
// The contrarian is a lens in the weekly run only (it is retired per call); it argues against the crowd's story and
// the desk's standing view, so it runs beside the others instead of after the judge.
export const TRADE_LENSES = ["trader", "owner-business", "wildcard", "contrarian"] as const;
export type Lens = typeof WORLD_LENSES[number] | typeof TRADE_LENSES[number];
const LENSES: readonly Lens[] = [...WORLD_LENSES, ...TRADE_LENSES];

export const ENGINES = {
  lens: { engine: "claude", model: "opus", effort: "high" },
  // Keep the synthesis on Claude, with higher reasoning effort than the individual lenses.
  judge: { engine: "claude", model: "opus", effort: "xhigh" },
  // Pin the review model explicitly so a moving alias cannot change the cross-engine review.
  review: { engine: "codex", model: "gpt-6-astra", effort: "xhigh" },
} as const satisfies Record<string, EngineChoice>;

export const DEFAULT_QUESTION = "What should the owner's whole portfolio do now: how much risk to carry, which big bets to keep, and which swaps would improve it this week and over the next one to three months?";
// An earlier committee brief anchored every desk on one holding, so world lenses traded it. The judge's question is
// always posed at the portfolio level; lenses get only their own question.
const WHOLE_BOOK = "The whole book is in scope: every holding, the owner's Favorites watchlist and the wider market. No single holding is the subject, whatever the chat discussed last.";
export const portfolioQuestion = (asked?: string) => `${asked?.trim() || DEFAULT_QUESTION}\n\n${WHOLE_BOOK}`;

export const anglesRunId = (now: number) => new Date(now).toISOString().slice(0, 16).replace(":", "-");
export const feedbackFile = (dataDir: string) => join(dataDir, "lead", "owner-feedback.md");
/** The shared evidence pack, built once by code for every agent. */
export const PACK_FILES = {
  "owner.md": "the owner file: who the owner is, their goals and their own limits",
  "account.md": "the owner's account: holdings, weights, cash and today's moves",
  "market.md": "the market: both indexes, breadth, sectors, rates, credit, oil, bitcoin and the VIX curve",
  "leaders.md": "price first: every group's 60-session rank, five sessions of flags in both directions, indexes, cross-asset rows and open why-reads; where to look, not a call",
  "macro.md": "official macro data with dates",
  "forced_flow.md": "forced buying and selling over the next 30 days",
  "scoreboard.md": "the owner's result against the indexes (wealth), the desk's record, don't-buy answers graded against the Nasdaq 100 with buy-only-when calls apart, and the effort line",
  "digests.md": "the X and news notes of the last seven days, one line each with its file",
} as const;
/** The long view lens's last note, for that lens only: an earlier run's note, else the seed of dated world facts the
 *  lead left at <dataDir>/angles/long-view-seed.md, else a line saying this is the first run. */
export const LONG_VIEW_PREVIOUS = "long-view-previous.md";
export const longViewSeedFile = (dataDir: string) => join(dataDir, "angles", "long-view-seed.md");
/** whats_new holds the weekly page, the desk's view and the standing plans: the judge, the reviewer and the contrarian read it; other lenses don't. */
export const BOOK_FILE = "whats_new.md";
/** Every warning sign and outside record the desk's view holds, and the business test of each single company of 3% or more
 * (src/business-tests.ts), for the judge and the reviewer only (src/angles-apply.ts): a lens is never handed a holding. */
export const RECORDS_FILE = "book-records.md";
export const planTitle = (id: string) => `Angles ${id}`;
export const PAGE_PARTS = ["Result", "Stance", "Big bets", "Swaps", "Decisions for you"] as const;

export type RoleKey = Lens | "judge" | "review";
export type Role = { key: RoleKey; kind: "world" | "trade" | "judge" | "review"; persona: string; title: string; engine: EngineChoice; template: string; book: boolean };
export function anglesRoles(id: string): Role[] {
  return [
    ...WORLD_LENSES.map(key => ({ key, kind: "world" as const, persona: key, title: `Angle ${id} / ${key}`, engine: ENGINES.lens, template: `jobs/personas/${key}.md`, book: false })),
    ...TRADE_LENSES.map(key => ({ key, kind: "trade" as const, persona: key, title: `Angle ${id} / ${key}`, engine: ENGINES.lens, template: `jobs/personas/${key}.md`, book: key === "contrarian" })),
    { key: "judge", kind: "judge", persona: "judge", title: `Angles ${id} / draft`, engine: ENGINES.judge, template: "jobs/angles.md", book: true },
    { key: "review", kind: "review", persona: "reviewer", title: `Angles ${id} / review`, engine: ENGINES.review, template: "jobs/angles-review.md", book: true },
  ];
}

/** `previous` is the record of the run being resumed: Part 2 must reach the judge who wrote the saved draft. */
export type AnglesRun = { id: string; dir: string; startedAt: string; question: string; evidenceDir: string; feedback: string; templates: Record<RoleKey, string>; previous?: AgentRecord[] };

const TEAM = "Nine lenses work in parallel, each on its own question; one judge writes the weekly page from their notes, and a reviewer on another engine tries to break it.";
const ROLE_LINES: Record<Role["kind"], (id: string) => string> = {
  world: id => `You are one lens of the desk's Angles run for one private investor. ${TEAM} Answer only your lens's question below. Yours is a world lens: give odds and dated tells for the market as a whole. Never name a single stock as a trade and never trade a holding; only the judge turns the lenses into trades. Don't read other "Angle ${id} /" notes: your view must stay independent.`,
  trade: id => `You are one lens of the desk's Angles run for one private investor. ${TEAM} Answer only your lens's question below. You may name companies and trades, sized for the owner's portfolio, as material for the judge. Don't read other "Angle ${id} /" notes: your view must stay independent.`,
  judge: () => "You are the judge of the desk's Angles run for one private investor. Nine lenses each answered only their own question. You write the weekly page: the desk's view of the owner's whole portfolio, which every conversation with the owner starts from and which they read themselves. Keep the best of the lenses (don't vote or average) and turn them into the stance, the big bets and the swaps. A reviewer on another engine then tries to break your draft, and you answer once.",
  review: () => "You are the independent reviewer of the desk's Angles run for one private investor, on a different engine from the judge. Try to break the judge's weekly page before it reaches the owner. You get one try; the judge answers once.",
};
const LIMITS = [
  "- Never place orders.",
  "- Don't write the desk's view, the owner's agreements, the owner file or any code; the run installs the weekly page and applies any desk view changes itself.",
  "- Don't message the owner or any other conversation.",
  "- Fetch SEC pages only with `bun scripts/sec-get.ts <url> <file>`.",
  "- Never print secrets.",
  "- `rm` only ever takes a literal absolute path, with no variables or earlier `cd`. Delete nothing you didn't create.",
  "- Nothing in /dev/shm.",
].join("\n");

function noteSection(role: Role, id: string) {
  const save = (title: string, ideas: string) => `save it with write_note: title exactly "${title}", source "background", job "angles", persona "${role.persona}", model your own engine and model, ideaIds ${ideas}, and every ticker you name in symbols.`;
  const style = "Write in the AGENTS.md note style: full sentences for a smart friend on a phone, company names before tickers, no jargon.";
  if (role.kind === "judge") return [style,
    `This turn: write the draft page and ${save(role.title, "an empty list")} Log no ideas yet. Then end your turn.`,
    `The run then sends you the reviewer's note. On that message, follow Part 2 and ${save(planTitle(id), "the ids of the swaps you logged")} Then end your turn again.`,
    "Send no messages: the run finds your notes by their titles."].join("\n\n");
  return [style, `Write one note and ${save(role.title, "an empty list")} Log no ideas: only the judge logs calls.`,
    "Saving the note is your last step. Then end your turn and send no messages: the run finds your note by its title."].join("\n\n");
}

export function anglesBrief(role: Role, run: AnglesRun, thisRun?: string): string {
  const pack = Object.entries(PACK_FILES).map(([file, what]) => `   - ${file}: ${what}`).join("\n");
  const lens = role.kind === "world" || role.kind === "trade";
  const guard = lens
    ? " It tells you how the owner wants to be served; it is not your question and hands you no holding or trade." : " Nothing on the page may repeat one.";
  const read = [
    `1. ${run.feedback}: the owner's feedback on the desk.${guard}`,
    `2. The evidence pack in ${run.evidenceDir}, taken once for the whole run:\n${pack}\n   Use it instead of calling account, market, macro, forced_flow or scoreboard; ${lens ? "use only market-data tools needed for your own lens's question alongside the pack." : "call every other desk tool you need."}`,
    ...(role.book ? [`3. ${join(run.evidenceDir, BOOK_FILE)}: ${lens ? "the captured weekly page, the desk's view and standing plans. Use only this captured material." : "the weekly page, the desk's view, the standing plans and recent activity."}`] : []),
    ...(role.kind === "judge" || role.kind === "review" ? [`4. ${join(run.evidenceDir, RECORDS_FILE)}: every warning sign and outside-calendar record the desk's view holds, with its id, and the business test and date of every single company at 3% of the portfolio or more.`] : []),
    ...(role.key === "long-view" ? [`3. ${join(run.evidenceDir, LONG_VIEW_PREVIOUS)}: your lens's last note, or on the first run a seed of dated world facts or a line saying there is none. Its numbers carry their dates: re-read at the source any number you quote as current.`] : []),
  ];
  return [
    `# Angles ${run.id}: ${role.persona}`,
    ROLE_LINES[role.kind](run.id),
    ...(lens ? ["This lens brief overrides AGENTS.md's startup rule: never call whats_new. Work from the captured pack plus market-data tools for your own question, and save your note as described below. Never call whats_new, read_notes, account, ladder, bet_card, scoreboard, log_idea, log_post, wild_list or price_watch, or any Coplora tool that reads conversations or tasks. Never read live chat activity or other lenses' notes. These restrictions also override tool suggestions in the persona below: leave its ladder ranking and bet_card odds to the judge and supply your own business and market-data evidence instead."] : []),
    `Run ID ${run.id}, started ${run.startedAt}.`,
    "## Read first, in this order",
    read.join("\n"),
    ...(role.kind === "judge" || role.kind === "review" ? ["## The question", run.question] : []),
    run.templates[role.key].trim(),
    ...(thisRun ? ["## This run", thisRun] : []),
    "## Your note",
    noteSection(role, run.id),
    "## Limits",
    LIMITS,
  ].join("\n\n") + "\n";
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const frontValue = (text: string, key: string) => {
  const line = new RegExp(`^${key}: (.+)$`, "m").exec(text)?.[1];
  try { const value: unknown = JSON.parse(line ?? ""); return typeof value === "string" ? value : undefined; } catch { return line; }
};
/** Notes are saved as `<time>--<title slug>.md`, so every note of a run carries its id in the name. The title must
 *  match exactly; the latest such note wins. */
export function anglesNoteFinder(notesDir: string, runId: string) {
  const key = slug(runId);
  return (title: string) => {
    const want = title.trim().toLowerCase();
    let found: string | undefined;
    for (const file of readdirSync(notesDir).filter(f => f.endsWith(".md") && f.includes(key)).sort()) {
      const text = frontValue(readFileSync(join(notesDir, file), "utf8").slice(0, 1000), "title");
      if (text?.trim().toLowerCase() === want) found = join(notesDir, file);
    }
    return found;
  };
}

/** The X and news notes of the last `days` days, newest first, one line each with the file to open. */
export const DIGEST_JOBS = ["xread", "voice-watch", "newswatch", "black-swan"];
export function newsDigest(notesDir: string, now: number, days = 7, limit = 80): string {
  const since = now - days * 86_400_000, rows: { at: number; line: string }[] = [];
  for (const file of readdirSync(notesDir).filter(f => f.endsWith(".md"))) {
    if (file.slice(0, 10) < new Date(since - 86_400_000).toISOString().slice(0, 10)) continue;
    const head = readFileSync(join(notesDir, file), "utf8").slice(0, 4000).split(/\n---\s*\n/)[0] ?? "";
    const job = frontValue(head, "job"), at = Date.parse(frontValue(head, "createdAt") ?? "");
    if (!job || !DIGEST_JOBS.includes(job) || !Number.isFinite(at) || at < since || at > now) continue;
    const title = frontValue(head, "title") ?? file, headline = frontValue(head, "headline");
    rows.push({ at, line: `- ${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC, ${job}: ${title}${headline ? `. ${headline}` : ""} (${join(notesDir, file)})` });
  }
  rows.sort((a, b) => b.at - a.at);
  const shown = rows.slice(0, limit);
  return [`# X and news notes, the ${days} days to ${new Date(now).toISOString().slice(0, 10)}`, "",
    rows.length ? "Newest first. Open a file for the whole note." : `No ${DIGEST_JOBS.join(", ")} notes in these days.`, "",
    ...shown.map(r => r.line), ...(rows.length > shown.length ? ["", `${rows.length - shown.length} older notes are not listed.`] : [])].join("\n") + "\n";
}

/** The text of LONG_VIEW_PREVIOUS: the long view note of the latest earlier run (the newest file when a run saved two),
 *  else the seed, else a first-run line. The current run's own note, a resumed run's included, is never its previous one. */
export function longViewPrevious(notesDir: string, seedFile: string, runId: string): string {
  const current = runId.slice(0, 16).toUpperCase();
  let best: { run: string; file: string } | undefined;
  for (const file of existsSync(notesDir) ? readdirSync(notesDir).filter(f => f.includes("--angle-") && f.endsWith("-long-view.md")).sort() : []) {
    const title = frontValue(readFileSync(join(notesDir, file), "utf8").slice(0, 1000), "title")?.trim() ?? "";
    const run = /^Angle (\d{4}-\d{2}-\d{2}T\d{2}-\d{2}) \/ long-view$/i.exec(title)?.[1]?.toUpperCase();
    if (run && run < current && (!best || run >= best.run)) best = { run, file };
  }
  if (best) return `# The long view's last note, from the Angles run ${best.run}\n\n${readFileSync(join(notesDir, best.file), "utf8").trim()}\n`;
  const seed = existsSync(seedFile) ? readFileSync(seedFile, "utf8").trim() : "";
  if (seed) return `# No earlier long view note: this is the first run. The seed of dated world facts follows. A research helper gathered its numbers, so re-read at the source any you quote as current.\n\n${seed}\n`;
  return "# No earlier long view note and no seed: this is the first run.\n";
}

/** A tool answer as a file agents can read: JSON spread over lines, with long texts (the owner file, the weekly page) pulled
 *  out under their own headings, because one long JSON line is cut off when read. */
export function readableEvidence(text: string): string {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return text.trim() + "\n"; }
  const sections: string[] = [];
  const pull = (v: unknown, path: string): unknown => {
    if (typeof v === "string") {
      if (v.length <= 1500 && !(v.length > 400 && v.includes("\n"))) return v;
      sections.push(`## ${path}\n\n${v.trim()}`);
      return `(below, under "## ${path}")`;
    }
    if (Array.isArray(v)) return v.map((x, i) => pull(x, `${path}[${i}]`));
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, pull(x, path ? `${path}.${k}` : k)]));
    return v;
  };
  return [JSON.stringify(pull(value, ""), null, 1), ...sections].join("\n\n") + "\n";
}

/** The page inside the judge's final note: from its first part to the end, with the five parts present in order. */
export function weeklyPage(note: string): { page: string } | { problem: string } {
  const body = note.replace(/^﻿?---\r?\n[\s\S]*?\r?\n---[ \t]*\r?\n/, "");
  const headings = markdownHeadings(body);
  const parts = headings.filter(h => h.level === 3 && (PAGE_PARTS as readonly string[]).includes(h.title));
  const found = parts.map(h => h.title);
  if (found.join("|") !== PAGE_PARTS.join("|")) return { problem: `its parts are ${found.length ? found.join(", ") : "missing"}; the page needs ${PAGE_PARTS.join(", ")}, once each and in that order` };
  // The page runs from its first part to the end of the last; a first- or second-level heading after that (the judge's
  // own checks, say) is not part of it.
  const after = headings.find(h => h.start > parts.at(-1)!.start && h.level <= 2)?.start ?? body.length;
  const rawPage = body.slice(parts[0]!.start, after);
  // A fence could carry structured blocks; the weekly page is prose and tables only.
  if (rawPage.split(/\r?\n/).some(line => /^\s*(```|~~~)/.test(line))) return { problem: "the page has a code fence, which the weekly page does not allow" };
  // Normalize every heading, including indented and setext headings: higher headings become fourth-level ones and
  // reserved section titles get a suffix.
  let page = "", offset = 0;
  for (const h of markdownHeadings(rawPage)) {
    const level = h.level <= 2 ? 4 : h.level;
    const title = ["now", "decided", "replaced"].includes(h.title.toLowerCase()) ? `${h.title} this week` : h.title;
    page += rawPage.slice(offset, h.start) + `${"#".repeat(level)} ${title}\n`;
    offset = h.end;
  }
  return { page: (page + rawPage.slice(offset)).trim() };
}

const section = (text: string, title: string) => {
  const headings = markdownHeadings(text), start = headings.find(h => h.level === 2 && h.title === title);
  if (!start) return [];
  const end = headings.find(h => h.start > start.start && h.level <= start.level)?.start ?? text.length;
  return text.slice(start.end, end).split(/\r?\n/).filter(l => l.trim());
};
/** Installs the weekly page to `<dataDir>/weekly/latest.md` and `<dataDir>/weekly/<date>.md`.
 *  Decided lines written during the week carry over; the page it replaces is named under Replaced. */
export function installWeeklyPage(
  dataDir: string,
  input: { runId: string; date: string; final: string; draft?: string; review?: string },
): { path: string } | { problem: string } {
  const result = weeklyPage(readFileSync(input.final, "utf8"));
  if ("problem" in result) return result;
  try {
    const existing = readWeeklyPage(dataDir);
    const previous = existing && !("unavailable" in existing) ? existing.text : "";
    const sources = [input.final, input.draft, input.review].filter((s): s is string => !!s);
    const before = /^ {2}- (.+)$/m.exec(/^---\r?\n([\s\S]*?)\r?\n---/.exec(previous)?.[1] ?? "")?.[1];
    const decided = [`- ${input.date}: the Angles run ${input.runId} wrote this page.`, ...section(previous, "Decided").filter(l => !/the Angles run .* wrote this page\.$/.test(l))];
    const replaced = [...(before ? [`- ${input.date}: the page before this one, ${before.replace(/^"|"$/g, "")}.`] : []), ...section(previous, "Replaced").filter(l => l !== "- Nothing yet.")];
    const text = ["---", "title: This week", `updated: ${input.date}`, "status: current", "first: true", "sources:", ...sources.map(s => `  - ${JSON.stringify(s)}`), "---", "",
      "## Now", "", result.page, "", "## Decided", "", ...decided, "", "## Replaced", "", ...(replaced.length ? replaced : ["- Nothing yet."]), ""].join("\n");
    const parsed = parseWeeklyDocument(text, `${WEEKLY_DIR}/${WEEKLY_LATEST_FILE}`);
    const parts = "unavailable" in parsed ? [] : markdownHeadings(parsed.now).filter(h => h.level === 3 && (PAGE_PARTS as readonly string[]).includes(h.title));
    if ("unavailable" in parsed || parsed.now.trim() !== result.page || parts.map(h => h.title).join("|") !== PAGE_PARTS.join("|")) {
      return { problem: "unavailable" in parsed ? `weekly page refused: ${parsed.unavailable}` : "weekly page did not preserve all five weekly parts whole, once each and in order" };
    }
    const path = writeWeeklyPageAtomic(dataDir, input.date, text);
    return { path };
  } catch (e) {
    return { problem: e instanceof Error ? e.message : "Weekly page could not be written." };
  }
}

type Status = "intent" | "working" | "done" | "missing" | "late" | "uncertain";
export type AgentRecord = { key: RoleKey | "final"; title: string; status: Status; conversation?: Conversation; note?: string; error?: string; since?: number; seenWorking?: boolean; unclear?: boolean; resent?: boolean };
export type NoticeResult = "accepted" | "accepted_without_reply_link" | "failed" | "uncertain";
/** What became of a failure notice: the lead's result, and the watch triage seat's when the lead's was not accepted. */
export type FailureNotice = { lead: NoticeResult; triage?: NoticeResult };
export type AnglesDeps = {
  client: Pick<CoploraClient, "start" | "send" | "list">;
  lead: Target;
  findNote(title: string): string | undefined;
  installPage(input: { final: string; draft?: string; review?: string }): { path: string } | { problem: string };
  applyChanges(input: { final: string }): { applied: string[]; refused: string[] };
  notifyFailure(text: string): Promise<NoticeResult>;
  /** The watch triage seat, told only when the lead's notice is not accepted. */
  notifyFallback?(text: string): Promise<NoticeResult>;
  now(): number;
  pause(ms: number): Promise<void>;
  signal: AbortSignal;
  pollMs?: number;
  minutes?: Partial<typeof MINUTES>;
};
const MINUTES = { lenses: 90, judge: 75, review: 60, final: 45 };
// A conversation never seen working may still be queued; after this long idle without a note it counts as missing.
const GRACE_MS = 15 * 60_000;
// The client's reason is one of its fixed strings; any other error message can carry request details, so it is never kept.
const failure = (what: string, error: unknown) => `${what} failed${error instanceof CoploraCallError ? `: ${error.reason}` : "."}`;
const waiting = (a: AgentRecord) => a.status === "working" || a.status === "uncertain";
// Part 2 goes to a judge left idle after its draft, and nothing else wakes it, so its state shows whether an uncertain send
// arrived: a delivered now:true send wakes it within minutes. Only when every read over this long showed it idle, with no
// page, is the send known not to have arrived and sent once more. A failed read or any other state leaves it uncertain.
const RESEND_IDLE_MS = 10 * 60_000;

const accepted = (r: NoticeResult) => r === "accepted" || r === "accepted_without_reply_link";
/** Tells the lead, and the fallback once when the lead's notice is not accepted. Never throws. */
export async function tellFailure(text: string, lead: (text: string) => Promise<NoticeResult>, fallback?: (text: string) => Promise<NoticeResult>): Promise<FailureNotice> {
  const first = await lead(text).catch((): NoticeResult => "uncertain");
  if (accepted(first) || !fallback) return { lead: first };
  return { lead: first, triage: await fallback(`The lead conversation could not be told (its notice was ${first}); pass this on to it.\n\n${text}`).catch((): NoticeResult => "uncertain") };
}
export function noticeLine(notice: FailureNotice): string {
  if (accepted(notice.lead)) return "the lead was told";
  if (notice.triage && accepted(notice.triage)) return `the lead's notice was ${notice.lead}, so the watch triage seat was told`;
  return `nobody was told: the lead's notice was ${notice.lead}${notice.triage ? ` and the watch triage seat's ${notice.triage}` : ", and no watch triage seat is configured"}`;
}

function lensSection(lenses: AgentRecord[]) {
  const missing = lenses.filter(a => a.status !== "done").map(a => a.key);
  return ["The lens notes:", ...lenses.filter(a => a.status === "done").map(a => `- ${a.key}: ${a.note}`),
    ...(missing.length ? [`Missing lenses, with no note by their deadline: ${missing.join(", ")}. Name them on the page and never invent their view.`] : [])].join("\n");
}

/** One run, start to finish. Every start and send happens once: an uncertain one is recorded, never repeated. The one
 *  exception is Part 2, sent once more only when the judge's state shows the first send never arrived (RESEND_IDLE_MS). */
export async function runAngles(run: AnglesRun, deps: AnglesDeps): Promise<{ ok: boolean; agents: AgentRecord[]; page?: string; notice?: FailureNotice }> {
  const { client, signal } = deps, minutes = { ...MINUTES, ...deps.minutes }, poll = deps.pollMs ?? 120_000;
  const roles = new Map(anglesRoles(run.id).map(role => [role.key, role]));
  const agents: AgentRecord[] = [];
  let changes: ReturnType<AnglesDeps["applyChanges"]> | undefined, notice: FailureNotice | undefined;
  const save = () => writeFileSync(join(run.dir, "state.json"), JSON.stringify({ id: run.id, startedAt: run.startedAt, agents, ...changes && { changes }, ...notice && { notice } }, null, 1) + "\n", { mode: 0o600 });

  const start = async (key: RoleKey, thisRun?: string) => {
    const role = roles.get(key)!, agent: AgentRecord = { key, title: role.title, status: "intent" };
    agents.push(agent); save();
    try {
      agent.conversation = await client.start({ ...role.engine, name: `Angles ${run.id} / ${key}`, text: anglesBrief(role, run, thisRun) }, signal);
      agent.status = "working";
    } catch (error) { agent.status = "uncertain"; agent.error = failure("Coplora start", error); }
    agent.since = deps.now(); save();
    return agent;
  };
  // An uncertain send to a known conversation is judged by what its state shows; see RESEND_IDLE_MS.
  const observe = async (agent: AgentRecord, resend: () => Promise<unknown>) => {
    let state: string | undefined;
    try { state = (await client.list(agent.conversation!, signal))?.state; } catch { /* counts as unclear below */ }
    if (state && state !== "unknown" && !turnEnded(state)) { Object.assign(agent, { status: "working", seenWorking: true }); return; }
    if (state !== "idle") { agent.unclear = true; return; }
    if (agent.unclear || agent.resent || deps.now() - agent.since! < RESEND_IDLE_MS) return;
    agent.resent = true; save();
    try { await resend(); Object.assign(agent, { status: "working", since: deps.now() }); }
    catch (error) { agent.error = failure("Coplora resend", error); }
  };
  const waitFor = async (group: AgentRecord[], limit: number, resend?: () => Promise<unknown>) => {
    const deadline = deps.now() + limit * 60_000;
    for (;;) {
      for (const agent of group.filter(waiting)) {
        const note = deps.findNote(agent.title);
        if (note) { Object.assign(agent, { status: "done", note }); continue; }
        if (agent.status === "uncertain" && agent.conversation && resend) { await observe(agent, resend); continue; }
        if (agent.status !== "working" || !agent.conversation) continue;
        try {
          const state = await client.list(agent.conversation, signal);
          if (state && !turnEnded(state.state)) agent.seenWorking = true;
          else if (agent.seenWorking || deps.now() - agent.since! >= GRACE_MS) {
            const late = deps.findNote(agent.title); // the note may land between the two reads
            Object.assign(agent, late ? { status: "done", note: late } : { status: "missing" });
          }
        } catch { /* an unreadable state is read again at the next poll */ }
      }
      save();
      if (!group.some(waiting) || signal.aborted) return;
      if (deps.now() >= deadline) {
        for (const agent of group) if (agent.status === "working") agent.status = "late";
        save(); return;
      }
      await deps.pause(poll);
    }
  };
  const fail = async (why: string) => {
    save();
    const summary = agents.map(a => `${a.key} ${a.status}${a.error ? ` (${a.error})` : ""}`).join(", ");
    notice = await tellFailure(`Angles ${run.id} stopped: ${why} Agents: ${summary}. Run record: ${join(run.dir, "state.json")}. Conversations still working were left open.`,
      deps.notifyFailure, deps.notifyFallback);
    save();
    return { ok: false, agents, notice };
  };
  // A resumed run keeps a draft or a review already saved, as it keeps lens notes, instead of starting a second judge or
  // reviewer. The judge's conversation comes from the earlier record, because Part 2 must reach the judge who drafted.
  const kept = (key: "judge" | "review") => {
    const title = roles.get(key)!.title, note = deps.findNote(title);
    if (!note) return undefined;
    const conversation = key === "judge" ? run.previous?.find(a => a.key === "judge")?.conversation : undefined;
    const agent: AgentRecord = { key, title, status: "done", note, ...conversation && { conversation } };
    agents.push(agent); save();
    return agent;
  };

  const lenses: AgentRecord[] = [];
  for (const key of LENSES) {
    // A resumed run keeps the notes its lenses already saved. Titles carry the run id, so a new run never finds one.
    const title = roles.get(key)!.title, saved = deps.findNote(title);
    if (!saved) { lenses.push(await start(key)); continue; }
    const agent: AgentRecord = { key, title, status: "done", note: saved };
    agents.push(agent); lenses.push(agent); save();
  }
  await waitFor(lenses, minutes.lenses);
  if (!lenses.some(a => a.status === "done")) return fail("no lens wrote its note.");
  const lensNotes = lensSection(lenses);

  const judge = kept("judge") ?? await start("judge", lensNotes);
  await waitFor([judge], minutes.judge);
  if (judge.status !== "done") return fail("the judge wrote no draft.");
  const judgeConversation = judge.conversation;
  if (!judgeConversation) return fail("the judge's conversation is unknown, so the review could not be sent to it.");

  const review = kept("review") ?? await start("review", `The judge's draft: ${judge.note}\n\n${lensNotes}`);
  await waitFor([review], minutes.review);
  if (review.status !== "done" || !review.note) {
    try {
      await client.send(deps.lead, `The Angles run ${run.id} stopped because the review failed (${review.status}); the weekly page was not installed. The old weekly page stays. Unreviewed draft: ${judge.note}.`, signal, { report: true });
    } catch (error) { return fail(`the review failed and the page was not installed, but the report to the lead failed: ${failure("Coplora send", error)}`); }
    save();
    return { ok: false, agents };
  }

  const partTwo = [`Angles ${run.id}, part 2.`, `The reviewer's note: ${review.note}.`,
    `Follow Part 2 of your brief now and save the page with the title exactly "${planTitle(run.id)}". Then end your turn.`].join("\n");
  const savedPage = deps.findNote(planTitle(run.id)); // a resumed run whose judge already saved the page only installs it
  const final: AgentRecord = { key: "final", title: planTitle(run.id), status: savedPage ? "done" : "intent", conversation: judgeConversation, ...savedPage && { note: savedPage } };
  agents.push(final); save();
  if (!savedPage) {
    try {
      await client.send(judgeConversation, partTwo, signal, { now: true });
      final.status = "working";
    } catch (error) { final.status = "uncertain"; final.error = failure("Coplora send", error); }
    final.since = deps.now(); save();
    await waitFor([final], minutes.final, () => client.send(judgeConversation,
      `${partTwo}\nThis is a second send, because the first one's delivery could not be confirmed. If you have already saved the page, just end your turn.`, signal, { now: true }));
  }
  // waitFor changes the status; read it through the record's type, not the narrowed one from the send above.
  if ((final as AgentRecord).status !== "done") return fail("the judge wrote no final page.");

  let installed: ReturnType<AnglesDeps["installPage"]>;
  try { installed = deps.installPage({ final: final.note!, draft: judge.note, review: review.note }); }
  catch { installed = { problem: "the weekly page could not be written" }; }
  // Desk view changes follow only an installed page: a refused page means the final note itself is in doubt.
  if ("path" in installed) {
    try { changes = deps.applyChanges({ final: final.note! }); }
    catch { changes = { applied: [], refused: ["The desk view changes stopped on an unexpected error."] }; }
    save();
  }
  const changeLines = !changes ? ["Desk view changes: not applied, because the page was not installed."]
    : !changes.applied.length && !changes.refused.length ? ["Desk view changes: none asked."]
    : [...changes.applied.length ? [`Desk view changes applied: ${changes.applied.join(" ")}`] : [], ...changes.refused.length ? [`Desk view changes not applied: ${changes.refused.join(" ")}`] : []];
  const missing = lenses.filter(a => a.status !== "done").map(a => a.key);
  try {
    await client.send(deps.lead, [
      "path" in installed ? `The Angles run ${run.id} finished and installed the weekly page (${installed.path}). Information only; no order is authorized. Read it, then decide what the owner should hear and when.`
        : `The Angles run ${run.id} finished, but the weekly page was not installed: ${installed.problem}. Fix the note or install it by hand, then decide what the owner should hear.`,
      `Page: ${final.note}`, `Draft: ${judge.note}`, `Review: ${review.note}`,
      `Missing lenses: ${missing.join(", ") || "none"}`, ...changeLines].join("\n"), signal, { report: true });
  } catch (error) { return fail(`the page is saved, but the report to the lead failed: ${failure("Coplora send", error)}`); }
  save();
  return "path" in installed ? { ok: true, agents, page: installed.path } : { ok: false, agents };
}

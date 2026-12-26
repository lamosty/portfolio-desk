import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { readJournal } from "./idea-journal";
import { deskTimeZone } from "./config";
import { callCheck, readNotes, validCheckNoteFile } from "./store";
import { readWhyReadState, saveWhyReadState, type WhyReadRow } from "./why-read";

export type WhyCheckContext = {
  date: string; row: WhyReadRow; ids: string[]; readAt: string;
  whyNotes: string[]; dueAt: string; writerEngine: "claude"; reviewerEngine: "codex";
  checkNote?: string;
};
const localDay = (now: string) => new Intl.DateTimeFormat("en-CA", { timeZone: deskTimeZone(), year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now));

/** Caller holds leaders-state.lock. Reserve capacity before starting a model, including failures. */
export function claimWhyChecks(dataDir: string, now: string): WhyCheckContext[] {
  const state = readWhyReadState(dataDir), date = localDay(now), file = join(dataDir, "leaders", "why-check-runs.json");
  const ledger = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { version: 1, nights: {} };
  if (ledger.version !== 1 || !ledger.nights || typeof ledger.nights !== "object") throw new Error("Invalid price-check ledger.");
  const night: string[][] = ledger.nights[date] ?? [];
  if (!Array.isArray(night) || night.some(ids => !Array.isArray(ids) || ids.some(id => typeof id !== "string"))) throw new Error("Invalid price-check night.");
  const rows = new Map<string, WhyCheckContext>();
  for (const [id, item] of Object.entries(state.items)) {
    if (item.status !== "done" || item.verdict?.reason !== "found" || item.verdict.business !== "holds"
      || !item.check || item.check.status === "done" || !item.row || !item.lastReadAt || night.flat().includes(id)) continue;
    const row = item.row, key = `${row.kind}:${row.key}:${row.direction}`;
    const ctx = rows.get(key) ?? { date, row, ids: [], readAt: item.lastReadAt, whyNotes: item.notePaths ?? [],
      dueAt: item.check.dueAt ?? now, writerEngine: "claude", reviewerEngine: "codex" };
    ctx.ids.push(id); rows.set(key, ctx);
  }
  const selected = [...rows.values()].sort((a, b) => Number(b.row.held) - Number(a.row.held)
    || Number(b.row.watchlist) - Number(a.row.watchlist) || a.readAt.localeCompare(b.readAt) || a.row.key.localeCompare(b.row.key))
    .slice(0, Math.max(0, 3 - night.length));
  if (!selected.length) return [];
  ledger.nights[date] = [...night, ...selected.map(c => c.ids)];
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(ledger) + "\n", { mode: 0o600, flag: "wx" }); renameSync(tmp, file);
  for (const ctx of selected) for (const id of ctx.ids) state.items[id]!.check!.status = "checking";
  saveWhyReadState(dataDir, state);
  return selected;
}

export const whyCheckTitle = (ctx: WhyCheckContext, review = false) => `${review ? "Price review" : "Price check"}: ${ctx.row.name} ${ctx.row.direction}, ${ctx.date}`;

/** Only this run's published notes and a durable reviewed idea can complete a pair. */
export function completeWhyCheck(dataDir: string, job: string, file: string, published: string[], terminal: string) {
  const ctx: WhyCheckContext = JSON.parse(readFileSync(file, "utf8"));
  const review = job === "why-review", prefix = review ? "WHY_REVIEW: " : "WHY_CHECK: ";
  if (!terminal.startsWith(prefix)) throw new Error("Missing price-check machine hand-off; stage remains checking.");
  const result = JSON.parse(terminal.slice(prefix.length));
  if (!validCheckNoteFile(result.note) || !published.includes(`notes/${result.note}`)) throw new Error("Price-check note was not published by this run.");
  const notes = readNotes(dataDir), note = notes.find(n => n.file === result.note);
  const engine = review ? ctx.reviewerEngine : ctx.writerEngine;
  if (!note || note.job !== job || note.source !== "background" || note.title !== whyCheckTitle(ctx, review)
    || !note.model?.toLowerCase().startsWith(`${engine} /`) || ctx.row.symbol && !note.symbols.includes(ctx.row.symbol)) throw new Error("Price-check note metadata does not match the frozen row and engine.");
  if (!review) {
    if (!note.symbols.length || (ctx.row.held || ctx.row.direction === "buy") && !note.ladderView) throw new Error("Price-check writer is missing its instrument or ladder view.");
    ctx.checkNote = result.note;
    const tmp = `${file}.${crypto.randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify(ctx) + "\n", { mode: 0o600, flag: "wx" }); renameSync(tmp, file);
    return;
  }
  const check = notes.find(n => n.file === ctx.checkNote), journal = readJournal(dataDir);
  if (journal.integrity.length) throw new Error("Idea journal unavailable; price check retained.");
  const idea = journal.ideas.find(i => i.id === result.ideaId);
  if (!idea || !check || idea.source !== "background" || (idea.origin ?? "desk") !== "desk"
    || idea.check !== check.file || idea.review !== note.file || !["agree", "disagree"].includes(idea.verdict ?? "")
    || !idea.model?.toLowerCase().startsWith(`${ctx.reviewerEngine} /`) || !idea.tape
    || /^(buy|add|sell|trim)$/i.test(idea.action) && (!Number.isFinite(idea.sizePctNav) || idea.sizePctNav! <= 0 || !idea.invalidation?.trim() && !idea.exitPrice)
    || !note.ideaIds?.includes(idea.id)
    || callCheck(idea, file => notes.find(n => n.file === file)).state === "not_checked") throw new Error("Price-check reviewed idea is incomplete.");
  const state = readWhyReadState(dataDir);
  for (const id of ctx.ids) {
    const item = state.items[id];
    // A newer research verdict cannot accidentally inherit an older pair.
    if (!item || item.lastReadAt !== ctx.readAt || item.check?.status !== "checking") continue;
    const { lastFailure: _, ...open } = item.check;
    item.check = { ...open, status: "done", checkNote: check.file, reviewNote: note.file, verdict: idea.verdict, ideaIds: [idea.id] };
  }
  saveWhyReadState(dataDir, state);
}

/** Caller holds leaders-state.lock. A pair run that failed before its model started (scripts/run-job.sh) keeps
 * its flag at checking and names why on the flag's stage, which the morning read shows. */
export function failWhyCheck(dataDir: string, job: string, file: string, reason: string, at: string) {
  if (job !== "why-check" && job !== "why-review") throw new Error("Unknown price-check job.");
  const ctx: WhyCheckContext = JSON.parse(readFileSync(file, "utf8"));
  const state = readWhyReadState(dataDir);
  for (const id of ctx.ids) {
    const item = state.items[id];
    if (!item || item.lastReadAt !== ctx.readAt || item.check?.status !== "checking") continue;
    item.check = { ...item.check, lastFailure: { at, job, reason: reason.replace(/\s+/g, " ").trim().slice(0, 300) } };
  }
  saveWhyReadState(dataDir, state);
}

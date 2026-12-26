import { assertJobNoteAuthority, jobBaseline, ownerReplyAuthorized } from "../job-publication";
import { config } from "../config";
import { searchArchive, type ArchiveSearch } from "../archive";
import { readIdeas, readNotes, writeNote, type Note } from "../store";
import { noteInputWitness } from "../idea-journal";
import { noteBodySchema } from "../note-fields";


// ---------- notes / what's new ----------

export function writeNoteTool(args: { title: string; body: string; symbols?: string[]; sources?: string[]; source?: string } & Pick<Note, "model" | "job" | "persona" | "ideaIds" | "bookImpact" | "headline" | "xItems" | "betCardChoice" | "ladderView">) {
  noteBodySchema.parse(args.body);
  const baseline = jobBaseline(config().dataDir);
  assertJobNoteAuthority(args, baseline, baseline?.liveDataDir ?? config().dataDir);
  if (args.ideaIds?.length) {
    const known = new Set(readIdeas().map((i) => i.id));
    const unknown = args.ideaIds.filter((id) => !known.has(id));
    if (unknown.length) throw new Error(`Unknown ideaIds: ${unknown.join(", ")}`);
  }
  const n = writeNote({ title: args.title, body: args.body, symbols: (args.symbols ?? []).map((s) => s.toUpperCase()), sources: args.sources ?? [], source: args.source ?? (baseline && !ownerReplyAuthorized(baseline, baseline.liveDataDir ?? config().dataDir) ? "background" : "interactive"),
    model: args.model, job: args.job ?? baseline?.job, persona: args.persona, ideaIds: args.ideaIds,
    ...(args.bookImpact !== undefined ? { bookImpact: args.bookImpact } : {}), ...(args.headline !== undefined ? { headline: args.headline } : {}), ...(args.xItems !== undefined ? { xItems: args.xItems } : {}),
    ...(args.betCardChoice !== undefined ? { betCardChoice: args.betCardChoice } : {}),
    ...(args.ladderView !== undefined ? { ladderView: args.ladderView } : {}) });
  return { saved: n.file, ...(n.metadataUpdatedAt ? { metadataUpdated: true } : {}) };
}

export function readNotesTool(args: ArchiveSearch & { source: "archive" }): ReturnType<typeof searchArchive>;
export function readNotesTool(args: ArchiveSearch & { source?: "live" }): { notes: Note[] };
export function readNotesTool(args: ArchiveSearch & { source?: "live" | "archive" }): ReturnType<typeof searchArchive> | { notes: Note[] };
export function readNotesTool(args: ArchiveSearch & { source?: "live" | "archive" }) {
  if (args.source === "archive") return searchArchive(args);
  if (args.kind || args.model) throw new Error("kind/model filters require source=archive.");
  let notes = readNotes();
  if (args.since) notes = notes.filter((n) => n.createdAt >= args.since!);
  if (args.until) notes = notes.filter((n) => n.createdAt <= (/^\d{4}-\d{2}-\d{2}$/.test(args.until!) ? `${args.until}T23:59:59.999Z` : args.until!));
  if (args.symbol) notes = notes.filter((n) => n.symbols.includes(args.symbol!.toUpperCase()));
  if (args.query) {
    const query = args.query.toLowerCase(), file = query.replace(/^notes\//, "");
    const linked = notes.filter(n => [n.file, ...(n.previousFiles ?? [])].some(name => name.toLowerCase() === file));
    // A filename link selects its report, even if other notes mention that filename.
    notes = linked.length ? linked : notes.filter(n => `${n.title}\n${n.body}`.toLowerCase().includes(query));
  }
  return { notes: notes.slice(-(args.limit ?? 5)).reverse().map(n => { const witness = noteInputWitness(config().dataDir, n); return { ...n, ...(witness ? { sourceNote: witness } : {}) }; }) };
}

/**
 * Legacy note preview for callers that need an individual clipped note. The bounded whats_new
 * projection below counts omissions against the original body, while detail returns it whole.
 */
export function clipNote(n: Pick<Note, "title" | "source" | "body">): string {
  const max = n.source === "background" ? 4000 : 1500;
  return n.body.length > max ? `${n.body.slice(0, max)}… [clipped: read_notes with query ${JSON.stringify(n.title)} returns the whole note]` : n.body;
}

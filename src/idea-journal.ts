import { constants, existsSync, mkdirSync, openSync, closeSync, fstatSync, lstatSync, readFileSync, writeFileSync, appendFileSync, fsyncSync, unlinkSync, rmdirSync } from "node:fs";
import { join, resolve, parse } from "node:path";
import { isRetainedOwnerInput, ownerTelegramChatId, type ThreadMessage } from "./telegram";
import { digest, latestDecisions, normalizeDecision, type Decision, type OwnerAgreement } from "./price-watch-model";
import { readNotes, parseNoteMetadataUpdate, noteMetadataMatches, type Note } from "./store";
import type { Discussion } from "./idea-page-metadata";

export type Receipt = { journalKind: "poll_claim" | "poll_result" | "publication_commit" | "enqueue" | "preparation" | "delivery_claim" | "terminal"; id: string; at: string; [key: string]: unknown };
export type Journal = { ideas: Decision[]; receipts: Receipt[]; integrity: string[] };
const reserved = (row: Record<string, unknown>) => row.journalKind !== undefined || row.publicationId !== undefined;
export function safeRoot(root: string) {
  const absolute = resolve(root), parts = absolute.slice(parse(absolute).root.length).split("/").filter(Boolean);
  let p = parse(absolute).root;
  for (const part of parts) { p = join(p, part); const s = lstatSync(p); if (!s.isDirectory() || s.isSymbolicLink()) throw new Error(`Journal root must use real directories: ${p} (requested root: ${absolute}). On macOS /tmp and /var are links; use a real folder such as ~/.oml-desk.`); }
  return absolute;
}
function fileDescriptor(file: string, flags: number) {
  const fd = openSync(file, flags | constants.O_NOFOLLOW, 0o600), s = fstatSync(fd);
  if (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid?.()) { closeSync(fd); throw new Error("Journal file is not an owned regular file."); }
  return fd;
}
export function ownedText(file: string) {
  safeRoot(resolve(file, ".."));
  const fd = fileDescriptor(file, constants.O_RDONLY);
  try { return readFileSync(fd, "utf8"); } finally { closeSync(fd); }
}
export function journalText(root: string) {
  const file = join(safeRoot(root), "ideas.jsonl");
  if (!existsSync(file)) return "";
  const fd = fileDescriptor(file, constants.O_RDONLY);
  try { return readFileSync(fd, "utf8"); } finally { closeSync(fd); }
}
export function decodeJournal(text: string): Journal {
  const ideas: Decision[] = [], receipts: Receipt[] = [], integrity: string[] = [];
  const pending = new Map<string, { row: Decision; line: string }[]>();
  const committed = new Set<string>();
  let legacyTail: Decision | undefined;
  const lines = text.split("\n");
  if (text && !text.endsWith("\n")) {
    integrity.push("incomplete_tail");
    const tail = lines.pop()!;
    // Old hand-imported complete ordinary JSON remains readable, never writable
    // or consent-bearing until its delimiter is repaired explicitly.
    try { const old = JSON.parse(tail); if (typeof old.id === "string" && !old.journalKind && !old.publicationId && !old.watchIdentity && !old.ownerAgreement) legacyTail = old; } catch { /* Incomplete data remains excluded. */ }
  }
  for (const line of lines.filter(Boolean)) {
    let row: Decision | Receipt;
    try { row = JSON.parse(line); if (!row || typeof row !== "object" || typeof row.id !== "string") throw new Error(); }
    catch { integrity.push("invalid_record"); continue; }
    if ("journalKind" in row) {
      const receipt = row as Receipt;
      if (!["poll_claim", "poll_result", "publication_commit", "enqueue", "preparation", "delivery_claim", "terminal"].includes(receipt.journalKind)) { integrity.push("unknown_receipt"); continue; }
      if (receipt.journalKind === "publication_commit") {
        const batch = pending.get(receipt.id) ?? [];
        if (committed.has(receipt.id) || receipt.count !== batch.length || receipt.hash !== digest(batch.map(b => b.line + "\n").join(""))) { integrity.push("invalid_publication_commit"); continue; }
        ideas.push(...batch.map(b => b.row)); pending.delete(receipt.id); committed.add(receipt.id);
      }
      receipts.push(receipt);
    } else if (row.publicationId) {
      if (committed.has(row.publicationId)) { integrity.push("record_after_commit"); continue; }
      const batch = pending.get(row.publicationId) ?? []; batch.push({ row, line }); pending.set(row.publicationId, batch);
    } else ideas.push(row);
  }
  if (pending.size) integrity.push("uncommitted_publication");
  if (legacyTail) ideas.push(legacyTail);
  return { ideas, receipts, integrity };
}
export function readJournal(root: string) { return decodeJournal(journalText(root)); }
export function requireJournalIntegrity(journal: Journal) { if (journal.integrity.length) throw new Error("Idea journal needs integrity repair; no records appended."); }
export class JournalBusyError extends Error { constructor() { super("Idea journal is busy."); } }

/** Temporary exclusive lock. Unknown/dead leases require repair; never steal by age. */
export function withJournalLock<T>(root: string, fn: () => T): T {
  root = safeRoot(root);
  const lock = join(root, "ideas.lock"), nonce = crypto.randomUUID();
  try { mkdirSync(lock, { mode: 0o700 }); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new JournalBusyError(); throw e; }
  const inode = lstatSync(lock).ino;
  let ownerIdentity: { ino: number; dev: number } | undefined;
  try {
    const owner = fileDescriptor(join(lock, "owner.json"), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);
    ownerIdentity = fstatSync(owner);
    try { writeFileSync(owner, JSON.stringify({ pid: process.pid, nonce })); fsyncSync(owner); } finally { closeSync(owner); }
    return fn();
  } finally {
    const current = lstatSync(lock);
    if (!current.isSymbolicLink() && current.ino === inode && current.uid === process.getuid?.()) {
      if (ownerIdentity) {
        const s = lstatSync(join(lock, "owner.json"));
        if (s.isFile() && s.nlink === 1 && s.uid === process.getuid?.() && s.ino === ownerIdentity.ino && s.dev === ownerIdentity.dev) unlinkSync(join(lock, "owner.json"));
      }
      rmdirSync(lock);
    }
  }
}
export async function withJournalLockAsync<T>(root: string, signal: AbortSignal, fn: () => T, waitMs = 2000): Promise<T> {
  const end = performance.now() + Math.min(2000, Math.max(0, waitMs));
  while (true) {
    signal.throwIfAborted();
    try { return withJournalLock(root, () => { signal.throwIfAborted(); return fn(); }); }
    catch (e) { if (!(e instanceof JournalBusyError) || performance.now() >= end) throw e; }
    await new Promise<void>(r => { const finish = () => { clearTimeout(t); signal.removeEventListener("abort", finish); r(); }; const t = setTimeout(finish, Math.min(50, Math.max(0, end - performance.now()))); signal.addEventListener("abort", finish, { once: true }); if (signal.aborted) finish(); });
  }
}
/** Call only inside withJournalLock. No arbitrary model delta is accepted here. */
export function appendJournalRows(root: string, rows: (Decision | Receipt)[]) {
  requireJournalIntegrity(readJournal(root));
  const fd = fileDescriptor(join(root, "ideas.jsonl"), constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT);
  try { appendFileSync(fd, rows.map(row => JSON.stringify(row) + "\n").join("")); fsyncSync(fd); } finally { closeSync(fd); }
  const directory = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(directory); } finally { closeSync(directory); }
}
export function receipt(kind: Receipt["journalKind"], fields: Record<string, unknown>, now = Date.now()): Receipt { return { ...fields, journalKind: kind, id: typeof fields.id === "string" ? fields.id : crypto.randomUUID(), at: new Date(now).toISOString() }; }
export type OwnerInputWitness = { words: string; time: string; evidence: OwnerAgreement["evidence"] };
/** A copied page reply remains page input even when cited through an interactive note. */
function retainedOwnerTransport(m: ThreadMessage | null | undefined, chatId = ownerTelegramChatId()): m is ThreadMessage {
  return !!m && typeof m === "object" && !m.forwarded && !m.readError && isRetainedOwnerInput(m, chatId);
}
/** Witness to retained input only: the caller still has to establish agreement to the current terms. */
export function ownerInputWitnesses(root: string, messages: ThreadMessage[], chatId = ownerTelegramChatId()): OwnerInputWitness[] {
  // Page input shares memory, but is not a Telegram transport witness for orders/alarms.
  const eligible = (m: ThreadMessage) => retainedOwnerTransport(m, chatId) && typeof m.text === "string" && !!m.text.trim() && m.text.length <= 2000 && typeof m.time === "string" && m.time.length <= 160 && Number.isFinite(Date.parse(m.time));
  const candidates = messages.filter(eligible);
  if (!candidates.length) return [];
  let raw: string;
  try { raw = ownedText(join(root, "telegram", "thread.jsonl")); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
  const retained: ThreadMessage[] = raw.split("\n").filter(Boolean).flatMap(l => { try { return [JSON.parse(l)]; } catch { return []; } });
  const seen = new Set<string>();
  return candidates.flatMap(m => {
    const digestValue = digest(m.text), key = JSON.stringify([m.time, digestValue]);
    if (seen.has(key) || retained.filter(r => r && eligible(r) && r.time === m.time && r.text === m.text).length !== 1) return [];
    seen.add(key);
    return [{ words: m.text, time: m.time, evidence: { kind: "telegram" as const, reference: m.time, digest: digestValue } }];
  });
}
export function verifyOwnerEvidence(root: string, agreement: OwnerAgreement) {
  const e = agreement.evidence;
  if (!e || !["telegram", "note"].includes(e.kind) || e.reference.length > 160) throw new Error("Owner agreement evidence is unavailable.");
  let file: string;
  if (e.kind === "note") {
    if (!/^[a-zA-Z0-9_.-]+\.md$/.test(e.reference)) throw new Error("Owner agreement evidence is unavailable.");
    file = join(root, "notes", e.reference);
  } else file = join(root, "telegram", "thread.jsonl");
  safeRoot(resolve(file, ".."));
  const fd = fileDescriptor(file, constants.O_RDONLY);
  let text: string;
  try { text = readFileSync(fd, "utf8"); } finally { closeSync(fd); }
  if (e.kind === "note") {
    const metadata = text.match(/^---\n([\s\S]*?)\n---\n/), createdAt = metadata?.[1]?.match(/^createdAt: (.+)$/m)?.[1];
    // A desk note's creation is not the owner event. Old/undated notes cannot
    // borrow a caller's fresh timestamp; corroborate the actual retained input.
    if (digest(text) !== e.digest || !metadata || !/^source: interactive$/m.test(metadata[1]!) || !createdAt || !Number.isFinite(Date.parse(createdAt))
      || Date.parse(createdAt) < Date.parse(agreement.agreedAt) || !text.includes(agreement.words)) throw new Error("Owner agreement evidence does not match.");
    let retained: string;
    try { retained = ownedText(join(root, "telegram", "thread.jsonl")); } catch { throw new Error("Retained owner decision is unavailable."); }
    const rows = retained.split("\n").filter(Boolean).flatMap(l => { try { return [JSON.parse(l)]; } catch { return []; } });
    if (rows.filter(m => retainedOwnerTransport(m) && m.time === agreement.agreedAt && m.text === agreement.words).length !== 1) throw new Error("Retained owner decision does not match.");
  } else {
    const rows = text.split("\n").filter(Boolean).flatMap(l => { try { return [JSON.parse(l)]; } catch { return []; } });
    const matches = rows.filter(m => retainedOwnerTransport(m) && m.time === e.reference && m.time === agreement.agreedAt && digest(m.text) === e.digest && m.text === agreement.words);
    if (matches.length !== 1) throw new Error("Owner agreement evidence does not match.");
  }
}
/** Only a canonical current immutable revision can supply an analyst discussion witness. */
export function noteInputWitness(root: string, note: Pick<Note, "file" | "revision">, observedAt = Date.now()) {
  if (!/^[A-Za-z0-9_.-]+\.md$/.test(note.file) || !Number.isSafeInteger(note.revision) || note.revision! < 1) return;
  const current = readNotes(root).find(n => n.file === note.file);
  if (!current || current.revision !== note.revision || !Number.isFinite(observedAt) || !Number.isFinite(Date.parse(current.createdAt)) || Date.parse(current.createdAt) > observedAt
    || current.metadataUpdatedAt && (!Number.isFinite(Date.parse(current.metadataUpdatedAt)) || Date.parse(current.metadataUpdatedAt) > observedAt)) return;
  const text = ownedText(join(root, "notes", note.file));
  const front = text.match(/^---\n([\s\S]*?)\n---\n/);
  if (!front || front[1]!.match(/^revision: (\d+)$/m)?.[1] !== String(note.revision)) return;
  return { file: note.file, revision: note.revision!, digest: digest(text) };
}
export function verifyDiscussion(root: string, idea: Decision, discussion: Discussion, observedAt = Date.parse(idea.createdAt)) {
  const witness = noteInputWitness(root, discussion.sourceNote, observedAt);
  if (!witness || witness.file !== discussion.sourceNote.file || witness.revision !== discussion.sourceNote.revision || witness.digest !== discussion.sourceNote.digest) throw new Error("Discussion must name a current note revision and digest.");
  const current = readNotes(root).find(n => n.file === witness.file);
  const text = ownedText(join(root, "notes", witness.file)), front = text.match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? "";
  const values = (key: string): string[] => { try { const a = JSON.parse(front.match(new RegExp(`^${key}: (.+)$`, "m"))?.[1] ?? "[]"); return Array.isArray(a) && a.every(v => typeof v === "string") ? a : []; } catch { return []; } };
  const linked = (symbols: string[], ids: string[]) => symbols.includes(idea.symbol) || ids.includes(idea.id) || !!idea.rootId && ids.includes(idea.rootId);
  if (linked(values("symbols"), values("ideaIds"))) return;
  // Sidecar linkage is accepted only when an actual runner commit binds its bytes.
  for (const receipt of readJournal(root).receipts) if (receipt.journalKind === "publication_commit" && Array.isArray(receipt.notes)) {
    for (const entry of receipt.notes as { file?: string; hash?: string }[]) {
      if (!entry.file || !/^[A-Za-z0-9_.-]+\.note-meta\.json$/.test(entry.file)) continue;
      const raw = ownedText(join(root, "notes", entry.file));
      if (digest(raw) !== entry.hash) continue;
      const update = parseNoteMetadataUpdate(raw);
      if (update?.noteFile === witness.file && current && noteMetadataMatches(current, update) && linked(current.symbols, current.ideaIds ?? []) && linked(update.metadata.symbols, update.metadata.ideaIds ?? [])) return;
    }
  }
  throw new Error("Discussion note is not linked to this current idea or symbol.");
}
export function validateIdeaDelta(root: string, live: Decision[], delta: Decision[]): Decision[] {
  const out: Decision[] = [], ids = new Set(live.map(i => i.id));
  for (const input of delta) {
    if (!input || typeof input.id !== "string" || reserved(input as unknown as Record<string, unknown>) || ids.has(input.id)) throw new Error("Invalid or runner-owned draft record; draft retained.");
    const heads = latestDecisions([...live, ...out]);
    const previous = input.amends ? [...live, ...out].find(i => i.id === input.amends) : undefined;
    const head = previous && heads.find(i => (i.rootId ?? i.id) === (previous.rootId ?? previous.id));
    if (input.amends && (!head || head.id !== input.amends)) throw new Error("Amendment must name the latest live decision; draft retained.");
    const { watchIdentity: ignored, rootId: suppliedRoot, ...fields } = input;
    if (suppliedRoot && suppliedRoot !== (head?.rootId ?? head?.id)) throw new Error("Invalid decision root; draft retained.");
    const normalized = normalizeDecision({ ...fields, ...(head ? { rootId: head.rootId ?? head.id } : {}) }, head, a => verifyOwnerEvidence(root, a));
    for (const discussion of normalized.discussions ?? []) verifyDiscussion(root, normalized, discussion);
    out.push(normalized); ids.add(input.id);
  }
  return out;
}

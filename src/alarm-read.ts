// Listener-owned private state. No shared journal record kinds and no import-time adoption.
import { constants, openSync, closeSync, fsyncSync, mkdirSync, renameSync, writeFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { ownedText, readJournal, requireJournalIntegrity, safeRoot } from "./idea-journal";
import { digest, type TriggerPacket } from "./price-watch-model";

export const ALARM_USAGE_UNKNOWN = "No read: usage couldn't be checked. Reply here to get one.";
export const ALARM_USAGE_SHORT = "no read, usage is short";
export type AlarmAdmission = { version: 1; generation: string; chatId: string };
export type AlarmTurn = { id: string; batchId: string; messageId: number; acceptedAt: string; alarmText: string; packets: TriggerPacket[];
  status: "queued" | "claimed" | "prepared" | "delivery_intent" | "delivered" | "failed" | "uncertain";
  answerText?: string; answerMessageId?: number; reason?: string; completionLine?: string; updatedAt: string };
type State = { version: 1; admission: AlarmAdmission; turns: AlarmTurn[] };
const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";
function directory(root: string) {
  const parent = safeRoot(root), dir = join(parent, "telegram");
  try { mkdirSync(dir, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  safeRoot(dir);
  if (lstatSync(dir).uid !== process.getuid?.()) throw new Error("Alarm read directory is not owned.");
  return dir;
}
const instant = (v: unknown): v is string => typeof v === "string" && v.length <= 64 && Number.isFinite(Date.parse(v));
const label = (v: unknown): v is string => typeof v === "string" && !!v.trim() && v.length <= 160;
function validTurn(t: unknown): t is AlarmTurn {
  const v = t as AlarmTurn | undefined;
  return !!v && typeof v.id === "string" && /^[a-f0-9]{64}$/.test(v.id) && label(v.batchId)
    && Number.isSafeInteger(v.messageId) && v.messageId > 0 && instant(v.acceptedAt) && instant(v.updatedAt)
    && typeof v.alarmText === "string" && !!v.alarmText.trim() && v.alarmText.length <= 4096
    && ["queued", "claimed", "prepared", "delivery_intent", "delivered", "failed", "uncertain"].includes(v.status)
    && (v.answerText === undefined || typeof v.answerText === "string" && !!v.answerText.trim() && v.answerText.length <= 4096)
    && (!["prepared", "delivery_intent", "delivered"].includes(v.status) || typeof v.answerText === "string")
    && (v.answerMessageId === undefined || Number.isSafeInteger(v.answerMessageId) && v.answerMessageId > 0)
    && (v.status !== "delivered" || v.answerMessageId !== undefined)
    && (v.completionLine === undefined || typeof v.completionLine === "string" && v.completionLine.length <= 4096)
    && (v.reason === undefined || typeof v.reason === "string" && /^[a-z_]{1,100}$/.test(v.reason))
    && Array.isArray(v.packets) && v.packets.length > 0 && v.packets.length <= 3
    && v.packets.every(p => p && label(p.key) && label(p.decision?.symbol) && label(p.decision?.action));
}
function validateState(state: State) {
  if (!state || state.version !== 1 || state.admission?.version !== 1 || !label(state.admission.generation) || !label(state.admission.chatId) || !Array.isArray(state.turns)
    || state.turns.some(t => !validTurn(t) || t.id !== digest(JSON.stringify([t.batchId, state.admission.chatId, t.messageId])))
    || new Set(state.turns.map(t => t.id)).size !== state.turns.length) throw new Error("Alarm read state is invalid.");
  return state;
}
function read(root: string): State | undefined {
  let raw: string;
  try { raw = ownedText(join(safeRoot(root), "telegram", "alarm-reads.json")); } catch (e) { if (missing(e)) return; throw e; }
  return validateState(JSON.parse(raw));
}
function write(root: string, state: State) {
  validateState(state);
  const dir = directory(root), file = join(dir, "alarm-reads.json"), tmp = file + "." + crypto.randomUUID();
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, JSON.stringify(state)); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, file);
  for (const path of [dir, safeRoot(root)]) {
    const d = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(d); } finally { closeSync(d); }
  }
}
/** Call only after the adopted listener owns listener.lock and passes its startup checks.
 * Keeping the generation across restarts admits interrupted new receipts, never old history. */
export function adoptAlarmReads(root: string, chatId: string): AlarmAdmission {
  let state = read(root);
  if (state && state.admission.chatId !== chatId) throw new Error("Alarm read chat changed; explicit adoption repair required.");
  if (!state) { state = { version: 1, admission: { version: 1, generation: crypto.randomUUID(), chatId }, turns: [] }; write(root, state); }
  let changed = false;
  for (const turn of state.turns) {
    // Never regenerate or automatically repeat an ambiguous generation/send after a crash.
    if (turn.status === "claimed") {
      turn.status = "prepared"; turn.reason = "interrupted_generation_no_retry";
      turn.answerText = turn.completionLine = "No read: the previous attempt was interrupted. Reply here to get one."; changed = true;
    } else if (turn.status === "delivery_intent") {
      turn.status = "uncertain"; turn.reason = "interrupted_send_no_automatic_replay";
      turn.completionLine = "The read may have reached you on Telegram. Reply here to get one."; changed = true;
    }
  }
  if (changed) { for (const turn of state.turns) if (turn.reason?.startsWith("interrupted_")) turn.updatedAt = new Date().toISOString(); write(root, state); }
  return { ...state.admission };
}
/** Explicit capability from the adopted listener, carried in the SAME durable acceptance row. */
export function alarmReadAcceptance(admission: AlarmAdmission | undefined, chatId: string, packets: TriggerPacket[]) {
  return admission?.version === 1 && admission.chatId === chatId ? { alarmRead: { ...admission, packets } } : {};
}
export function reconcileAlarmReads(root: string, admission: AlarmAdmission, now = Date.now()) {
  const state = read(root);
  if (!state || JSON.stringify(state.admission) !== JSON.stringify(admission)) throw new Error("Alarm read adoption is missing.");
  const journal = readJournal(root); requireJournalIntegrity(journal);
  let added = 0;
  for (const row of journal.receipts) {
    const marked = row.alarmRead as (AlarmAdmission & { packets: TriggerPacket[] }) | undefined;
    if (row.journalKind !== "terminal" || row.outcome !== "delivered" || marked?.version !== 1 || marked.generation !== admission.generation || marked.chatId !== admission.chatId) continue;
    if (typeof row.batchId !== "string" || !Number.isSafeInteger(row.messageId) || Number(row.messageId) <= 0 || typeof row.answerText !== "string" || !Array.isArray(marked.packets) || !marked.packets.length) throw new Error("Alarm read acceptance is incomplete.");
    const id = digest(JSON.stringify([row.batchId, admission.chatId, row.messageId]));
    if (state.turns.some(t => t.id === id)) continue;
    state.turns.push({ id, batchId: row.batchId, messageId: Number(row.messageId), acceptedAt: row.at, alarmText: row.answerText, packets: marked.packets,
      status: "queued", updatedAt: new Date(now).toISOString() }); added++;
  }
  if (added) write(root, state);
  return added;
}
export function alarmReadTurns(root: string) { return read(root)?.turns ?? []; }
export function updateAlarmTurn(root: string, id: string, status: AlarmTurn["status"], now: number, extra: Partial<Pick<AlarmTurn, "answerText" | "answerMessageId" | "reason" | "completionLine">> = {}) {
  const state = read(root), turn = state?.turns.find(t => t.id === id);
  if (!state || !turn) throw new Error("Alarm read turn is missing.");
  Object.assign(turn, extra, { status, updatedAt: new Date(now).toISOString() }); write(root, state); return turn;
}
export const queuedAlarmRead = (root: string) => alarmReadTurns(root).find(t => t.status === "queued");

/** A prepared answer has not crossed delivery intent, so it is safe to send once
 * after restart without another model attempt. Quiet/failed/uncertain stays held. */
export const readyAlarmRead = (root: string) => alarmReadTurns(root).find(t => t.status === "queued" || t.status === "prepared");

/** Strictly read-only critical handoff. Never creates state, adopts, acknowledges,
 * retries or exposes installation paths/chat/admission identifiers. */
export function alarmReadsSummary(root: string) {
  const errors: string[] = [];
  let turns: AlarmTurn[] = [];
  try {
    let raw: string;
    try { raw = ownedText(join(safeRoot(root), "telegram", "alarm-reads.json")); }
    catch (e) { if (missing(e)) return { status: "complete", errors, unresolved: [] }; throw e; }
    const state = JSON.parse(raw);
    if (state?.version !== 1 || !Array.isArray(state.turns)) throw new Error();
    const seen = new Set<string>(), retained = new Map<string, AlarmTurn>();
    const conflict = (t: AlarmTurn) => { t.status = "uncertain"; t.reason = "duplicate_private_read_identity"; t.completionLine = "The alarm read state is inconsistent; delivery is unconfirmed. Reply here to get one."; };
    turns = state.turns.filter((t: unknown): t is AlarmTurn => {
      const v = t as AlarmTurn | undefined;
      const valid = !!v && typeof v.id === "string" && typeof v.acceptedAt === "string" && typeof v.alarmText === "string"
        && ["queued", "claimed", "prepared", "delivery_intent", "delivered", "failed", "uncertain"].includes(v.status)
        && (v.completionLine === undefined || typeof v.completionLine === "string")
        && Array.isArray(v.packets) && v.packets.every(p => p && typeof p.decision?.symbol === "string" && typeof p.decision?.action === "string");
      const id = typeof v?.id === "string" ? v.id : undefined, duplicate = id !== undefined && seen.has(id);
      if (id !== undefined) seen.add(id);
      if (!valid || duplicate) {
        errors.push("Some alarm read evidence is unavailable or duplicated; coverage is unknown.");
        const existing = id === undefined ? undefined : retained.get(id);
        if (existing) { conflict(existing); return false; }
        if (!valid) return false;
        conflict(v!);
      }
      retained.set(v!.id, v!); return true;
    });
  } catch { errors.push("Alarm read coverage is unknown; its private state could not be read."); }
  return { status: errors.length ? "incomplete" : "complete", errors: [...new Set(errors)], unresolved: turns.filter(t => t.status !== "delivered").map(t => ({
    id: t.id, acceptedAt: t.acceptedAt, state: t.status, reason: t.reason,
    completionLine: t.completionLine ?? (t.status === "queued" ? "The alarm read is queued." : t.status === "claimed" ? "The alarm read is being prepared." : t.status === "prepared" ? "The alarm read is prepared for delivery." : "No read: delivery is unconfirmed. Reply here to get one."),
    alarmText: t.alarmText,
    evidence: t.packets.map(p => ({ symbol: p.decision.symbol, action: p.decision.action, level: p.level,
      ...(p.level === undefined ? { entryMin: p.decision.entryMin, entryMax: p.decision.entryMax } : {}),
      observedPrice: p.price, observedAt: p.observedAt })),
  })) };
}

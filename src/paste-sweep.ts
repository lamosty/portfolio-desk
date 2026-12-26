import { join } from "node:path";
import * as z from "zod/v4";
import { addDays } from "./mirror";
import { CoploraCallError } from "./coplora-client";
import { ownedText } from "./idea-journal";
import { notifyJobLead } from "./level-notify";
import { logOwnerPost, readOwnerPosts, writeSweepFile, type OwnerPost } from "./owner-posts";
import { chatKey, pasteCandidates, pasteConversationLink, PASTE_MODEL, PasteNotJsonError, PasteSweepError, sweepChat,
  type createPasteSource, type ExtractedPost, type extractPastes, type PasteMessage, type SweepChat } from "./paste-sweep-source";
import { logIdea } from "./tools/ideas";
import { ownerPostDay } from "./store";

export const DEFAULT_PASTE_MODEL_CALLS = 20;
const STATE_FILE = "paste-sweep-state.json";
const workMark = z.object({ at: z.number().int().nonnegative(), ids: z.array(z.string()) });
const pendingItem = z.object({ at: z.number().int().nonnegative(), count: z.number().int().positive(), conversation: z.string(), messageId: z.string(),
  parked: z.boolean().optional(), told: z.boolean().optional() });
const sweepState = z.object({
  version: z.literal(1), floor: z.number().int().nonnegative(), cursor: z.number().int().nonnegative(),
  chats: z.record(z.string(), workMark), pending: z.record(z.string(), pendingItem),
  archive: z.array(sweepChat).optional(),
});
type State = z.infer<typeof sweepState>;

function readState(root: string): State | undefined {
  try { return sweepState.parse(JSON.parse(ownedText(join(root, STATE_FILE)))); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new PasteSweepError(`The private paste sweep cursor is unreadable. ${failureReason(error)}`);
  }
}

type SweepOptions = {
  root: string; lead: string; since?: number; maxModelCalls?: number; now?: number;
  source: ReturnType<typeof createPasteSource>; extract: typeof extractPastes;
  link?: typeof pasteConversationLink;
  log?: (input: Parameters<typeof logIdea>[0]) => { logged: string; duplicate?: true };
  notify?: typeof notifyJobLead;
};
type Status = {
  at: string; conversationsRead: number; messages: number; candidates: number; ideasLogged: number;
  postsRecorded: number; duplicates: number; modelCalls: number; deferred: number; parked: number;
  errors: { stage: string; reason: string; conversation?: string; messageId?: string }[];
  notification?: Awaited<ReturnType<typeof notifyJobLead>>;
};

// Remote errors can include message text, provider output or paths. Keep only diagnostic categories.
function failureReason(error: unknown) {
  if (error instanceof CoploraCallError) return error.reason;
  if (error instanceof PasteSweepError) return error.message;
  if (error instanceof z.ZodError) {
    const issues = error.issues.map(issue => {
      const field = issue.path.at(-1);
      return typeof field === "string" && /^(?:at|id|parts|items|older|kind|claim|excerpt|handle|outlet|postedOn|ticker|tickers|direction|calls)$/.test(field)
        ? `${field}: ${issue.code}` : issue.code;
    });
    return `Schema validation failed (${[...new Set(issues)].join(", ")}).`;
  }
  if (error instanceof SyntaxError) return "Invalid JSON.";
  if (error instanceof DOMException && ["AbortError", "TimeoutError"].includes(error.name))
    return error.name === "TimeoutError" ? "Operation timed out." : "Operation was cancelled.";
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (typeof code === "string" && /^(?:EACCES|EAGAIN|EBADF|EBUSY|EEXIST|EIO|EISDIR|ELOOP|EMFILE|ENOENT|ENOSPC|ENOTDIR|EPERM|EPIPE|EROFS|ETIMEDOUT)$/.test(code))
    return `System operation failed (${code}).`;
  if (error instanceof Error && ["The private owner post record is unreadable.", "Invalid owner post fields.",
    "Idea journal needs integrity repair; no records appended.", "Idea journal is busy.", "Journal file is not an owned regular file.",
    "Journal root must use real directories."].includes(error.message)) return error.message;
  return "Operation failed without a diagnostic code.";
}

export async function sweepPastes(options: SweepOptions, signal: AbortSignal): Promise<Status> {
  const { root, now = Date.now(), source, extract, link = pasteConversationLink, log = logIdea, notify = notifyJobLead,
    maxModelCalls = DEFAULT_PASTE_MODEL_CALLS } = options;
  const status: Status = { at: new Date(now).toISOString(), conversationsRead: 0, messages: 0, candidates: 0,
    ideasLogged: 0, postsRecorded: 0, duplicates: 0, modelCalls: 0, deferred: 0, parked: 0, errors: [] };
  const alertable: Status["errors"] = [];
  let current: State | undefined;
  const save = () => writeSweepFile(join(root, STATE_FILE), JSON.stringify(current) + "\n");
  const fail = (stage: string, error: unknown, chat?: SweepChat, conversation?: string, messageId?: string) => {
    const failure = { stage, reason: failureReason(error), conversation, messageId };
    status.errors.push(failure);
    const told = messageId !== undefined && current?.pending[JSON.stringify([conversation, messageId])]?.told;
    if (chat?.hasPersonMessage === true && !chat.scheduled && !told) alertable.push(failure);
  };
  let stage = "initialization";
  try {
    if (!Number.isSafeInteger(maxModelCalls) || maxModelCalls < 1) throw new PasteSweepError("The model call cap must be a positive integer.");
    const saved = readState(root), requested = options.since ?? now - 3_600_000;
    const state: State = saved && (options.since === undefined || saved.floor <= requested) ? saved
      : { version: 1, floor: requested, cursor: requested, chats: {}, pending: {} };
    current = state;
    const recorded = new Map<string, OwnerPost[]>();
    for (const row of readOwnerPosts(root)) if (row.messageId) {
      const key = JSON.stringify([row.conversation, row.messageId]), rows = recorded.get(key) ?? [];
      rows.push(row); recorded.set(key, rows);
    }
    // A parked message's chat may stay quiet and unread, so a hand-recorded row clears it here.
    for (const [key, item] of Object.entries(state.pending)) if (item.parked && recorded.has(key)) delete state.pending[key];
    const pend = (key: string, item: Omit<z.output<typeof pendingItem>, "parked" | "told">, parked = false) => {
      const old = state.pending[key];
      state.pending[key] = { ...item, ...(parked || old?.parked ? { parked: true } : {}), ...(old?.told ? { told: true } : {}) };
    };
    const waitingByChat = new Map<string, [string, z.output<typeof pendingItem>][]>();
    for (const [key, item] of Object.entries(state.pending)) {
      const waiting = waitingByChat.get(item.conversation) ?? [];
      waiting.push([key, item]);
      waitingByChat.set(item.conversation, waiting);
    }
    stage = "conversation list";
    const after = Math.max(0, state.cursor - 1);
    const discoverArchive = state.archive?.some(chat => chat.hasPersonMessage === undefined) || state.archive === undefined
      && (options.since !== undefined && state.cursor === state.floor || now - after > 3 * 24 * 60 * 60_000);
    const discovered = await source.list(after, signal, now + 1, discoverArchive);
    if (discoverArchive) {
      state.archive = discovered;
      const eligible = new Set(discovered.filter(chat => chat.hasPersonMessage === true).map(link));
      for (const [key, item] of Object.entries(state.pending)) if (!eligible.has(item.conversation)) delete state.pending[key];
      stage = "cursor write";
      save();
    }
    const chats = new Map([...state.archive ?? [], ...discovered].map(chat => [chatKey(chat), chat]));
    for (const chat of chats.values()) {
      signal.throwIfAborted();
      const key = chatKey(chat), conversation = link(chat), mark = state.chats[key] ?? { at: state.floor, ids: [] };
      const waiting = waitingByChat.get(conversation) ?? [];
      if (chat.hasPersonMessage !== true) {
        for (const [id] of waiting) delete state.pending[id];
        continue;
      }
      let messages: PasteMessage[];
      try {
        const from = waiting.reduce((min, [, item]) => Math.min(min, item.at), mark.at);
        messages = await source.read(chat, Math.max(0, from - 1), signal);
      } catch (error) {
        if (error instanceof CoploraCallError && error.conversationClosed) {
          for (const [id] of waiting) delete state.pending[id];
        } else fail("conversation read", error, chat, conversation);
        continue;
      }
      const messageIds = new Set(messages.map(message => message.id));
      for (const [id, item] of waiting) if (!messageIds.has(item.messageId)) delete state.pending[id];
      if (!messages.length) continue;
      status.conversationsRead++;
      for (const message of messages.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))) {
        const candidate = pasteCandidates(message), messageKey = JSON.stringify([conversation, message.id]);
        const seen = message.at < mark.at || message.at === mark.at && mark.ids.includes(message.id);
        if (message.at > now || seen && !state.pending[messageKey]) continue;
        if (!seen) {
          status.messages++;
          if (candidate.count) status.candidates++;
          if (mark.at !== message.at) { mark.at = message.at; mark.ids = []; }
          mark.ids.push(message.id);
        }
        if (candidate.count) {
          const completed = recorded.get(messageKey);
          if (completed && completed.length >= candidate.count) {
            status.duplicates += completed.length;
            delete state.pending[messageKey];
            continue;
          }
          if (state.pending[messageKey]?.parked) continue;
          if (status.modelCalls >= maxModelCalls) {
            pend(messageKey, { at: message.at, count: candidate.count, conversation, messageId: message.id });
            status.deferred++;
            continue;
          }
          let failureStage = "candidate extraction", parked = false;
          try {
            status.modelCalls++;
            let items: ExtractedPost[];
            try { items = await extract(message, candidate.links, signal); }
            catch (error) {
              if (!(error instanceof PasteNotJsonError) || status.modelCalls >= maxModelCalls) throw error;
              status.modelCalls++;
              try { items = await extract(message, candidate.links, signal, true); }
              catch (strictError) {
                if (!(strictError instanceof PasteNotJsonError)) throw strictError;
                // Rows under this message were recorded by hand; an answer that is not JSON cannot add to them.
                if (completed) { delete state.pending[messageKey]; continue; }
                parked = true;
                throw strictError;
              }
            }
            failureStage = "candidate recording";
            for (const [itemIndex, item] of items.entries()) {
              const prior = completed?.find(row => (row.itemIndex ?? 0) === itemIndex);
              if (prior) { status.duplicates++; continue; }
              const handle = item.handle ?? undefined, outlet = item.outlet ?? undefined;
              const origin = handle ? `x:${handle}` : outlet?.toLowerCase();
              const pastedDay = ownerPostDay(message.at), day = item.postedOn ?? pastedDay;
              const ideaIds: string[] = [];
              const calls = new Map(item.calls.map(call => [call.ticker, call.direction]));
              for (const [symbol, direction] of calls) {
                if (!origin || ["desk", "owner"].includes(origin)) continue;
                const idea = log({ source: "background", origin, model: PASTE_MODEL, symbol,
                  action: direction === "bullish" ? "buy" : "sell", direction: direction === "bullish" ? "long" : "short",
                  thesis: item.claim.length >= 10 ? item.claim : `Poster claim: ${item.claim}`,
                  ownerPostSource: { day, pastedDay, excerpt: item.excerpt } });
                ideaIds.push(idea.logged);
                if (idea.duplicate) status.duplicates++;
                else status.ideasLogged++;
              }
              const post = logOwnerPost({
                handle, outlet, postedOn: item.postedOn, price: item.price, extractionNotes: item.extractionNotes,
                pastedAt: new Date(message.at).toISOString(),
                conversation, claim: item.claim, excerpt: item.excerpt, tickers: [...new Set([...item.tickers, ...calls.keys()])].slice(0, 20), kind: item.kind,
                ideaId: ideaIds[0], ideaIds: ideaIds.length > 1 ? ideaIds : undefined, itemIndex, messageId: message.id,
              }, root);
              if (post.duplicate) status.duplicates++;
              else status.postsRecorded++;
            }
            delete state.pending[messageKey];
          } catch (error) {
            fail(failureStage, error, chat, conversation, message.id);
            pend(messageKey, { at: message.at, count: candidate.count, conversation, messageId: message.id }, parked);
            continue;
          }
        }
        delete state.pending[messageKey];
      }
      state.chats[key] = mark;
      stage = "cursor write";
      save();
    }
    if (!status.errors.length && !status.deferred) {
      state.cursor = now;
      delete state.archive;
    }
    stage = "cursor write";
    save();
  } catch (error) { fail(stage, error); }
  if (current) status.parked = Object.values(current.pending).filter(item => item.parked).length;
  const saveStatus = () => writeSweepFile(join(root, "paste-sweep-status.json"), JSON.stringify(status) + "\n");
  try { saveStatus(); } catch (error) { fail("status write", error); }
  if (alertable.length) {
    const stages = [...new Set(alertable.map(error => error.stage))].join(", ");
    const told = alertable.flatMap(error => error.messageId === undefined ? [] : [JSON.stringify([error.conversation, error.messageId])]);
    const parked = told.flatMap(key => { const item = current?.pending[key]; return item?.parked ? [item] : []; });
    const notRetried = parked.length ? ` Not retried: ${parked.slice(0, 5).map(item => `message ${item.messageId} in ${item.conversation}`).join("; ")}${parked.length > 5 ? `; and ${parked.length - 5} more` : ""}. The extraction answered twice with text that was not JSON. Record each by hand with log_post and its messageId; the sweep clears it then.` : "";
    try {
      status.notification = await notify(options.lead, `Owner paste sweep had ${alertable.length} error(s) in conversations with person messages during ${stages}. See the private paste-sweep-status.json for reasons.${notRetried}`, AbortSignal.timeout(25_000));
    } catch (error) { fail("lead notification", error); }
    const pending = current?.pending;
    if (pending && status.notification && status.notification !== "failed" && told.some(key => pending[key])) {
      for (const key of told) { const item = pending[key]; if (item) item.told = true; }
      try { save(); } catch (error) { fail("cursor write", error); }
    }
    try { saveStatus(); } catch (error) { fail("status write", error); }
  }
  return status;
}

export function ownerPostWeek(root: string, now = Date.now()) {
  const today = ownerPostDay(now);
  const weekday = new Date(`${today}T00:00:00Z`).getUTCDay();
  const monday = addDays(today, -((weekday + 6) % 7)), inWeek = (at: number | string) => {
    const day = ownerPostDay(at);
    return day >= monday && day <= today;
  };
  const rows = readOwnerPosts(root), thisWeek = rows.filter(row => inWeek(row.pastedAt));
  const byMessage = new Map<string, number>();
  for (const row of thisWeek) if (row.messageId) {
    const key = JSON.stringify([row.conversation, row.messageId]);
    byMessage.set(key, (byMessage.get(key) ?? 0) + 1);
  }
  const unresolved = Object.entries(readState(root)?.pending ?? {}).reduce((sum, [key, item]) =>
    sum + (inWeek(item.at) ? Math.max(0, item.count - (byMessage.get(key) ?? 0)) : 0), 0);
  return { sent: thisWeek.length + unresolved, recorded: thisWeek.length, rows };
}

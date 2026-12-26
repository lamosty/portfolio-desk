import { ROOT } from "./config";
import { join } from "node:path";
import { conversationLink, currentChatSession, installedCoploraCall, isChatTarget, parseTarget } from "./coplora-client";
import type { LevelNotice } from "./level-watch";
import { telegramSettings } from "./telegram";

type Result = "accepted" | "accepted_without_reply_link" | "failed" | "uncertain";
type NativeCall = (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<any>;

export async function notifyLevelLead(link: string, text: string, signal: AbortSignal, call: NativeCall = installedCoploraCall(), run = levelProcess, ready = telegramReady): Promise<Result> {
  if (!link.trim()) return standaloneNotice(text, signal, run, ready);
  return notifyLead(link, text, "Agreed Book level alarm. Information only; no order is authorized. Read the relevant Book page and answer the owner in this lead conversation.", signal, call);
}

export async function notifyEventLead(link: string, text: string, signal: AbortSignal, call: NativeCall = installedCoploraCall(), run = levelProcess, ready = telegramReady): Promise<Result> {
  if (!link.trim()) return standaloneNotice(text, signal, run, ready);
  return notifyLead(link, text, "Book event watch. Information only; no order is authorized. Review in this agent conversation; do not send a phone notification.", signal, call);
}

export async function notifyJobLead(link: string, text: string, signal: AbortSignal, call: NativeCall = installedCoploraCall()): Promise<Result> {
  return notifyLead(link, text, "OML scheduled job problem. Handle in this agent conversation. Do not send failures, findings or status to the owner's phone.", signal, call);
}

export const FLOOR_HEADER = "Floor watch. Information only; no order is authorized. Decide whether the owner should hear this and answer the owner in this lead conversation; do not send a phone notification.";
export async function notifyFloorLead(link: string, text: string, files: string[], signal: AbortSignal, call: NativeCall = installedCoploraCall()): Promise<Result> {
  if (`${FLOOR_HEADER}\n\n${text}`.length > 3500) return "failed";
  return notifyLead(link, text, FLOOR_HEADER, signal, call, files.slice(0, 6));
}

export const MACRO_HEADER = "Macro warning watch. Information only; no order is authorized. Decide whether the owner should hear this and answer the owner in this lead conversation; do not send a phone notification.";
export async function notifyMacroLead(link: string, text: string, signal: AbortSignal, call: NativeCall = installedCoploraCall(), run = levelProcess, ready = telegramReady): Promise<Result> {
  if (!link.trim()) return standaloneNotice(text, signal, run, ready);
  if (`${MACRO_HEADER}\n\n${text}`.length > 3500) return "failed";
  return notifyLead(link, text, MACRO_HEADER, signal, call);
}

export const FIRST_MOVER_HEADER = "First-mover watch. Information only; no order is authorized. A flag leads at most to a why-read and never to a call by itself. Log it or pass it to the lead; do not send a phone notification.";
export async function notifyFirstMoverLead(link: string, text: string, signal: AbortSignal, call: NativeCall = installedCoploraCall()): Promise<Result> {
  if (`${FIRST_MOVER_HEADER}\n\n${text}`.length > 3500) return "failed";
  return notifyLead(link, text, FIRST_MOVER_HEADER, signal, call);
}

export const MOVER_HEADER = "Mover watch, US hours. Information only; no order is authorized. Decide whether the lead should hear this and pass on only what matters; do not answer the owner from here and do not send a phone notification.";
export async function notifyMoverLead(link: string, text: string, signal: AbortSignal, call: NativeCall = installedCoploraCall(), report = false): Promise<Result> {
  if (`${MOVER_HEADER}\n\n${text}`.length > 3500) return "failed";
  return notifyLead(link, text, MOVER_HEADER, signal, call, undefined, report);
}

export const VIX_CURVE_HEADER = "VIX curve watch. Information only; no order is authorized. Name the event behind it, or say none is known, then decide whether the owner should hear this and answer the owner in this lead conversation; do not send a phone notification.";
export async function notifyVixCurveLead(link: string, text: string, signal: AbortSignal, call: NativeCall = installedCoploraCall(), run = levelProcess, ready = telegramReady): Promise<Result> {
  if (!link.trim()) return standaloneNotice(text, signal, run, ready);
  if (`${VIX_CURVE_HEADER}\n\n${text}`.length > 3500) return "failed";
  return notifyLead(link, text, VIX_CURVE_HEADER, signal, call);
}

export const FORCED_FLOW_HEADER = "Forced-flow watch. Information only; no order is authorized. Weigh who must buy or sell against the standing call, then decide whether the owner should hear this and answer the owner in this lead conversation; do not send a phone notification.";
export async function notifyForcedFlowLead(link: string, text: string, signal: AbortSignal, call: NativeCall = installedCoploraCall(), run = levelProcess, ready = telegramReady): Promise<Result> {
  if (!link.trim()) return standaloneNotice(text, signal, run, ready);
  if (`${FORCED_FLOW_HEADER}\n\n${text}`.length > 3500) return "failed";
  // Calendar items are dated days ahead; a batched report is early enough.
  return notifyLead(link, text, FORCED_FLOW_HEADER, signal, call, undefined, true);
}

export async function notifyResultsLead(link: string, text: string, signal: AbortSignal, call: NativeCall = installedCoploraCall(), releaseSaved = true): Promise<"accepted" | "failed" | "uncertain"> {
  return notifyResultsNotice(link, text, signal, call, `The release ${releaseSaved ? "is saved" : "could not be saved"}; write the verdict in this conversation.`);
}

/** Source failures and issuer links must not claim that an EX-99 was saved. */
export async function notifyResultsNotice(link: string, text: string, signal: AbortSignal, call: NativeCall = installedCoploraCall(), instruction = "Check this results watch notice in this conversation; do not send a phone notification."): Promise<"accepted" | "failed" | "uncertain"> {
  const lead = parseTarget(link);
  if (!lead || !text.trim() || text.length > 3500) return "failed";
  try {
    const r = await call("send", { ...lead, now: true,
      text: `Results watch. Information only; no order is authorized. ${instruction}\n\n${text}` }, signal);
    if (r?.ok === true || r?.waiting === true && typeof r.clientId === "string") return "accepted";
    // Only an explicit rejection certifies that nothing was queued. A broken
    // connection or unfamiliar acknowledgement may already have sent the message.
    return r?.ok === false && r?.waiting === false ? "failed" : "uncertain";
  } catch { return "uncertain"; }
}

export const OLD_COIN_HEADER = "Old-coin watch. Information only; no order is authorized. Decide whether the owner should hear this and answer the owner in this lead conversation; do not send a phone notification.";
export const STRESS_HEADER = "Stress watch, bitcoin. Information only; no order is authorized. Decide whether the owner should hear this and answer the owner in this lead conversation; do not send a phone notification.";
export const KEY_RECOVERY_HEADER = "Key-recovery watch. Information only; no order is authorized. Judge whether any item changes an agreed trigger, then decide whether the owner should hear it in this lead conversation; do not send a phone notification.";
/** `report` batches a notice nothing waits on (papers, forum posts, ordinary headlines, a source outage).
 * Urgent lines leave it off and go with `now`. */
export async function notifyKeyRecoveryLead(link: string, text: string, signal: AbortSignal, call: NativeCall = installedCoploraCall(), header = KEY_RECOVERY_HEADER,
  report = false): Promise<"accepted" | "failed" | "uncertain"> {
  const lead = parseTarget(link);
  if (!lead || !text.trim()) return "failed";
  try {
    const r = await call("send", { ...lead, text: `${header}\n\n${text}`, ...(report ? { report: true } : { now: true }) }, signal);
    if (r?.ok === true || r?.waiting === true && typeof r?.clientId === "string") return "accepted";
    return r?.ok === false && r?.waiting === false ? "failed" : "uncertain";
  } catch { return "uncertain"; }
}
export function stressHeader(subjects: string[] = ["bitcoin"]): string {
  const names = subjects.map(s => s.replace(/[\r\n\x00-\x1f]/g, " ").trim().slice(0, 40)).filter(Boolean);
  return STRESS_HEADER.replace("bitcoin", names.map(n => n === "Bitcoin" ? "bitcoin" : n).join(", ") || "watcher");
}
export async function notifyStressLead(link: string, text: string, signal: AbortSignal, call: NativeCall = installedCoploraCall(), subjects?: string[]): Promise<"accepted" | "failed" | "uncertain"> {
  const lead = parseTarget(link);
  if (!lead || !text.trim()) return "failed";
  try {
    const r = await call("send", { ...lead, text: `${stressHeader(subjects)}\n\n${text}`, now: true }, signal);
    if (r?.ok === true || r?.waiting === true && typeof r?.clientId === "string") return "accepted";
    return r?.ok === false && r?.waiting === false ? "failed" : "uncertain";
  } catch { return "uncertain"; }
}
export function oldCoinHeader(telegram?: string) {
  if (telegram === undefined) return OLD_COIN_HEADER;
  if (telegram === "catch-up") return "Old-coin watch: moves matching an agreed trigger were found by the start-up catch-up; the owner's phone was not told. Information only; no order is authorized. Judge whose coins these are and answer the owner in this lead conversation.";
  const outcomes = new Set(telegram.split(",").map(outcome => outcome.trim()));
  const accepted = outcomes.has("accepted") || outcomes.has("accepted_without_reply_link");
  const mixed = outcomes.size > 1, delivery: string[] = [];
  if (accepted) {
    delivery.push(`The owner's phone was told${mixed ? " for the accepted sends" : ""}.`);
    if (outcomes.has("accepted_without_reply_link")) delivery.push("A send was accepted without its reply link.");
  }
  if (outcomes.has("failed")) delivery.push(`Telegram failed${mixed ? " for some sends" : ""}; the phone was not told for those sends.`);
  if (outcomes.has("uncertain")) delivery.push(`Telegram delivery is uncertain${mixed ? " for some sends" : ""}; phone delivery remains unconfirmed for those sends.`);
  if (outcomes.has("held")) delivery.push(mixed
    ? "Other moves were held by the one-an-hour limit; they will be counted in the next phone message."
    : "The owner's phone was not told yet because of the one-an-hour limit; this move will be counted in the next phone message.");
  if (outcomes.has("not attempted")) delivery.push("Telegram was not attempted for those moves; the phone was not told for them.");
  if (outcomes.has("catch-up")) delivery.push("Start-up catch-up moves were not sent to the phone.");
  if ([...outcomes].some(outcome => !["accepted", "accepted_without_reply_link", "failed", "uncertain", "held", "not attempted", "catch-up"].includes(outcome)))
    delivery.push("Phone delivery is unconfirmed for the remaining outcomes.");
  return `Old-coin watch: an agreed trigger fired. ${delivery.join(" ")} Information only; no order is authorized. Judge whose coins these are and answer the owner in this lead conversation.`;
}

/** Direct installed route, including the results watch's explicit-rejection rule.
 * A block can contain several spends, so its combined body is not truncated. */
export async function notifyOldCoinLead(link: string, text: string, signal: AbortSignal, now = false, telegram?: string, call: NativeCall = installedCoploraCall()): Promise<"accepted" | "failed" | "uncertain"> {
  const lead = parseTarget(link);
  if (!lead || !text.trim()) return "failed";
  try {
    const r = await call("send", { ...lead, text: `${oldCoinHeader(telegram)}\n\n${text}`, ...(now ? { now: true } : {}) }, signal);
    if (r?.ok === true || r?.waiting === true && typeof r.clientId === "string") return "accepted";
    return r?.ok === false && r?.waiting === false ? "failed" : "uncertain";
  } catch { return "uncertain"; }
}

/** A watch that keeps its header in its own module sends through this.
 * `report` lets Coplora hold the message up to 30 minutes and batch it with others, so an idle
 * triage seat is not woken (re-reading its whole context) for each item nothing waits on.
 * Leave it off for moves happening now, failures and anything the receiver must act on at once. */
export async function notifyLead(link: string, text: string, header: string, signal: AbortSignal, call: NativeCall = installedCoploraCall(), files?: string[], report = false): Promise<Result> {
  const lead = parseTarget(link);
  if (!lead || !text.trim() || text.length > 3500) return "failed";
  try {
    // Use the listener's installed MCP route; only that client handles its key.
    // Queue acknowledgement is acceptance, not proof that the lead answered.
    const r = await call("send", { ...lead, text: `${header}\n\n${text}`, ...(files?.length ? { files } : {}), ...(report ? { report: true } : {}) }, signal);
    return r?.ok === true || r?.waiting === true && typeof r.clientId === "string" ? "accepted" : "uncertain";
  } catch { return "uncertain"; }
}

/** One finite subprocess, with bounded output and no raw stderr in desk logs. */
export async function levelProcess(command: string[], input: string, signal: AbortSignal): Promise<{ code: number; text: string }> {
  signal.throwIfAborted();
  const child = Bun.spawn(command, { cwd: ROOT, stdin: new Blob([input]), stdout: "pipe", stderr: "ignore" });
  const stop = () => child.kill("SIGTERM"); signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  try {
    const reader = child.stdout.getReader(), chunks: Uint8Array[] = []; let size = 0;
    try { for (;;) { const r = await reader.read(); if (r.done) break; size += r.value.length; if (size > 8192) throw new Error(); chunks.push(r.value); } }
    finally { await reader.cancel().catch(() => {}); }
    const code = await child.exited; signal.throwIfAborted();
    return { code, text: Buffer.concat(chunks).toString("utf8").trim() };
  } catch { stop(); await child.exited; throw new Error("Level notification outcome is uncertain."); }
  finally { signal.removeEventListener("abort", stop); }
}

// Information-only notices go to the triage conversation when one is configured; anything that is
// not a conversation or chat link falls back to the lead, so a typing mistake cannot silence a watch.
export function watchTriageLink(cfg: { lead: string; watchTriage?: unknown }): string {
  return typeof cfg.watchTriage === "string" && parseTarget(cfg.watchTriage) ? cfg.watchTriage : cfg.lead;
}

export function levelTransports(leadLink: string, adapter: string, processCall = levelProcess, kind?: "event", noticeLink = leadLink,
  resolveChat = (chat: number, signal: AbortSignal) => currentChatSession(chat, installedCoploraCall(), signal), ready = telegramReady) {
  return async (channel: "telegram" | "lead", notice: Pick<LevelNotice, "text"> & Partial<Pick<LevelNotice, "channels" | "phone">>, signal: AbortSignal): Promise<Result> => {
    if (notice.phone === false && (channel === "telegram" || !leadLink.trim())) {
      console.error("Watch notice held: phone delivery is disabled for this notice.");
      return "failed";
    }
    if (!leadLink.trim()) {
      // Price alarms already deliver the Telegram channel first. Do not send the
      // same notice twice; event and information-only notices suppress that channel.
      if (channel === "lead" && !kind && notice.channels) return "accepted";
      return standaloneNotice(notice.text, signal, processCall, ready);
    }
    const target = parseTarget(leadLink);
    if (!target) return "failed";
    try {
      const bounded = AbortSignal.any([signal, AbortSignal.timeout(20000)]);
      if (channel === "telegram") {
        // The sender records the button's conversation in the outgoing thread,
        // so a Telegram reply follows the lead. A chat link is first
        // resolved to the one open session it runs in now, so the button and the recorded reply link are
        // that session, as with a session lead. When that fails (no open session, more than one, or a
        // list error) the chat link itself is sent: it has no session to list and read, so it is not
        // recorded, the reply starts a fresh conversation and the receipt says accepted_without_reply_link.
        const session = isChatTarget(target) ? await resolveChat(target.chat, bounded).catch(() => undefined) : undefined;
        const button = session ? conversationLink(session) : leadLink;
        const r = await processCall([process.execPath, join(ROOT, "scripts/telegram-send.ts"), "--receipt-json", "Open", button], notice.text, bounded);
        if (r.code !== 0) return "uncertain";
        const receipt = JSON.parse(r.text);
        return receipt?.status === 200 && typeof receipt.replyLink === "boolean" ? receipt.replyLink ? "accepted" : "accepted_without_reply_link" : "uncertain";
      }
      const r = await processCall([process.execPath, adapter], JSON.stringify({ lead: noticeLink, text: notice.text, ...(kind ? { kind } : {}) }), bounded);
      if (r.code !== 0) return "uncertain";
      const value = JSON.parse(r.text);
      return ["accepted", "failed", "uncertain"].includes(value?.state) ? value.state : "uncertain";
    } catch { return "uncertain"; }
  };
}

function telegramReady(): boolean {
  try { telegramSettings(); return true; } catch { return false; }
}

/** Use only for an absent board destination. Delivery failures never change routes.
 * Watch state owns repeat suppression, including uncertain Telegram receipts. */
async function standaloneNotice(text: string, signal: AbortSignal, run: typeof levelProcess, ready: () => boolean): Promise<Result> {
  if (!text.trim() || text.length > 3500) return "failed";
  if (!ready()) {
    console.error("Watch notice failed: no board conversation is set and Telegram is not configured for a private chat.");
    return "failed";
  }
  try {
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(20000)]);
    const r = await run([process.execPath, join(ROOT, "scripts/telegram-send.ts"), "--receipt-json"], text, bounded);
    if (r.code !== 0) return "uncertain";
    const receipt = JSON.parse(r.text);
    return receipt?.status === 200 && typeof receipt.replyLink === "boolean" ? "accepted" : "uncertain";
  } catch { return "uncertain"; }
}

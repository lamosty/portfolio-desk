import { readBetCardArchive } from "../bet-card-archive";
import { readNotes } from "../store";
import { config } from "../config";
import { AskError, type AskContext } from "./ask-store";

export type AskInput = { id: string; words: string; context: { page: string; question?: string; cardAt?: string; note?: string } };
export function parseAskInput(value: unknown): AskInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new AskError("Choose a question and a page.");
  const v = value as AskInput;
  if (Object.keys(v).some(k => !["id", "words", "context"].includes(k)) || typeof v.id !== "string" || !/^[A-Za-z0-9_-]{16,80}$/.test(v.id)
    || typeof v.words !== "string" || !v.words.trim() || v.words.length > 4000 || !v.context || typeof v.context !== "object" || Array.isArray(v.context)
    || Object.keys(v.context).some(k => !["page", "question", "cardAt", "note"].includes(k))) throw new AskError("Use a question of up to 4,000 characters.");
  const c = v.context;
  if (typeof c.page !== "string" || !/^(?:\/#(?:now|portfolio|plan|market|ideas)|\/book|\/desk|\/co\/[A-Za-z0-9][A-Za-z0-9._-]{0,19})$/.test(c.page)
    || [c.question, c.cardAt, c.note].some(x => x !== undefined && (typeof x !== "string" || !x || x.length > 240))
    || [c.question, c.cardAt, c.note].filter(x => x !== undefined).length > 1) throw new AskError("That page context is unavailable. Reopen Ask from the page.");
  return v;
}

/** Browser sends references, never excerpts, agent bindings or hidden instructions.
 * Resolve the visible saved material again before accepting the question. */
export function resolveAskContext(input: AskInput): AskContext {
  const c = input.context, cfg = config(), symbol = c.page.startsWith("/co/") ? c.page.slice(4).toUpperCase() : undefined;
  const title = symbol ? cfg.dailyPage?.instruments?.[symbol]?.name ?? symbol : c.page === "/book" ? "The Book" : c.page === "/desk" ? "The desk" : c.page.slice(2).replace(/^./, x => x.toUpperCase());
  const result: AskContext = { page: c.page, about: title, ...(symbol ? { symbol } : {}) };
  if (c.question) {
    if (c.page !== "/#plan" && c.page !== "/#now") throw new AskError("Open this question from Today or Plan.");
    throw new AskError("Open questions now live in Coplora under Needs you.", 409);
  }
  if (c.note) {
    if (c.page !== "/desk" || !/^[A-Za-z0-9_.-]+\.md$/.test(c.note)) throw new AskError("Open this note from The desk.");
    const note = readNotes().find(n => n.file === c.note);
    if (!note) throw new AskError("This saved note is unavailable.", 409);
    return { ...result, about: note.title, reference: c.note, detail: note.body.slice(0, 6000) };
  }
  if (c.cardAt) {
    const matches = readBetCardArchive(cfg.dataDir).cards.filter(card => card.timestamp === c.cardAt && (!symbol || card.symbol === symbol));
    if (matches.length !== 1) throw new AskError("This saved odds card is unavailable. Open it again.", 409);
    const card = matches[0]!;
    return { ...result, about: `${card.symbol} · odds card`, symbol: card.symbol, reference: card.timestamp,
      detail: JSON.stringify({ symbol: card.symbol, timestamp: card.timestamp, horizon: card.horizon, marketOdds: card.marketOdds, scenarios: card.scenarios, riskLevel: card.riskLevel, lean: card.lean }).slice(0, 6000) };
  }
  return result;
}

/** Private bindings are never serialized, even when an agent mentions its own link. */
export function publicAskText(text: string, privateRoot?: string) {
  if (privateRoot) {
    const root = privateRoot.replace(/\/$/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    text = text.replace(new RegExp(`${root}(?:/[^\\s<>"'\x60]*)?`, "g"), "[private path]");
  }
  return text.replace(/https?:\/\/[^\s<>]+\/hosts\/[^\s<>]+/gi, "[private conversation]")
    .replace(/\/hosts\/[A-Za-z0-9_-]+\/(?:claude|codex|opencode|antigravity|shell)\/[^\s<>]+/g, "[private conversation]")
    .replace(/\b[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\b/gi, "[private id]");
}

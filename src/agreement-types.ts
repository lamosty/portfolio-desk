import { callCheck, validCheckNoteFile, type CallCheck, type CallCheckFields, type FindCheckNote } from "./store";

export { callCheck, validCheckNoteFile, type CallCheck, type CallCheckFields, type FindCheckNote };

export const AGREEMENTS_ACTIVATE_JOURNAL = "agreements-activate.journal.json";
export const AGREEMENTS_ROLLBACK_JOURNAL = "agreements-rollback.journal.json";

/** phone: false keeps the row's notices off the owner's phone; a row with "phone": true is stored without the field. */
export type BookLevel = {
  symbol: string;
  op: "below" | "above" | "dropPct" | "risePct";
  level: number;
  basis: "touch" | "close";
  note: string;
  until?: string;
  phone?: false;
};
export type SourcedLevel = BookLevel & { sources: string[] };
export const bookLevelKey = (l: BookLevel) => JSON.stringify([l.symbol, l.op, l.level, l.basis, l.until ?? null]);

export type BookStress = {
  subject: string;
  class: "crypto" | "index" | "stock" | "theme";
  symbols: string[];
  note: string;
  until: string;
};
export type SourcedStress = BookStress & { sources: string[] };
export const bookStressKey = (entry: BookStress) => entry.class === "index"
  ? "index"
  : entry.class === "stock"
    ? `stock:${entry.symbols[0]}`
    : entry.class === "theme"
      ? `theme:${entry.subject}`
      : entry.symbols[0]!;

export type BookFenceError = { path: string; block: number; message: string };

export type BookPlanStep = CallCheckFields & {
  id: string;
  title: string;
  date: string;
  agreed?: string;
  sizePctNav?: number;
  cashAfterPct?: number;
  ideaId?: string;
  cashMaxPct?: number;
  condition: string;
  state: "done" | "next" | "gate" | "waiting";
  symbol?: string;
};

export function planStepCheck(step: BookPlanStep, findNote: FindCheckNote): CallCheck {
  return callCheck(step, findNote, step.state !== "done" && (step.symbol !== undefined || step.sizePctNav !== undefined));
}

export type BookLabel = { symbol: string; label: "core" | "conviction" | "new-money" | "trade" | "cash"; call: string };
export type BookPot = { pot: "play"; capPct: number; moveAbovePct: number };
export type BookOpenQuestion = { id: string; question: string; options: string[]; asked?: string; by?: string; symbol?: string };
export type BookSwitchRow = { id: string; rule: string; reading: string; redLine: string; state: "clear" | "watch" | "red" };
export type BookRule = { date: string; words: string; rule: string; source?: string };
export type BookSourced<T> = T & { sources: string[] };

/** A warning sign is shown beside every answer and trade record on the symbols it covers.
 * It never refuses or blocks anything; it exists so a risk filed once cannot be forgotten. */
export type BookSign = {
  id: string;
  name: string;
  state: "on" | "off";
  since: string;
  ended?: string;
  symbols: string[];
  tripped: string;
  source: string;
  clears: string;
};

/** Dated events at companies the owner doesn't hold that bear on a holding or a big bet.
 * A `date` row is entered by hand with its source; a `results` record names companies
 * whose results dates the desk reads from its own calendar. Shown only; nothing is refused. */
export type BookOutsideDate = {
  kind: "date";
  id: string;
  date?: string;
  status?: "confirmed" | "expected";
  from?: string;
  to?: string;
  who: string;
  what: string;
  bears?: string[];
  bet?: string;
  source: string;
  read: string;
};
export type BookOutsideResults = {
  kind: "results";
  id: string;
  symbols: string[];
  bears?: string[];
  bet?: string;
};
export type BookEventBase = { id: string; note: string; until: string };
export type BookEvent = BookEventBase & { type: "sec_registration"; company: string };
export type SourcedEvent = BookEvent & { sources: string[] };

export type BookOutside = BookOutsideDate | BookOutsideResults;

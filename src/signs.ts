import type { BookFenceError, BookSign, BookSourced } from "./agreement-types";
import { loadSignsForRead } from "./store-readers";

const STATE_IT = "State each sign below in every answer, check and trade record on a symbol it covers; a sign refuses nothing.";
const READ_BOOK = "The Book's signs could not be read in full; read them in the Book before relying on this result.";

function read(root?: string, dataDir?: string): { signs: BookSourced<BookSign>[]; errors: BookFenceError[] } {
  try { return loadSignsForRead(root, dataDir); }
  catch { return { signs: [], errors: [{ path: ".", block: 0, message: "signs: The Book could not be read." }] }; }
}
const clause = (text: string) => text.trim().replace(/[.\s]+$/, "");
const signLine = (s: BookSign) => `${s.name}, on since ${s.since}. Tripped by: ${clause(s.tripped)}. Turns off when: ${clause(s.clears)}. Source: ${s.source}`;

/** The whats_new field: every sign that is on, whatever symbol the session is about. */
export function warningSigns(root?: string, dataDir?: string) {
  const { signs, errors } = read(root, dataDir);
  const on = signs.filter(s => s.state === "on").map(s => ({ id: s.id, name: s.name, since: s.since, symbols: s.symbols, line: signLine(s), chapters: s.sources }));
  return { ...(on.length ? { note: STATE_IT } : {}), on, ...(errors.length ? { errors } : {}) };
}

/** The log_idea and bet_card field. Only the symbol's own listing counts: no look-through into funds or indexes. */
export function signsCovering(symbol: string, root?: string, dataDir?: string) {
  try {
    const { signs, errors } = read(root, dataDir), sym = symbol.toUpperCase();
    const on = signs.filter(s => s.state === "on" && s.symbols.includes(sym)).map(s => ({ id: s.id, name: s.name, since: s.since, line: signLine(s) }));
    if (!on.length && !errors.length) return undefined;
    const note = [on.length ? STATE_IT : undefined, errors.length ? READ_BOOK : undefined].filter(Boolean).join(" ");
    return { note, on, ...(errors.length ? { errors } : {}) };
  } catch {
    return { note: READ_BOOK, on: [], errors: [{ path: ".", block: 0, message: "signs: The Book could not be read." }] };
  }
}

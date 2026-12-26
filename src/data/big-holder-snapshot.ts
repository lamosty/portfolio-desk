import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { holderCoverage, holderStateSchema, readHolderBook, type HolderState } from "../big-holders";
import { formatHolderFilings, readHolderFilings } from "./big-holder-filings";
import { formatBitcoinFunds, readFundState } from "./bitcoin-funds";

/** Read the saved projections only: snapshot generation must not query address providers. */
export function readBigHolderSnapshot(root: string, now: number): string[] {
  const lines: string[] = []; let state: HolderState | undefined, cursor: number | null = null, successAt = 0, error: string | undefined;
  try {
    const file = join(root, "old-coin-watch.json");
    if (existsSync(file)) { const saved = JSON.parse(readFileSync(file, "utf8"));
      state = saved.bigHolders ? holderStateSchema.parse(saved.bigHolders) : undefined;
      cursor = saved.lastHeight; successAt = Date.parse(saved.lastSuccessAt ?? ""); error = typeof saved.holderError === "string" ? saved.holderError : undefined;
    }
  } catch { error = "Saved wallet state is unreadable; coverage unavailable."; }
  let filings: ReturnType<typeof readHolderFilings> | undefined;
  try { filings = readHolderFilings(root); } catch { /* Report the missing projection below. */ }
  let chain: Record<string, number> = {};
  try {
    const book = readHolderBook(root);
    lines.push(`Big-holder wallets: ${state ? `through block ${state.height}; full check ${state.checkedAt}` : "not initialized"}${error ? `; ${error}` : ""}.`);
    for (const h of holderCoverage(book, state)) {
      const current = filings?.holdings.filter(f => f.holder === h.holder).sort((a, b) => a.filed.localeCompare(b.filed) || a.accession.localeCompare(b.accession)).at(-1);
      const reported = current ? current.btc : h.reportedBtc, period = current ? current.period : h.reportedAt;
      lines.push(`${h.holder}: ${h.labelledBtc === null ? "unavailable" : h.labelledBtc.toLocaleString("en-US", { maximumFractionDigits: 8 })} BTC on ${h.addresses} labelled addresses / ${reported === null ? "reported holding unavailable" : `${reported.toLocaleString("en-US")} BTC reported for ${period}`}. ${h.note}`);
    }
    lines.push(...book.notes.filter(n => n.startsWith("Exchange coverage")));
    const yesterday = new Date(now - 86_400_000).toISOString().slice(0, 10);
    // An absent delta is zero only with a labelled fund and continuous coverage of the entire day.
    if (state && !error && state.height === cursor && successAt >= Date.parse(yesterday) + 86_400_000 && Date.parse(state.checkedAt) <= Date.parse(yesterday)) {
      for (const h of book.holders.filter(h => h.group === "fund" && book.addresses.some(a => a.holder === h.holder))) chain[h.holder] = state.ledger.daily[yesterday]?.[h.holder] ?? 0;
    }
  } catch { lines.push("Big-holder address book unavailable; retained file was not reset."); }
  if (filings) lines.push(...formatHolderFilings(filings));
  else lines.push("Company filing evidence unavailable; retained file was not reset.");
  try { lines.push(formatBitcoinFunds(readFundState(root), now, undefined, chain)); }
  catch { lines.push("Bitcoin fund flows unavailable; retained file was not reset. Context only, no tested edge."); }
  return lines;
}

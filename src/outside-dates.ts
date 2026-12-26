import type { BookOutsideResults, BookSourced } from "./agreement-types";
import { loadOutsideForRead } from "./store-readers";
import { earningsCoverage, earningsDateEvidence } from "./data/earnings";
import { earningsFetchedAt, savedEarnings, type EarningsRow } from "./data/marketdata";

export const OUTSIDE_DAYS = 14;
const MAX_ROWS = 40;
/** The same symbol filter as the holdings results loop in whats_new: plain US share tickers. */
export const RESULTS_SYMBOL = /^[A-Z]{1,5}$/;

export type OutsideRow = ({ date: string } | { from: string; to: string }) & {
  id: string; status: "confirmed" | "expected" | "window"; who: string; what: string; bears: string[]; bet?: string;
  source: string; read: string; chapters?: string[];
};
export type OutsideDates = { days: number; rows: OutsideRow[]; more?: number; uncovered?: string[]; errors?: string[] };
type ReadEarnings = (symbol: string) => Promise<EarningsRow[]>;

const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const timing = (t: string | undefined) => t && t !== "unknown" ? `, ${t}` : "";

/** Every symbol a Book `results` record links, for the daily refresh. */
export function linkedResultsSymbols(root?: string, dataDir?: string): string[] {
  const { outside } = loadOutsideForRead(root, dataDir);
  return [...new Set(outside.flatMap(r => r.kind === "results" ? r.symbols : []))].sort();
}

/**
 * Dated events at companies the owner doesn't hold, for today through 14 days ahead: hand-entered
 * Book rows plus the next results date of each linked company from the saved results calendar.
 * It never asks the provider, whose requests are spaced ten seconds apart: the daily refresh renews
 * the calendar, so whats_new stays fast however many companies are linked.
 * Never throws; a passed row is left out silently and stays in the Book until the lead removes it.
 */
export async function outsideDates(today: string, root?: string, read: ReadEarnings = async s => savedEarnings(s), dataDir?: string): Promise<OutsideDates> {
  try {
    const end = addDays(today, OUTSIDE_DAYS), { outside, errors } = loadOutsideForRead(root, dataDir);
    const rows: OutsideRow[] = [], uncovered = new Set<string>();
    const chapters = (sources: string[]) => sources.length ? { chapters: sources } : {};
    const links = (r: { bears?: string[]; bet?: string }) => ({ bears: r.bears ?? [], ...(r.bet ? { bet: r.bet } : {}) });
    for (const r of outside) {
      if (r.kind !== "date") continue;
      const base = { id: r.id, who: r.who, what: r.what, ...links(r), source: r.source, read: r.read, ...chapters(r.sources) };
      if (r.date !== undefined) { if (r.date >= today && r.date <= end) rows.push({ date: r.date, status: r.status!, ...base }); }
      else if (r.from! <= end && r.to! >= today) rows.push({ from: r.from!, to: r.to!, status: "window", ...base });
    }
    const results = outside.filter((r): r is BookSourced<BookOutsideResults> => r.kind === "results");
    const symbols = [...new Set(results.flatMap(r => r.symbols))];
    for (const s of symbols) if (!RESULTS_SYMBOL.test(s)) uncovered.add(s);
    const readable = symbols.filter(s => RESULTS_SYMBOL.test(s));
    const next = new Map<string, EarningsRow>();
    for (const symbol of readable) {
      try {
        const calendar = await read(symbol);
        if (!calendar.length || earningsCoverage(calendar).providerUnavailable) uncovered.add(symbol);
        const row = calendar.find(r => r.reportedEPS === undefined && r.reportDate >= today);
        if (row && row.reportDate <= end) next.set(symbol, row);
      } catch { uncovered.add(symbol); }
    }
    for (const record of results) for (const symbol of record.symbols) {
      const row = next.get(symbol);
      if (!row) continue;
      const evidence = earningsDateEvidence(row), confirmed = evidence.dateSource === "issuer" && !!evidence.sourceUrl;
      const fetched = confirmed ? evidence.recordedAt : row.fetchedAt ?? earningsFetchedAt(symbol);
      rows.push({ date: row.reportDate, id: `${record.id}:${symbol}`, status: confirmed ? "confirmed" : "expected", who: symbol, what: `Results${timing(row.reportTime)}`,
        ...links(record), source: confirmed ? evidence.sourceUrl! : "MarketData results calendar (provider estimate)", read: fetched?.slice(0, 10) ?? "unknown", ...chapters(record.sources) });
    }
    const start = (r: OutsideRow) => "date" in r ? r.date : r.from;
    rows.sort((a, b) => start(a).localeCompare(start(b)) || a.id.localeCompare(b.id));
    const more = rows.length - MAX_ROWS;
    return { days: OUTSIDE_DAYS, rows: rows.slice(0, MAX_ROWS), ...(more > 0 ? { more } : {}),
      ...(uncovered.size ? { uncovered: [...uncovered].sort() } : {}),
      ...(errors.length ? { errors: errors.map(e => `${e.path}: ${e.message}`) } : {}) };
  } catch (e) {
    return { days: OUTSIDE_DAYS, rows: [], errors: [`The outside calendar could not be read: ${(e as Error).message}`] };
  }
}

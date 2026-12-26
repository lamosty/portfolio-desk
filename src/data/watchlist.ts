import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { config } from "../config";
import { barHistoryStatus, historyBars, nonUSHistory } from "./bars";
import { settledUSSessionDate } from "./volume";

const entry = z.object({
  id: z.string().min(1), label: z.string().min(1), sourceSymbol: z.string().min(1),
  kind: z.enum(["stock", "fund", "crypto", "future", "fx", "unknown"]),
  venue: z.string().nullable(), currency: z.string().nullable(),
  status: z.enum(["supported", "identity_unresolved", "unsupported_route"]),
  reason: z.string().min(1),
  symbol: z.string().regex(/^[A-Z0-9][A-Z0-9.-]{0,20}$/).optional(),
}).strict().superRefine((row, ctx) => {
  // This route builds USD US stock/fund contracts. Foreign tickers must never
  // borrow an identically spelled US history (a European ticker can name a different US security).
  if (row.status === "supported" && (!row.symbol || row.currency !== "USD" ||
    !["US", "NYSE", "NASDAQ", "ARCA", "AMEX"].includes(row.venue ?? "") || !["stock", "fund"].includes(row.kind)))
    ctx.addIssue({ code: "custom", message: "Supported membership requires an explicit US USD stock/fund identity." });
  if (row.status !== "supported" && row.symbol !== undefined)
    ctx.addIssue({ code: "custom", message: "Unrouted membership must not carry a fetch symbol." });
});
export const watchlistSchema = z.object({
  version: z.literal(1), name: z.string().min(1),
  source: z.object({ note: z.string().regex(/^[^/\\]+\.md$/), asOf: z.iso.date(), sha256: z.string().regex(/^[a-f0-9]{64}$/),
    method: z.literal("saved_screenshot_transcription"), omissions: z.array(z.string().min(1)).min(1) }).strict(),
  entries: z.array(entry),
}).strict().superRefine((list, ctx) => {
  if (new Set(list.entries.map(row => row.id)).size !== list.entries.length ||
      new Set(list.entries.flatMap(row => row.symbol ? [row.symbol] : [])).size !== list.entries.filter(row => row.symbol).length)
    ctx.addIssue({ code: "custom", message: "Duplicate membership identity or routed symbol." });
});
export type OwnerWatchlist = z.infer<typeof watchlistSchema>;
export const watchlistFile = () => join(config().dataDir, "owner-watchlist.json");
export function readWatchlist(): OwnerWatchlist | undefined {
  const file = watchlistFile();
  if (!existsSync(file)) return undefined;
  try { return watchlistSchema.parse(JSON.parse(readFileSync(file, "utf8"))); }
  catch { throw new Error("Private owner watchlist is invalid; repair membership before collection or scan."); }
}
export function watchlistSymbols(list = readWatchlist()): string[] {
  return list?.entries.flatMap(row => row.status === "supported" && !nonUSHistory(historyBars(row.symbol!)) ? [row.symbol!] : []) ?? [];
}

/** Full membership survives filtering and pagination; route gaps are not missing prices. */
export function watchlistCoverage(list: OwnerWatchlist, scanned: Set<string>) {
  const expectedThrough = settledUSSessionDate();
  return { name: list.name, source: list.source, expectedThrough,
    entries: list.entries.map(row => {
      if (row.status !== "supported") return { ...row, scanned: false, asOf: null };
      const history = barHistoryStatus(row.symbol!), historyRows = historyBars(row.symbol!);
      const status = nonUSHistory(historyRows) ? "identity_conflict"
        : !history.asOf ? "missing_history" : history.asOf !== expectedThrough ? "stale_history"
        : !scanned.has(row.symbol!) ? "insufficient_history" : "ready";
      const reason = status === "identity_conflict" ? "Stored history has a foreign identity; US watchlist route cannot use it."
        : status === "missing_history" ? "No complete daily history."
        : status === "stale_history" ? "Latest complete close predates the expected US session."
        : status === "insufficient_history" ? "Scan requires at least 61 closes through the benchmark session."
        : "Available to this scan; internal missing sessions remain explicit.";
      return { ...row, status, reason, scanned: scanned.has(row.symbol!), asOf: history.asOf,
        completeBars: history.completeBars, missingSessions: history.missingSessions, incompleteDates: history.incompleteDates };
    }) };
}

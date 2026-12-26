import type { Bar } from "../data/bars";

/** Current membership, equal-weight close-to-close return on the same two benchmark sessions. */
export function dailyThemeMove(members: string[], histories: Map<string, Bar[]>, sessions: string[], detail = false) {
  const dates = [...new Set(sessions)].sort();
  const from = dates.at(-2) ?? null, asOf = dates.at(-1) ?? null;
  const unique = [...new Set(members)];
  const rows = unique.flatMap((symbol) => {
    const b = histories.get(symbol) ?? [];
    const indexed = new Map(b.map((r) => [r.date, r]));
    const start = from ? indexed.get(from) : undefined, end = asOf ? indexed.get(asOf) : undefined;
    if (!from || !asOf || !start || !end || start.close <= 0 || end.close <= 0 || !Number.isFinite(start.close + end.close)) return [];
    return [{ symbol, changePct: (end.close / start.close - 1) * 100, close: end.close }];
  });
  const sorted = rows.map((r) => r.changePct).sort((a, b) => a - b), mid = Math.floor(sorted.length / 2);
  const round = (n: number) => Math.round(n * 1000) / 1000;
  const moves = [...rows].sort((a, b) => b.changePct - a.changePct || a.symbol.localeCompare(b.symbol)).map((r) => ({ ...r, changePct: round(r.changePct) }));
  return { from, asOf, equalWeightChangePct: rows.length ? round(rows.reduce((n, r) => n + r.changePct, 0) / rows.length) : null,
    medianChangePct: sorted.length ? round(sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2) : null,
    members: rows.length, excludedCount: unique.length - rows.length,
    upMembers: rows.filter((r) => r.changePct > 0).length, downMembers: rows.filter((r) => r.changePct < 0).length, unchangedMembers: rows.filter((r) => r.changePct === 0).length,
    topMovers: moves.slice(0, 3), bottomMovers: [...moves].reverse().slice(0, 3),
    ...(detail ? { memberMoves: moves } : {}),
    method: "Equal-weight mean and median of current members with valid closes on both named benchmark sessions; missing dates excluded, current membership restated. Up/down/unchanged counts use unrounded returns. Top/bottom three by signed daily return; detail adds all matched member moves. Price returns, not measured fund flows. Zero provider credits." };
}

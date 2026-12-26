import type { account, quotes, scan, sectors, readNotesTool } from "./tools";
import { bars } from "./data/bars";
import { lastCompletedUsClose } from "./data/hyperliquid";
import { freshnessFields } from "./data/freshness";
import { sessionClock, usRegularCloseMinute } from "./data/volume";

type Account = Awaited<ReturnType<typeof account>>;
type Scan = Awaited<ReturnType<typeof scan>>;
type Sectors = Awaited<ReturnType<typeof sectors>>;
type Quotes = Awaited<ReturnType<typeof quotes>>;
type Notes = ReturnType<typeof readNotesTool>;

const excerpt = (text: string, max: number) => text.length > max ? `${text.slice(0, max - 1)}…` : text;

// Compact projections. The underlying readers keep their contracts for scripts,
// the site and Telegram. Returning the original object on detail also preserves old evidence.
export function accountOutput(full: Account, detail = false, tradeCount = full.recentTradesEod?.trades.length ?? 0) {
  if (detail) return full;
  const legacy = full.holdings.filter(h => h.weightPct === 0 && h.last === 0);
  return { ...full,
    statement: { asOf: full.statement.asOf, ageDays: full.statement.ageDays, refresh: { status: full.statement.refresh.status } },
    ...(full.statement.tradeRecordNote || full.statement.refresh.status === "failed" ? { statementWarning: [full.statement.refresh.status === "failed" ? full.statement.note : undefined, full.statement.tradeRecordNote].filter(Boolean).join(" ") } : {}),
    holdings: full.holdings.filter(h => h.weightPct !== 0 || h.last !== 0).map(h => {
      const { dailyHistory, heldOver1yPct, ownerIntent, ...row } = h;
      return { ...row,
        ...(!("option" in h) ? { barsAsOf: h.barsAsOf ?? dailyHistory?.asOf ?? null,
          ...(dailyHistory && !dailyHistory.coverage.startsWith("Complete daily history.") ? { coverage: dailyHistory.coverage } : {}) } : {}),
        ...(ownerIntent ? { ownerIntent: { ...ownerIntent, thesis: excerpt(ownerIntent.thesis, 160) } } : {}),
      };
    }),
    ...(legacy.length ? { legacyHoldingsOmitted: legacy.length } : {}),
    ...(full.recentTradesLastLive && full.recentTradesLastLive.trades.length > 10 ? { recentTradesLastLive: {
      ...full.recentTradesLastLive,
      trades: [...full.recentTradesLastLive.trades].sort((a, b) => (b.date ?? "").localeCompare(a.date ?? "")).slice(0, 10),
      omitted: full.recentTradesLastLive.trades.length - 10,
    } } : {}),
    recentTradesEod: full.recentTradesEod ? { ...full.recentTradesEod,
      trades: [...full.recentTradesEod.trades].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 10),
      count: tradeCount, omitted: Math.max(0, tradeCount - 10),
    } : undefined,
  };
}

export function quotesOutput(full: Quotes, detail = false) {
  if (detail) return full;
  const now = Date.now(), nowIso = new Date(now).toISOString(), clock = sessionClock(nowIso);
  const end = usRegularCloseMinute(clock.date);
  const regular = end !== undefined && clock.minute >= 570 && clock.minute < end;
  const close = lastCompletedUsClose(nowIso);
  const b = full.budget;
  const warning = b.usedLast24h + (b.analystInFlight ?? b.inFlight) >= b.budget ? "Desk budget reached, including pending requests."
    : b.providerRemaining === null ? "Provider balance unavailable."
    : b.providerRemaining - b.inFlight <= b.reserveFloor ? "Provider balance at or below reserve, including pending requests." : undefined;
  // A coin row (BTC-USD, ETH-USD) has no US share session timing and is already short.
  return { quotes: full.quotes.map(q => {
    if ("error" in q || !("timing" in q)) return q;
    const snapshotUpdatedAt = q.timing.snapshotUpdatedAt ?? q.updated ?? null;
    const at = snapshotUpdatedAt === null ? NaN : Date.parse(snapshotUpdatedAt);
    const age = now - at;
    const staleReason = !Number.isFinite(at) ? "Snapshot time unavailable."
      : age < 0 ? "Snapshot time is in the future."
      : regular ? age > 5 * 60_000 ? "Snapshot is more than 5 minutes old." : undefined
      : close ? at < Date.parse(close.at) ? "Snapshot predates the last regular close." : undefined
      : "US session calendar unavailable.";
    // Only the exact completed session can supply the missing close; no provider read.
    const saved = staleReason && !regular && close ? bars(q.symbol).findLast(b => b.date === close.date) : undefined;
    return {
      symbol: q.symbol, source: q.source, ...(q.fallbackReason ? { fallbackReason: q.fallbackReason } : {}), last: q.last, bid: q.bid, ask: q.ask, changePct: q.changePct,
      // Never promote a receipt/snapshot timestamp to an exchange last-trade time.
      lastTradeAt: q.timing.lastTrade.at, session: q.timing.lastTrade.session,
      snapshotUpdatedAt: Number.isFinite(at) ? snapshotUpdatedAt : null,
      snapshotAgeMinutes: Number.isFinite(age) && age >= 0 ? Math.floor(age / 60_000) : null,
      stale: staleReason !== undefined, ...(staleReason ? { staleReason } : {}),
      // asOf, and late with its plain line during regular hours (src/data/freshness.ts).
      ...freshnessFields(snapshotUpdatedAt ?? q.timing.lastTrade.at, nowIso),
      ...(saved ? { sessionClose: { date: saved.date, price: saved.close } } : {}),
      ...("perpetual" in q ? { perpetual: q.perpetual } : {}),
    };
  }), budget: { usedLast24h: b.usedLast24h, budget: b.budget, providerRemaining: b.providerRemaining, ...(warning ? { warning } : {}) },
    note: "A stale row must not be quoted as the current price. sessionClose is the dated stored regular close; perpetual is the current perpetual-contract price, not an exchange quote. lastTradeAt/session describe the exchange trade; unknown stays unknown. Snapshot age does not certify last-trade or bid/ask freshness. Full timing and budget evidence: detail=true." };
}

export function scanOutput(full: Scan, detail = false) {
  if (detail) return full;
  const watchlist = "watchlist" in full ? full.watchlist : undefined;
  return { ...full,
    ...(watchlist && "entries" in watchlist ? { watchlist: { ...watchlist, entries: undefined,
      total: watchlist.entries.length,
      coverageCounts: watchlist.entries.reduce<Record<string, number>>((counts, row) => {
        const status = row.status; counts[status] = (counts[status] ?? 0) + 1; return counts;
      }, {}), omitted: watchlist.entries.length,
      note: "Every saved member was considered. Full membership, identities and per-member coverage: detail=true.",
    } } : {}),
    rows: full.rows.map(({ dailyHistory, ...row }) => ({ ...row,
      ...(!dailyHistory.coverage.startsWith("Complete daily history.") ? { coverage: dailyHistory.coverage } : {}),
    })),
    returned: full.rows.length, omitted: full.matches - full.rows.length,
  };
}

// Shared columns avoid repeating the same breadth/window evidence keys for every theme.
// Dates, comparable denominators and membership basis remain explicit; no new ranking.
export const SECTOR_COLUMNS = ["theme", "median20d", "median60d", "pctAbove50d", "pctAbove200d", "members", "breadth50dMembers", "breadth200dMembers", "etf", "leaders", "laggards", "heldWeightPct", "held", "rank", "rank1wAgo", "rankChange1w", "rankBasis", "changes1w", "changes4w", "relativeReturns20d", "relativeReturns60d", "dailyMove"] as const;
export function sectorsOutput(full: Sectors, detail = false) {
  if (detail) return full;
  const windows: unknown[][] = [];
  const window = (values: unknown[]) => {
    const key = JSON.stringify(values), found = windows.findIndex(row => JSON.stringify(row) === key);
    if (found >= 0) return found;
    windows.push(values); return windows.length - 1;
  };
  const change = (c: Sectors["themes"][number]["changes1w"]) => [window([c.from, c.asOf, c.sessions, c.membershipBasis]),
    ...[c.above50d, c.above200d].map(b => [b.denominator, b.pctBefore, b.pctNow, b.changePp]),
    c.medianReturnPct, c.returnDenominator, "newlyMakingHighsCount" in c ? c.newlyMakingHighsCount : c.newlyMakingHighs.length, c.highsDenominator];
  const relative = (r: Sectors["themes"][number]["relativeReturns"]["d20"]) => [r.returnPct, r.vsSpyPp, r.vsQqqPp, r.eligibleMembers, r.totalMembers];
  return { ...full,
    themes: full.themes.map(r => [r.theme, r.median20d, r.median60d, r.pctAbove50d, r.pctAbove200d, r.members, r.breadth50dMembers, r.breadth200dMembers,
      r.etf, r.leaders, r.laggards, r.heldWeightPct, r.held, r.rank, r.rank1wAgo, r.rankChange1w, r.rankBasis,
      change(r.changes1w), change(r.changes4w), relative(r.relativeReturns.d20), relative(r.relativeReturns.d60),
      [window([r.dailyMove.from, r.dailyMove.asOf, 1, "current members restated"]), r.dailyMove.equalWeightChangePct, r.dailyMove.medianChangePct, r.dailyMove.members, r.dailyMove.excludedCount,
        r.dailyMove.upMembers, r.dailyMove.downMembers, r.dailyMove.unchangedMembers]]),
    columns: SECTOR_COLUMNS,
    windows, windowColumns: ["from", "asOf", "sessions", "membershipBasis"],
    changeColumns: ["window", "above50d", "above200d", "medianReturnPct", "returnDenominator", "newlyMakingHighsCount", "highsDenominator"],
    breadthColumns: ["denominator", "pctBefore", "pctNow", "changePp"],
    relativeReturnColumns: ["returnPct", "vsSpyPp", "vsQqqPp", "eligibleMembers", "totalMembers"],
    dailyMoveColumns: ["window", "equalWeightChangePct", "medianChangePct", "members", "excludedCount", "upMembers", "downMembers", "unchangedMembers"],
    presentation: { ...full.presentation, omitted: full.presentation.matchingThemes - full.presentation.returnedThemes,
      summarized: "Rows follow columns; nested arrays follow their named columns; window indexes windows. Full members, breadth transitions, high makers and daily movers: detail=true." },
  };
}

export function notesOutput(full: Notes, args: { detail?: boolean; query?: string } = {}) {
  if (args.detail || !("notes" in full) || !full.notes.length) return full;
  const file = args.query?.replace(/^notes\//i, "").toLowerCase();
  if (file && full.notes.some(n => [n.file, ...(n.previousFiles ?? [])].some(f => f.toLowerCase() === file))) return full;
  return { notes: full.notes.map(n => ({ file: n.file, title: n.title, createdAt: n.createdAt, source: n.source,
    symbols: n.symbols, model: n.model, job: n.job, persona: n.persona, headline: n.headline, bookImpact: n.bookImpact,
    ideaIds: n.ideaIds, body: excerpt(n.body, 700), bodyChars: n.body.length, excerptClipped: n.body.length > 700,
  })), note: "Excerpts are discovery only. Read complete evidence with query=<file> or detail=true; full metadata and source witnesses are retained there." };
}

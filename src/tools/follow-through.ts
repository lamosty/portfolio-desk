import { loadLevelsForRead } from "../store-readers";
import { config } from "../config";
import { historyBars, withBarHistoryCache } from "../data/bars";
import { cachedQuote, type Quote } from "../data/marketdata";
import { quoteTiming, US_SESSION_HOLIDAYS } from "../data/volume";
import { round } from "../calc/indicators";
import { grade, isOptionIdea, nyDate, type Graded } from "../grade";
import { addDays } from "../mirror";
import { callDirection, isIntent, resolveIdeaFamilies, resolveIdeaExit, retainGradeHistory, originOf, readIdeas, type Idea } from "../store";
import { followThroughPrice, dateCoverage } from "./shared";


function ideaSessionsUntil(today: string, date: string): number | null {
  if (today < "2026-01-01" || date > "2028-12-31") return null;
  let sessions = 0;
  for (let day = addDays(today, 1); day <= date; day = addDays(day, 1)) {
    const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
    if (weekday > 0 && weekday < 6 && !US_SESSION_HOLIDAYS.has(day)) sessions++;
  }
  return sessions;
}

export function ideaObservationBars(idea: Idea, stock: ReturnType<typeof historyBars>, benchmark: ReturnType<typeof historyBars>, today: string) {
  const history = retainGradeHistory(idea, stock, benchmark);
  const available = (rows: typeof history.stock) => rows.filter(b => b.date <= today && (!history.gap || b.date <= history.gap.after));
  return { history, stock: available(history.stock), benchmark: available(history.benchmark) };
}

export function freshIdeaQuote(symbol: string, now: number, today: string, closeDate?: string) {
  const q = cachedQuote(symbol);
  const age = q?.lastTradeAt ? now - Date.parse(q.lastTradeAt) : Infinity;
  return q?.last && Number.isFinite(q.last) && q.last > 0 && age >= 0 && age <= 5 * 60_000
    && nyDate(q.lastTradeAt!) === today && (!closeDate || today >= closeDate)
    && !(q.bid !== undefined && q.ask !== undefined && q.bid > q.ask) ? q : undefined;
}

export function observeIdeaExit(idea: Idea, exit: NonNullable<ReturnType<typeof resolveIdeaExit>>, monitor: Graded, today: string, quote?: Quote) {
  if (!exit.active) return { hit: null };
  const quoteTouches = exit.basis === "touch" && !!quote?.last && !!monitor.observationDate && today > monitor.observationDate
    && (callDirection(idea) === "short" ? quote.last >= exit.level : quote.last <= exit.level);
  const datedExit = monitor.plan?.exitObservation;
  return { quoteTouches, datedExit, hit: quoteTouches || !!datedExit ? true : monitor.plan?.exitStatus === "not_observed" ? false : null,
    observedOn: datedExit?.date ?? (quoteTouches ? quote?.lastTradeAt : undefined) };
}

/** Latest explicit amendments, independently of the session's since filter. No broker fills inferred. */
export function openIdeaFollowThrough(all: Idea[] = readIdeas(), now: number = Date.now(), detail = false) {
  return withBarHistoryCache(() => cachedOpenIdeaFollowThrough(all, now, detail));
}
function cachedOpenIdeaFollowThrough(all: Idea[], now: number, detail: boolean) {
  const today = nyDate(new Date(now).toISOString());
  const families = resolveIdeaFamilies(all, now);
  const benchSymbol = config().benchmark;
  const histories = new Map<string, ReturnType<typeof historyBars>>();
  const local = (symbol: string) => {
    if (!histories.has(symbol)) histories.set(symbol, historyBars(symbol).filter((b) => b.date <= today));
    return histories.get(symbol)!;
  };
  const benchmark = local(benchSymbol);
  const bookLevels = loadLevelsForRead().levels;
  let completed = 0;
  const rows = [...families.values()].flatMap(({ head: idea, cancelled }) => {
    if (cancelled || isIntent(idea) || idea.marketWatch) return [];
    const horizonDate = idea.watchIdentity?.horizonEnd ?? addDays(nyDate(idea.createdAt), idea.horizonDays);
    const endDate = isOptionIdea(idea) && idea.expiry ? idea.expiry : horizonDate;
    // A completed research window is not an executed exit. Keep today's ending window visible.
    if (endDate < today && benchmark.at(-1)?.date && benchmark.at(-1)!.date >= endDate
      && !(idea.orderIntent?.state === "open" && today <= addDays(idea.orderIntent.validUntil, 1))) { completed++; return []; }
    const { history, stock, benchmark: bench } = ideaObservationBars(idea, local(idea.symbol), benchmark, today);
    const getBars = (s: string) => s === idea.symbol ? stock : bench;
    const g = grade(idea, getBars);
    // Option entry/exit levels refer to the underlying; they cannot establish an option fill/return.
    const monitor = isOptionIdea(idea) ? grade({ ...idea, action: "underlying_monitor", legs: undefined, observationBasis: "next_common_close",
      ...(!g.pendingEntry && g.entryGate?.status === "entered" ? { entryNotBefore: undefined, entryCondition: undefined, entryConditionConfirmedAt: undefined } : {}) }, getBars) : g;
    const close = stock.at(-1);
    const freshQuote = freshIdeaQuote(idea.symbol, now, today, close?.date);
    const mark = freshQuote?.last ?? close?.close;
    const distance = (level: number | undefined) => mark && level !== undefined ? round((level / mark - 1) * 100, 2) : null;
    const entryLevel = idea.entryMax ?? idea.entryMin;
    const conditional = entryLevel !== undefined;
    const fillBy = idea.watchIdentity?.fillBy ?? idea.fillBy ?? addDays(nyDate(idea.createdAt), 10);
    const quoteTouchesEntry = freshQuote && conditional && today > nyDate(idea.createdAt)
      && today <= fillBy
      && (idea.entryMax === undefined || mark! <= idea.entryMax) && (idea.entryMin === undefined || mark! >= idea.entryMin);
    let entryStatus: "pending" | "traded" | "expired" | "unknown" = monitor.fill === "filled" || (!conditional && monitor.observationDate) ? "traded"
      : monitor.fill === "not_filled" ? "expired" : monitor.fill === "unknown" || (monitor.ungraded && !monitor.ungraded.startsWith("waiting for the first common close")) ? "unknown" : "pending";
    if (entryStatus === "pending" && conditional && today > fillBy && !history.gap) {
      // A weekend/holiday deadline can expire before the next EOD bar arrives, but only with
      // complete observations of every scheduled session in the entry window.
      const required = ideaSessionsUntil(nyDate(idea.createdAt), fillBy);
      const observed = new Set(bench.filter((b) => b.date > nyDate(idea.createdAt) && b.date <= fillBy && stock.some((s) => s.date === b.date)).map((b) => b.date));
      if (required !== null && observed.size === required) entryStatus = "expired";
    }
    let entryGate = g.entryGate;
    if (entryStatus === "pending" && quoteTouchesEntry) {
      const dateAllowed = !idea.entryNotBefore || today >= idea.entryNotBefore;
      const conditionAllowed = !idea.entryCondition || idea.entryConditionConfirmedAt && freshQuote!.lastTradeAt! >= idea.entryConditionConfirmedAt;
      if (dateAllowed && conditionAllowed) {
        entryStatus = "traded";
        if (entryGate) entryGate = { ...entryGate, status: g.pendingEntry ? "awaiting_option_prices" : "entered", note: "Current price reached the eligible band; graded stock returns still await a qualifying EOD close, and option reference legs await fresh pricing." };
      } else if (entryGate && dateAllowed) entryGate = { ...entryGate, status: "awaiting_confirmation", note: "Price reached, condition awaiting confirmation." };
    }
    const exit = resolveIdeaExit(idea.symbol, idea, bookLevels, today);
    const exitObservation = exit && observeIdeaExit(idea, exit, monitor, today, freshQuote);
    const bookConflicts = exit?.conflicts.map(({ level, basis, until, sources }) => ({ level, basis, until, sources })) ?? [];
    const catalystSessions = idea.catalystDate ? ideaSessionsUntil(today, idea.catalystDate) : undefined;
    const horizonSessions = ideaSessionsUntil(today, horizonDate);
    const commonEnd = bench.filter((b) => stock.some((s) => s.date === b.date)).at(-1)?.date;
    const result = g.pendingEntry ? { pendingEntry: g.pendingEntry } : !history.gap && g.kind === "stock" && g.nowPct !== undefined && g.nowVsBenchPct !== undefined
      ? { asOf: commonEnd, pct: g.nowPct, vsBenchmarkPct: g.nowVsBenchPct }
      : { unavailable: history.gap?.reason ?? g.ungraded ?? (g.kind === "option" ? "No current option mark; underlying movement is not an option return." : "No matched EOD entry observation yet.") };
    const dates = [entryStatus === "pending" ? idea.watchIdentity?.fillBy ?? idea.fillBy ?? (conditional ? addDays(nyDate(idea.createdAt), 10) : undefined) : undefined, idea.catalystDate, horizonDate, idea.expiry].filter((d): d is string => !!d && d >= today).sort();
    return [{ id: idea.id, createdAt: idea.createdAt, ...(idea.amends ? { amends: idea.amends, rootId: idea.rootId } : {}), symbol: idea.symbol, action: idea.action, kind: g.kind, origin: originOf(idea), ...(idea.deskView ? { deskView: idea.deskView } : {}), ...(idea.tape ? { tape: idea.tape } : {}),
      entryMin: idea.entryMin, entryMax: idea.entryMax, exitPrice: idea.exitPrice, exitBasis: idea.exitBasis, exitUntil: idea.exitUntil, sizePctNav: idea.sizePctNav,
      ...(detail ? { decision: idea } : {}),
      ...(history.excluded ? { gradingEvidence: { excludedStockDates: dateCoverage(history.excluded.stock, detail), excludedBenchmarkDates: dateCoverage(history.excluded.benchmark, detail), warning: history.excluded.reason } } : {}),
      priceEvidence: freshQuote ? { source: freshQuote.source ?? "unknown", timing: quoteTiming(freshQuote) } : followThroughPrice(close, detail),
      priceAsOf: freshQuote?.lastTradeAt ?? close?.date ?? null, priceBasis: freshQuote ? "cached_quote" : "eod_close",
      entry: { ...(entryGate ? { gate: entryGate, ...(freshQuote && quoteTouchesEntry ? { priceObservation: { price: mark, at: freshQuote.lastTradeAt, beforeNotBefore: !!idea.entryNotBefore && today < idea.entryNotBefore } } : {}) } : {}), status: g.pendingEntry && entryStatus !== "expired" ? "pending" : entryStatus, ...(g.pendingEntry ? { underlyingStatus: entryStatus } : {}), distancePct: distance(conditional ? entryLevel : monitor.observationDate ? monitor.entryPrice : idea.entryPrice), distanceBasis: conditional ? "condition" : monitor.observationDate ? "observation_close" : "logged_reference", ...(conditional ? { condition: idea.entryMin !== undefined && idea.entryMax !== undefined ? "band" : idea.entryMax !== undefined ? "at_or_below" : "at_or_above", ...(idea.entryMin !== undefined && idea.entryMax !== undefined ? { entryMin: idea.entryMin, entryMax: idea.entryMax, distanceToMinPct: distance(idea.entryMin), distanceToMaxPct: distance(idea.entryMax) } : {}), fillBy } : {}), ...(monitor.fillDate || monitor.observationDate ? { observedOn: monitor.fillDate ?? monitor.observationDate } : quoteTouchesEntry && entryStatus === "traded" ? { observedOn: freshQuote!.lastTradeAt } : {}), ...(monitor.ungraded ? { coverage: monitor.ungraded } : {}) },
      ...(exit ? { exit: { observationBasis: exit.basis === "close" ? "strict_closing_breach" : exitObservation?.quoteTouches ? "intraday_quote_touch" : "daily_range_touch; not necessarily a closing-price breach",
        ...(!exit.active ? { active: false } : {}), ...(exit.expired ? { expired: true } : {}),
        ...(bookConflicts.length ? { ...(bookConflicts.length === 1 ? { supersededByBook: bookConflicts[0] } : { competingBookLines: bookConflicts }),
          unavailable: "Recorded exit conflicts with the current Book sell line; amend the latest idea. Historical grading is unchanged." } : {}),
        distancePct: exit.active ? distance(exit.level) : null, hit: exitObservation?.hit ?? null,
        ...(exitObservation?.observedOn ? { observedOn: exitObservation.observedOn } : {}) } } : {}),
      ...(idea.invalidation ? { invalidation: idea.invalidation } : {}),
      ...(idea.catalystDate ? { catalyst: { date: idea.catalystDate, sessionsAway: catalystSessions, within5Sessions: catalystSessions === null ? null : idea.catalystDate >= today && catalystSessions! <= 5 } } : {}),
      horizon: { date: horizonDate, sessionsAway: horizonSessions, endingWithin5Sessions: horizonSessions === null ? null : horizonDate >= today && horizonSessions <= 5, ended: horizonDate < today },
      ...(idea.expiry ? { expiry: idea.expiry } : {}), result, nextDate: dates[0] ?? null,
    }];
  });
  rows.sort((a, b) => Number(b.exit?.hit === true || b.entry.status === "expired" || b.horizon.ended) - Number(a.exit?.hit === true || a.entry.status === "expired" || a.horizon.ended)
    || b.createdAt.localeCompare(a.createdAt) || (a.nextDate ?? "9999").localeCompare(b.nextDate ?? "9999")
    || Math.min(Math.abs(a.entry.distancePct ?? Infinity), Math.abs(a.exit?.distancePct ?? Infinity)) - Math.min(Math.abs(b.entry.distancePct ?? Infinity), Math.abs(b.exit?.distancePct ?? Infinity)) || a.id.localeCompare(b.id));
  return { benchmark: benchSymbol || null, completedWindows: completed, ideas: rows,
    method: "Latest in each explicit amendment chain, excluding cancelled decisions, owner hold intents and research windows completed before today. Traded/hit means observed market levels, never executions. Stock results are prospective matched EOD closes, not stop-adjusted returns. Distances = (level / latest price - 1) × 100. Cached quotes need an exchange last-trade time no older than 5 minutes; snapshot-only timestamps cannot establish a current trade; no paid refresh. Sorted by observed exits/expired entries/overdue horizons, then newest decision, nearest date and price level. Future sessions use scheduled NYSE closures (2026–2028), not other exchanges or unscheduled closures; outside coverage the session count is unavailable.",
    creditsUsed: 0,
  };
}

import { orderStatus, cardChoices, readOrderEvidence, readSupplementalReading } from "../web/first-page";
import { readLadder, ladderSummary } from "../ladder";
import { readBetCards } from "../site-data";
import { alarmReadsSummary } from "../alarm-read";
import { standingPlans } from "../standing-plans";
import { readWeeklyPage } from "../weekly-page";
import { readProjection } from "../projection";
import { jobStateProjection } from "../job-state";
import { readOnlyData } from "../data/access";
import { loadPlanSteps } from "../store-readers";
import { savedPriceWatch } from "../price-watch";
import { costlyKeyLine } from "../costly-key-watch";
import { readJournal } from "../idea-journal";
import { alarmDeliverySummary } from "../price-delivery";
import { releasedXFeedSummary } from "../x-feed-child";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { deskTimeZone, config } from "../config";
import { bars, lastSession } from "../data/bars";
import { statementCoverage } from "../data/flex-refresh";
import { budgetStatus, earnings } from "../data/marketdata";
import { earningsCoverage, earningsDateEvidence } from "../data/earnings";
import { settledUSSessionDate, sessionClock } from "../data/volume";
import { snapshot } from "../calc/indicators";
import { themesFile } from "../calc/themes";
import { triggerKey } from "../price-watch-model";
import { grade, isOptionIdea, resolvePendingEntries } from "../grade";
import { addDays, weekMirror } from "../mirror";
import { entryGatedIdeas, linkIdeas, originOf, readIdeas, readNotes, readState, resolveIdeaFamilies, writeState } from "../store";
import { accountView, tradeHistory, EARNINGS_DATE_NOTE } from "./shared";
import { openIdeaFollowThrough } from "./follow-through";
import { forcedFlowDigest } from "../data/forced-flow";
import { readLeadersView } from "../leaders";
import { leadersHeadline } from "../why-read";
import { warningSigns } from "../signs";
import { outsideDates } from "../outside-dates";
import { quietWatchCounts } from "../watch-quiet-log";
import { savedRecordByKind } from "./scoreboard";


async function whatsNewEvidence(args: { since?: string; peek?: boolean; detail?: boolean }, signal?: AbortSignal) {
  let ownerContext: string | null;
  try {
    ownerContext = readFileSync(join(config().dataDir, "owner.md"), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    ownerContext = null;
  }
  const modeNote = readNotes().filter(n => /^Owner mode: (quiet|normal|active) until \d{4}-\d{2}-\d{2}$/.test(n.title))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.file.localeCompare(b.file)).at(-1);
  const mode = modeNote?.title.match(/^Owner mode: (quiet|normal|active) until (\d{4}-\d{2}-\d{2})$/);
  const localDay = new Intl.DateTimeFormat("sv-SE", { timeZone: deskTimeZone(), year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const expired = mode && mode[1] !== "normal" && mode[2]! < localDay ? { mode: mode[1]!, until: mode[2]! } : null;
  const ownerMode = { mode: expired ? "normal" : mode?.[1] ?? "normal", until: !expired && mode?.[1] !== "normal" ? mode?.[2] ?? null : null,
    timeZone: deskTimeZone(), expired, note: modeNote ? { file: modeNote.file, title: modeNote.title, createdAt: modeNote.createdAt, body: modeNote.body } : null };
  const state = readState();
  // Every reader passes peek, so the saved mark never moves and can be weeks old; then every list held
  // the whole history and the omitted counts meant nothing. Without an explicit since, look back at
  // most three days. An explicit since is honoured as given, however old.
  const lookBack = new Date(Date.now() - 3 * 864e5).toISOString();
  const since = args.since ?? (state.lastSessionAt && Date.parse(state.lastSessionAt) > Date.parse(lookBack) ? state.lastSessionAt : lookBack);
  const notes = readNotes().filter((n) => n.createdAt >= since);
  const recordedIdeas = readIdeas();
  const allIdeas = entryGatedIdeas(linkIdeas(recordedIdeas));
  const pending = resolvePendingEntries(allIdeas.filter(isOptionIdea).map((i) => grade(i)));
  const gatesById = new Map([...allIdeas.filter(i => !isOptionIdea(i) && (i.entryNotBefore || i.entryCondition)).map(i => grade(i)), ...pending].map(g => [g.id, g.entryGate]));
  const pendingById = new Map(pending.filter((g) => g.pendingEntry).map((g) => [g.id, g.pendingEntry!]));
  const carriedPending = new Set<string>();
  for (const { head, cancelled } of resolveIdeaFamilies(recordedIdeas, Date.now()).values()) {
    const pendingEntry = pendingById.get(head.id);
    if (!cancelled && pendingEntry && !pendingEntry.pricedAmendment && pendingEntry.condition !== "not_filled") carriedPending.add(head.id);
  }
  const ideas = allIdeas.filter(i => i.createdAt >= since || carriedPending.has(i.id));

  let accountError: string | undefined;
  const acct = await accountView().catch((e) => { accountError = (e as Error).message; return undefined; });
  const session = lastSession();
  const setupNotes: string[] = [];
  const plans = standingPlans(setupNotes, new Date().toISOString(), { detail: args.detail });
  if (ownerContext === null) setupNotes.push("No owner context: add owner.md in the data directory, or work generically and ask the owner for their context.");
  if (!acct) setupNotes.push(`No account data: ${accountError} Configure the broker connection or place data/latest.xml under the source directory (omlDir).`);
  if (session === "unknown") setupNotes.push("No benchmark session: set benchmark in the private desk.config.json, then run scripts/collect-bars.sh; legacy omlDir/data/market-history also works.");
  if (!existsSync(join(config().dataDir, "market-history")) && !existsSync(join(config().omlDir, "data", "market-history"))) setupNotes.push("No local market data: run scripts/collect-bars.sh to collect desk-owned daily bars; legacy OML_DIR remains an optional fallback.");
  if (!themesFile()) setupNotes.push("No theme list: run bun scripts/build-themes.ts to download issuer ETF holdings, or set universesFile in the private desk.config.json.");
  const today = sessionClock(new Date().toISOString()).date;
  const movers: unknown[] = [];
  const upcoming: unknown[] = [];
  const earningsUnavailable: { symbol: string; weightPct: number | null; error: string }[] = [];
  const stocks = (acct?.holdings ?? []).filter((h) => !h.option && (h.weightPct === null || Math.abs(h.weightPct) >= 0.05));
  for (const h of stocks) {
    const snap = snapshot(bars(h.symbol));
    if (snap && Math.abs(snap.chg1d ?? 0) >= Math.max(4, 2 * (snap.atrPct ?? 0))) movers.push({ symbol: h.symbol, weightPct: h.weightPct, chg1d: snap.chg1d, atrPct: snap.atrPct, asOf: snap.asOf });
  }
  // Earnings dates for US-listed holdings; cached for a week, so this costs credits about once a week.
  const us = stocks.filter((h) => h.currency === "USD" && h.assetClass === "STK" && /^[A-Z]{1,5}$/.test(h.symbol));
  for (let i = 0; i < us.length; i += 4) {
    await Promise.all(
      us.slice(i, i + 4).map(async (h) => {
        try {
          const rows = await earnings(h.symbol);
          const coverage = earningsCoverage(rows);
          if (coverage.providerUnavailable) earningsUnavailable.push({ symbol: h.symbol, weightPct: h.weightPct, error: coverage.providerUnavailable });
          const next = rows.find((r) => r.reportedEPS === undefined && r.reportDate >= today);
          if (next && (Date.parse(next.reportDate) - Date.now()) / 864e5 <= 10) upcoming.push({ symbol: h.symbol, weightPct: h.weightPct, reportDate: next.reportDate, ...earningsDateEvidence(next), estimatedEPS: next.estimatedEPS, epsBasis: next.epsBasis });
        } catch (e) {
          earningsUnavailable.push({ symbol: h.symbol, weightPct: h.weightPct, error: (e as Error).message });
        }
      }),
    );
  }
  const weekStart = addDays(today, -7);
  const hist = await tradeHistory(addDays(weekStart, -3));
  if (!args.peek) writeState({ ...state, lastSessionAt: new Date().toISOString() });
  const stateProjection = readOnlyData()
    ? (() => { const proj = readProjection(config().dataDir); return proj.ok ? proj.data : { unavailable: proj.error }; })()
    : jobStateProjection(config().dataDir, "whats_new");
  const weeklyDoc = readWeeklyPage(config().dataDir);
  const weekly = weeklyDoc === null ? undefined
    : "unavailable" in weeklyDoc ? { unavailable: weeklyDoc.unavailable }
    : { date: weeklyDoc.date, title: weeklyDoc.title, path: weeklyDoc.path, text: weeklyDoc.now };
  const bitcoinReading = readSupplementalReading(join(config().dataDir, "btc-reading.json"));
  const orderNow = Date.now(), bookPlan = loadPlanSteps().plan, cards = readBetCards(config().dataDir, 100);
  const choiceWords = Object.fromEntries(readNotes().filter(n => n.source === "interactive").map(n => [n.file, n.body]));
  const orderFills = readOrderEvidence(acct?.asOf ?? null, allIdeas, bookPlan, orderNow);
  const projectedOpenIdeas = openIdeaFollowThrough(recordedIdeas, orderNow, args.detail);
  const latestById = new Map(allIdeas.map(i => [i.id, i]));
  const openIdeas = {...projectedOpenIdeas, ideas: projectedOpenIdeas.ideas.map(row => {
    const idea = latestById.get(row.id)!;
    const step = bookPlan.find(p => p.ideaId === idea.id || p.ideaId === idea.rootId);
    return {...row, ...(idea.orderIntent ? {orderStatus: orderStatus(idea, {...orderFills, planDate:step?.date}, cardChoices({cards, choiceWords}, idea, orderNow), orderNow)} : {})};
  })};
  return {
    // Every sign that is on leads the first read of every session, chat or job, so a filed risk reaches each answer.
    warningSigns: warningSigns(),
    stateProjection,
    ...(weekly !== undefined ? { weekly } : {}),
    // A leaders read failure must cost only this part, never the first read of every session.
    leaders: (() => { try { return leadersHeadline(readLeadersView(config().dataDir)); } catch { return { unavailable: "The leaders list could not be read from saved data." }; } })(),
    ownerContext,
    ...(config().xFeed?.enabled ? { xFeed: await releasedXFeedSummary(undefined, signal) } : {}),
    ownerMode,
    standingPlans: plans,
    // A ladder read failure must not take down the first read of every session.
    ladder: (() => { try { return ladderSummary(readLadder()); } catch { return { unavailable: "Saved ladder evidence is unavailable." }; } })(),
    recordByKind: (() => { try {
      const records = savedRecordByKind();
      return { how: "A call states the line for its kind and horizon; a kind and horizon not listed has no graded calls yet, so its record counts as a coin flip.",
        lines: Object.values(records).flatMap(kind => (["weeks", "months", "years", "none"] as const)
          .flatMap(band => kind[band].matured > 0 || kind[band].open > 0 ? [kind[band].line] : [])) };
    } catch { return { unavailable: "The record by kind of call could not be read from saved data." }; } })(),
    ...(bitcoinReading ? {bitcoinReading} : {}),
    priceWatch: savedPriceWatch(config().dataDir, Date.now()),
    costlyKeyWatch: costlyKeyLine(config().dataDir, Date.now()),
    alarmDelivery: alarmDeliverySummary(readJournal(config().dataDir), Date.now(), args.detail === true),
    alarmReads: alarmReadsSummary(config().dataDir),
    quietWatches: quietWatchCounts(config().dataDir, Date.now()),
    ...(setupNotes.length ? { setupNotes } : {}),
    since,
    lastSession: session, expectedThrough: settledUSSessionDate(),
    account: acct ? { statement: statementCoverage(), source: acct.source, asOf: acct.asOf, cashPct: acct.cashPct, investedPct: acct.investedPct, fillsToday: acct.fillsToday.length, restingOrders: acct.restingOrders, ...(acct.note ? { note: acct.note } : {}), ...(acct.valuationNote ? { valuationNote: acct.valuationNote } : {}) } : "unavailable",
    notes: notes.map((n) => ({ file: n.file, title: n.title, createdAt: n.createdAt, source: n.source, symbols: n.symbols, body: n.body,
      ...(n.model !== undefined ? { model: n.model } : {}), ...(n.job !== undefined ? { job: n.job } : {}),
      ...(n.persona !== undefined ? { persona: n.persona } : {}), ...(n.ideaIds !== undefined ? { ideaIds: n.ideaIds } : {}),
      ...(n.bookImpact !== undefined ? { bookImpact: n.bookImpact } : {}), ...(n.headline !== undefined ? { headline: n.headline } : {}), ...(n.xItems !== undefined ? { xItems: n.xItems } : {}),
      ...(n.betCardChoice !== undefined ? { betCardChoice: n.betCardChoice } : {}),
      ...(n.ladderView !== undefined ? { ladderView: n.ladderView } : {}) })),
    // Logged ideas are proposals and calls, not positions; the time and price they were logged at say how old their levels are.
    ideasLogged: ideas.map((i) => ({
      ...(i.tape ? { tape: i.tape } : {}),
      id: i.id, createdAt: i.createdAt, source: i.source, origin: originOf(i), ...(i.deskView ? { deskView: i.deskView } : {}), symbol: i.symbol, action: i.action, structure: i.structure, sizePctNav: i.sizePctNav,
      ...(i.stageFraction != null ? { stageFraction: i.stageFraction } : {}), ...(i.orderIntent != null ? { orderIntent: i.orderIntent } : {}),
      ...(i.ownerResponse ? { ownerResponse: i.ownerResponse } : {}), ...(i.discussions ? { discussions: i.discussions } : {}),
      ...(i.watchIdentity ? { intent: { headId: i.id, termsHash: i.watchIdentity.termsHash, intentAt: i.watchIdentity.anchorAt } } : {}),
      ...(i.entryPrice !== undefined ? { entryDate: i.entryDate, entryPrice: i.entryPrice } : {}), ...(i.entryMax !== undefined ? { entryMax: i.entryMax } : {}), ...(i.entryMin !== undefined ? { entryMin: i.entryMin } : {}), ...(i.exitPrice !== undefined ? { exitPrice: i.exitPrice } : {}),
      ...(i.fillBy ? { fillBy: i.fillBy } : {}), ...(i.entryNotBefore ? { entryNotBefore: i.entryNotBefore } : {}), ...(i.entryCondition ? { entryCondition: i.entryCondition } : {}), ...(i.amends ? { amends: i.amends, rootId: i.rootId } : {}),
      ...(pendingById.has(i.id) ? { pendingEntry: pendingById.get(i.id) } : {}), ...(gatesById.get(i.id) ? { entryGate: gatesById.get(i.id) } : {}),
      thesis: i.thesis,
      invalidation: i.invalidation, horizonDays: i.horizonDays, catalystDate: i.catalystDate, expiry: i.expiry,
    })),
    openIdeas,
    ownerTradingLast7d: weekMirror(hist.trades, weekStart, hist.navBase, allIdeas, hist.coveredUntil, hist.tradeMerge),
    holdingMovers: movers,
    holdingEarningsNext10d: upcoming,
    holdingEarningsUnavailable: earningsUnavailable,
    ...(upcoming.length ? { earningsDateNote: EARNINGS_DATE_NOTE } : {}),
    // Dated events at companies the owner doesn't hold that bear on a holding or a big bet, next 14 days; never throws.
    outsideDates: await outsideDates(today),
    // Who must buy or sell in the next 30 days (index changes, lock-ups, expiries); saved data only.
    forcedFlow: forcedFlowDigest(),
    marketdataBudget: budgetStatus(),
  };
}

export const SUMMARY_ALLOWANCE_BYTES = 50_000;

/** A projection only: raw journals and note bodies remain authoritative and untouched. */
export function compactWhatsNew(full: Awaited<ReturnType<typeof whatsNewEvidence>>, targetBytes?: number) {
  const encodedBytes = (part: unknown) => part === undefined ? 0 : Buffer.byteLength(JSON.stringify(part), "utf8");
  // The 24-hour mark for recent alarm and read rows.
  const cutoff = Date.now() - 864e5;
  const recent = (when: string) => !Number.isFinite(Date.parse(when)) || Date.parse(when) >= cutoff;
  const count = (total: number, returned: number) => ({ total, returned, omitted: total - returned });
  const newest = (a: { createdAt: string; id?: string }, b: { createdAt: string; id?: string }) => b.createdAt.localeCompare(a.createdAt) || (a.id ?? "").localeCompare(b.id ?? "");
  // Sessions read notes as "what was written since I last looked". A night of background jobs
  // writes dozens, and a newest-eight list dropped the interactive notes that record decisions
  // and trades. So every note of the last 24 hours is listed and never cut; only above
  // 100 such rows do the oldest plain background ones give way. Fewer than eight fill up with older notes.
  // Logged ideas get the same treatment: every idea of the day is a row, and above 100 the oldest
  // background ones give way.
  // Notes and ideas get one hour of margin: a reader that runs once a day, a minute later than the day
  // before, would otherwise never see a note written in that minute.
  const noteCutoff = Date.now() - 25 * 36e5;
  const dayNote = (when: string) => !Number.isFinite(Date.parse(when)) || Date.parse(when) >= noteCutoff;
  function dayAndOlder<T extends { createdAt: string; id?: string }, R>(all: T[], droppable: (r: T) => boolean, row: (r: T) => R) {
    const sorted = [...all].sort(newest), day = sorted.filter(r => dayNote(r.createdAt)), capped = day.filter(droppable);
    const overCap = new Set(capped.slice(Math.max(0, capped.length - Math.max(0, day.length - 100))));
    const dayRows = day.filter(r => !overCap.has(r)).map(row);
    return { dayRows, rows: [...dayRows, ...sorted.filter(r => !dayNote(r.createdAt)).slice(0, Math.max(0, 8 - dayRows.length)).map(row)] };
  }
  const notesView = dayAndOlder(full.notes, n => n.source === "background" && n.bookImpact !== "needs-you" && n.bookImpact !== "plan",
    n => ({ createdAt: n.createdAt, title: n.title, file: n.file, source: n.source,
      ...(n.job !== undefined ? { job: n.job } : {}),
      ...(n.bookImpact !== undefined ? { bookImpact: n.bookImpact } : {}), ...(n.headline !== undefined ? { headline: n.headline } : {}),
      ...(n.xItems ? { xItemsCount: n.xItems.length } : {}) }));
  const ideasView = dayAndOlder(full.ideasLogged, i => i.source === "background",
    i => ({ createdAt: i.createdAt, id: i.id, symbol: i.symbol, action: i.action, deskView: i.deskView ?? null, ...(i.tape ? { tape: i.tape } : {}) }));
  // outsideDates is bounded at 40 rows by its reader, so it is kept whole and counted here like warningSigns.
  const protectedBytes = encodedBytes(full.warningSigns) + encodedBytes(full.stateProjection) + encodedBytes(full.weekly) + encodedBytes(full.ownerContext)
    + encodedBytes(full.outsideDates) + encodedBytes(full.recordByKind) + [...notesView.dayRows, ...ideasView.dayRows].reduce((sum, row) => sum + encodedBytes(row), 0);
  const watches = [...full.priceWatch.plans].sort((a, b) => newest(a.decision, b.decision));
  function criticalWatch(p: typeof full.priceWatch.plans[number]) {
    return p.status === "agreed" || p.alarmEligible || p.conditionEligible || !!p.decision.marketWatch;
  }
  const watchKeys = (p: typeof watches[number]) => (p.decision.marketWatch?.levels ?? [undefined])
    .map(level => triggerKey(p.decision, level === undefined ? "trade" : "close", level));
  const criticalKeys = new Set(watches.filter(criticalWatch).flatMap(watchKeys));
  const criticalIncidents = new Set(full.priceWatch.delivery.filter(d => criticalKeys.has(d.packetKey)).map(d => d.incidentId));
  const deliveryStates = new Map(full.priceWatch.delivery.map(d => [d.packetKey, d.state]));
  const criticalWatches = watches.filter(criticalWatch).length;
  const result = structuredClone({
    ...full,
    // Preserve short owner decisions verbatim; a long agent-written note must not
    // displace the weekly plan or trades. Its complete words remain on detail.
    ownerMode: { ...full.ownerMode, note: full.ownerMode.note ? { ...full.ownerMode.note,
      body: full.ownerMode.note.body.slice(0, 1000),
      ...(full.ownerMode.note.body.length > 1000 ? { bodyOmittedCharacters: full.ownerMode.note.body.length - 1000 } : {}),
    } : null },
    account: typeof full.account === "object" ? { ...full.account, statement: { ...full.account.statement,
      refresh: { ...full.account.statement.refresh, responses: undefined },
    } } : full.account,
    marketdataBudget: { ...full.marketdataBudget, usageLast24h: { ...full.marketdataBudget.usageLast24h,
      byJob: [], coverage: { note: "Lower-bound charges, not the account bill. Unknown costs and attribution: detail=true." },
    } },
    standingPlans: full.standingPlans.map(p => ({ planId: p.planId, name: p.name,
      weeklyBasePctPortfolio: p.weeklyBasePctPortfolio,
      currentScore: p.currentScore ? { date: p.currentScore.date, score: p.currentScore.score } : null,
      bandRule: p.bandRule ? { saleCashPctPortfolio: p.bandRule.saleCashPctPortfolio } : null,
      thisWeek: p.thisWeek ? { week: p.thisWeek.week, through: p.thisWeek.through, status: p.thisWeek.status,
        scheduledPctPortfolio: p.thisWeek.pageScheduledPctPortfolio ?? p.thisWeek.scheduledPctPortfolio,
        confirmedDoneBandReached: p.thisWeek.purchaseFacts?.confirmedDoneBandReached ?? null,
        canConfirmGrossBuyAbsence: p.thisWeek.purchaseFacts?.canConfirmGrossBuyAbsence ?? false,
        evidenceThrough: p.thisWeek.purchaseFacts?.coverage.contiguousThroughDay ?? null,
        purchaseFacts: p.thisWeek.purchaseFacts } : null,
    })),
    holdingEarningsNext10d: full.holdingEarningsNext10d.map(value => {
      const r = value as Record<string, unknown>;
      return { symbol: r.symbol, date: r.date ?? r.reportDate, dateStatus: r.dateStatus ?? "estimated",
        time: r.time ?? r.reportTime ?? "unknown", fiscal: r.fiscal };
    }),
    // List each backstop once, compactly. Full packets, read text and watch evidence are one
    // detail call away; repeating them per row can exceed a tool result before research fits.
    alarmDelivery: { ...full.alarmDelivery,
      warning: "Unconfirmed alarms may not have reached you on Telegram. Reading never clears or retries them.",
      unresolved: full.alarmDelivery.unresolved.map(r => ({ id: r.incidentId, symbol: r.symbol, kind: r.alarm,
        level: r.level, entryMin: r.entryMin, entryMax: r.entryMax, when: r.observedAt,
        ...(criticalIncidents.has(r.incidentId) ? { critical: true } : {}),
        delivery: r.recoveryState, outstanding: r.bookkeepingPending ? "accepted delivery bookkeeping" : "confirm delivery" })).sort((a, b) => b.when.localeCompare(a.when)) },
    alarmReads: { ...full.alarmReads, unresolved: full.alarmReads.unresolved.map(r => ({ id: r.id,
      kind: "alarm_read", when: r.acceptedAt, delivery: r.state,
      outstanding: ["uncertain", "delivery_intent"].includes(r.state) ? "read delivery unconfirmed" : r.state === "failed" ? "read not delivered" : "read delivery pending",
      evidence: r.evidence.map(e => ({ symbol: e.symbol, kind: e.action, level: e.level, entryMin: e.entryMin, entryMax: e.entryMax })) })).sort((a, b) => b.when.localeCompare(a.when)) },
    priceWatch: { ...full.priceWatch, delivery: undefined, closed: [], receipts: [], plans: watches.map(p => ({
      id: p.decision.id, symbol: p.decision.symbol, kind: p.decision.marketWatch?.kind ?? p.decision.action,
      trigger: p.decision.marketWatch ? { levels: p.decision.marketWatch.levels, currency: p.decision.marketWatch.currency } : { entryMin: p.decision.entryMin, entryMax: p.decision.entryMax },
      when: p.decision.createdAt, until: p.decision.marketWatch?.eventUntil ?? p.decision.watchIdentity?.fillBy ?? p.decision.fillBy,
      status: p.status, critical: criticalWatch(p),
      delivery: [...new Set(watchKeys(p).map(key => deliveryStates.get(key) ?? (full.priceWatch.deliveryErrors.length ? "unknown" : "not_queued")))],
      outstanding: (p.alarmExclusion ?? p.exclusion ?? "waiting for trigger").replaceAll("_", " "),
    })) },
    // Metadata such as bookImpact and job is how a fresh session spots what needs the owner;
    // bodies, sources, attribution and X items stay out (read_notes and detail: true return them).
    notes: notesView.rows,
    ideasLogged: ideasView.rows,
    openIdeas: { ...full.openIdeas,
      method: "Newest calls only; full entry/exit evidence and grading: detail=true. Observations never prove fills.",
      ideas: [...full.openIdeas.ideas].sort(newest).slice(0, 10).map(i => ({ createdAt: i.createdAt, id: i.id, symbol: i.symbol, action: i.action, deskView: i.deskView ?? null, ...(i.tape ? { tape: i.tape } : {}) })) },
    projection: {
      // The target is the encoded warningSigns, stateProjection, weekly, ownerContext, outsideDates, recordByKind and the note and idea rows
      // of the last 24 hours plus a fixed allowance for the rest, so a busy night's rows displace no other list.
      // Under a fixed ceiling, long protected text would silently empty the lists.
      targetBytes: targetBytes ?? protectedBytes + SUMMARY_ALLOWANCE_BYTES, overTarget: false,
      cut: { p0: 0, p1: 0, p2: 0, p3: 0 },
      protectedContext: "Whole warningSigns (first), ownerContext, book.first and outsideDates are never cut; the last three remain later in this response. If your client saves a large result to a file, read those fields there before answering.",
      detail: "Full records: whats_new(detail=true,peek=true,since=returned since). Notes: the notes list names every note written after the returned since and inside the last 24 hours (above 100 such notes, the oldest untagged background ones are left out); read_notes(query=file) returns one whole note; read_notes(since,until,limit=20) pages an older window, newest first. Ideas: ideasLogged names every idea logged after the returned since and inside the last 24 hours (above 100, the oldest background ones are left out).",
      notes: count(full.notes.length, 0), ideasLogged: count(full.ideasLogged.length, 0), openIdeas: count(full.openIdeas.ideas.length, 0),
      alarmDelivery: count(full.alarmDelivery.unresolved.length, 0), alarmReads: count(full.alarmReads.unresolved.length, 0),
      priceWatch: { ...count(full.priceWatch.total, 0), criticalReturned: criticalWatches, closedOmitted: full.priceWatch.closed.length, receiptsOmitted: full.priceWatch.receipts.length },
      lists: {} as Record<string, ReturnType<typeof count>>,
      standingPlanEvidenceOmitted: { recentWeeks: full.standingPlans.reduce((n, p) => n + p.lastFourWeeks.length, 0),
        indicativeRows: full.standingPlans.reduce((n, p) => n + p.indicativeSteps.rows.length, 0),
        products: full.standingPlans.reduce((n, p) => n + p.indicativeSteps.products.length, 0),
        candidates: full.standingPlans.reduce((n, p) => n + p.indicativeSteps.candidates.length, 0) },
      accountRefreshResponsesOmitted: typeof full.account === "object" && "responses" in full.account.statement.refresh ? full.account.statement.refresh.responses?.length ?? 0 : 0,
      budgetJobsOmitted: full.marketdataBudget.usageLast24h.byJob.length,
      budgetCoverageFieldsOmitted: Object.keys(full.marketdataBudget.usageLast24h.coverage).length,
    },
  });
  // Keep every note and idea row of the last 24 hours and at least the newest three note and idea pointers
  // even under pressure, so research can continue from the first read. Other floors give way after
  // supporting lists and old backstops.
  // Rows are atomic: never detach a read's symbols/levels or a watch's trigger levels.
  type Candidate = { priority: number; at: number; remove: () => void };
  const candidates: (() => Candidate | undefined)[] = [], updates: (() => void)[] = [];
  const registered = new Set<unknown>();
  function list<T>(rows: T[], totals: ReturnType<typeof count>, priority: (r: T) => number,
    when: (r: T) => string | undefined = () => undefined, keep = 0) {
    registered.add(rows);
    updates.push(() => Object.assign(totals, count(totals.total, rows.length)));
    candidates.push(() => rows.slice(keep).map((r, index) => ({ priority: priority(r), at: Date.parse(when(r) ?? "") || -Infinity,
      remove: () => { rows.splice(index + keep, 1); } })).sort((a, b) => a.priority - b.priority || a.at - b.at)[0]);
  }
  // Price comes first, because every answer opens with what price says: held lines go last, with the results dates; the other lines give way with
  // older notes. Both are in importance order, so they are cut from the end, like the forced-flow calendar.
  const leaders = result.leaders as typeof result.leaders | undefined;
  for (const [name, priority] of [["held", 3], ["other", 1]] as const) {
    const lines = leaders && "held" in leaders ? leaders[name] : undefined;
    if (!lines) continue;
    const meta = result.projection.lists[`leaders.${name}`] = count(lines.length, lines.length);
    registered.add(lines);
    updates.push(() => Object.assign(meta, count(meta.total, lines.length)));
    candidates.push(() => lines.length ? { priority, at: -Infinity, remove: () => { lines.pop(); } } : undefined);
  }
  list(result.notes, result.projection.notes, () => 1, r => r.createdAt, Math.max(3, notesView.dayRows.length));
  list(result.ideasLogged, result.projection.ideasLogged, () => 1, r => r.createdAt, Math.max(3, ideasView.dayRows.length));
  list(result.openIdeas.ideas, result.projection.openIdeas, () => 1, r => r.createdAt);
  list(result.priceWatch.plans, result.projection.priceWatch, r => r.critical ? 2 : 0, r => r.when);
  list(result.alarmDelivery.unresolved, result.projection.alarmDelivery, r => r.critical || recent(r.when) ? 2 : 0, r => r.when);
  list(result.alarmReads.unresolved, result.projection.alarmReads, r => recent(r.when) ? 2 : 0, r => r.when);
  updates.push(() => { result.projection.priceWatch.criticalReturned = result.priceWatch.plans.filter(p => p.critical).length; });
  // Forced-flow lines are in date order: under pressure the farthest go first, and the
  // calendar as a whole gives way before agreed price watches and their delivery rows.
  // Frozen captures from before the calendar have no forcedFlow at all.
  const flow = result.forcedFlow as typeof result.forcedFlow | undefined;
  const lines = flow && "lines" in flow ? flow.lines : undefined;
  if (lines) {
    const meta = result.projection.lists["forcedFlow.lines"] = count(lines.length, lines.length);
    registered.add(lines);
    updates.push(() => Object.assign(meta, count(meta.total, lines.length)));
    candidates.push(() => lines.length ? { priority: 2, at: -Infinity, remove: () => { lines.pop(); } } : undefined);
  }
  function otherLists(value: unknown, path = "") {
    if (!value || typeof value !== "object" || registered.has(value)) return;
    // A complete broker order list cannot lose rows while still claiming complete coverage.
    // The quiet log's two file paths are the only pointer to the silenced lines, so they are never cut.
    if (["warningSigns", "stateProjection", "weekly", "outsideDates", "recordByKind", "projection", "ownerMode", "account.restingOrders", "quietWatches"].includes(path)
      || /(?:errors|warnings|integrity|invalidRecords|coverage|setupNotes|holdingEarningsUnavailable)$/i.test(path)) return;
    if (Array.isArray(value)) {
      if (!value.length && !["ownerTradingLast7d.bought", "ownerTradingLast7d.sold", "holdingEarningsNext10d"].includes(path)) return;
      const meta = result.projection.lists[path] = count(value.length, value.length);
      const floor = ["ownerTradingLast7d.bought", "ownerTradingLast7d.sold", "standingPlans"].includes(path);
      const timestamp = (r: unknown): string | undefined => {
        if (!r || typeof r !== "object") return;
        const row = r as Record<string, unknown>;
        return ["createdAt", "when", "updated", "date", "at"].map(k => row[k]).find(v => typeof v === "string") as string | undefined;
      };
      if (path !== "holdingEarningsNext10d") value.sort((a, b) => (timestamp(b) ?? "").localeCompare(timestamp(a) ?? ""));
      // Keep this week's trades with the standing rule and results dates, after watch backlogs.
      list(value, meta, r => path === "holdingEarningsNext10d" || path === "standingPlans"
        || path === "ownerTradingLast7d.bought" || path === "ownerTradingLast7d.sold" ? 3 : floor ? 2 : r && typeof r === "object" && ("unavailable" in r || "critical" in r && r.critical === true) ? 2 : 0, timestamp);
      return;
    }
    for (const [key, child] of Object.entries(value)) otherLists(child, path ? `${path}.${key}` : key);
  }
  otherLists(result);
  const updateCounts = () => updates.forEach(update => update());
  updateCounts();
  while (Buffer.byteLength(JSON.stringify(result), "utf8") > result.projection.targetBytes) {
    const candidate = candidates.map(choice => choice()).filter((c): c is Candidate => !!c)
      .sort((a, b) => a.priority - b.priority || a.at - b.at)[0];
    if (!candidate) { result.projection.overTarget = true; break; }
    candidate.remove();
    result.projection.cut[`p${candidate.priority}` as keyof typeof result.projection.cut]++;
    updateCounts();
  }

  // Large native tool results are saved with a short prefix preview. Put the
  // inventory/counts first so that preview points to evidence instead of showing
  // only the opening owner paragraph. Whole ownerContext, stateProjection and weekly remain.
  const { warningSigns, stateProjection, weekly, projection, notes, ideasLogged, openIdeas, ...remaining } = result;
  return { warningSigns, stateProjection, ...(weekly !== undefined ? { weekly } : {}), projection, notes, ideasLogged, openIdeas, ...remaining };
}

type WhatsNewArgs = { since?: string; peek?: boolean; detail?: boolean };
type WhatsNewFull = Awaited<ReturnType<typeof whatsNewEvidence>>;
type WhatsNewCompact = ReturnType<typeof compactWhatsNew>;
export function whatsNew(args: WhatsNewArgs & { detail?: false }, signal?: AbortSignal): Promise<WhatsNewCompact>;
export function whatsNew<T extends WhatsNewArgs>(args: T, signal?: AbortSignal): Promise<T extends { detail: true } ? WhatsNewFull : "detail" extends keyof T ? WhatsNewFull | WhatsNewCompact : WhatsNewCompact>;
// Existing site projections consume the full view and use ReturnType<typeof whatsNew>.
export function whatsNew(args: WhatsNewArgs & { detail: true }, signal?: AbortSignal): Promise<WhatsNewFull>;
export async function whatsNew(args: WhatsNewArgs, signal?: AbortSignal) {
  const full = await whatsNewEvidence(args, signal);
  return args.detail ? full : compactWhatsNew(full);
}

import type { BookPlanStep } from "./agreement-types";
import { loadPlanSteps } from "./store-readers";
import { config } from "./config";
import { withCachedData } from "./data/access";
import { datedReadingFills, readingNewerThanStatement } from "./data/account-readings";
import { savedAccountBook } from "./data/account-book";
import { currentFlexRecord, flexTrades } from "./data/flex";
import type { LiveSnapshot } from "./data/ibkr";
import { cachedEarnings, type EarningsRow } from "./data/marketdata";
import { mergeTrades, type Trade } from "./mirror";
import { isLadderWithdrawal, ladderViewKey, ladderViewOrWithdrawalReadSchema, type LadderView, type LadderWithdrawal } from "./note-fields";
import { multipleCapPct, partRole, unrankedReason } from "./return-parts";
import { putCollateral } from "./put-collateral";
import { callCheck, ideaCheckEvidence, readIdeas, readNotes, resolveIdeaFamilies, type Idea, type Note } from "./store";

export type LadderKind = "holding" | "option" | "sold-put" | "plan" | "cash";
export type LadderState = "checked" | "disagrees" | "unreviewed" | "no view";
export type LadderLine = {
  id: string; symbol: string; kind: LadderKind; weightPct: number | null; grossWeightPct?: number | null; state: LadderState;
  direction?: "long" | "short" | "mixed";
  view?: LadderView; note?: string; rank: number | null; perYearPct: number | null; horizonReturnPct: number | null; horizon?: string;
  unranked?: string; capped?: string; portfolioLossPct: number | null;
  returnBasis?: string; lossKind?: LadderView["lossKind"] | "unlabelled"; loss?: string;
  beatsHurdle: boolean | null; stale: boolean; latestResultsDate?: string;
};
export type LadderInput = {
  snapshot?: LiveSnapshot; steps: BookPlanStep[]; notes: Note[]; ideas: Idea[];
  hurdleSymbol?: string; today: string; results?: Record<string, EarningsRow[]>;
  trades?: Pick<Trade, "symbol" | "assetClass" | "date" | "side" | "quantity">[];
  tradeCoverageKnown?: boolean; warnings?: string[];
  /** Which saved picture the snapshot is; absent means a reading. */
  accountSource?: "reading" | "statement";
};
/** Compounded to a year, with a 30-day floor so a few days' return is not blown up.
 * A horizon loss beyond the whole stake has no compound rate and stays straight-line. */
export function perYearReturn(v: Pick<LadderView, "expectedReturnPct" | "horizon" | "evidenceDate">) {
  const days = Math.max((Date.parse(v.horizon) - Date.parse(v.evidenceDate)) / 864e5, 30), growth = 1 + v.expectedReturnPct / 100;
  return growth >= 0 ? (growth ** (365 / days) - 1) * 100 : v.expectedReturnPct * 365 / days;
}
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Applies the like-for-like rules to a saved view. A multiple part above the cap
 * is clipped and the total lowered by the same amount; a view the write rules would
 * refuse, or one without a downside case, keeps its numbers but gets no rank. */
export function assessView(saved: LadderView, opts: { cash?: boolean } = {}) {
  const excess = (saved.returnParts ?? []).reduce((n, p) => n + (partRole(p) === "multiple" && p.pct > multipleCapPct ? p.pct - multipleCapPct : 0), 0);
  const view: LadderView = excess > 0 ? { ...saved, expectedReturnPct: saved.expectedReturnPct - excess,
    returnParts: saved.returnParts!.map(p => partRole(p) === "multiple" && p.pct > multipleCapPct ? { ...p, pct: multipleCapPct } : p) } : saved;
  const unranked = unrankedReason(saved.returnParts, opts);
  return { view, perYearPct: perYearReturn(view), horizonReturnPct: view.expectedReturnPct, horizon: view.horizon, ...(unranked ? { unranked } : {}),
    ...(excess > 0 ? { capped: `Multiple part capped at ${multipleCapPct} points; return lowered by ${round2(excess)} points from the saved ${round2(saved.expectedReturnPct)}%.` } : {}) };
}

/** Keep the meaning beside the number on every comparison surface. A stress case
 * is not an actionable exit, and neither implies a guaranteed maximum loss. */
export function ladderViewDetails(view: LadderView) {
  const loss = `loses ${view.lossAtExitPct}% of this position`;
  return { returnBasis: view.returnParts?.map(p => `${p.label}: ${p.pct}%`).join("; ") ?? "return basis missing",
    lossKind: view.lossKind ?? ("unlabelled" as const),
    loss: view.lossKind === "scenario" ? `${loss} in a fall${view.lossPrice === undefined ? "" : ` to ${view.lossPrice}`}; a scenario, not a cap; losses can be greater.`
      : view.lossKind === "exit" ? `${loss} at the exit${view.lossPrice === undefined ? "" : ` of ${view.lossPrice}`}; gaps can lose more.`
      : `${loss}, unlabelled as exit or scenario.` };
}

/** FIFO over recorded share executions, reconciled to the saved quantity. Missing
 * openings, shorts, corporate-action gaps or transfers cannot establish lot age.
 * flexLotAges reports the next younger crossing, not this oldest remaining lot. */
export function oldestLotTaxDate(symbol: string, quantity: number, trades: LadderInput["trades"], coverageKnown = true): string | null {
  if (!coverageKnown || quantity <= 0 || !Number.isFinite(quantity)) return null;
  const lots: { date: string; quantity: number }[] = [];
  for (const t of [...(trades ?? [])].filter(t => t.symbol === symbol && t.assetClass === "STK").sort((a, b) => a.date.localeCompare(b.date))) {
    if (!t.quantity || !Number.isFinite(t.quantity) || !/^\d{4}-\d{2}-\d{2}$/.test(t.date) || !Number.isFinite(Date.parse(t.date)) || new Date(t.date).toISOString().slice(0, 10) !== t.date) return null;
    let q = Math.abs(t.quantity);
    if (t.side === "BUY") lots.push({ date: t.date, quantity: q });
    else {
      while (q > 1e-8 && lots.length) {
        const lot = lots[0]!, used = Math.min(q, lot.quantity);
        q -= used; lot.quantity -= used;
        if (lot.quantity < 1e-8) lots.shift();
      }
      if (q > 1e-8) return null;
    }
  }
  if (!lots.length || Math.abs(lots.reduce((n, l) => n + l.quantity, 0) - quantity) > 1e-6) return null;
  const anniversary = new Date(`${lots[0]!.date}T00:00:00Z`);
  anniversary.setUTCFullYear(anniversary.getUTCFullYear() + 1);
  return anniversary.toISOString().slice(0, 10);
}

/** Only actual provider history or issuer dates establish the last past results
 * date. An old unreported provider estimate is not proof that results happened. */
export function latestPastResults(rows: EarningsRow[], today: string): string | undefined {
  return rows.filter(r => (r.reportDate < today && r.dateSource === "issuer") || (r.reportDate <= today && (r.dateSource === "provider_historical" || r.reportedEPS != null)))
    .map(r => r.reportDate).sort().at(-1);
}

function noteIndex(notes: Note[]) {
  const index = new Map<string, Note>();
  for (const n of notes) index.set(n.file, n);
  return index;
}
function noteViews(note: Note | undefined) {
  const entries = Array.isArray(note?.ladderView) ? note.ladderView : [note?.ladderView];
  return entries.flatMap(entry => {
    const parsed = ladderViewOrWithdrawalReadSchema.safeParse(entry);
    return parsed.success ? Array.isArray(parsed.data) ? parsed.data : [parsed.data] : [];
  });
}
function viewState(note: Note, symbol: string, evidence: Idea[], steps: BookPlanStep[], index: Map<string, Note>): LadderState {
  const find = (file: string) => index.get(file);
  const states: string[] = [];
  for (const call of [...evidence, ...steps]) if (call.symbol === symbol && call.check && find(call.check)?.file === note.file)
    states.push(callCheck(call, find).state);
  // A disagreement is retained if independent reviews conflict.
  return states.includes("disagrees") ? "disagrees" : states.includes("checked") ? "checked" : "unreviewed";
}

/** Pure projection. Code dates and sorts research inputs; it supplies no expected returns. */
export function buildLadder(input: LadderInput) {
  const snapshot = input.snapshot, index = noteIndex(input.notes);
  const cancelledIds = new Set<string>(), evidence: Idea[] = [];
  for (const { head, history, cancelled } of resolveIdeaFamilies(input.ideas).values()) {
    if (cancelled) for (const i of history) cancelledIds.add(i.id);
    else {
      const check = ideaCheckEvidence(head, history);
      if (check) evidence.push({ ...check, symbol: head.symbol });
    }
  }
  const stepLive = (step: BookPlanStep) => !step.ideaId || !cancelledIds.has(step.ideaId);
  const steps = input.steps.filter(stepLive);
  const views = new Map<string, { note: Note; view: LadderView | LadderWithdrawal; updatedAt: string }>();
  for (const n of input.notes) for (const view of noteViews(n)) {
    const key = ladderViewKey(view), updatedAt = n.ladderUpdatedAt?.[key] ?? n.createdAt, previous = views.get(key);
    const order = previous ? Date.parse(updatedAt) - Date.parse(previous.updatedAt) : 1;
    // A sources-only retry must never revive an estimate withdrawn elsewhere.
    if (!previous || order > 0 || (order === 0 &&
      (isLadderWithdrawal(view) && !isLadderWithdrawal(previous.view) || isLadderWithdrawal(view) === isLadderWithdrawal(previous.view) && n.file > previous.note.file)))
      views.set(key, { note: n, view, updatedAt });
  }
  const nav = snapshot && snapshot.netLiquidationAvailable !== false && snapshot.netLiquidation > 0 ? snapshot.netLiquidation : undefined;
  const weight = (value: number, currency: string): number | null => {
    const fx = currency === snapshot?.baseCurrency ? 1 : snapshot?.fx[currency];
    return nav && fx && fx > 0 && Number.isFinite(value) ? Math.abs(value * fx / nav * 100) : null;
  };
  const rows = new Map<string, { id: string; symbol: string; kind: LadderKind; weightPct: number | null; direction?: "long" | "short" | "mixed" }>();
  const quantities = new Map<string, number>();
  const collateralAccount = snapshot ? { asOf: snapshot.fetchedAt, baseCurrency: snapshot.baseCurrency, navBase: nav, cashPct: nav && Number.isFinite(snapshot.totalCash) ? snapshot.totalCash / nav * 100 : undefined,
    holdings: snapshot.positions.map(p => ({ currency: p.currency, quantity: p.quantity, ...(p.option ? { option: p.option } : {}) })) } : null;
  const cash = putCollateral(collateralAccount, snapshot ?? null);

  for (const p of snapshot?.positions ?? []) {
    if (!p.quantity || !["STK", "OPT"].includes(p.secType)) continue;
    const symbol = (p.secType === "OPT" ? p.option?.underlying : p.symbol)?.toUpperCase();
    if (!symbol) continue;
    const kind: LadderKind = p.secType === "STK" ? "holding" : p.quantity < 0 && p.option?.right.toUpperCase().startsWith("P") ? "sold-put" : "option";
    const id = `${kind}:${symbol}`, w = weight(p.marketValue, p.currency), prior = rows.get(id);
    const direction = p.quantity < 0 ? "short" : "long";
    rows.set(id, { id, symbol, kind, weightPct: prior ? prior.weightPct === null || w === null ? null : prior.weightPct + w : w,
      ...(kind === "holding" ? { direction: prior?.direction && prior.direction !== direction ? "mixed" : direction } : {}) });
    if (kind === "holding") quantities.set(symbol, (quantities.get(symbol) ?? 0) + p.quantity);
  }
  for (const [i, step] of input.steps.entries()) if (stepLive(step) && step.symbol && ["next", "gate", "waiting"].includes(step.state)) {
    const id = `plan:${step.id}:${i}`;
    rows.set(id, { id, symbol: step.symbol.toUpperCase(), kind: "plan", weightPct: step.sizePctNav ?? null });
  }
  for (const row of rows.values()) if (row.kind === "sold-put" && collateralAccount) {
    // Use exactly the first page's collateral calculation for each underlying.
    const positions = snapshot!.positions.filter(p => p.secType === "OPT" && p.option?.underlying.toUpperCase() === row.symbol);
    row.weightPct = putCollateral({ ...collateralAccount, holdings: positions }, snapshot!).behindPutsPct;
  }
  rows.set("cash:CASH", { id: "cash:CASH", symbol: "CASH", kind: "cash", weightPct: cash.freePct ?? cash.cashPct });
  // A withdrawn estimate leaves its line unranked; the earlier number is never used.
  const withdrawn = (entry: { view: LadderView | LadderWithdrawal; updatedAt: string } | undefined) => entry && isLadderWithdrawal(entry.view)
    ? `Estimate withdrawn on ${entry.updatedAt.slice(0, 10)}: ${entry.view.reason}` : undefined;
  const lines: LadderLine[] = [...rows.values()].map(row => {
    const shortHolding = row.kind === "holding" && row.direction !== "long";
    const entry = views.get(ladderViewKey({ symbol: row.symbol, instrumentKind: row.kind === "cash" ? "cash" : "equity" })), note = entry?.note, saved = entry?.view, gone = withdrawn(entry);
    // Equity views describe a long stake; applying one to a short reverses both return and risk.
    const a = saved && !isLadderWithdrawal(saved) && !shortHolding ? assessView(saved, { cash: row.kind === "cash" }) : undefined, view = a?.view;
    const latestResultsDate = row.kind === "cash" ? undefined : latestPastResults(input.results?.[row.symbol] ?? [], input.today);
    return { ...row, ...(row.kind === "cash" ? { grossWeightPct: cash.cashPct } : {}), state: note && !shortHolding ? viewState(note, row.symbol, evidence, steps, index) : "no view", ...(view ? { view, note: note!.file, ...ladderViewDetails(view) } : {}),
      rank: null, perYearPct: a?.perYearPct ?? null, horizonReturnPct: a?.horizonReturnPct ?? null, ...(a ? { horizon: a.horizon } : {}),
      ...(shortHolding ? { unranked: "A short holding needs a direction-aware return and adverse scenario before it can be ranked." }
        : gone ? { unranked: gone } : a?.unranked ? { unranked: a.unranked } : {}), ...(a?.capped ? { capped: a.capped } : {}),
      portfolioLossPct: view && row.weightPct !== null ? row.weightPct * view.lossAtExitPct / 100 : null,
      beatsHurdle: null, stale: !!(view && latestResultsDate && view.evidenceDate < latestResultsDate), ...(latestResultsDate ? { latestResultsDate } : {}) };
  });
  // The hurdle can be outside the holdings and plans; its research still sets the comparison.
  // Its number stays the hurdle even when its own view is unranked, which it reports.
  const hurdleEntry = input.hurdleSymbol ? views.get(ladderViewKey({ symbol: input.hurdleSymbol, instrumentKind: "equity" })) : undefined, hurdleNote = hurdleEntry?.note, hurdleGone = withdrawn(hurdleEntry),
    h = hurdleEntry && !isLadderWithdrawal(hurdleEntry.view) ? assessView(hurdleEntry.view) : undefined;
  const hurdle = input.hurdleSymbol ? { symbol: input.hurdleSymbol, perYearPct: h?.perYearPct ?? null, horizonReturnPct: h?.horizonReturnPct ?? null, ...(h ? { horizon: h.horizon } : {}),
    ...(hurdleGone ? { unranked: hurdleGone } : h?.unranked ? { unranked: h.unranked } : {}), ...(h?.capped ? { capped: h.capped } : {}),
    state: hurdleNote ? viewState(hurdleNote, input.hurdleSymbol, evidence, steps, index) : "no view" as LadderState,
    ...(h ? { view: h.view, note: hurdleNote!.file, ...ladderViewDetails(h.view) } : {}),
    stale: !!(h && (latestPastResults(input.results?.[input.hurdleSymbol] ?? [], input.today) ?? "") > h.view.evidenceDate) } : null;
  // Ranked fresh lines, ranked stale lines, unranked views with their reasons, then lines without a view.
  const group = (l: LadderLine) => l.unranked ? 2 : l.perYearPct === null ? 3 : l.stale ? 1 : 0;
  lines.sort((a, b) => group(a) - group(b) || (group(a) < 2 ? b.perYearPct! - a.perYearPct! : 0) || a.id.localeCompare(b.id));
  let rank = 0;
  for (const line of lines) if (group(line) < 2) {
    line.rank = ++rank;
    line.beatsHurdle = hurdle?.perYearPct != null ? line.perYearPct! > hurdle.perYearPct : null;
  }
  // The last fresh ranked position; a stale one only when no fresh one exists.
  const positions = lines.filter(l => ["holding", "option", "sold-put"].includes(l.kind) && l.rank !== null);
  const bottom = positions.filter(l => !l.stale).at(-1) ?? positions.at(-1);
  const bottomRung = bottom ? { symbol: bottom.symbol, kind: bottom.kind, perYearPct: bottom.perYearPct!, state: bottom.state, stale: bottom.stale,
    taxDate: bottom.kind === "holding" ? oldestLotTaxDate(bottom.symbol, quantities.get(bottom.symbol) ?? 0, input.trades, input.tradeCoverageKnown) : null,
    taxDateNote: "tax date unknown" } : null;
  if (bottomRung?.taxDate) bottomRung.taxDateNote = "Oldest still-held FIFO lot reaches one year; tax eligibility is not established.";
  return { readingAt: snapshot?.fetchedAt ?? null, accountSource: snapshot ? input.accountSource ?? "reading" : null, lines, hurdle, bottomRung, cash,
    counts: { total: lines.length, ranked: rank, unranked: lines.filter(l => l.unranked).length, checked: lines.filter(l => l.state === "checked").length, disagrees: lines.filter(l => l.state === "disagrees").length,
      unreviewed: lines.filter(l => l.state === "unreviewed").length, noView: lines.filter(l => l.state === "no view").length, stale: lines.filter(l => l.stale).length },
    flags: [...(input.warnings ?? []), ...(!snapshot ? ["No saved account reading or end-of-day statement; holding coverage unavailable."] : []),
      ...(!input.hurdleSymbol ? ["Hurdle symbol not configured."] : !hurdleNote ? ["Hurdle has no view."] : []),
      "Sold-put weights are gross contractual collateral; other option weights are absolute saved marks, not assignment exposure.",
      ...(cash.freePct === null ? ["Cash falls back to the gross saved balance; put collateral is unverified."] : [])] };
}
export type Ladder = ReturnType<typeof buildLadder>;

/** Kept small enough to retain inside the bounded whats_new projection. */
export function ladderSummary(ladder: Ladder) {
  const pct = (n: number | null) => n === null ? null : round2(n);
  const rung = (line: LadderLine | undefined) => line ? { symbol: line.symbol, kind: line.kind, perYearPct: pct(line.perYearPct), horizonReturnPct: pct(line.horizonReturnPct), horizon: line.horizon, state: line.state, stale: line.stale, ...(line.view ? ladderViewDetails(line.view) : {}) } : null;
  const hurdle = ladder.hurdle;
  return { topRung: rung(ladder.lines.find(l => l.rank !== null)), hurdle: hurdle ? { symbol: hurdle.symbol, perYearPct: pct(hurdle.perYearPct),
      ...(hurdle.horizonReturnPct !== null ? { horizonReturnPct: pct(hurdle.horizonReturnPct), horizon: hurdle.horizon } : {}),
      ...(hurdle.unranked ? { unranked: hurdle.unranked } : {}), state: hurdle.state, stale: hurdle.stale, ...(hurdle.view ? ladderViewDetails(hurdle.view) : {}) } : null,
    bottomRung: ladder.bottomRung ? { symbol: ladder.bottomRung.symbol, taxDate: ladder.bottomRung.taxDate ?? "tax date unknown", state: ladder.bottomRung.state, stale: ladder.bottomRung.stale } : null,
    stale: ladder.counts.stale, noView: ladder.counts.noView, ...(ladder.counts.unranked ? { unranked: ladder.counts.unranked } : {}) };
}
export function ideaLadderComparison(idea: Idea, ideas: Idea[], notes: Note[], ladderSource: Ladder | (() => Ladder)) {
  const check = ideaCheckEvidence(idea, ideas)?.check;
  const view = noteViews(check ? noteIndex(notes).get(check) : undefined).find(v => ladderViewKey(v) === ladderViewKey({ symbol: idea.symbol, instrumentKind: "equity" }));
  if (!view) return undefined;
  if (isLadderWithdrawal(view)) return { unranked: `Estimate withdrawn: ${view.reason}` };
  const ladder = typeof ladderSource === "function" ? ladderSource() : ladderSource;
  const a = assessView(view), annual = a.unranked ? null : a.perYearPct;
  return { ...ladderViewDetails(a.view), ...(a.unranked ? { unranked: a.unranked } : {}), ...(a.capped ? { capped: a.capped } : {}),
    beatsHurdle: annual === null || ladder.hurdle?.perYearPct == null ? null : annual > ladder.hurdle.perYearPct,
    bottomRung: ladder.bottomRung ? { symbol: ladder.bottomRung.symbol, beats: annual === null ? null : annual > ladder.bottomRung.perYearPct, taxDate: ladder.bottomRung.taxDate ?? "tax date unknown" } : null };
}

/** All account, Book, statement and calendar reads stay within the cache boundary.
 * No accountView/live broker fallback or provider refresh belongs on this path. */
export function readLadder() {
  return withCachedData(() => {
    const warnings: string[] = [], cfg = config();
    const configured = cfg.ladder?.hurdleSymbol;
    const hurdleSymbol = typeof configured === "string" && /^[A-Z0-9^][A-Z0-9.^=\-]{0,31}$/.test(configured) ? configured : undefined;
    if (configured !== undefined && !hurdleSymbol) warnings.push("Configured hurdle symbol is invalid.");
    const book = savedAccountBook(warnings), snapshot = book?.account, plan = loadPlanSteps();
    // Fills and trade coverage come only from a reading; a statement has neither.
    const reading = book?.kind === "reading" ? book.account : undefined;
    if (plan.errors.length) warnings.push("Some Book plan steps are unavailable.");
    const notes = readNotes(), ideas = readIdeas();
    const symbols = new Set([...(snapshot?.positions ?? []).map(p => p.option?.underlying ?? p.symbol), ...plan.plan.map(s => s.symbol), hurdleSymbol].filter((s): s is string => !!s));
    const results: Record<string, EarningsRow[]> = {};
    for (const symbol of symbols) {
      try { results[symbol] = cachedEarnings(symbol);
        if (!results[symbol]!.length) warnings.push(`${symbol}: cached results history unavailable; staleness unknown.`); } catch { warnings.push(`${symbol}: cached results history unavailable; staleness unknown.`); }
    }
    let trades: Trade[] = [], tradeCoverageKnown = false;
    try {
      const record = flexTrades("");
      if (record && record.account === snapshot?.account) {
        const current = currentFlexRecord(record), fills = reading ? datedReadingFills(reading) : [];
        const merged = mergeTrades(current.trades, fills.flatMap(f => f.date ? [{ ...f, date: f.date }] : []), new Date().toISOString().slice(0, 10), current.coveredUntil);
        trades = merged.trades;
        tradeCoverageKnown = !!reading && readingNewerThanStatement(reading, current.coveredUntil) && !current.mergeError && !current.coverageGaps?.length && !merged.tradeMerge && fills.every(f => !!f.date);
      }
    } catch { warnings.push("Trade coverage unavailable; lot tax dates unknown."); }
    return buildLadder({ snapshot, accountSource: book?.kind, steps: plan.plan, notes, ideas, hurdleSymbol, results, trades, tradeCoverageKnown, warnings,
      today: new Intl.DateTimeFormat("sv-SE", { timeZone: "America/New_York" }).format(Date.now()) });
  });
}

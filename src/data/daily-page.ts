import { constants, openSync, closeSync, fstatSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { deskTimeZone, config } from "../config";
import { loadLevelsForRead, loadPlanSteps } from "../store-readers";
import { withCachedData } from "./access";
import { establishedAccount } from "./account-readings";
import { savedAccountBook } from "./account-book";
import { flexPositions } from "./flex";
import { bars, deskBarFile, historyBars, savedPageHistory } from "./bars";
import { snapshot, sma } from "../calc/indicators";
import { loadThemes } from "../calc/themes";
import { breadthHistory } from "../calc/breadth";
import { pageCloseEvidence, expectedPageWindow, type PageInstrument } from "../calc/page-close-evidence";
import { standingPlans } from "../standing-plans";
import { nativeStepCandidate } from "../calc/standing-plan-steps";
import { verifyDiscussion, verifyOwnerEvidence } from "../idea-journal";
import { latestDecisions, isConditional, plusDays, gateReason, tradePacket, closePackets, bandDistance, type Decision } from "../price-watch-model";
import { projectPriceWatch, currentOwnerMode } from "../price-watch";
import { validatedCadence } from "../price-watch-runner";
import { responseMatchesCurrentIntent, checkPageMetadata } from "../idea-page-metadata";
import { isOpenIdeaDecision, isOptionAction, operativePlanAuthority, readNotes, readVerifiedIdeaJournal, resolveIdeaFamilies, resolveHoldingExit, resolveOperativePlan } from "../store";
import { readBetCardArchive, requireChoiceCard } from "../bet-card-archive";
import { grade } from "../grade";
import { freshIdeaQuote, ideaObservationBars, observeIdeaExit } from "../tools/follow-through";
import { cachedQuote, selectedOptionQuote, type Quote, type OptionRow } from "./marketdata";
import { cachedOptionResolution } from "./ibkr-market";
import { selectedContract, quoteContractMatches, fieldObservation } from "../calc/option-inputs";
import { earningsView, earningsConfirmations } from "./earnings";
import { sessionClock, usRegularCloseMinute, settledUSSessionDate } from "./volume";
import type { LiveSnapshot, LivePosition } from "./ibkr";
import { SaxesParser } from "saxes";
import { emptyDailyPage, pageText, HandError, sourceKey, validateDailyHand, type DailyHand, type DailyPageData, type PageRow, type PagePlan,
  type PurchaseState, type Check, type PageEvent, type WaitingRow, type PageAction } from "../daily-page";

const positive = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const day = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v;
const dated = (at: unknown, now: string): at is string => typeof at === "string" && Number.isFinite(Date.parse(at)) && Date.parse(at) <= Date.parse(now);
const json = (file: string) => {
  let fd: number | undefined;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); const s = fstatSync(fd);
    if (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid?.() || s.size > 12 * 1024 * 1024) return;
    return JSON.parse(readFileSync(fd, "utf8"));
  } catch { return; } finally { if (fd !== undefined) closeSync(fd); }
};
export function readingShares(s: LiveSnapshot) {
  const nav = s.netLiquidationAvailable !== false && positive(s.netLiquidation) ? s.netLiquidation : null;
  const weights = s.positions.map(p => {
    const fx = p.currency === s.baseCurrency ? 1 : s.fx[p.currency], value = nav !== null && positive(fx) && finite(p.marketValue) ? p.marketValue * fx / nav * 100 : null;
    return finite(value) ? value : null;
  });
  const cash = nav !== null && finite(s.totalCash) ? s.totalCash / nav * 100 : null;
  return { weights, cashPct: finite(cash) ? cash : null, investedPct: weights.every(finite) ? weights.reduce((sum, v) => sum + v!, 0) : null };
}
export function portfolioProjection(s: LiveSnapshot, names: string[]) {
  const shares = readingShares(s);
  const indexed = s.positions.map((p, i) => ({ p, weight: shares.weights[i]!, name: names[i]! }));
  const shortOption = (r: typeof indexed[number]) => r.p.secType === "OPT" && r.p.quantity < 0;
  const included = indexed.filter(r => !shortOption(r)), obligations = indexed.filter(shortOption);
  // Option collateral is already in cash. Net only the sold option's marked liability,
  // keeping stock weights on the original NAV scale and the strip at 100%.
  const liability = obligations.every(r => finite(r.weight)) ? obligations.reduce((sum, r) => sum + r.weight!, 0) : null;
  const cashPct = finite(shares.cashPct) && finite(liability) ? shares.cashPct + liability : null;
  const investedPct = included.every(r => finite(r.weight)) ? included.reduce((sum, r) => sum + r.weight!, 0) : null;
  const visible = included.filter(r => r.p.secType !== "OPT" && (r.weight === null || Math.abs(r.weight) >= .1)).toSorted((a, b) => (b.weight ?? -Infinity) - (a.weight ?? -Infinity));
  const hidden = included.filter(r => !visible.includes(r)), listed = visible.reduce((sum, r) => sum + (r.weight ?? 0), 0);
  const remainder = finite(cashPct) ? 100 - listed - cashPct : null;
  const hiddenWeight = hidden.reduce((sum, r) => sum + (r.weight ?? 0), 0);
  const roundoff = Number.EPSILON * (indexed.length + 4) * 100;
  const stripReason: DailyPageData["stripReason"] = included.some(r => !finite(r.weight)) || !finite(cashPct) ? "weight"
    : included.some(r => r.weight! < 0) || shares.cashPct! < 0 || cashPct! < 0 ? "negative"
    : remainder === null || remainder <= -.05 || remainder >= .05 && Math.abs(remainder - hiddenWeight) > roundoff ? "sum" : null;
  return { ...shares, cashPct, investedPct, visible, remainderPct: !stripReason && remainder !== null && remainder >= .05 ? remainder : null, stripReason };
}
export function purchaseState(f: NonNullable<ReturnType<typeof standingPlans>[number]["thisWeek"]>["purchaseFacts"] | undefined): PurchaseState {
  if (!f) return "no_trades";
  if (f.confirmedDoneBandReached === true) return "bought";
  if (f.hasObservedGrossBuys && (!f.observedGrossBuyValueAvailable || !f.observedNetFlowValueAvailable)) return "size_unknown";
  if (f.hasObservedUndatedBuys) return "day_unknown";
  const blocked = f.hasUnverifiedMatchingExecutions || f.hasUnresolvedMatchingUndatableFills || f.hasUndatedUnknownSideBlockers;
  if (!blocked && f.hasObservedGrossBuys && f.hasObservedSales && f.observedNetUnitsState === "zero")
    return f.coverage.allRequiredDaysCovered ? "roundtrip_complete" : "roundtrip_partial";
  if (f.hasObservedSales && !f.hasObservedGrossBuys && !f.hasObservedUndatedBuys && !blocked)
    return f.canConfirmGrossBuyAbsence ? "sales_complete" : "sales_partial";
  if (f.hasObservedNegativeNetUnits || f.observedNetUnitsState === "mixed") return "unavailable";
  if (blocked) return f.hasObservedGrossBuys ? "part_partial" : f.coverage.coveredDayCount ? "unavailable" : "no_trades";
  if (f.confirmedNetAdditionsPositive === true) return "part";
  if (f.canConfirmGrossBuyAbsence) return "none_complete";
  if (f.hasObservedGrossBuys) return "part_partial";
  return f.coverage.coveredDayCount ? "none_partial" : "no_trades";
}
export function pagePlan(p: ReturnType<typeof standingPlans>[number], instrument: PageInstrument): PagePlan {
  if (!p.planId) throw new HandError("planId is ambiguous.");
  const steps = p.indicativeSteps, product = steps.products.find(i => i.symbol === p.scoreSymbol && i.currency === instrument.currency);
  const point = (id: number | null) => id === null ? undefined : steps.candidates.find(c => c.id === id);
  const mapped = (id: number | null) => product ? nativeStepCandidate(product, point(id)).price : null;
  const currentRow = p.currentScore?.row ? p.table.findIndex(r => r.min === p.currentScore!.row!.min && r.max === p.currentScore!.row!.max) : null;
  const f = p.thisWeek?.purchaseFacts;
  const title = instrument.name.replace(/,\s*(dollar|euro|pound)$/i, "").replace(/\s+fund$/i, "") + " plan";
  return { id: p.planId, title: pageText(title, "Plan title", 12), column: pageText(({ USD: "dollar", EUR: "euro", GBP: "pound" } as Record<string, string>)[instrument.currency] ?? instrument.currency, "Plan currency", 2) + (instrument.kind === "fund" ? " fund, about" : " price, about"),
    currency: instrument.currency, week: p.thisWeek?.week ?? null, amountPct: p.thisWeek?.pageScheduledPctPortfolio ?? null,
    ...(p.thisWeek?.status === "paused" ? { pausedSince: p.thisWeek.pausedSince } : {}),
    basePct: p.weeklyBasePctEvidence.available ? p.weeklyBasePctPortfolio : null, purchaseState: purchaseState(f), missingDays: !f || !!f.coverage.missingDays.length || f.hasUnverifiedMatchingExecutions || f.hasUnresolvedMatchingUndatableFills,
    coveredThrough: f?.coverage.contiguousThroughDay ?? null, monday: !!p.thisWeek?.week && new Date(p.thisWeek.week + "T12:00:00Z").getUTCDay() === 1,
    currentPrice: product?.mapping.available && product.mapping.product ? product.mapping.product.close : null, stepAt: steps.asOf, scoreAt: p.currentScore?.date ?? null,
    currentRow: currentRow !== null && currentRow >= 0 ? currentRow : null,
    rows: steps.rows.map(r => ({ rowIndex: r.rowIndex, lower: mapped(r.lowerCandidateId), upper: mapped(r.upperCandidateId), ...(r.multiplier !== undefined ? { multiplier: r.multiplier } : {}), ...(r.instruction ? { instruction: r.instruction } : {}) })),
    progressPct: finite(p.goalProgress.progressPct) ? p.goalProgress.progressPct : null, progressAt: p.goalProgress.asOf };
}
export function pageCompanyName(symbol: string, configuredName?: string, sourceName?: string) {
  if (configuredName?.trim()) return pageText(configuredName.trim(), "Instrument name", 12);
  const name = sourceName?.trim().replace(/(?:[\s,.-]+(?:CL(?:ASS)?\s+[A-Z](?:\/[A-Z])?|INC|CORP|CO|LTD|PLC|NV|SA|AG|ADR|HOLDINGS)\.?)+$/i, "")
    // Broker fund descriptions join an index number to share-class metadata.
    // Require a name ending in a letter before one plain integer token, so
    // decimals, signs and grouped amounts still reach the unchanged guard.
    .replace(/^(\p{L}(?:.*\p{L})?\s+\d+)\s+((?:USD|EUR|GBP|CHF)\s+(?:ACC|DIST))$/iu, "$1 · $2")
    .toLowerCase().replace(/(^|[^\p{L}\p{N}])\p{L}/gu, letter => letter.toUpperCase());
  return pageText(name || symbol, "Instrument name", 12);
}
function displays() {
  const configured = config().dailyPage?.instruments ?? {}, result: Record<string, PageInstrument> = {};
  if (!configured || typeof configured !== "object" || Array.isArray(configured)) throw new HandError("dailyPage.instruments must be a names map.");
  for (const [symbol, d] of Object.entries(configured)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9 .^/\-]{0,31}$/.test(symbol)) throw new HandError("dailyPage.instruments has an invalid symbol key.");
    const field = "dailyPage.instruments[" + symbol + "]";
    if (!d || !["company", "fund", "crypto", "other"].includes(d.kind)) throw new HandError(field + ".kind must be company, fund, crypto or other.");
    if (!Intl.supportedValuesOf("currency").includes(d.currency)) throw new HandError(field + ".currency must be an ISO currency.");
    if (d.venue !== undefined && (typeof d.venue !== "string" || d.venue.length > 40)) throw new HandError(field + ".venue must be a name of at most 40 characters.");
    result[symbol] = { ...d, name: pageText(d.name, field + ".name", 12) };
  }
  return result;
}
/** A saved complete row may illustrate a sale without proving the venue's calendar.
 * This reference never enters pageCloseEvidence, price watches or trigger packets. */
function saleReference(symbol: string, instrument: PageInstrument, now: string) {
  const raw = savedPageHistory(symbol), latest = settledUSSessionDate(now), contract = raw.contract;
  if (!raw.scopeMatches || raw.currency && raw.currency !== instrument.currency || contract?.symbol && contract.symbol !== symbol
    || contract?.currency && contract.currency !== instrument.currency || contract?.secType && contract.secType !== "STK") return null;
  const byDate = new Map<string, typeof raw.rows>();
  for (const row of raw.rows) if (day(row.date) && row.date <= latest) byDate.set(row.date, [...(byDate.get(row.date) ?? []), row]);
  for (const date of [...byDate.keys()].sort().reverse()) {
    const rows = byDate.get(date)!, row = rows.length === 1 ? rows[0] : undefined;
    if (!row || row.rawComplete !== true || row.rawPartial === true || ![row.open, row.high, row.low, row.close].every(positive)
      || row.high! < Math.max(row.open!, row.low!, row.close) || row.low! > Math.min(row.open!, row.close)
      || row.provenance.session !== "regular" || row.provenance.currency !== instrument.currency
      || !row.provenance.source || ["unknown", "local-history-unknown"].includes(row.provenance.source)
      || !row.provenance.adjustment || row.provenance.adjustment === "unknown" || !dated(row.provenance.fetchedAt, now)
      || !/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(row.provenance.fetchedAt) || sessionClock(row.provenance.fetchedAt).date < row.date
      || sessionClock(row.provenance.fetchedAt).date === row.date && sessionClock(row.provenance.fetchedAt).minute < 1020) continue;
    return row;
  }
  return null;
}
/** Existing same-symbol technicals are informational; they confer no native identity or trigger eligibility. */
function dipTechnicals(symbol: string, instrument: PageInstrument, now: string) {
  const raw = savedPageHistory(symbol), rows = bars(symbol).filter(r => r.date <= settledUSSessionDate(now)), last = rows.at(-1);
  const originals = last ? raw.rows.filter(r => r.date === last.date) : [], row = originals.length === 1 ? originals[0] : undefined;
  if (!raw.scopeMatches || raw.currency && raw.currency !== instrument.currency || raw.contract?.symbol && raw.contract.symbol !== symbol
    || raw.contract?.currency && raw.contract.currency !== instrument.currency || raw.contract?.secType && raw.contract.secType !== "STK" || !row || row.rawComplete !== true || row.rawPartial === true
    || row.provenance.calendar || row.provenance.session !== "regular" || row.provenance.currency !== instrument.currency
    || !row.provenance.source || !dated(row.provenance.fetchedAt, now) || !/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(row.provenance.fetchedAt) || !row.provenance.adjustment || row.provenance.adjustment === "unknown"
    || !last || row.close !== last.close || !positive(row.close) || sessionClock(row.provenance.fetchedAt).date < row.date
    || sessionClock(row.provenance.fetchedAt).date === row.date && sessionClock(row.provenance.fetchedAt).minute < 1020) return null;
  const technicals = snapshot(rows), closes = rows.map(r => r.close);
  return technicals ? { price: technicals.close, date: technicals.asOf, underHighPct: finite(technicals.from52wHigh) ? -technicals.from52wHigh : null,
    mean50: sma(closes, 50) ?? null, mean200: sma(closes, 200) ?? null } : null;
}
function originalLotDate(position: LivePosition, account: string, now: string): string | null {
  if (!Number.isSafeInteger(position.conId) || position.conId! <= 0 || position.secType !== "STK" || !positive(position.quantity)) return null;
  const candidates = [join(config().dataDir, "flex", "latest.xml"), join(config().omlDir, "data", "latest.xml")];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const parser = new SaxesParser({ xmlns: false }), rows: { date: string; quantity: number }[] = []; let scoped = false, invalid = false;
      parser.on("opentag", tag => {
        const a = tag.attributes;
        if (tag.name === "FlexStatement") scoped = a.accountId === account;
        if (tag.name !== "OpenPosition" || a.levelOfDetail !== "LOT" || !scoped || a.symbol !== position.symbol || a.currency !== position.currency || Number(a.conid) !== position.conId || a.assetCategory !== "STK") return;
        if (a.accountId && a.accountId !== account) { invalid = true; return; }
        const raw = a.holdingPeriodDateTime || a.openDateTime, m = raw?.match(/^(\d{4})(\d{2})(\d{2})/), opened = m ? m[1] + "-" + m[2] + "-" + m[3] : null, qty = Number(a.position);
        if (!day(opened) || !positive(qty) || opened > sessionClock(now).date) { invalid = true; return; }
        const crossing = new Date(opened + "T12:00:00Z"); crossing.setUTCFullYear(crossing.getUTCFullYear() + 1);
        rows.push({ date: crossing.toISOString().slice(0, 10), quantity: qty });
      });
      parser.write(readFileSync(file, "utf8")).close();
      const units = rows.reduce((s, r) => s + r.quantity, 0);
      if (invalid || !rows.length || Math.round(units * 1e8) !== Math.round(position.quantity * 1e8)) return null;
      return rows.map(r => r.date).filter(d => d >= sessionClock(now).date).sort()[0] ?? null;
    } catch { return null; }
  }
  return null;
}
function cachedEvents(symbol: string, name: string, now: string): { rows: PageEvent[]; checked: boolean } {
  const file = join(config().dataDir, "cache", "earnings", symbol.replace(/[^A-Z0-9-]/g, "_") + ".json"), raw = json(file);
  const confirms = earningsConfirmations(symbol).filter(c => dated(c.recordedAt, now));
  const clock = raw?.fetchedAt ?? raw?.fetched;
  const provider = dated(clock, now) && Array.isArray(raw?.rows) ? raw.rows : [];
  if (!provider.length && !confirms.length) return { rows: [], checked: false };
  const selected = earningsView(symbol, provider).filter(r => r.reportedEPS == null && day(r.reportDate));
  return { checked: provider.length > 0 || confirms.length > 0, rows: selected.map(r => {
    const confirmed = confirms.find(c => c.fiscal === r.fiscal && c.reportDate === r.reportDate), issuer = r as typeof r & { issuerTiming?: { status: string; possibleLocalTimes?: { localTime: string }[] } };
    const at = confirmed && issuer.issuerTiming?.status === "stated" && issuer.issuerTiming.possibleLocalTimes?.length === 1 ? issuer.issuerTiming.possibleLocalTimes[0]!.localTime : null;
    const instant = at ? new Date(at) : null;
    const sessionLabel = r.reportTime === "before market open" || r.reportTime === "before open" ? "Before the US open"
      : r.reportTime === "after market close" || r.reportTime === "after close" ? "After the US close" : undefined;
    return { id: "earnings:" + symbol + ":" + r.fiscal, date: instant ? new Intl.DateTimeFormat("sv-SE", { timeZone: deskTimeZone() }).format(instant) : r.reportDate, time: instant ? new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: deskTimeZone() }).format(instant) : null,
      title: name + " results", confirmed: !!confirmed, timingLabel: sessionLabel ?? (confirmed?.issuerTime && confirmed.issuerTimeZone && !at ? confirmed.issuerTime + " " + confirmed.issuerTimeZone : undefined) };
  }) };
}
export function uniquePageEvents(events: PageEvent[]): PageEvent[] {
  const issuerByDay = new Map(events.filter(e => e.confirmed && /^earnings:[^:]+:\d{4}Q[1-4]$/.test(e.id))
    .map(e => [e.id.split(":")[1] + ":" + e.date, e.id]));
  const selected = new Map<string, PageEvent>();
  for (const event of events) {
    const parts = event.id.split(":");
    // Old provider caches can lack the fiscal year/quarter. Match only that
    // symbol's exact issuer date; never collapse different known periods.
    const key = parts[0] === "earnings" && !/^\d{4}Q[1-4]$/.test(parts[2] ?? "")
      ? issuerByDay.get(parts[1] + ":" + event.date) ?? "earnings:" + parts[1] + ":" + event.date : event.id;
    const previous = selected.get(key);
    if (!previous || event.confirmed && !previous.confirmed) selected.set(key, event);
  }
  return [...selected.values()];
}
async function optionAction(i: Decision, display: PageInstrument, reading: LiveSnapshot, now: string, bookAgreed: boolean): Promise<PageAction | null> {
  if (!i.orderIntent || i.orderIntent.state !== "open" || i.orderIntent.unit !== "option_premium_unit" || i.orderIntent.currency !== display.currency
    || !positive(i.stageFraction) || !i.legs || i.legs.length !== 1 || !i.expiry || !positive(i.contracts) || !Number.isSafeInteger(i.contracts)
    || i.orderIntent.validUntil < sessionClock(now).date || responseMatchesCurrentIntent(i)) return null;
  const leg = i.legs[0]!, expiration = i.expiry, stamp = expiration.slice(2).replaceAll("-", ""), optionSymbol = i.symbol + stamp + (leg.right === "put" ? "P" : "C") + Math.round(leg.strike * 1000).toString().padStart(8, "0");
  const row: OptionRow = { optionSymbol, expiration, strike: leg.strike, side: leg.right, multiplier: 100, multiplierSource: "ibkr_contract",
    dte: (Date.parse(expiration) - Date.parse(sessionClock(now).date)) / 864e5, underlyingPrice: NaN }; // Unknown spot never becomes a source price.
  row.resolution = cachedOptionResolution(row, i.symbol);
  const basis = selectedContract(row, i.symbol, Date.parse(now));
  const rate = display.currency === reading.baseCurrency ? 1 : reading.fx[display.currency];
  if (!basis || basis.currency !== display.currency || !positive(rate) || reading.netLiquidationAvailable === false || !positive(reading.netLiquidation)) return null;
  // Existing native contracts must describe the explicit stage, never be multiplied by it again.
  if (!positive(i.sizePctNav)) return null;
  const obligation = leg.action === "sell" && leg.right === "put" ? leg.strike * basis.multiplier * i.contracts : leg.action === "buy" ? i.orderIntent.price * basis.multiplier * i.contracts : null;
  const size = obligation !== null ? obligation * rate / reading.netLiquidation * 100 : null;
  const expected = i.sizePctNav * i.stageFraction;
  const nativeRisk = leg.action === "sell" && leg.right === "put" ? (leg.strike - i.orderIntent.price) * basis.multiplier : leg.action === "buy" ? i.orderIntent.price * basis.multiplier : null;
  // Whole native contracts must fit the explicit stage's loss budget, with no room for
  // another contract. Cash collateral is separate from this worst-loss budget.
  const money = (v: number) => { const n = Math.round(v * 100) / 100; return finite(n) ? n : null; };
  const budget = money(expected / 100 * reading.netLiquidation), loss = nativeRisk !== null ? money(nativeRisk * i.contracts * rate) : null,
    nextLoss = nativeRisk !== null ? money(nativeRisk * (i.contracts + 1) * rate) : null;
  if (!positive(size) || !positive(nativeRisk) || !positive(budget) || !positive(loss) || !positive(nextLoss) || loss > budget || nextLoss <= budget) return null;
  let bid: number | null = null, bidAt: string | null = null;
  try {
    const q = await selectedOptionQuote(row, i.symbol), observation = fieldObservation(q, "bid", Date.parse(now));
    const supported = observation.source === "marketdata" || q.source === "ibkr" && q.marketDataType === 1 && observation.source === "ibkr";
    if (quoteContractMatches(row, q, i.symbol, Date.parse(now)) && positive(q.bid) && (q.ask === undefined || positive(q.ask) && q.ask >= q.bid)
      && supported && dated(observation.at, now)) { bid = q.bid; bidAt = observation.at; }
  } catch { /* No usable saved bid; cached-only access cannot acquire one. */ }
  return { source: { kind: "idea", decisionId: i.id }, company: display.name, sizePct: size, stageFraction: i.stageFraction!, currency: display.currency, price: i.orderIntent.price, side: leg.action,
    sizeNote: leg.action === "sell" ? "set aside" : "of your portfolio", priceNote: leg.action === "sell" ? "or better, each" : "or lower", now: bid, observedAt: bidAt, observationBasis: "snapshot",
    nowNote: bid !== null ? "Bid at last read" : "No saved bid", proposed: !i.watchIdentity?.agreement, bookAgreed, option: { right: leg.right, strike: leg.strike, expiry: i.expiry } };
}
/** Cache-only source projection. The hand selects current heads; it never supplies economics. */
export async function collectDailyPage(now = new Date().toISOString(), input: DailyHand = { version: 3, currentDecisionIds: [] }): Promise<DailyPageData> {
  const hand = validateDailyHand(input);
  return withCachedData(async () => {
    const data = emptyDailyPage(now);
    let statement: ReturnType<typeof flexPositions>; try { statement = flexPositions(); } catch { /* Unknown account stays unknown. */ }
    const scope = establishedAccount(statement?.account);
    // The newer of the last reading and the end-of-day statement; an "undated" statement fails dated().
    let book: ReturnType<typeof savedAccountBook>; try { book = savedAccountBook(); } catch { /* No broker fallback. */ }
    const reading = book?.account;
    if (!reading || !scope || reading.account !== scope || !dated(reading.fetchedAt, now)) return data;
    data.accountAt = reading.fetchedAt; data.accountSource = book!.kind;
    const names = displays(), display = (symbol: string, currency?: string) => { const d = names[symbol]; return d && (!currency || d.currency === currency) ? d : undefined; };
    const companyName = (symbol: string, currency?: string) => pageCompanyName(symbol, display(symbol, currency)?.name, statement && statement.account === reading.account ? statement.positions.find(p => p.symbol === symbol && (!currency || p.currency === currency))?.description : undefined);
    const portfolio = portfolioProjection(reading, reading.positions.map(p => companyName(p.symbol, p.currency)));
    data.cashPct = portfolio.cashPct; data.investedPct = finite(portfolio.investedPct) ? portfolio.investedPct : null; data.remainderPct = portfolio.remainderPct; data.stripReason = portfolio.stripReason;
    const native = (symbol: string, currency?: string) => { const rows = reading!.positions.filter(p => p.symbol === symbol && p.secType === "STK" && (!currency || p.currency === currency)); return rows.length === 1 ? rows[0] : undefined; };
    const histories = new Map<string, ReturnType<typeof pageCloseEvidence>>();
    const history = (symbol: string, currency?: string) => { const key = symbol + ":" + (currency ?? ""); if (!histories.has(key)) histories.set(key, pageCloseEvidence(savedPageHistory(symbol), display(symbol, currency), native(symbol, currency), now)); return histories.get(key)!; };
    const completed = portfolio.visible.flatMap(r => history(r.p.symbol, r.p.currency).completed ?? []).sort();
    data.moveDate = completed.at(-1) ?? null; data.latestBar = data.moveDate;
    data.holdings = portfolio.visible.map(r => ({ symbol: r.p.symbol, name: r.name, weightPct: r.weight, movePct: history(r.p.symbol, r.p.currency).move(data.moveDate), flag: null }));
    for (const r of portfolio.visible) if (!display(r.p.symbol, r.p.currency))
      data.notices.push("Instrument metadata for " + r.p.symbol + " in " + r.p.currency + " is missing. Configure dailyPage.instruments[" + r.p.symbol + "] in the private desk.config.json.");
    const nowMs = Date.parse(now), marketDay = sessionClock(now).date;
    let journal: ReturnType<typeof readVerifiedIdeaJournal> | undefined;
    let families: ReturnType<typeof resolveIdeaFamilies> = new Map();
    try {
      const saved = readVerifiedIdeaJournal(config().dataDir);
      families = resolveIdeaFamilies(saved.ideas, nowMs);
      journal = saved;
    } catch { /* An unreadable journal cannot establish absence. */ }
    const records = journal?.ideas.filter(i => dated(i.createdAt, now)) ?? [];
    const consentHeads = new Map(latestDecisions(records).map(i => [i.id, i]));
    const heads = [...families.values()].filter(f => !f.cancelled).map(({ head }) => {
      const replayed = consentHeads.get(head.id);
      // Legacy gates can inform the page, but consent belongs to the terms actually replayed.
      const gateFields = ["entryMin", "entryMax", "entryNotBefore", "entryCondition", "fillBy", "entryConditionConfirmed", "entryConditionConfirmedAt"] as const;
      return { ...head, watchIdentity: gateFields.every(field => head[field] === replayed?.[field]) ? replayed?.watchIdentity : undefined };
    }).filter(i => isOpenIdeaDecision(i, marketDay));
    const boughtIdeaIds = new Set<string>(), archive = readBetCardArchive(config().dataDir);
    try {
      const notes = (archive.cards.length ? readNotes(config().dataDir) : []).filter(n => n.source === "interactive" && n.betCardChoice && n.body.trim()
        && dated(n.createdAt, now) && dated(n.betCardChoice.choiceAt, now)).sort((a, b) => Date.parse(b.betCardChoice!.choiceAt) - Date.parse(a.betCardChoice!.choiceAt)
          || Date.parse(b.createdAt) - Date.parse(a.createdAt));
      const seen = new Set<string>();
      for (const note of notes) {
        const choice = note.betCardChoice;
        if (!choice) continue;
        try {
          const card = requireChoiceCard(choice, archive), position = (card.inputs as { position?: { kind?: string } } | undefined)?.position;
          const key = card.symbol + ":" + card.timestamp;
          if (seen.has(key)) continue;
          seen.add(key);
          const conflict = notes.some(n => n.betCardChoice?.symbol === choice.symbol && n.betCardChoice.cardAt === choice.cardAt
            && n.betCardChoice.choiceAt === choice.choiceAt && n.createdAt === note.createdAt && n.betCardChoice.choice !== choice.choice);
          if (choice.choice !== "bought" || conflict) continue;
          if (!dated(card.timestamp, choice.choiceAt) || !dated(choice.choiceAt, note.createdAt) || position?.kind !== "shares") continue;
          const cardFamilies = resolveIdeaFamilies(records, Date.parse(card.timestamp));
          const candidates = [...cardFamilies.entries()].filter(([, f]) => !f.cancelled && /^(buy|add)\b/i.test(f.head.action)
            && f.head.symbol === choice.symbol && !isOptionAction(f.head) && !f.history.some(isOptionAction)
            && !f.head.marketWatch && isOpenIdeaDecision(f.head, sessionClock(card.timestamp).date));
          const linked = note.ideaIds?.length ? [...resolveIdeaFamilies(records, Date.parse(note.createdAt)).entries()]
            .filter(([, f]) => f.history.some(i => note.ideaIds!.includes(i.id))) : candidates;
          if (linked.length !== 1) continue;
          if (note.ideaIds?.some(id => !linked[0]![1].history.some(i => i.id === id))) continue;
          const family = candidates.find(([root]) => root === linked[0]![0])?.[1];
          if (family) boughtIdeaIds.add(family.head.id);
        } catch { /* Unverifiable choices cannot confer owner authority. */ }
      }
    } catch { /* Missing choice notes leave journal authority unchanged. */ }
    const selected = hand.currentDecisionIds.map((id, index) => {
      const i = heads.find(h => h.id === id);
      if (!i) throw new HandError("currentDecisionIds[" + index + "] must name an open current live head.");
      const field = "currentDecisionIds[" + index + "] (" + i.symbol + ")";
      if (!i.legs?.length && !i.marketWatch && resolveOperativePlan(i.symbol, families.values(), marketDay, boughtIdeaIds)?.id !== i.id)
        throw new HandError(field + " must select the operative owner or desk plan.");
      if (!display(i.symbol)) throw new HandError(field + " needs dailyPage.instruments[" + i.symbol + "] with name, kind and currency in the private desk.config.json.");
      return i;
    });
    const fundTargets = selected.filter(i => operativePlanAuthority(families.get(i.rootId ?? i.id)!, boughtIdeaIds) === 2
      && /^(buy|add)\b/i.test(i.action) && !i.legs?.length && !i.marketWatch && display(i.symbol)?.kind === "fund" && positive(i.entryMax));
    if (fundTargets.length > 1) throw new HandError("currentDecisionIds selects ambiguous owner fund targets.");
    const fundTarget = fundTargets[0];
    const waitingIdeas = selected.filter(i => /^(buy|add)\b/i.test(i.action) && !i.legs?.length && !i.marketWatch && display(i.symbol)?.kind !== "fund");
    if (new Set(waitingIdeas.map(i => i.symbol)).size !== waitingIdeas.length) throw new HandError("currentDecisionIds selects duplicate waiting companies.");
    for (const i of waitingIdeas) {
      // Keep diagnostics tied to the input, not this filtered company's position.
      const field = "currentDecisionIds[" + hand.currentDecisionIds.indexOf(i.id) + "] (" + i.symbol + ")";
      if (display(i.symbol)?.kind !== "company") throw new HandError(field + " needs dailyPage.instruments[" + i.symbol + "].kind=company.");
    }
    const quotes: Record<string, Quote | undefined> = {};
    for (const i of heads) { try { if (display(i.symbol)?.currency === "USD") quotes[i.symbol] = cachedQuote(i.symbol); } catch { /* Missing price stays missing. */ } }
    // An open idea on a future or an index (HG=F, ^GSPC) has no bar file and so no saved close;
    // it must not empty the whole page. Other read errors still surface.
    const headHistory = (symbol: string) => { try { deskBarFile(symbol); } catch { return null; } return history(symbol); };
    const closes = Object.fromEntries(heads.map(i => { const h = headHistory(i.symbol), b = h?.completed ? h.at(h.completed) : null; return [i.symbol, b ? { date: b.date, close: b.close, complete: true, provenance: { source: b.provenance.source!, currency: b.provenance.currency!, adjustment: b.provenance.adjustment!, session: b.provenance.session!, fetchedAt: b.provenance.fetchedAt! } } : undefined]; }));
    let mode = "quiet"; try { mode = currentOwnerMode(config().dataDir, Date.parse(now)); } catch { /* Unknown mode cannot grant a live hit. */ }
    const views = projectPriceWatch(heads, quotes, Date.parse(now), mode, closes);
    const today = new Intl.DateTimeFormat("sv-SE", { timeZone: deskTimeZone() }).format(new Date(now));
    const bookLevels = loadLevelsForRead().levels;
    // Book agreement affects page display only; consent and watch eligibility stay with the idea.
    const agreedIdeas = new Set(loadPlanSteps().plan.filter(s => s.agreed && s.state !== "done" && s.ideaId).map(s => s.ideaId!));
    const bookAgreed = (i: Decision) => agreedIdeas.has(i.id) || !!i.rootId && agreedIdeas.has(i.rootId);
    let waitingComplete = !!journal;
    for (const i of waitingIdeas) {
      const d = display(i.symbol)!, view = views.find(v => v.decision.id === i.id), observation = view?.live ?? view?.discovery;
      if (!positive(i.entryMax) || !observation || !positive(observation.price)) { waitingComplete = false; continue; }
      const gate = !!i.entryCondition && !i.entryConditionConfirmed || !!i.entryNotBefore && sessionClock(now).date < i.entryNotBefore;
      const cadence = validatedCadence(config(), Date.parse(now));
      const watched = !!i.watchIdentity?.agreement && config().priceWatch?.enabled === true && cadence?.everyMinutes === 60 && cadence.start === "09:30" && cadence.end === "16:00"
        && new Set(cadence.weekdays).size === 5 && !gateReason(i, Date.parse(now), mode);
      // Book levels authorize a ping only; they never grant agreement or a price-watch hit.
      const bookWatched = bookLevels.some(l => l.symbol === i.symbol && l.op === "below" && l.level === i.entryMax && !!l.until && l.until >= today);
      data.waiting.push({ decisionId: i.id, name: d.name, price: observation.price, currency: d.currency, lower: positive(i.entryMin) ? i.entryMin : null, upper: i.entryMax, status: view!.status === "agreed" ? "agreed" : "proposed",
        gate, notBefore: i.entryNotBefore ?? null, condition: (() => { if (!gate || !i.entryCondition) return null; try { return pageText(i.entryCondition, "Waiting condition", 30); } catch { return null; } })(), hit: !!view?.conditionEligible, watched, bookWatched, bookAgreed: bookAgreed(i), at: observation.at, basis: view?.live ? "trade" : view?.discovery?.basis === "dated_eod_not_trigger" ? "close" : "snapshot", sizePct: positive(i.sizePctNav) ? i.sizePctNav : null });
    }
    data.waiting.sort((a, b) => (bandDistance(heads.find(i => i.id === a.decisionId)!, a.price) ?? Infinity) - (bandDistance(heads.find(i => i.id === b.decisionId)!, b.price) ?? Infinity) || Number(b.status === "agreed") - Number(a.status === "agreed"));
    data.actionChecks[0] = waitingComplete ? "checked" : data.waiting.length ? "partial" : "not_checked";
    const actions: { priority: number; action: PageAction }[] = [];
    const validMetadata = (i: Decision) => { try { checkPageMetadata(i, { from: sessionClock(i.watchIdentity?.anchorAt ?? i.createdAt).date,
      through: [i.watchIdentity?.horizonEnd ?? plusDays(sessionClock(i.createdAt).date, i.horizonDays), i.watchIdentity?.fillBy, i.expiry].filter((s): s is string => !!s).sort()[0]! }); return true; } catch { return false; } };
    for (const i of selected) {
      const d = display(i.symbol);
      if (!i.legs?.length && /^(sell|trim)\b/i.test(i.action) && positive(i.sizePctNav)) {
        if (!d) throw new HandError("currentDecisionIds[" + hand.currentDecisionIds.indexOf(i.id) + "] (" + i.symbol + ") needs dailyPage.instruments[" + i.symbol + "] with name, kind and currency.");
        if (!["company", "fund"].includes(d.kind)) continue;
        const reference = saleReference(i.symbol, d, now), agreed = bookAgreed(i);
        // Selection is a page recommendation, never a limit, fill, stage or new consent.
        actions.push({ priority: 0, action: { source: { kind: "idea", decisionId: i.id }, company: d.name, sizePct: i.sizePctNav,
          // The close is shown only as "now": in the price slot it would read as a limit.
          price: null, currency: d.currency, side: "sell", sizeNote: "of your portfolio", priceNote: "Sale at the open; no limit set",
          now: reference?.close ?? null, nowNote: reference ? "Last saved complete close" : "No saved complete close", observedAt: reference?.provenance.fetchedAt ?? null,
          observationBasis: "close", proposed: !i.watchIdentity?.agreement && !agreed, bookAgreed: agreed } });
        if (!reference) data.actionChecks[0] = "partial";
        continue;
      }
      if (!d || d.kind !== "company") continue;
      const waiting = data.waiting.find(w => w.decisionId === i.id), quote = quotes[i.symbol];
      const h = history(i.symbol), closeRows = savedPageHistory(i.symbol).rows.flatMap(r => { const b = h.at(r.date); return b ? [{ date: b.date, close: b.close, complete: true, provenance: { source: b.provenance.source!, fetchedAt: b.provenance.fetchedAt!, adjustment: b.provenance.adjustment!, session: b.provenance.session!, currency: b.provenance.currency! } }] : []; });
      const hit = tradePacket(i, quote, Date.parse(now), "page", "page", mode) ?? closePackets(i, closeRows, Date.parse(now), "page", "page", mode)[0];
      const stage = i.stageFraction, size = positive(stage) && positive(i.sizePctNav) ? stage * i.sizePctNav : null;
      if (i.legs?.length) continue;
      if (!validMetadata(i) || i.origin === "owner" && !i.watchIdentity?.agreement) { data.actionChecks[0] = "partial"; continue; }
      // An explicit limit cannot override the current entry terms or fall back to a different price.
      if (i.orderIntent && (i.orderIntent.unit !== "share" || i.orderIntent.state !== "open" || i.orderIntent.currency !== d.currency || i.orderIntent.validUntil < sessionClock(now).date
        || positive(i.entryMin) && i.orderIntent.price < i.entryMin || positive(i.entryMax) && i.orderIntent.price > i.entryMax)) { data.actionChecks[0] = "partial"; continue; }
      if (positive(size) && (hit || waiting && !waiting.gate && (waiting.status === "proposed" || waiting.price > waiting.upper) && waiting.price >= (waiting.lower ?? 0) && (waiting.price - waiting.upper) / waiting.price * 100 <= 2)) {
        const price = i.orderIntent?.price ?? waiting?.upper;
        if (!positive(price)) continue;
        actions.push({ priority: hit ? 0 : 1, action: { source: { kind: "idea", decisionId: i.id }, company: d.name, sizePct: size, stageFraction: stage!, price, currency: d.currency,
          side: /^(sell|trim|exit|reduce|cut)\b/i.test(i.action) ? "sell" : "buy", sizeNote: "of your portfolio", priceNote: /^(sell|trim|exit|reduce|cut)\b/i.test(i.action) ? "or higher" : "or lower",
          now: waiting?.price ?? hit?.price ?? null, observedAt: waiting?.at ?? hit?.observedAt ?? null, observationBasis: waiting?.basis ?? hit?.kind, nowNote: waiting ? waiting.price <= waiting.upper ? "In your price range" : ((waiting.price - waiting.upper) / waiting.price * 100).toFixed(1) + "% above" : "At price", proposed: !i.watchIdentity?.agreement, bookAgreed: bookAgreed(i) } });
      } else if (!positive(size)) data.actionChecks[0] = data.waiting.length ? "partial" : "not_checked";
    }
    const optionIdeas = selected.filter(i => !!i.legs?.length);
    const optionChecks: boolean[] = [];
    for (const i of optionIdeas) {
      if (!validMetadata(i) || i.origin === "owner" && !i.watchIdentity?.agreement) { optionChecks.push(false); continue; }
      if (i.ownerResponse && responseMatchesCurrentIntent(i)) { try { verifyOwnerEvidence(config().dataDir, { agreedAt: i.ownerResponse.at, words: i.ownerResponse.words, evidence: i.ownerResponse.evidence }); optionChecks.push(true); continue; } catch { optionChecks.push(false); continue; } }
      const d = display(i.symbol), action = d ? await optionAction(i, d, reading, now, bookAgreed(i)) : null;
      if (action) actions.push({ priority: 2, action });
      optionChecks.push(!!action || i.orderIntent?.state === "withdrawn");
    }
    data.actionChecks[1] = !journal ? "not_checked" : optionChecks.every(Boolean) ? "checked" : optionChecks.some(Boolean) ? "partial" : "not_checked";
    const setup: string[] = [], plans = standingPlans(setup, now), configuredPlan = config().dailyPage?.planId;
    if (hand.planId && configuredPlan && hand.planId !== configuredPlan) throw new HandError("planId differs between hand and configuration.");
    const planId = hand.planId ?? configuredPlan;
    if (plans.length && !planId) throw new HandError("planId must select one configured standing plan.");
    const selectedPlan = planId ? plans.find(p => p.planId === planId) : undefined;
    if (planId && !selectedPlan) throw new HandError("planId must name one unambiguous configured standing plan.");
    data.actionChecks[2] = setup.length ? "not_checked" : "checked";
    if (selectedPlan) {
      const localDay = new Intl.DateTimeFormat("sv-SE", { timeZone: deskTimeZone() }).format(new Date(now));
      const d = display(selectedPlan.scoreSymbol);
      if (!d) throw new HandError("Selected plan " + selectedPlan.planId + " needs dailyPage.instruments[" + selectedPlan.scoreSymbol + "] with name, kind and currency in the private desk.config.json.");
      if (selectedPlan.scoreSymbol !== config().benchmark) data.plan = pagePlan(selectedPlan, d);
      const monday = new Intl.DateTimeFormat("en-GB", { weekday: "long", timeZone: deskTimeZone() }).format(new Date(now)) === "Monday";
      if (monday && data.plan && (!finite(data.plan.amountPct) || data.plan.amountPct > 0 && !positive(data.plan.currentPrice))) data.actionChecks[2] = "partial";
      const buyingKnown = selectedPlan.thisWeek?.purchaseFacts?.hasObservedGrossBuys || selectedPlan.thisWeek?.purchaseFacts?.hasObservedUndatedBuys;
      if (monday && buyingKnown && data.plan && data.plan.purchaseState !== "bought") data.actionChecks[2] = "partial";
      if (monday && !buyingKnown && data.plan?.monday && data.plan.week === localDay && positive(data.plan.amountPct) && positive(data.plan.currentPrice)) actions.push({ priority: 3, action: { source: { kind: "standing_plan", planId: data.plan.id }, company: d.name,
        sizePct: data.plan.amountPct, currency: d.currency, price: data.plan.currentPrice, side: "buy", sizeNote: "of your portfolio", priceNote: "or lower", now: data.plan.currentPrice, nowNote: "Last complete close", proposed: false, bookAgreed: false } });
    }
    const benchmark = fundTarget?.symbol ?? config().benchmark, d = display(benchmark), h = history(benchmark), end = h.completed;
    const informational = fundTarget && d ? dipTechnicals(benchmark, d, now) : null;
    const dipDate = informational?.date ?? end;
    // Universe breadth follows US sessions even when the target fund trades on
    // another calendar; its own prices and technical levels still use that fund.
    const points = (() => { try { const members = [...new Set(Object.entries(loadThemes().universes).filter(([k]) => !k.startsWith("_") && k !== "inverse").flatMap(([, v]) => v))], dates = historyBars(config().benchmark).filter(b => b.date <= settledUSSessionDate(now)).map(b => b.date);
      const breadth = breadthHistory(members, new Map(members.map(s => [s, historyBars(s)])), dates, 60), latest = breadth.latest;
      return { points: breadth.history.map(p => ({ date: p.asOf, pct: p.pctAbove50d })), currentPct: latest && latest.asOf === settledUSSessionDate(now) && latest.above50dDenominator > 0 ? latest.pctAbove50d : null,
        covered: latest?.above50dDenominator ?? 0, members: members.length, minimumFraction: breadth.minimum50dCoverage, asOf: latest?.asOf ?? null }; } catch { return null; } })();
    if (d?.kind === "fund") {
      const price = informational?.price ?? (end ? h.at(end)?.close ?? null : null), high = end ? h.high(end, 252) : null;
      data.dip = { name: d.name, symbol: benchmark, currency: d.currency, price, priceAt: dipDate, underHighPct: informational?.underHighPct ?? (positive(price) && positive(high) ? (1 - price / high) * 100 : null),
        ...(fundTarget ? { targetDecisionId: fundTarget.id, ...(informational ? { technicalBasis: "saved_symbol_technicals" as const } : {}) } : {}),
        levels: fundTarget ? [informational?.mean50 ?? (end ? h.mean(end, 50) : null), informational?.mean200 ?? (end ? h.mean(end, 200) : null), fundTarget.entryMax!]
          : [end ? h.mean(end, 50) : null, positive(high) ? high * .95 : null, end ? h.mean(end, 200) : null], breadth: points };
    }
    const events: PageEvent[] = []; const checks: boolean[][] = [[], [], [], []];
    let exitBenchmark: ReturnType<typeof historyBars> | undefined;
    for (const [index, r] of portfolio.visible.entries()) {
      const own = heads.filter(i => i.symbol === r.p.symbol), row = data.holdings[index]!, close = data.moveDate ? history(r.p.symbol, r.p.currency).at(data.moveDate) : null;
      const { idea: currentDecision, exit } = journal ? resolveHoldingExit(r.p.symbol, families.values(), bookLevels, marketDay) : {};
      if (currentDecision && !positive(currentDecision.exitPrice))
        console.warn(r.p.symbol + ": no sell line: newest decision " + currentDecision.id + " sets no exit");
      const holdingHistory = history(r.p.symbol, r.p.currency), exitClose = holdingHistory.completed ? holdingHistory.at(holdingHistory.completed) : null;
      checks[0]!.push(exit?.active ? !!exitClose : !!journal);
      if (exit?.conflicts.length) {
        row.flag = exit.source === "book" ? "Book sell lines disagree" : "Book and logged sell lines disagree";
      } else if (exit?.active) {
        let hit = exitClose && (exit.basis === "close" ? exitClose.close < exit.level : exitClose.low! <= exit.level);
        if (exit.basis === "touch" && currentDecision) {
          const benchmark = config().benchmark;
          exitBenchmark ??= historyBars(benchmark).filter(b => b.date <= marketDay);
          const observed = ideaObservationBars(currentDecision, historyBars(r.p.symbol).filter(b => b.date <= marketDay), exitBenchmark, marketDay);
          const monitor = grade(currentDecision, s => s === currentDecision.symbol ? observed.stock : observed.benchmark);
          const observation = observeIdeaExit(currentDecision, exit, monitor, marketDay, freshIdeaQuote(r.p.symbol, nowMs, marketDay, observed.stock.at(-1)?.date));
          const bar = observation.datedExit && holdingHistory.at(observation.datedExit.date);
          hit = observation.quoteTouches || !!(bar && bar.low! <= exit.level);
        }
        if (hit) row.flag = exit.source === "book" ? "Book sell line reached" : "exit reached";
      }
      const discussion = (kind: "sale" | "earnings_question") => own.find(i => i.discussions?.some(d => d.kind === kind && d.state === "open" && (() => { try { verifyDiscussion(config().dataDir, i, d, Date.parse(now)); return true; } catch { return false; } })()));
      const calendar = cachedEvents(r.p.symbol, row.name, now); events.push(...calendar.rows);
      const question = discussion("earnings_question"); checks[1]!.push(display(r.p.symbol, r.p.currency)?.kind === "fund" || !!question && calendar.checked);
      if (!row.flag && question && calendar.rows.some(e => e.date === today || e.date === plusDays(today, 1))) row.flag = "results " + (calendar.rows.some(e => e.date === today) ? "today" : "tomorrow");
      const sale = discussion("sale"), crossing = sale && reading.account ? originalLotDate(r.p, reading.account, now) : null; checks[2]!.push(!!sale && !!crossing);
      if (!row.flag && crossing && crossing <= plusDays(today, 30)) row.flag = "one-year date " + new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }).format(new Date(crossing + "T12:00:00Z"));
      const options = reading.positions.filter(p => p.secType === "OPT" && p.option?.underlying === r.p.symbol);
      checks[3]!.push(!options.length || !!close && options.every(p => !!p.option && positive(p.option.multiplier) && day(p.option.expiry) && usRegularCloseMinute(p.option.expiry) !== undefined));
      if (!row.flag && close && options.some(p => { const o = p.option!; const through = expectedPageWindow(o.expiry, 6); return !!through && through.includes(today) && (o.right === "C" ? close.close > o.strike : o.right === "P" && close.close < o.strike); })) row.flag = "option expiry is close";
    }
    if (reading.positions.some(p => p.secType === "OPT" && (!p.option?.underlying || !portfolio.visible.some(r => r.p.symbol === p.option!.underlying)))) checks[3]!.push(false);
    data.holdingChecks = checks.map(c => c.every(Boolean) ? "checked" : c.some(Boolean) ? "partial" : "not_checked") as DailyPageData["holdingChecks"];
    data.actionChecks[3] = data.holdingChecks.every(c => c === "checked") ? "checked" : data.holdingChecks.some(c => c !== "not_checked") ? "partial" : "not_checked";
    const annotated = new Set(hand.actions?.map(a => sourceKey(a.source)));
    data.actions = actions.toSorted((a, b) => Number(annotated.has(sourceKey(b.action.source))) - Number(annotated.has(sourceKey(a.action.source))) || a.priority - b.priority).slice(0, 3).map(a => a.action);
    const moreSymbols = [...new Set([...waitingIdeas.map(i => i.symbol), ...selected.filter(i => i.discussions?.some(d => d.kind === "earnings_question" && d.state === "open")).map(i => i.symbol)])];
    for (const symbol of moreSymbols) if (!data.holdings.some(r => r.symbol === symbol)) events.push(...cachedEvents(symbol, companyName(symbol), now).rows);
    const priority = (e: PageEvent) => e.date === today && e.id.startsWith("release:") ? -100 : waitingIdeas.some(i => e.id.startsWith("earnings:" + i.symbol + ":")) ? -50 : -Math.max(0, ...data.holdings.filter(r => e.id.startsWith("earnings:" + r.symbol + ":")).map(r => r.weightPct ?? 0));
    data.events = uniquePageEvents(events).filter(e => e.date >= today && e.date <= plusDays(today, 15)).sort((a, b) => priority(a) - priority(b) || a.date.localeCompare(b.date)).slice(0, 6).sort((a, b) => a.date.localeCompare(b.date));
    data.pricesAt = [...data.waiting.filter(w => w.basis === "trade").map(w => w.at), ...data.actions.filter(a => a.observationBasis === "trade" && a.observedAt).map(a => a.observedAt!)].sort().at(-1) ?? null;
    return data;
  });
}

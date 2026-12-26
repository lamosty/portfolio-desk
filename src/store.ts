import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { cachedDataOnly } from "./data/access";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { barHistoryStatus, type Bar } from "./data/bars";
import { deskTimeZone, config } from "./config";
import { appendJournalRows, ownedText, readJournal, requireJournalIntegrity, validateIdeaDelta, withJournalLock, journalText } from "./idea-journal";
import { isConditional, plusDays, type OwnerAgreement, type MarketWatch, type WatchIdentity } from "./price-watch-model";
import { sessionClock } from "./data/volume";
import type { PageIdeaMetadata } from "./idea-page-metadata";
import { ladderViewKey, noteSiteFieldsSchema, noteSiteFieldsReadSchema, readNoteSiteFields } from "./note-fields";
import { readBetCardArchive, requireChoiceCard } from "./bet-card-archive";
import type { SourcedLevel } from "./agreement-types";
import { inheritPageMetadata } from "./idea-page-metadata";

export type CallCheckFields = { symbol?: string; check?: string; review?: string; verdict?: "agree" | "disagree" };
export type FindCheckNote = (file: string) => { createdAt: string; symbols: string[]; model?: string } | undefined;
export type CallCheck = { required: boolean; state: "not_required" | "not_checked" | "checked" | "disagrees"; problems: string[] };
export const validCheckNoteFile = (v: unknown): v is string => typeof v === "string" && v.length <= 200 && /^[^/\\\r\n\0]*\.md$/.test(v);

/** Evidence and a review describe a call; neither is owner consent or an order. */
export function callCheck(call: CallCheckFields, findNote: FindCheckNote, required = true): CallCheck {
  if (!required) return { required, state: "not_required", problems: [] };
  const problems: string[] = [];
  if (!call.check) problems.push("no check note");
  if (!call.review) problems.push("no review note");
  if (!call.verdict) problems.push("no reviewer verdict");
  const check = call.check ? findNote(call.check) : undefined, review = call.review ? findNote(call.review) : undefined;
  if (call.check && !check) problems.push("the check note does not exist");
  if (call.review && !review) problems.push("the review note does not exist");
  if (call.symbol && check && !check.symbols.includes(call.symbol)) problems.push(`the check note does not include ${call.symbol}`);
  if (call.check && call.review === call.check) problems.push("the review is the same note as the check");
  if (check && review && Date.parse(review.createdAt) < Date.parse(check.createdAt)) problems.push("the review note was created before the check note: pass the check note the reviewer actually read and put the revised wording in the call itself, or, when the revision changed the call, have the reviewer confirm it in a new note and pass that note as the review");
  return { required, state: problems.length ? "not_checked" : call.verdict === "agree" ? "checked" : "disagrees", problems };
}

// The desk's own memory, kept outside the repo (<dataDir>): an append-only idea log, dated notes
// written by background runs or sessions, and a tiny state file. Plain files, readable by humans.

export type Idea = PageIdeaMetadata & CallCheckFields & {
  ownerFill?: import("./fill-evidence").OwnerFill;
  /** Tape relative to this call's direction, not a bullish/bearish stock label. */
  tape?: { flow: "with" | "against" | "mixed"; story: string };
  /** One shared opposing-case note may carry a separate stance and size for each call. */
  contrarian?: { note: string; stance: "flip" | "keep"; sizePct?: number };
  businessCase?: { growth: string; guidance: string; resultsMustShow: string; sale: "dodges-results" | "judges-company"; why: string };
  ownerAgreement?: OwnerAgreement;
  revokeAgreement?: true;
  marketWatch?: MarketWatch;
  watchIdentity?: WatchIdentity;
  publicationId?: string;
  id: string;
  createdAt: string;
  /** Which kind of run logged it. */
  source: "interactive" | "background";
  /** Whose idea it is: "desk" (its own research), "owner", or the poster, e.g. "x:@handle". Missing = "desk". */
  origin?: string;
  ownerPostSource?: { day: string; pastedDay: string; excerpt: string };
  /** Model that made the desk call; absent in older records. */
  model?: string;
  /** Explicit amendment, linked to the named previous call and its original decision. */
  amends?: string;
  rootId?: string;
  observationBasis?: "next_common_close";
  /** The desk's verdict when it checked someone else's idea. The desk's own ideas are "act". */
  deskView?: "act" | "skip" | "wait";
  bucket?: "base" | "active" | "options" | "wild";
  symbol: string;
  action: string;
  direction: "long" | "short";
  structure?: string;
  sizePctNav?: number;
  horizonDays: number;
  thesis: string;
  invalidation?: string;
  exitPrice?: number;
  /** Missing retains legacy touch semantics; close lines use strict closing breaches. */
  exitBasis?: "touch" | "close";
  /** Last close governed by this temporary line; omitting it never extends a dated decision. */
  exitUntil?: string;
  catalystDate?: string;
  /** Short excerpt of, or link to, the post the idea came from. */
  post?: string;
  /** Share entry or option underlying trigger: below, above, or both bounds as an inclusive band. */
  entryMax?: number;
  entryMin?: number;
  /** Earliest eligible price observation; non-price conditions require an explicit amendment. */
  entryNotBefore?: string;
  entryCondition?: string;
  entryConditionConfirmed?: true;
  entryConditionConfirmedAt?: string;
  /** Last day a conditional entry may fill (default: 10 days after logging). */
  fillBy?: string;
  /** Conditional option legs are reference prices only; a separately priced amendment activates the call. */
  pendingEntry?: true;
  /** Option structures: legs as priced by options_calc (quote or model, and the quote's time), and their common expiry (YYYY-MM-DD). */
  /** Quality of the option price basis, passed through from options_calc. Missing = unknown. */
  priceQuality?: "valid" | "crossed" | "invalid" | "executable" | "mid-only" | "stale";
  legs?: { action: "buy" | "sell"; right: "call" | "put"; strike: number; price: number; priceSource?: "quote" | "model"; dataSource?: "ibkr" | "marketdata"; fieldSources?: Record<string, string>; fieldTimes?: Record<string, string>; quotedAt?: string; priceBasis?: "bid" | "ask" | "mid" | "model"; priceQuality?: "valid" | "crossed" | "invalid" | "executable" | "mid-only" | "stale" }[];
  expiry?: string;
  contracts?: number;
  entryDate?: string;
  entryPrice?: number;
  benchEntry?: number;
};

const ideasFile = () => join(config().dataDir, "ideas.jsonl");

export function appendIdea(idea: Idea): Idea {
  const root = config().dataDir, baselineFile = join(root, "baseline.json");
  if (existsSync(baselineFile)) {
    const baseline = JSON.parse(ownedText(baselineFile));
    if (typeof baseline.liveDataDir !== "string" || baseline.liveDataDir === root) throw new Error("Invalid draft journal boundary.");
    return withJournalLock(baseline.liveDataDir, () => withJournalLock(root, () => {
      const live = readJournal(baseline.liveDataDir); requireJournalIntegrity(live);
      const raw = journalText(root); if (!raw.startsWith(baseline.ideas)) throw new Error("Draft journal changed its baseline.");
      const delta = raw.slice(baseline.ideas.length).split("\n").filter(Boolean).map(l => JSON.parse(l));
      const linked = validateIdeaDelta(baseline.liveDataDir, live.ideas, [...delta, idea]).at(-1)!;
      appendJournalRows(root, [linked]); return linked;
    }));
  }
  return withJournalLock(config().dataDir, () => {
    const journal = readJournal(config().dataDir); requireJournalIntegrity(journal);
    if (idea.ownerPostSource) {
      const existing = matchingPosterIdea(journal.ideas, originOf(idea), idea.symbol, idea.ownerPostSource);
      if (existing) return existing;
    }
    const linked = validateIdeaDelta(config().dataDir, journal.ideas, [idea])[0]!;
    appendJournalRows(config().dataDir, [linked]); return linked;
  });
}

/** Decision identity comes only from the agent's explicit amendment link. */
export function linkIdeas(ideas: Idea[]): Idea[] {
  const out: Idea[] = [];
  for (const idea of ideas) {
    const previous = idea.amends ? out.find((i) => i.id === idea.amends) : undefined;
    if (idea.amends && !previous) throw new Error("amends must name an earlier idea");
    out.push(previous ? { ...idea, amends: previous.id, rootId: previous.rootId ?? previous.id } : idea);
  }
  return out;
}

/** Gates apply to the decision chain, while every original record stays append-only. */
export function entryGatedIdeas(ideas: Idea[]): Idea[] {
  const latest = new Map<string, Idea>();
  for (const i of ideas) if (i.entryNotBefore || i.entryCondition) latest.set(i.rootId ?? i.id, i);
  return ideas.map(i => {
    const gate = latest.get(i.rootId ?? i.id);
    if (!gate || gate.id === i.id) return i;
    return { ...i, entryMin: gate.entryMin, entryMax: gate.entryMax,
      fillBy: gate.fillBy ?? i.fillBy, entryNotBefore: gate.entryNotBefore, entryCondition: gate.entryCondition,
      entryConditionConfirmed: gate.entryConditionConfirmed, entryConditionConfirmedAt: gate.entryConditionConfirmedAt };
  });
}

export type IdeaFamily = { head: Idea; history: Idea[]; cancelled: boolean };

/** Resolve the current decision in journal order. History retains each record's dated terms. */
export function resolveIdeaFamilies(ideas: Idea[], asOf = Infinity): Map<string, IdeaFamily> {
  const linked = linkIdeas(ideas).filter(i => asOf === Infinity || Date.parse(i.createdAt) <= asOf);
  const families = new Map<string, IdeaFamily>(), inherited = new Map<string, Idea>();
  for (const idea of linked) {
    const root = idea.rootId ?? idea.id, family = families.get(root);
    const previous = idea.amends ? inherited.get(idea.amends) : undefined;
    let head = inheritPageMetadata(idea, previous);
    // Older amendments may omit a gate. A record that carries one also carries its bounds, including an explicit clear.
    if (previous?.symbol === head.symbol && (previous.entryNotBefore || previous.entryCondition) && !head.entryNotBefore && !head.entryCondition) {
      head = { ...head, entryMin: head.entryMin ?? previous.entryMin, entryMax: head.entryMax ?? previous.entryMax,
        fillBy: head.fillBy ?? previous.fillBy, entryNotBefore: previous.entryNotBefore, entryCondition: previous.entryCondition,
        entryConditionConfirmed: head.entryConditionConfirmed ?? previous.entryConditionConfirmed,
        entryConditionConfirmedAt: head.entryConditionConfirmedAt ?? previous.entryConditionConfirmedAt };
    }
    const cancelled = /^(?:cancel(?:led|ed)?|withdraw(?:n)?|close(?:d)?)(?:\b|_)/i.test(head.action.trim())
      || head.revokeAgreement === true || head.watchIdentity?.consentStatus === "revoked";
    inherited.set(head.id, head);
    if (family) {
      if (!family.cancelled) {
        family.head = head;
        family.cancelled = cancelled;
      }
      family.history.push(idea);
    } else families.set(root, { head, history: [idea], cancelled });
  }
  return families;
}

export const isBookSellLine = (l: SourcedLevel) => l.op === "below" && /\bsell line\b/i.test(l.note);

export function resolveIdeaExit(symbol: string, idea: Idea | undefined, book: SourcedLevel[], today: string) {
  const bookLines = book.filter(l => l.symbol === symbol && isBookSellLine(l) && (!l.until || l.until >= today));
  if (!idea) {
    const line = bookLines[0];
    return line && { level: line.level, basis: line.basis, active: bookLines.length === 1, expired: false, source: "book" as const,
      conflicts: bookLines.length > 1 ? bookLines : [], bookLine: line };
  }
  if (idea.exitPrice === undefined) return;
  const basis = idea.exitBasis ?? "touch";
  const expired = !!idea.exitUntil && today > idea.exitUntil;
  const conflicts = bookLines.some(l => l.level !== idea.exitPrice || l.basis !== basis || l.until !== idea.exitUntil) ? bookLines : [];
  return { level: idea.exitPrice, basis, active: !conflicts.length && !expired, expired, source: "journal" as const, conflicts, bookLine: bookLines[0] };
}

export function readVerifiedIdeaJournal(root: string) {
  // A dangling journal symlink must not be mistaken for an empty journal.
  if (lstatSync(join(root, "ideas.jsonl"), { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("Idea journal unavailable.");
  const journal = readJournal(root);
  requireJournalIntegrity(journal);
  return journal;
}

export function isOpenIdeaDecision(idea: Idea, today: string) {
  if (!Number.isFinite(Date.parse(idea.createdAt)) || !Number.isInteger(idea.horizonDays) || idea.horizonDays < 1) return false;
  const through = [idea.watchIdentity?.horizonEnd ?? plusDays(sessionClock(idea.createdAt).date, idea.horizonDays),
    idea.expiry, isConditional(idea) ? idea.watchIdentity?.fillBy ?? idea.fillBy : undefined].filter((d): d is string => !!d).sort()[0]!;
  return /^\d{4}-\d{2}-\d{2}$/.test(through) && Number.isFinite(Date.parse(through)) && new Date(through).toISOString().slice(0, 10) === through && today <= through;
}

const holdingDecision = (idea: Idea) => idea.direction === "long" && !idea.legs?.length && !idea.marketWatch
  && !/^(sell|trim|exit|reduce|cut|short|withdraw|cancel|close)\b/i.test(idea.action)
  && (idea.deskView === "act" || idea.deskView === undefined)
  && (["desk", "owner"].includes(originOf(idea)) || /^(x:|post\b)/i.test(originOf(idea)) && idea.deskView === "act");

/** Owner decisions survive unrelated desk research. A poster's recommendation
 * needs an owner amendment or a bought choice linked to this exact family. */
export function operativePlanAuthority(family: IdeaFamily, boughtIdeaIds: ReadonlySet<string> = new Set()): number {
  const head = family.head;
  if (isOptionAction(head) || head.marketWatch) return 0;
  let start = family.history.length - 1;
  while (start > 0) {
    const previous = family.history[start - 1]!;
    if (previous.symbol !== head.symbol || isOptionAction(previous) || previous.marketWatch) break;
    start--;
  }
  const history = family.history.slice(start);
  const owner = history.some(i => originOf(i) === "owner")
    || /^(buy|add)\b/i.test(head.action) && !family.history.some(isOptionAction) && history.some(i => boughtIdeaIds.has(i.id));
  return owner ? 2 : originOf(history[0]!) === "desk" && (head.deskView === undefined || head.deskView === "act") ? 1 : 0;
}

export function resolveOperativePlan(symbol: string, families: Iterable<IdeaFamily>, today: string, boughtIdeaIds: ReadonlySet<string> = new Set()) {
  let selected: Idea | undefined, authority = 0;
  for (const family of families) {
    const head = family.head;
    if (family.cancelled || head.symbol !== symbol || isOptionAction(head) || head.marketWatch || !isOpenIdeaDecision(head, today)
      || !/^(buy|add|hold|keep|sell|trim|exit|reduce|cut)\b/i.test(head.action)) continue;
    const rank = operativePlanAuthority(family, boughtIdeaIds);
    if (rank && (rank > authority || rank === authority && (!selected || Date.parse(head.createdAt) >= Date.parse(selected.createdAt)))) {
      selected = head; authority = rank;
    }
  }
  return selected;
}

export function resolveHoldingExit(symbol: string, families: Iterable<IdeaFamily>, book: SourcedLevel[], today: string) {
  let idea: Idea | undefined, hasHistory = false;
  for (const family of families) {
    hasHistory ||= family.history.some(i => i.symbol === symbol && holdingDecision(i));
    const head = family.head;
    if (!family.cancelled && head.symbol === symbol && holdingDecision(head) && isOpenIdeaDecision(head, today)
      && (!idea || Date.parse(head.createdAt) > Date.parse(idea.createdAt))) idea = head;
  }
  return { idea, exit: idea || !hasHistory ? resolveIdeaExit(symbol, idea, book, today) : undefined };
}

export function liveBookPlanSteps<T extends { ideaId?: string; state: string }>(steps: T[], ideas: Idea[], asOf = Infinity) {
  const cancelled = new Set<string>();
  for (const family of resolveIdeaFamilies(ideas, asOf).values())
    if (family.cancelled) for (const row of family.history) cancelled.add(row.id);
  return steps.filter(step => step.state === "done" || !step.ideaId || !cancelled.has(step.ideaId));
}

export type GradeBar = Bar & { optionSettlementUnavailable?: string;
  /** Calendar-only evidence; these dates never supply a close. Kept on rows so caller filters preserve it. */
  rejectedCloseDates?: string[] };
type OptionPriceRevision = { date: string; previousClose: number; revisedClose: number; detectedAt: string; reason: string;
  /** Observed before settlement eligibility; activate only if this date supplies the payoff. */
  deferred?: true;
  unitCheck?: { symbol: string; date: string; unadjustedClose: number; adjustedClose: number; sourceUrl: string; checkedAt: string } };
function sameShareUnits(revision: OptionPriceRevision, symbol: string, price: Bar | undefined): boolean {
  if (!price || price.date !== revision.date || Math.abs(price.close - revision.revisedClose) >= .000001) return false;
  const check = revision.unitCheck;
  if (!check || check.symbol !== symbol || check.date !== revision.date || !Number.isFinite(Date.parse(check.checkedAt))) return false;
  try {
    const source = new URL(check.sourceUrl);
    if (source.origin !== "https://api.marketdata.app" || source.username || source.password
      || source.pathname !== `/v1/stocks/candles/D/${encodeURIComponent(symbol.toUpperCase())}/`
      || source.searchParams.get("from") !== check.date || source.searchParams.get("to") !== check.date
      || source.searchParams.get("adjustsplits") !== "false" || source.searchParams.get("adjustdividends") !== "false") return false;
  } catch { return false; }
  return Number.isFinite(check.unadjustedClose) && check.unadjustedClose > 0 && Number.isFinite(check.adjustedClose) && check.adjustedClose > 0
    && Math.abs(check.adjustedClose - revision.revisedClose) < .000001 && Math.abs(check.unadjustedClose - check.adjustedClose) < .000001;
}
export type GradeHistory = { version?: 2; stock: GradeBar[]; benchmark: GradeBar[]; gap?: { after: string; reason: string };
  excluded?: { stock: string[]; benchmark: string[]; reason: string };
  optionPriceRevision?: OptionPriceRevision; optionPriceRevisionHistory?: OptionPriceRevision[] };
/** Retained evidence belongs to the decision, independently of the short scanner cache. */
export function retainGradeHistory(idea: Idea, stock: Bar[], benchmark: Bar[], scope?: "archive"): GradeHistory {
  const dir = join(config().dataDir, "grades", scope ?? "");
  if (!cachedDataOnly()) mkdirSync(dir, { recursive: true });
  const file = join(dir, `${encodeURIComponent(idea.id)}.json`);
  const old: GradeHistory = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { stock: [], benchmark: [] };
  // Older retained bars cannot distinguish observed fields from the reader's synthetic values.
  // Preserve their closes, but require fresh source bars to restore trustworthy OHLC/volume.
  if (old.version !== 2) {
    const closes = (rows: Bar[]) => rows.map(({ date, close, complete }) => ({ date, close, ...(complete === false ? { complete: false } : {}) }));
    old.stock = closes(old.stock);
    old.benchmark = closes(old.benchmark);
  }
  const from = [idea.createdAt.slice(0, 10), idea.entryDate ?? idea.createdAt.slice(0, 10)].sort()[0]!;
  const merge = (saved: Bar[], fresh: Bar[]) => {
    // Keep one preceding close too: it proves where the available observation window starts.
    const predecessor = fresh.filter((b) => b.date < from).at(-1)?.date ?? from;
    return [...new Map([...saved, ...fresh.filter((b) => b.date >= predecessor)].map((b) => [b.date, b])).values()]
      .sort((a, b) => a.date.localeCompare(b.date));
  };
  const stockRejected = new Set(barHistoryStatus(idea.symbol).incompleteDates);
  const benchmarkRejected = new Set(barHistoryStatus(config().benchmark).incompleteDates);
  const markPartial = (rejected: Set<string>, rows: Bar[]) => rows.map(b => rejected.has(b.date) ? { ...b, complete: false } : b);
  // Source rejection also invalidates retained copies. Keep those rows on disk as evidence.
  const mergedStock = markPartial(stockRejected, merge(old.stock, stock));
  const mergedBenchmark = markPartial(benchmarkRejected, merge(old.benchmark, benchmark));
  const currentStock = mergedStock.filter(b => b.complete !== false);
  const canSettle = idea.expiry && currentStock.at(-1) && currentStock.at(-1)!.date >= idea.expiry;
  const settlement = canSettle ? currentStock.findLast(b => b.date <= idea.expiry!) : undefined;
  // Match grade's preceding-close candidate; grade still decides whether its calendar
  // permits that fallback. A weekend/holiday must not leave the actual payoff unguarded.
  const settlementDate = settlement?.date ?? idea.expiry;
  const currentRevisionPrice = (revision: OptionPriceRevision) => currentStock.find(b => b.date === revision.date);
  const verificationPrice = (revision: OptionPriceRevision) => canSettle ? settlement : currentRevisionPrice(revision);
  const previousPrices = new Map(old.stock.map(b => [b.date, b]));
  const revised = (b: Bar) => b.date >= from && b.complete !== false && previousPrices.has(b.date)
    && previousPrices.get(b.date)!.complete !== false && previousPrices.get(b.date)!.close !== b.close;
  const changedRows = stock.filter(revised);
  const changed = stock.find(b => b.date === settlementDate && revised(b)) ?? changedRows[0];
  // A split changes the historical unit scale coherently, not just one provider's closing
  // observation. Include the retained predecessor when checking the overlap. Never scale legs.
  const overlap = stock.filter(b => b.complete !== false && previousPrices.get(b.date)?.complete !== false && previousPrices.has(b.date));
  const scale = changed ? changed.close / previousPrices.get(changed.date)!.close : 1;
  const coherent = overlap.length >= 2 && Math.abs(scale - 1) > .001 && overlap.every(b => {
    const previous = previousPrices.get(b.date)!;
    return (["close", "open", "high", "low"] as const).every(field => previous[field] === undefined || b[field] === undefined
      || Math.abs(b[field]! - previous[field]! * scale) <= .011);
  });
  const deferredSettlementRevision = canSettle ? old.optionPriceRevisionHistory?.findLast(r => r.deferred && r.date === settlement?.date) : undefined;
  const previousRevision = old.optionPriceRevision?.date === settlement?.date ? old.optionPriceRevision : deferredSettlementRevision ?? old.optionPriceRevision;
  // A resolved correction stays resolved while its own historical close is unchanged.
  // New expiry observations do not revise that evidence; actual price/unit changes still do.
  const previousConflict = previousRevision && !sameShareUnits(previousRevision, idea.symbol, currentRevisionPrice(previousRevision)) ? previousRevision : undefined;
  const conflictPrice = previousConflict && verificationPrice(previousConflict);
  // A check certifies one date and close, never a moving series. Advance an outstanding
  // conflict to the current settlement price; its old check survives only in the history.
  const revisedConflict = previousConflict && conflictPrice && (conflictPrice.date !== previousConflict.date || conflictPrice.close !== previousConflict.revisedClose) ? {
    date: conflictPrice.date, previousClose: conflictPrice.date === previousConflict.date ? previousConflict.revisedClose : previousPrices.get(conflictPrice.date)?.close ?? conflictPrice.close,
    revisedClose: conflictPrice.close, detectedAt: new Date().toISOString(), reason: previousConflict.reason,
  } : undefined;
  // A failed coherence test cannot establish native settlement units: independently repaired
  // fields or unchanged post-split rows may coexist with a rebased expiry close. Require
  // native-price verification for every revised settlement, retaining the conflict across restarts.
  const revision = (b: Bar): OptionPriceRevision => ({
    date: b.date, previousClose: previousPrices.get(b.date)!.close, revisedClose: b.close, detectedAt: new Date().toISOString(),
    reason: "Retained underlying closes were revised; unchanged option strikes may use different share units. Expiry settlement is unavailable until the expiry-date units are verified.",
  });
  const optionPriceRevision: OptionPriceRevision | undefined = revisedConflict ?? previousConflict ?? (idea.legs?.length && idea.expiry && changed && (coherent || changed.date === settlementDate) ? revision(changed) : previousRevision);
  const revisionHistory = old.optionPriceRevision && optionPriceRevision !== old.optionPriceRevision
    ? [...(old.optionPriceRevisionHistory ?? []), old.optionPriceRevision] : old.optionPriceRevisionHistory;
  const activeRevision = optionPriceRevision && !sameShareUnits(optionPriceRevision, idea.symbol, currentRevisionPrice(optionPriceRevision)) ? optionPriceRevision : undefined;
  const stockDates = new Set(mergedStock.filter(b => b.complete !== false).map((b) => b.date));
  const previousEnd = old.benchmark.at(-1)?.date;
  // A newer overlapping tail cannot repair an older hole. Fresh benchmark evidence must span
  // the marked gap through the retained end, with a stock close for every intervening session.
  const repaired = old.gap && previousEnd && benchmark.some((b) => b.date === old.gap!.after)
    && benchmark.some((b) => b.date === previousEnd)
    && benchmark.filter((b) => b.date > old.gap!.after && b.date <= previousEnd).every((b) => stockDates.has(b.date));
  const gap = (repaired ? undefined : old.gap) ?? (previousEnd && benchmark.length && previousEnd < benchmark[0]!.date
    ? { after: previousEnd, reason: "grading observations do not overlap; intervening sessions unavailable" } : undefined);
  // A partial source date may never have had a retained price. Preserve that session too,
  // and retain older calendar-only rejections until a complete observation repairs them.
  const rejectedDates = (rows: Bar[], current: Set<string>, previous: string[] = []) => [...new Set([
    ...rows.filter(b => b.complete === false).map(b => b.date), ...[...current].filter(d => d >= from),
    ...previous.filter(d => !rows.some(b => b.date === d && b.complete !== false)),
  ])].sort();
  const excluded = { stock: rejectedDates(mergedStock, stockRejected, old.excluded?.stock), benchmark: rejectedDates(mergedBenchmark, benchmarkRejected, old.excluded?.benchmark),
    reason: "Partial daily observations are retained as evidence but excluded from grading and entry/exit signals." };
  // Before settlement is eligible, any revised close could later be its fallback price.
  // Keep that evidence without changing an open option's grade or assuming a calendar.
  // An actual settlement candidate above reactivates its latest unresolved revision.
  const deferredRevisions = !canSettle && idea.legs?.length && idea.expiry ? changedRows
    .filter(b => b.date !== optionPriceRevision?.date || b.close !== optionPriceRevision.revisedClose).map(b => ({ ...revision(b), deferred: true as const })) : [];
  const allRevisions = [...(revisionHistory ?? []), ...deferredRevisions];
  const history: GradeHistory = { version: 2, stock: mergedStock, benchmark: mergedBenchmark, ...(gap ? { gap } : {}),
    ...(optionPriceRevision ? { optionPriceRevision } : {}), ...(allRevisions.length ? { optionPriceRevisionHistory: allRevisions } : {}),
    ...(excluded.stock.length || excluded.benchmark.length ? { excluded } : {}) };
  if (!cachedDataOnly()) {
    const pending = `${file}.${crypto.randomUUID()}.tmp`;
    writeFileSync(pending, JSON.stringify(history));
    renameSync(pending, file);
  }
  const prices = (rows: GradeBar[], rejected: string[]) => rows.filter(b => b.complete !== false)
    .map(b => rejected.length ? { ...b, rejectedCloseDates: rejected } : b);
  return { ...history, stock: prices(history.stock, excluded.stock).map(b => activeRevision ? { ...b, optionSettlementUnavailable: activeRevision.reason } : b),
    benchmark: prices(history.benchmark, excluded.benchmark) };
}

export const originOf = (i: Pick<Idea, "origin">) => (i.origin ?? "desk").trim().toLowerCase() || "desk";
export const ownerPostDay = (at: string | number) => new Intl.DateTimeFormat("sv-SE", { timeZone: deskTimeZone() }).format(new Date(at));
export function matchingPosterIdea(ideas: Idea[], origin: string, symbol: string, post: NonNullable<Idea["ownerPostSource"]>) {
  return ideas.find(idea => !idea.amends && originOf(idea) === origin && idea.symbol.toUpperCase() === symbol && (
    idea.ownerPostSource ? idea.ownerPostSource.day === post.day
      : Number.isFinite(Date.parse(idea.createdAt)) && [post.day, post.pastedDay].includes(ownerPostDay(idea.createdAt))));
}

/**
 * The side a share call bets on. Selling, trimming, shorting or not buying is a call that
 * the shares fall or lag, whatever `direction` says: loggers often pass "long" for the
 * position they are leaving, which graded a correct sale as a loss. Option actions keep
 * their own direction (a sold put is long).
 */
export const EXIT_OR_AVOID = /^(sell|trim|exit|reduce|cut|short|avoid|(do\s*n[o']?t|dont)[\s_-]*buy)/i;
export const isOptionAction = (i: Pick<Idea, "action" | "legs">) =>
  !!i.legs?.length || /(^|[\s_-])(calls?|puts?)($|[\s_-])/i.test(i.action) || /^sell[\s_-]+to[\s_-]+open(?:$|[\s_-])/i.test(i.action.trim());
export const callDirection = (i: Pick<Idea, "action" | "direction" | "legs">): Idea["direction"] =>
  !isOptionAction(i) && EXIT_OR_AVOID.test(i.action.trim()) ? "short" : i.direction;

/** An owner's "hold" entry records why and for how long they hold something; it is not a new call. */
export const isIntent = (i: Pick<Idea, "origin" | "action">) => originOf(i) === "owner" && /^(hold|keep)\b/i.test(i.action.trim());

export function ideaNeedsCheck(i: Pick<Idea, "origin" | "action" | "deskView" | "bucket">): boolean {
  // Direction helpers describe bullish/bearish exposure, including options; they
  // cannot distinguish a trade from a hold or a rejected buy.
  // Wild tickets share their weekly list's check and review.
  return i.bucket !== "wild" && !isIntent(i) && (i.deskView === "act" || i.deskView === undefined && originOf(i) === "desk")
    && !/^(?:(?:hold|watch|wait|skip|avoid)(?:$|[\s_-])|(?:do\s*n[o'’]?t|dont)[\s_-]*buy(?:$|[\s_-]))/i.test(i.action.trim());
}

/** A desk buy or add that log_idea refuses without its check pair. The mistake
 * exam's replay uses the same predicate and wording, so a replayed answer meets
 * the refusal a live session would. */
export function deskBuyNeedsCheckPair(i: Pick<Idea, "origin" | "action" | "deskView" | "bucket">): boolean {
  const action = i.action.trim();
  return ideaNeedsCheck(i) && originOf(i) !== "owner" && /^(buy|add)(?=$|[^a-z0-9])/i.test(action)
    && !/^buy[^a-z0-9]+to[^a-z0-9]+(?:close|cover)(?=$|[^a-z0-9])/i.test(action);
}
export const checkPairRefusal = (missing: string) => `Refused: a desk buy or add needs its check pair before it reaches the owner (missing: ${missing}). Start a check writer and a separate reviewer, log this call with their notes as check and review and the reviewer's verdict, and tell the owner when they will hear. The owner's own picks (origin owner, including play-pot picks), holds and wild-bet tickets are logged without one.`;

/** The latest family entry carrying review fields replaces the earlier review as
 * a unit. A later amendment without them keeps the existing evidence available. */
export function ideaCheckEvidence(idea: Idea, family: Idea[]) {
  const root = idea.rootId ?? idea.id;
  return family.findLast(i => (i.rootId ?? i.id) === root && (i.check !== undefined || i.review !== undefined || i.verdict !== undefined));
}
export function ideaCallCheck(idea: Idea, family: Idea[], findNote: FindCheckNote) {
  return callCheck({ ...ideaCheckEvidence(idea, family), symbol: idea.symbol }, findNote, ideaNeedsCheck(idea));
}

/** Optional opposition is separate from callCheck: absence changes no state or warning. */
export function validateContrarian(idea: Pick<Idea, "symbol" | "check" | "review" | "contrarian">, findNote: FindCheckNote) {
  const c = idea.contrarian;
  if (c === undefined) return;
  if (!c || typeof c !== "object" || !validCheckNoteFile(c.note)) throw new Error("contrarian.note must be a note filename ending in .md, at most 200 characters, without slashes.");
  if (c.stance !== "flip" && c.stance !== "keep") throw new Error("contrarian.stance must be flip or keep.");
  if (c.sizePct !== undefined && (!Number.isFinite(c.sizePct) || c.sizePct < 0 || c.sizePct > 100)) throw new Error("contrarian.sizePct must be a portfolio percentage from 0 to 100.");
  if (c.note === idea.check || c.note === idea.review) throw new Error("The contrarian note must differ from the check and review notes.");
  const note = findNote(c.note);
  if (!note) throw new Error("The contrarian note does not exist.");
  if (!note.symbols.includes(idea.symbol.toUpperCase())) throw new Error(`The contrarian note does not include ${idea.symbol.toUpperCase()}.`);
}

export function checkNoteLookup(dataDir = config().dataDir): FindCheckNote {
  let notes: Map<string, Note> | undefined;
  return file => {
    notes ??= new Map(readNotes(dataDir).map(note => [note.file, note]));
    return notes.get(file);
  };
}

/** The owner's latest stated holding intent per symbol (their newest "hold" entry). */
export function ownerIntents(): Map<string, Idea> {
  const out = new Map<string, Idea>();
  for (const { head, cancelled } of resolveIdeaFamilies(readIdeas()).values()) {
    if (!cancelled && isIntent(head) && (!out.has(head.symbol) || out.get(head.symbol)!.createdAt <= head.createdAt)) out.set(head.symbol, head);
  }
  return out;
}

export function readIdeas(): Idea[] {
  return readJournal(config().dataDir).ideas;
}

export type Note = import("./note-fields").NoteSiteFields & {
  file: string; title: string; createdAt: string; source: string; symbols: string[]; sources: string[]; body: string;
  model?: string;
  job?: string;
  persona?: string;
  ideaIds?: string[];
  metadataUpdatedAt?: string;
  /** Derived from explicit ladder fields in the immutable note and metadata history. */
  ladderUpdatedAt?: Record<string, string>;
  /** Runner-owned identity, retained across MCP restarts and successful publication. */
  runId?: string;
  revision?: number;
  /** Earlier immutable filenames resolve to this latest revision in live readers. */
  previousFiles?: string[];
};

const notesDir = () => join(config().dataDir, "notes");
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "note";
// Owner choices stay in independent interactive notes, never mutable metadata updates.
type NoteMetadata = Pick<Note, "symbols" | "sources" | "model" | "persona" | "ideaIds" | "bookImpact" | "headline" | "xItems" | "ladderView">;
type NoteMetadataUpdate = { version: 1; key: string; noteFile: string; updatedAt: string; metadata: NoteMetadata };
export const NOTE_METADATA_SUFFIX = ".note-meta.json";
/** Metadata is append-only too: job drafts can publish updates without rewriting the research. */
export function parseNoteMetadataUpdate(raw: string): NoteMetadataUpdate | undefined {
  try {
    const update = JSON.parse(raw), meta = update?.metadata;
    const strings = (value: unknown) => Array.isArray(value) && value.every(v => typeof v === "string");
    if (update?.version !== 1 || typeof update.key !== "string" || !/^[a-f0-9]{64}$/.test(update.key)
      || typeof update.noteFile !== "string" || !/^[^/\\]+\.md$/.test(update.noteFile)
      || typeof update.updatedAt !== "string" || !Number.isFinite(Date.parse(update.updatedAt))
      || !meta || !strings(meta.symbols) || !strings(meta.sources)
      || (meta.ideaIds !== undefined && !strings(meta.ideaIds))
      || ["model", "persona"].some(key => meta[key] !== undefined && typeof meta[key] !== "string")
      || !noteSiteFieldsReadSchema.safeParse(meta).success
      || Object.keys(meta).some(key => !["symbols", "sources", "ideaIds", "model", "persona", "bookImpact", "headline", "xItems", "ladderView"].includes(key))) return undefined;
    return update as NoteMetadataUpdate;
  } catch { return undefined; }
}
function noteKey(n: Pick<Note, "title" | "createdAt" | "job" | "source" | "body">): string | undefined {
  // Only an attributed background job may reuse research. Interactive instructions and
  // unattributed legacy notes are independent decisions, even when their words repeat.
  if (n.source !== "background" || !n.job?.trim() || n.job.trim() === "interactive" || !Number.isFinite(Date.parse(n.createdAt))) return undefined;
  // The desk uses its configured local day, even when a run crosses midnight UTC. Source layers
  // remain separate; a missing legacy date cannot establish a duplicate's day.
  const day = deskDayFormat().format(new Date(n.createdAt));
  return createHash("sha256").update(JSON.stringify([n.title, n.job ?? null, day, n.source, n.body.trim()])).digest("hex");
}
// Building a time-zone formatter is slow, and note reads key every note twice; keep one per zone.
// The zone is read each time, because tests and the CLI can change the configured zone in-process.
const deskDayFormats = new Map<string, Intl.DateTimeFormat>();
function deskDayFormat() {
  const timeZone = deskTimeZone();
  let format = deskDayFormats.get(timeZone);
  if (!format) deskDayFormats.set(timeZone, format = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }));
  return format;
}
export function noteMetadataMatches(note: Note, update: NonNullable<ReturnType<typeof parseNoteMetadataUpdate>>) {
  return note.file === update.noteFile && noteKey(note) === update.key;
}
function noteRunKey(n: Note | (Omit<Note, "file">)): string | undefined {
  if (!n.runId || !noteKey(n)) return undefined;
  const day = deskDayFormat().format(new Date(n.createdAt));
  return createHash("sha256").update(JSON.stringify([n.title, n.job, day, n.source, n.runId])).digest("hex");
}
const validNoteRun = (id: unknown): id is string => typeof id === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id);
function currentNoteRun(): string | undefined {
  try {
    const id = JSON.parse(readFileSync(join(config().dataDir, "baseline.json"), "utf8")).runId;
    return validNoteRun(id) ? id : undefined;
  } catch { return undefined; }
}
/** Existing run records can establish an old note's run; day/job alone cannot. */
function recordedNoteRuns(dataDir: string, notes: Note[]): Map<string, string> {
  const runs = new Map<string, string>(), ambiguous = new Set<string>(), byFile = new Map(notes.map(n => [n.file, n]));
  try {
    for (const line of readFileSync(join(dataDir, "logs/runs.jsonl"), "utf8").split("\n").filter(Boolean)) {
      try {
        const run = JSON.parse(line);
        if (typeof run.job !== "string" || typeof run.logFile !== "string" || !run.logFile.trim() || !Number.isFinite(Date.parse(run.startedAt)) || !Number.isFinite(Date.parse(run.endedAt)) || !Array.isArray(run.notePaths)) continue;
        const id = "legacy:" + createHash("sha256").update(JSON.stringify([run.job, run.startedAt, run.logFile ?? null])).digest("hex");
        for (const path of run.notePaths) {
          if (typeof path !== "string" || !/^notes\/[^/\\]+\.md$/.test(path)) continue;
          const file = path.slice(6), note = byFile.get(file);
          if (!note || note.source !== "background" || note.job !== run.job || !noteKey(note) || Date.parse(note.createdAt) < Date.parse(run.startedAt) || Date.parse(note.createdAt) > Date.parse(run.endedAt)) continue;
          if (runs.has(file) && runs.get(file) !== id) ambiguous.add(file);
          runs.set(file, id);
        }
      } catch { /* An unreadable run cannot establish revision identity. */ }
    }
  } catch { /* Legacy/unattributed notes stay independent. */ }
  for (const file of ambiguous) runs.delete(file);
  return runs;
}
function mergeNoteMetadata(note: Note, meta: NoteMetadata & Pick<Note, "ladderUpdatedAt">, updatedAt: string): Note {
  const union = (a: string[], b: string[]) => [...new Set([...a, ...b])];
  const latest = Date.parse(updatedAt) >= Date.parse(note.metadataUpdatedAt ?? note.createdAt);
  const ladderUpdatedAt = { ...note.ladderUpdatedAt };
  const prior = note.ladderView === undefined ? [] : Array.isArray(note.ladderView) ? note.ladderView : [note.ladderView];
  const ladderViews = new Map(prior.map(view => [ladderViewKey(view), view]));
  for (const view of prior) ladderUpdatedAt[ladderViewKey(view)] ??= note.createdAt;
  if (meta.ladderView !== undefined) {
    const views = Array.isArray(meta.ladderView) ? meta.ladderView : [meta.ladderView];
    for (const view of views) {
      const key = ladderViewKey(view), at = meta.ladderUpdatedAt?.[key] ?? updatedAt;
      if (!ladderUpdatedAt[key] || Date.parse(at) >= Date.parse(ladderUpdatedAt[key])) {
        ladderViews.set(key, view);
        ladderUpdatedAt[key] = at;
      }
    }
  }
  const mergedViews = [...ladderViews.values()];
  return { ...note, symbols: union(note.symbols, meta.symbols), sources: union(note.sources, meta.sources),
    ...(latest ? readNoteSiteFields(meta) : {}),
    ...(mergedViews.length ? { ladderView: mergedViews.length === 1 && !Array.isArray(note.ladderView) && !Array.isArray(meta.ladderView) ? mergedViews[0]! : mergedViews } : {}),
    ...(Object.keys(ladderUpdatedAt).length ? { ladderUpdatedAt } : {}),
    ...(latest && meta.model !== undefined ? { model: meta.model } : {}), ...(latest && meta.persona !== undefined ? { persona: meta.persona } : {}),
    ...(note.ideaIds !== undefined || meta.ideaIds !== undefined ? { ideaIds: union(note.ideaIds ?? [], meta.ideaIds ?? []) } : {}),
    metadataUpdatedAt: latest ? updatedAt : note.metadataUpdatedAt };
}

export function writeNote(n: Omit<Note, "file" | "createdAt">): Note {
  noteSiteFieldsSchema.parse(n);
  if (n.betCardChoice !== undefined) {
    if (n.source !== "interactive") throw new Error("Bet card choice: only interactive notes may record the owner's words.");
    if (!n.body.trim()) throw new Error("Bet card choice: note body must carry the owner's words.");
    requireChoiceCard(n.betCardChoice, readBetCardArchive(config().dataDir));
  }
  const createdAt = new Date().toISOString();
  n = { ...n, runId: n.source === "background" && n.job?.trim() && n.job !== "interactive" ? currentNoteRun() : undefined };
  const key = noteKey({ ...n, createdAt });
  const runKey = noteRunKey({ ...n, createdAt });
  const existing = runKey ? readNotes().find(note => noteRunKey(note) === runKey) : undefined;
  if (existing && key && existing.body.trim() === n.body.trim()) {
    const metadata: NoteMetadata = { symbols: n.symbols, sources: n.sources, model: n.model, persona: n.persona, ideaIds: n.ideaIds,
      ...readNoteSiteFields(n) };
    const update: NoteMetadataUpdate = { version: 1, key, noteFile: existing.file, updatedAt: createdAt, metadata };
    writeFileSync(join(notesDir(), `${createdAt.replace(/[:.]/g, "-")}--${crypto.randomUUID()}${NOTE_METADATA_SUFFIX}`), JSON.stringify(update) + "\n", { flag: "wx", mode: 0o600 });
    return mergeNoteMetadata(existing, metadata, createdAt);
  }
  // A revision sequence establishes save order even when the clock has millisecond ties.
  n = { ...n, revision: runKey ? (existing?.revision ?? 0) + 1 : undefined };
  const stem = `${createdAt.slice(0, 16).replace(/[:T]/g, "-")}--${slug(n.title)}`;
  const file = existsSync(join(notesDir(), `${stem}.md`)) ? `${stem}--${crypto.randomUUID()}.md` : `${stem}.md`;
  const front = ["---", `title: ${JSON.stringify(n.title)}`, `createdAt: ${createdAt}`, `source: ${n.source}`, `symbols: ${JSON.stringify(n.symbols)}`, `sources: ${JSON.stringify(n.sources)}`,
    ...(["model", "job", "persona", "ideaIds", "runId", "revision", "bookImpact", "headline", "xItems", "betCardChoice", "ladderView"] as const).flatMap((key) => n[key] === undefined ? [] : [`${key}: ${JSON.stringify(n[key])}`]),
    "---", ""].join("\n");
  writeFileSync(join(notesDir(), file), front + n.body.trim() + "\n", { flag: "wx", mode: 0o600 });
  return { ...n, file, createdAt };
}

export function readNotes(dataDir = config().dataDir): Note[] {
  const directory = join(dataDir, "notes"), files = readdirSync(directory);
  const notes = files
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((file) => {
      const text = readFileSync(join(directory, file), "utf8");
      const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
      const meta: Record<string, string> = {};
      for (const line of (m?.[1] ?? "").split("\n")) {
        const i = line.indexOf(":");
        if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
      }
      const arr = (s: string | undefined) => {
        try {
          return JSON.parse(s ?? "[]") as string[];
        } catch {
          return [];
        }
      };
      let title = meta.title ?? file;
      try {
        title = JSON.parse(title) as string;
      } catch {
        // plain title
      }
      const stringMeta = (key: string): string => {
        try { return JSON.parse(meta[key]!) as string; } catch { return meta[key]!; }
      };
      return {
        ...readNoteSiteFields(Object.fromEntries(["bookImpact", "headline", "xItems", "ladderView", ...(meta.source === "interactive" ? ["betCardChoice"] : [])].flatMap(key => {
          if (meta[key] === undefined) return [];
          try { return [[key, JSON.parse(meta[key]!)]]; } catch { return [[key, meta[key]]]; }
        }))),
        ...(meta.model !== undefined ? { model: stringMeta("model") } : {}),
        ...(meta.job !== undefined ? { job: stringMeta("job") as Note["job"] } : {}),
        ...(meta.persona !== undefined ? { persona: stringMeta("persona") } : {}),
        ...(meta.runId !== undefined && validNoteRun(stringMeta("runId")) ? { runId: stringMeta("runId") } : {}),
        ...(meta.revision !== undefined && /^\d+$/.test(meta.revision) && Number.isSafeInteger(Number(meta.revision)) && Number(meta.revision) > 0 ? { revision: Number(meta.revision) } : {}),
        ...(meta.ideaIds !== undefined ? { ideaIds: arr(meta.ideaIds) } : {}),
        file, title, createdAt: meta.createdAt ?? "", source: meta.source ?? "", symbols: arr(meta.symbols), sources: arr(meta.sources), body: (m?.[2] ?? text).trim() };
    });
  const byFile = new Map<string, Note>(notes.map(note => [note.file, note]));
  const updates = files.filter(file => file.endsWith(NOTE_METADATA_SUFFIX)).flatMap(file => {
    const update = parseNoteMetadataUpdate(readFileSync(join(directory, file), "utf8"));
    return update ? [{ ...update, file }] : [];
  }).sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.file.localeCompare(b.file));
  for (const update of updates) {
    const note = byFile.get(update.noteFile);
    if (note && noteKey(note) === update.key) byFile.set(note.file, mergeNoteMetadata(note, update.metadata, update.updatedAt));
  }
  const recorded = recordedNoteRuns(dataDir, notes), merged = new Map<string, Note>();
  for (const raw of [...byFile.values()].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.file.localeCompare(b.file))) {
    const note = { ...raw, ...(raw.runId ? {} : recorded.has(raw.file) ? { runId: recorded.get(raw.file)! } : {}) };
    const key = noteRunKey(note) ?? note.file, previous = merged.get(key);
    if (!previous) { merged.set(key, note); continue; }
    const newer = (note.revision ?? 0) >= (previous.revision ?? 0) ? note : previous, older = newer === note ? previous : note;
    const sameVersion = (older.revision ?? 0) === (newer.revision ?? 0);
    const latest = sameVersion && older.body.trim() === newer.body.trim() ? mergeNoteMetadata(newer, older, older.metadataUpdatedAt ?? older.createdAt) : newer;
    merged.set(key, { ...latest, previousFiles: [...new Set([...(older.previousFiles ?? []), older.file, ...(newer.previousFiles ?? [])])].filter(file => file !== latest.file) });
  }
  return [...merged.values()].sort((a, b) => a.file.localeCompare(b.file));
}

type State = { lastSessionAt?: string };
const stateFile = () => join(config().dataDir, "state.json");

export function readState(): State {
  return existsSync(stateFile()) ? (JSON.parse(readFileSync(stateFile(), "utf8")) as State) : {};
}

export function writeState(s: State): void {
  writeFileSync(stateFile(), JSON.stringify(s, null, 2));
}

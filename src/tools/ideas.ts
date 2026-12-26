import { assertJobIdeaAuthority, jobBaseline, ownerReplyAuthorized } from "../job-publication";
import { MAX_OPEN_WAITS, openWaits } from "../open-ideas";
import { readLadder, ideaLadderComparison } from "../ladder";
import { config, deskTimeZone, deskZoneName } from "../config";
import { bars, type Bar } from "../data/bars";
import { savedAccountBook } from "../data/account-book";
import { sessionClock, usRegularCloseMinute } from "../data/volume";
import { earnings, type EarningsRow } from "../data/marketdata";
import { earningsCoverage, earningsView } from "../data/earnings";
import { STRATEGIES } from "../calc/options";
import { isOptionIdea, nyDate } from "../grade";
import { addDays } from "../mirror";
import { appendIdea, callDirection, checkNoteLookup, checkPairRefusal, deskBuyNeedsCheckPair, ideaCallCheck, ideaNeedsCheck, isOptionAction, validateContrarian, isIntent, linkIdeas, retainGradeHistory, originOf, readIdeas, readNotes, validCheckNoteFile, type Idea } from "../store";
import { signsCovering } from "../signs";
import { validateWildConfig, wildBudget, wildPremium } from "../wild";
import { dailyHistory, DIRECTION } from "./shared";
import { ownerTrade, reconcileOwnerFill, savedTradeEvidence } from "../fill-evidence";


// ---------- ideas / scoreboard ----------

/**
 * Direction from the action when the caller didn't pass one. Option wording is checked first:
 * "sell a cash-secured put" is bullish even though it starts with "sell".
 */
export function inferDirection(action: string): Idea["direction"] {
  const a = action.toLowerCase().replace(/[\s-]+/g, "_");
  const known = STRATEGIES.find((s) => a.includes(s));
  if (known) return DIRECTION[known];
  if (/bear|protective_put/.test(a)) return "short";
  if (/bull/.test(a)) return "long";
  if (/(sell|short|write)\w*put|cash_secured/.test(a)) return "long";
  if (/(buy|long)\w*put/.test(a)) return "short";
  if (/(sell|short|write)\w*call/.test(a)) return /covered/.test(a) ? "long" : "short";
  return /^(sell|trim|short|exit|reduce|cut)/.test(a) ? "short" : "long";
}

const CONDITIONAL = /\b(below|under|above|limit|if|when|once|breaks?|breakout)\b|\bat\s*\$?\d/i;

type NewIdea = Omit<Idea, "id" | "createdAt" | "entryDate" | "entryPrice" | "benchEntry" | "observationBasis" | "rootId" | "pendingEntry" | "entryConditionConfirmedAt" | "direction" | "horizonDays" | "watchIdentity" | "publicationId" | "ownerFill"> & {
  direction?: Idea["direction"];
  horizonDays?: number;
  /** Current price when the model fetched a quote (a post read mid-session); default = latest close. */
  price?: number;
  /** Explicit share-plan amendment: replace inherited price bounds with an event-only gate. */
  clearEntryBounds?: true;
};

function ideaFamily(args: NewIdea) {
  const ideas = linkIdeas(readIdeas());
  const previous = args.amends ? ideas.find(i => i.id === args.amends) : undefined;
  const root = previous?.rootId ?? previous?.id;
  return { previous, family: root ? ideas.filter(i => (i.rootId ?? i.id) === root) : [] };
}

/** Read the journal's computed consent state, never an old raw ownerAgreement. */
const ideaAgreed = (args: NewIdea, previous: Idea | undefined) => !!args.ownerAgreement || !args.revokeAgreement && !!previous?.watchIdentity?.agreement;

function ideaRefusalApplies(args: NewIdea, previous: Idea | undefined) {
  const fields = ["action", "deskView", "sizePctNav", "entryMin", "entryMax", "exitPrice", "exitBasis", "exitUntil"] as const;
  const changed = !!args.clearEntryBounds || !args.amends || fields.some(key => args[key] !== undefined && args[key] !== previous?.[key]);
  return changed && !ideaAgreed(args, previous);
}

/** Says so when this call would add a "buy only when" beyond the ceiling. A change to an open one,
 * or a newer one on the same company, leaves the number as it was and passes. */
function waitCeiling(idea: Idea, liveDataDir?: string) {
  const ideas = readIdeas(), today = nyDate(idea.createdAt), open = openWaits(ideas, today, liveDataDir);
  if (open.length < MAX_OPEN_WAITS || openWaits([...ideas, idea], today, liveDataDir).length <= open.length) return;
  return `${open.length} of the desk's own "buy only when" calls are already open and ${MAX_OPEN_WAITS} is the ceiling: ${open.map(w => `${w.idea.symbol} (${w.idea.id}, ${w.date})`).join(", ")}. `
    + `${idea.symbol} goes in only by replacing the weakest: log that one again with amends and action withdrawn, then log this call and name in its thesis which one it replaces and why.`;
}

function ideaBusinessCase(args: NewIdea, family: Idea[]) {
  return args.businessCase ?? family.findLast(i => i.businessCase !== undefined)?.businessCase;
}

function deskShareSale(args: NewIdea) {
  return ideaNeedsCheck(args) && originOf(args) !== "owner"
    && /^(sell|trim|exit|reduce|cut)(?=$|[^a-z0-9])/i.test(args.action.trim()) && !isOptionAction(args);
}

/** Only the asynchronous handler reads the provider; direct logIdea callers stay synchronous. */
export async function logIdeaTool(args: NewIdea) {
  const baseline = jobBaseline(config().dataDir);
  assertJobIdeaAuthority(args, baseline, baseline?.liveDataDir ?? config().dataDir);
  let rows: EarningsRow[] | undefined;
  if (deskShareSale(args)) {
    const { previous, family } = ideaFamily(args);
    if (ideaRefusalApplies(args, previous) && !ideaBusinessCase(args, family)) {
      try {
        const fetched = await earnings(args.symbol.toUpperCase());
        if (!earningsCoverage(fetched).providerUnavailable) rows = fetched;
      }
      catch { /* An unavailable calendar must not prevent recording a sale. */ }
    }
  }
  return logIdea(args, rows);
}

function validateBusinessCase(value: Idea["businessCase"]) {
  if (value === undefined) return;
  if (!value || typeof value !== "object" || !(["growth", "guidance", "resultsMustShow", "why"] as const).every(key => {
    const line = value[key];
    return typeof line === "string" && !!line.trim() && line.length <= 500 && !/[\r\n\u2028\u2029]/.test(line);
  }) || !["dodges-results", "judges-company"].includes(value.sale))
    throw new Error("businessCase needs growth, guidance, resultsMustShow and why as non-empty single lines of at most 500 characters, and sale as dodges-results or judges-company.");
}

/** When the entry fell back to a dated close for a held name, the saved account mark can be a
 * later, different price: a name that trades after the US close can sit several percent away
 * from that close by the time the account is read. Both are right at their own times, so the
 * reply names both, each rounded for reading; the close stays the entry. Option ideas get no
 * line, since their entry is the option's premium, not the stock's close. The
 * mark counts as later only after that date's US regular close, which follows US and European
 * closes alike. The broker is never asked here, and any failure to read the saved book, a
 * missing currency or a different currency simply leaves the line out. */
export function accountMarkLine(sym: string, close: Bar | undefined): string | undefined {
  try {
    if (!close || !(close.close > 0) || !close.provenance?.currency) return;
    const book = savedAccountBook();
    const held = book?.account.positions.find(p => p.symbol.toUpperCase() === sym && !p.option);
    if (!book || !held || held.currency !== close.provenance.currency || !Number.isFinite(held.marketPrice) || !(held.marketPrice > 0)) return;
    let later: boolean, at: string;
    if (book.kind === "statement") {
      // A statement is dated, not timed: its mark is that day's close.
      later = /^\d{4}-\d{2}-\d{2}$/.test(book.stamp) && book.stamp > close.date;
      at = monthDay(book.stamp);
    } else {
      const ms = Date.parse(book.stamp);
      if (!Number.isFinite(ms)) return;
      const clock = sessionClock(book.stamp), end = usRegularCloseMinute(close.date);
      later = clock.date > close.date || clock.date === close.date && end !== undefined && clock.minute >= end;
      const time = new Intl.DateTimeFormat("en-GB", { timeZone: deskTimeZone(), hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(ms);
      const day = new Intl.DateTimeFormat("en-US", { timeZone: deskTimeZone(), month: "short", day: "numeric" }).format(ms);
      at = `${day}, ${time} ${deskZoneName(ms)}`;
    }
    const change = (held.marketPrice / close.close - 1) * 100;
    if (!later || Math.abs(change) <= 1) return;
    return `Your account marks this at ${shown(held.marketPrice)} (${at}), ${Math.abs(change).toFixed(1)}% ${change < 0 ? "below" : "above"} the ${monthDay(close.date)} close of ${shown(close.close)} used as the entry.`;
  } catch { return; }
}
// Saved marks and closes can carry float noise (41.20330002): 2 decimals at 1 or above, 4 below.
const shown = (p: number) => Number(p.toFixed(p >= 1 ? 2 : 4));
const monthDay = (date: string) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" }).format(Date.parse(`${date}T12:00:00Z`));

/** log_idea accepts check/review note filenames and an agree/disagree verdict,
 * plus an optional shared contrarian note with a per-call flip/keep stance and size,
 * including on amendments. Desk buys and adds require their check pair; review is never
 * owner consent and never authorizes an order. */
export function logIdea(args: NewIdea, earningsRows?: EarningsRow[]) {
  const baseline = jobBaseline(config().dataDir);
  assertJobIdeaAuthority(args, baseline, baseline?.liveDataDir ?? config().dataDir);
  if (args.exitBasis !== undefined && !["touch", "close"].includes(args.exitBasis)) throw new Error("Invalid exit basis.");
  if (args.exitUntil && (!/^\d{4}-\d{2}-\d{2}$/.test(args.exitUntil) || !Number.isFinite(Date.parse(args.exitUntil)) || new Date(args.exitUntil).toISOString().slice(0, 10) !== args.exitUntil)) throw new Error("Invalid exit expiry.");
  validateBusinessCase(args.businessCase);
  if (args.tape !== undefined && (!args.tape || !["with", "against", "mixed"].includes(args.tape.flow)
    || typeof args.tape.story !== "string" || args.tape.story.length > 200)) throw new Error("tape needs flow with, against or mixed and story of at most 200 characters.");
  const { price, clearEntryBounds, ...provided } = args;
  for (const field of ["check", "review"] as const) if (provided[field] !== undefined && !validCheckNoteFile(provided[field])) throw new Error(`${field} must be a note filename ending in .md, at most 200 characters, without slashes.`);
  if (provided.verdict !== undefined && provided.verdict !== "agree" && provided.verdict !== "disagree") throw new Error("verdict must be agree or disagree.");
  const rest: typeof provided & { entryConditionConfirmedAt?: string } = { ...provided };
  const { previous, family: priorFamily } = ideaFamily(args);
  rest.tape ??= previous?.tape;
  if (rest.contrarian !== undefined || rest.check !== undefined || rest.review !== undefined) {
    const family = priorFamily;
    const evidence = family.filter(i => i.check !== undefined || i.review !== undefined || i.verdict !== undefined).at(-1);
    const ownEvidence = rest.check !== undefined || rest.review !== undefined || rest.verdict !== undefined;
    const contrarian = rest.contrarian ?? family.filter(i => i.contrarian !== undefined).at(-1)?.contrarian;
    validateContrarian({ ...(!ownEvidence ? evidence : {}), ...rest, contrarian }, checkNoteLookup());
  }
  if (previous?.bucket === "wild") {
    rest.bucket ??= previous.bucket;
    rest.origin ??= previous.origin;
    rest.legs ??= previous.legs; rest.expiry ??= previous.expiry; rest.contracts ??= previous.contracts;
    if (!provided.legs) {
      // A weekly evidence amendment is not a freshly priced option activation.
      rest.entryMin ??= previous.entryMin; rest.entryMax ??= previous.entryMax;
    }
  }
  if ((rest.ownerAgreement || rest.revokeAgreement || ["stageFraction", "orderIntent", "ownerResponse", "discussions"].some(k => Object.hasOwn(rest, k))) && previous) {
    for (const k of ["entryMin", "entryMax", "entryNotBefore", "entryCondition", "fillBy", "horizonDays", "structure", "sizePctNav", "bucket", "exitPrice", "exitBasis", "exitUntil", "invalidation", "legs", "expiry", "contracts", "direction", "marketWatch"] as const)
      if (rest[k] === undefined && previous[k] !== undefined) Object.assign(rest, { [k]: previous[k] });
  }
  const gating = rest.entryNotBefore || rest.entryCondition || rest.entryConditionConfirmed || previous?.entryNotBefore || previous?.entryCondition;
  if (gating && previous) {
    if (previous.symbol !== rest.symbol.toUpperCase()) throw new Error("Entry-gate amendments must keep the same symbol.");
    rest.entryNotBefore ??= previous.entryNotBefore;
    rest.entryCondition ??= previous.entryCondition;
    rest.entryMin ??= previous.entryMin; rest.entryMax ??= previous.entryMax;
    rest.fillBy ??= previous.fillBy ?? addDays(nyDate(previous.createdAt), 10);
    rest.horizonDays ??= previous.horizonDays;
    if (isOptionIdea(previous) && isOptionIdea(rest)) { rest.legs ??= previous.legs; rest.expiry ??= previous.expiry; }
    if (rest.entryCondition === previous.entryCondition && rest.entryNotBefore === previous.entryNotBefore) {
      rest.entryConditionConfirmedAt = previous.entryConditionConfirmedAt;
      rest.entryConditionConfirmed ??= previous.entryConditionConfirmed;
    }
  }
  if (clearEntryBounds) {
    if (!previous || isOptionIdea(rest) || provided.entryMin !== undefined || provided.entryMax !== undefined || !gating)
      throw new Error("clearEntryBounds requires a share amendment with a non-price gate and no supplied price bounds.");
    delete rest.entryMin; delete rest.entryMax;
  }
  if (gating) {
    if (rest.entryMax === undefined && rest.entryMin === undefined && isOptionIdea(rest)) throw new Error("An option entry gate requires entryMax or entryMin.");
    for (const [name, date] of [["entryNotBefore", rest.entryNotBefore], ["fillBy", rest.fillBy]] as const)
      if (date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0,10) !== date)) throw new Error(`${name} must be a valid YYYY-MM-DD date.`);
    const today = nyDate(new Date().toISOString()), by = rest.fillBy ?? addDays(today, 10);
    if (rest.entryNotBefore && rest.entryNotBefore > by) throw new Error("fillBy must be on or after entryNotBefore; pass a deadline that includes the results gate.");
    if (provided.entryConditionConfirmed) {
      if (!previous || !rest.entryCondition) throw new Error("entryConditionConfirmed requires an amendment of a conditional plan with entryCondition.");
      if (today < (rest.entryNotBefore ?? today) || today > by) throw new Error("The entry condition cannot be confirmed before entryNotBefore or after fillBy.");
      rest.entryConditionConfirmedAt = new Date().toISOString();
    }
    if (previous && isOptionIdea(rest) && provided.legs?.length && (!rest.entryCondition || rest.entryConditionConfirmedAt)) {
      if (price === undefined) throw new Error("A gated option activation requires an explicit current underlying price in price; a previous close cannot activate the plan. Keep the reference plan pending until a current quote is available.");
      const mark = price;
      if (today < (rest.entryNotBefore ?? today) || today > by || mark === undefined || (rest.entryMin !== undefined && mark < rest.entryMin) || (rest.entryMax !== undefined && mark > rest.entryMax))
        throw new Error("A priced option amendment needs an eligible current underlying price within the entry band before fillBy.");
      delete rest.entryMin; delete rest.entryMax;
    }
  }
  const sym = rest.symbol.toUpperCase();
  const b = bars(sym).at(-1);
  const bench = bars(config().benchmark).at(-1);
  if (rest.legs?.length && !rest.expiry) throw new Error("Option legs need their expiry (YYYY-MM-DD), as options_calc returns in forLogIdea.");
  const premiumUsd = rest.bucket === "wild" ? wildPremium(rest) : undefined;
  if (premiumUsd !== undefined) {
    validateWildConfig(config().wildBets);
    if (config().wildBets.monthlyUsd === 0) throw new Error("Wild bets are off: set wildBets.monthlyUsd in the private desk config before logging a wild ticket.");
  }
  if (rest.entryMax !== undefined && rest.entryMin !== undefined && rest.entryMin > rest.entryMax) throw new Error("entryMin must be at or below entryMax for an entry band.");
  // A condition written only into a share idea's action would be graded as bought at today's price.
  if (rest.entryMax === undefined && rest.entryMin === undefined && !isOptionIdea(rest) && !gating && CONDITIONAL.test(rest.action)) {
    throw new Error(`"${rest.action}" reads as a conditional entry. Log the plain action (buy, sell…) with entryMax (enter at or below) or entryMin (enter at or above) and fillBy, so it counts only once that price trades.`);
  }
  // Preserve a dated reference quote. Prospective stock grading does not use this as its basis.
  const stale = !!b && !!bench && b.date < bench.date;
  if (stale && price === undefined && !rest.marketWatch && !rest.ownerPostSource && !isIntent(rest)) throw new Error(`${sym}'s bars end ${b!.date}, before the last session (${bench!.date}), so its latest close predates this idea. Pass price: a quote from quotes(), or the account's mark if it's held.`);
  const reference = b && (!rest.ownerPostSource || !stale || price !== undefined);
  const idea: Idea = {
    ...rest,
    observationBasis: "next_common_close",
    ...(isOptionIdea(rest) && (rest.entryMin !== undefined || rest.entryMax !== undefined) ? { pendingEntry: true as const } : {}),
    symbol: sym,
    ...(rest.origin ? { origin: originOf(rest) } : {}),
    id: crypto.randomUUID().slice(0, 8),
    createdAt: new Date().toISOString(),
    direction: callDirection({ ...rest, direction: rest.direction ?? inferDirection(rest.action) }),
    horizonDays: rest.horizonDays ?? 30,
    ...(reference ? { entryDate: stale ? bench!.date : b.date, entryPrice: price ?? b.close } : {}),
    ...(bench ? { benchEntry: bench.close } : {}),
  };
  const warnings: string[] = [];
  if (premiumUsd !== undefined && premiumUsd > config().wildBets.maxTicketUsd) warnings.push("Wild ticket exceeds the configured per-ticket cap.");
  const refusalApplies = ideaRefusalApplies(args, previous);
  if (refusalApplies && deskBuyNeedsCheckPair(idea)) {
    const candidate = { ...idea, ...(previous ? { rootId: previous.rootId ?? previous.id } : {}) };
    const check = ideaCallCheck(candidate, [...priorFamily, candidate], checkNoteLookup());
    if (check.state === "not_checked") throw new Error(checkPairRefusal(check.problems.join("; ")));
  }
  if (refusalApplies && deskShareSale(idea) && !ideaBusinessCase(idea, priorFamily) && earningsRows !== undefined) {
    const today = nyDate(idea.createdAt), until = addDays(today, 14);
    const next = earningsView(sym, earningsRows).find(row => row.reportDate >= today && row.reportDate <= until);
    if (next) throw new Error(`Refused: ${sym} reports results on ${next.reportDate} (${next.dateSource === "issuer" ? "confirmed by the company" : "provider estimate"}), within 14 days. A desk sell or trim before results needs businessCase: growth, guidance (the trend), resultsMustShow, and sale ('dodges-results' or 'judges-company') with one line of why. The owner's own sells (origin owner) are logged as given.`);
  }
  // Asked on every change, bookkeeping too: a new date alone reopens a call that had closed.
  const overCeiling = ideaAgreed(args, previous) ? undefined : waitCeiling(idea, baseline?.liveDataDir);
  // Nobody waits on a background run, so it must choose; an answer to the owner is never blocked.
  if (overCeiling && (baseline ? !ownerReplyAuthorized(baseline, baseline.liveDataDir) : args.source === "background")) throw new Error(`Refused: ${overCeiling}`);
  if (overCeiling) warnings.push(overCeiling);
  const fills = ownerTrade(idea) || premiumUsd !== undefined ? savedTradeEvidence() : undefined;
  if (ownerTrade(idea)) idea.ownerFill = reconcileOwnerFill(idea, fills!);
  const linked = appendIdea(idea);
  // Returned only, never stored: the Book stays the one place a sign is turned on or off.
  const signs = signsCovering(sym);
  if (linked.id !== idea.id) return { logged: linked.id, duplicate: true as const, warningSigns: signs };
  const family = readIdeas();
  const wild = premiumUsd !== undefined ? wildBudget(family.map(i => i.bucket === "wild" ? { ...i, ownerFill: reconcileOwnerFill(i, fills!) } : i), config().wildBets, linked.createdAt) : undefined;
  if (wild) {
    const picker = originOf(linked) === "owner" ? wild.owner : wild.desk;
    if (picker.leftUsd < 0) warnings.push("Wild ticket exceeds this month's budget for this picker.");
  }
  const { state, problems } = ideaCallCheck(linked, family, checkNoteLookup());
  if (state === "not_checked") warnings.unshift("Unchecked call: it has no check note and reviewer verdict. Say so if you present it to the owner, or add them with an amendment.");
  let ladder: ReturnType<typeof ideaLadderComparison>, ladderUnavailable: string | undefined;
  try { ladder = ideaLadderComparison(linked, family, readNotes(), readLadder); }
  catch { ladderUnavailable = "Saved ladder evidence is unavailable; the idea was logged successfully."; }
  if (!linked.marketWatch) retainGradeHistory(linked, bars(sym), bars(config().benchmark));
  const unusableOptionPrice = [idea.priceQuality, ...(idea.legs?.map((l) => l.priceQuality) ?? [])].some((q) => q === "crossed" || q === "invalid" || q === "stale");
  const markLine = reference && price === undefined && !isOptionIdea(idea) ? accountMarkLine(sym, b) : undefined;
  return {
    logged: linked.id,
    ...(signs ? { warningSigns: signs } : {}),
    ...(linked.ownerFill ? { ownerFill: linked.ownerFill } : {}),
    ...(linked.tape ? { tape: linked.tape } : {}),
    ...(ladder ? { ladder } : {}), ...(ladderUnavailable ? { ladderUnavailable } : {}),
    check: { state, problems },
    ...(warnings.length ? { warning: warnings.join(" ") } : {}),
    ...(wild ? { wild: { ...wild, picker: originOf(linked) === "owner" ? "owner" : "desk", premiumUsd,
      maxLossUsd: premiumUsd } } : {}),
    ...(linked.watchIdentity ? { intent: { headId: linked.id, termsHash: linked.watchIdentity.termsHash, intentAt: linked.watchIdentity.anchorAt } } : {}),
    ...(linked.amends ? { amends: linked.amends, rootId: linked.rootId } : {}),
    grading: idea.pendingEntry ? "pending option entry; reference legs are not graded. After the underlying condition trades, log newly priced legs with amends and omit entryMin/entryMax. Gated activation requires an explicit current underlying price in price." : isOptionIdea(idea) ? unusableOptionPrice ? "ungraded option price basis; crossed, invalid or stale prices cannot earn a return. Refresh the prices and log an explicit amendment with amends." : "option payoff at expiry" : "Both shares and benchmark start at the first common close on a New York date after logging; the logged quote is reference only.",
    dailyHistory: dailyHistory(sym),
    entry: reference ? (price ? `current price ${price} (bars through ${b.date})` : `${b.date} close ${b.close}`) : "no usable local close: waiting for prospective grading observations",
    ...(markLine ? { accountMark: markLine } : {}),
  };
}

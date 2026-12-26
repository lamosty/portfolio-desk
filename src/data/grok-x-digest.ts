import type { SavedAccountBook } from "./account-book";
import {
  normalizeLeanKey, statusLink,
  type CompanyAccount, type FarsideRow, type GrokItem, type GrokLean, type GrokRunRecord,
} from "./grok-x";
import type { MacroEvent } from "./macro-events";

export const DIGEST_MAX_WORDS = 150;
export const DIGEST_TOP_HOLDINGS = 6;
const MIN_HOLDING_WEIGHT = 0.0005;
const IGNORED_TICKER_SUFFIX = /\.(?:RST|ESC)$/;
const VALID_TICKER = /^[A-Z][A-Z0-9.-]{0,14}$/;

export type InstrumentMeta = { name: string; kind: "company" | "fund" | "crypto" | "other"; currency: string; venue?: string };
export type DigestHolding = { symbol: string; weight: number; name?: string; aliases?: string[] };
export type CrowdLeanLabel = "bullish" | "bearish" | "mixed" | "neutral" | "quiet";
export type CrowdLeanEntry = {
  symbol: string;
  label: CrowdLeanLabel;
  bullish: number;
  bearish: number;
  neutral: number;
  previous?: { label: CrowdLeanLabel; bullish: number; bearish: number; neutral: number };
};
export type DigestPick = { item: GrokItem; tier: 1 | 2 | 3 | 4; reason: string; holding?: string; macroEvent?: string };
export type MacroFactMatch = { item: GrokItem; events: MacroEvent[] };
export type GrokXDigest = {
  headline: string;
  text: string;
  wordCount: number;
  hasLeans: boolean;
  crowd: CrowdLeanEntry[];
  picks: DigestPick[];
  holdingFacts: GrokItem[];
  macroMatches: MacroFactMatch[];
};

const STOPWORDS = new Set([
  "about", "after", "again", "against", "also", "amid", "among", "another", "around", "back", "because", "been",
  "before", "being", "between", "both", "breaking", "company", "could", "data", "day", "days", "decision", "does",
  "down", "during", "each", "even", "event", "events", "first", "from", "have", "here", "high", "higher", "into",
  "just", "last", "latest", "like", "lower", "make", "market", "markets", "meeting", "month", "months", "more",
  "most", "move", "moves", "much", "near", "news", "next", "only", "other", "over", "part", "past", "plan", "post",
  "price", "prices", "quarter", "readout", "release", "report", "reported", "reports", "said", "same", "says",
  "share", "shares", "should", "since", "some", "still", "stock", "stocks", "such", "than", "that", "their",
  "them", "then", "there", "these", "they", "this", "through", "time", "today", "tomorrow", "under", "update",
  "very", "week", "weeks", "were", "what", "when", "where", "which", "while", "will", "with", "would", "year",
  "years", "yesterday",
]);

const SHORT_MACRO_TERMS = new Set([
  "boj", "boe", "btc", "cpi", "doj", "ecb", "etf", "fcc", "fed", "ftc", "g20", "g7", "gas", "gdp", "imf", "ism",
  "nfp", "oil", "pce", "pmi", "ppi", "sec",
]);

const SPECIFIC_MACRO_TERMS = new Set([
  "boj", "boe", "cpi", "ecb", "fomc", "g20", "g7", "hormuz", "iran", "jackson", "nfp", "opec", "pboc", "pce",
  "ppi", "tariff", "tariffs",
]);

export function digestWordCount(text: string): number {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

/** True for ordinary saved X reads (skips failed, skipped, noSave, discover and opposing records). */
export function isSavedRead(r: Pick<GrokRunRecord, "exit" | "error" | "skipped" | "noSave" | "type">): boolean {
  return r.exit === 0 && !r.error && !r.skipped && !r.noSave && r.type !== "discover" && r.type !== "opposing";
}

/** Previous saved read strictly before `beforeStartedAt` (or the newest saved read when omitted). */
export function previousSavedRun(runs: readonly GrokRunRecord[], beforeStartedAt?: string): GrokRunRecord | undefined {
  return runs
    .filter(r => isSavedRead(r) && (!beforeStartedAt || r.startedAt < beforeStartedAt))
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
    .at(-1);
}

const positive = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;

/**
 * Extracts valued non-fund, non-crypto holdings with portfolio weights (descending),
 * plus share-class aliases derived generically from instruments sharing the same company name.
 */
export function holdingWeightsFromBook(
  book?: SavedAccountBook,
  instruments?: Readonly<Record<string, InstrumentMeta>>,
): DigestHolding[] {
  const account = book?.account;
  if (!account) return [];
  const netLiq = account.netLiquidation;
  const weights = new Map<string, number>();

  for (const pos of account.positions ?? []) {
    if (pos.quantity === 0) continue;
    const rawSym = (pos.option?.underlying ?? pos.symbol).trim().toUpperCase();
    if (!rawSym || IGNORED_TICKER_SUFFIX.test(rawSym) || !VALID_TICKER.test(rawSym)) continue;
    const meta = instruments?.[rawSym];
    if (meta?.kind === "fund" || meta?.kind === "crypto") continue;
    const rate = account.baseCurrency === pos.currency ? 1 : account.fx?.[pos.currency];
    if (!positive(netLiq) || !positive(rate) || !Number.isFinite(pos.marketValue)) continue;
    const w = (Math.abs(pos.marketValue) * rate) / netLiq;
    if (w < MIN_HOLDING_WEIGHT) continue;
    weights.set(rawSym, (weights.get(rawSym) ?? 0) + w);
  }

  // Build generic share-class aliases when two company instruments share the exact same display name.
  const byName = new Map<string, string[]>();
  if (instruments) {
    for (const [sym, meta] of Object.entries(instruments)) {
      if (meta.kind !== "company") continue;
      const upper = sym.trim().toUpperCase();
      const name = meta.name.trim().toLowerCase();
      if (!upper || !name || !VALID_TICKER.test(upper)) continue;
      const list = byName.get(name) ?? [];
      list.push(upper);
      byName.set(name, list);
    }
  }

  const out: DigestHolding[] = [];
  for (const [symbol, weight] of weights) {
    const meta = instruments?.[symbol];
    const displayName = meta?.kind === "company" ? meta.name.trim() : "";
    const nameKey = displayName.toLowerCase();
    const aliases = nameKey
      ? (byName.get(nameKey) ?? []).filter(other => other !== symbol && !weights.has(other)).sort()
      : [];
    out.push({
      symbol,
      weight,
      ...(displayName ? { name: displayName } : {}),
      ...(aliases.length ? { aliases } : {}),
    });
  }
  return out.sort((a, b) => b.weight - a.weight || a.symbol.localeCompare(b.symbol));
}

/** Maps each alias ticker to its canonical held symbol. */
export function holdingAliasMap(holdings: readonly DigestHolding[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const h of holdings) {
    for (const alias of h.aliases ?? []) {
      const a = alias.trim().toUpperCase();
      if (a && a !== h.symbol && !map.has(a)) map.set(a, h.symbol);
    }
  }
  return map;
}

export type HoldingPostInput = {
  handle: string;
  quote: string;
  touches: readonly string[];
  tickers?: readonly string[];
  kind?: GrokItem["kind"];
};

export type HoldingPostClassification = {
  touched: string[];
  named: string[];
  bestHolding?: string;
  namesHolding: boolean;
  marketWide: boolean;
};

const FIRST_COMPANY_WORD = /^([\p{Script=Latin}]{4,})(?![\p{Script=Latin}0-9_])/u;
const MARKET_WIDE_MIN_HOLDINGS = 3;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function firstCompanyWord(name?: string): string | undefined {
  if (!name) return undefined;
  return FIRST_COMPANY_WORD.exec(name.trim())?.[1];
}

function makeTickerRegex(sym: string): RegExp {
  return new RegExp(`(?<![\\p{Script=Latin}0-9_$])\\$?${escapeRegExp(sym)}(?![\\p{Script=Latin}0-9_])`, "u");
}

function makeWordRegex(word: string): RegExp {
  return new RegExp(`(?<![\\p{Script=Latin}0-9_])${escapeRegExp(word)}(?![\\p{Script=Latin}0-9_])`, "iu");
}

type HoldingMatcher = {
  weightBySymbol: Map<string, number>;
  aliasMap: Map<string, string>;
  handlesBySymbol: Map<string, Set<string>>;
  patternsBySymbol: Map<string, { tickers: RegExp[]; nameWord?: RegExp }>;
};

function prepareHoldingMatcher(
  holdings: readonly DigestHolding[] = [],
  companyAccounts: readonly CompanyAccount[] = [],
): HoldingMatcher {
  const weightBySymbol = new Map<string, number>();
  const aliasMap = holdingAliasMap(holdings);
  const patternsBySymbol = new Map<string, { tickers: RegExp[]; nameWord?: RegExp }>();

  for (const h of holdings) {
    const sym = h.symbol.trim().toUpperCase();
    if (!sym) continue;
    weightBySymbol.set(sym, h.weight);
    const syms = [...new Set([sym, ...(h.aliases ?? []).map(a => a.trim().toUpperCase()).filter(Boolean)])];
    const word = firstCompanyWord(h.name);
    patternsBySymbol.set(sym, {
      tickers: syms.map(makeTickerRegex),
      ...(word ? { nameWord: makeWordRegex(word) } : {}),
    });
  }

  const handlesBySymbol = new Map<string, Set<string>>();
  for (const acct of companyAccounts) {
    const rawSym = acct.symbol.trim().toUpperCase();
    const handle = acct.handle.trim().replace(/^@/, "").toLowerCase();
    if (!rawSym || !handle) continue;
    const sym = aliasMap.get(rawSym) ?? rawSym;
    let set = handlesBySymbol.get(sym);
    if (!set) { set = new Set(); handlesBySymbol.set(sym, set); }
    set.add(handle);
  }

  return { weightBySymbol, aliasMap, handlesBySymbol, patternsBySymbol };
}

function postNamesSymbol(
  item: Pick<HoldingPostInput, "handle" | "quote">,
  symbol: string,
  matcher: HoldingMatcher,
): boolean {
  const sym = matcher.aliasMap.get(symbol.trim().toUpperCase()) ?? symbol.trim().toUpperCase();
  if (!sym) return false;
  const handle = item.handle.trim().replace(/^@/, "").toLowerCase();
  if (handle && matcher.handlesBySymbol.get(sym)?.has(handle)) return true;
  let pat = matcher.patternsBySymbol.get(sym);
  if (!pat) {
    pat = { tickers: [makeTickerRegex(sym)] };
    matcher.patternsBySymbol.set(sym, pat);
  }
  if (pat.tickers.some(re => re.test(item.quote))) return true;
  if (pat.nameWord && pat.nameWord.test(item.quote)) return true;
  return false;
}

function classifyWithMatcher(item: HoldingPostInput, matcher: HoldingMatcher): HoldingPostClassification {
  const out = new Set<string>();
  for (const t of item.touches) {
    const u = t.trim().toUpperCase();
    if (u) out.add(matcher.aliasMap.get(u) ?? u);
  }
  if (matcher.weightBySymbol.size && item.tickers) {
    for (const t of item.tickers) {
      const u = t.trim().toUpperCase();
      if (!u) continue;
      const mapped = matcher.aliasMap.get(u) ?? u;
      if (matcher.weightBySymbol.has(mapped)) out.add(mapped);
    }
  }
  const touched = [...out].sort((a, b) =>
    (matcher.weightBySymbol.get(b) ?? 0) - (matcher.weightBySymbol.get(a) ?? 0)
    || a.localeCompare(b));
  const named = touched.filter(sym => postNamesSymbol(item, sym, matcher));
  const marketWide = item.kind !== "opinion" && touched.length >= MARKET_WIDE_MIN_HOLDINGS && named.length === 0;
  const bestHolding = marketWide ? undefined : (named[0] ?? touched[0]);
  return {
    touched,
    named,
    ...(bestHolding ? { bestHolding } : {}),
    namesHolding: named.length > 0,
    marketWide,
  };
}

/**
 * Classifies how a post relates to held symbols:
 * - A post "names" a holding when its quote contains $SYM or SYM as a whole uppercase word,
 *   the company's 4+-letter first name word from instruments, or its handle is in companyAccounts.
 * - A fact tagged with 3+ holdings that names none of them is market-wide, not a holding fact.
 * - Otherwise bestHolding picks the heaviest named holding, falling back to the heaviest touched one.
 */
export function classifyHoldingPost(
  item: HoldingPostInput,
  holdings: readonly DigestHolding[] = [],
  companyAccounts: readonly CompanyAccount[] = [],
): HoldingPostClassification {
  return classifyWithMatcher(item, prepareHoldingMatcher(holdings, companyAccounts));
}

function classifyCrowdLean(bullish: number, bearish: number, neutral: number): CrowdLeanLabel {
  if (bullish + bearish + neutral === 0) return "quiet";
  if (bullish > 0 && (bearish === 0 || bullish >= bearish * 2)) return "bullish";
  if (bearish > 0 && (bullish === 0 || bearish >= bullish * 2)) return "bearish";
  if (bullish === 0 && bearish === 0) return "neutral";
  return "mixed";
}

function itemLeanForKeys(item: GrokItem, matchKeys: readonly string[]): GrokLean | undefined {
  if (!item.lean) return undefined;
  let fallback: GrokLean | undefined;
  for (const [rawKey, val] of Object.entries(item.lean)) {
    const key = normalizeLeanKey(rawKey);
    if (!key || !matchKeys.includes(key)) continue;
    if (val === "bullish" || val === "bearish") return val;
    fallback ??= val;
  }
  return fallback;
}

function countLean(items: readonly GrokItem[], matchKeys: readonly string[]) {
  let bullish = 0, bearish = 0, neutral = 0;
  for (const item of items) {
    const lean = itemLeanForKeys(item, matchKeys);
    if (lean === "bullish") bullish++;
    else if (lean === "bearish") bearish++;
    else if (lean === "neutral") neutral++;
  }
  return { label: classifyCrowdLean(bullish, bearish, neutral), bullish, bearish, neutral };
}

function runHasLeans(items: readonly GrokItem[]): boolean {
  return items.some(i => !!i.lean && Object.keys(i.lean).length > 0);
}

function tokenize(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

function macroTitleTerms(title: string): string[] {
  const out = new Set<string>();
  for (const tok of tokenize(title)) {
    if (SHORT_MACRO_TERMS.has(tok) || (tok.length >= 4 && !STOPWORDS.has(tok))) out.add(tok);
  }
  return [...out];
}

function termMatchesTokens(term: string, tokens: readonly string[]): boolean {
  if (term.length <= 4) return tokens.includes(term);
  const stem = term.endsWith("s") && term.length >= 6 ? term.slice(0, -1) : term;
  return tokens.some(t => t === term || t === stem || (t.length >= 5 && (t.startsWith(stem) || stem.startsWith(t))));
}

function itemCanonicalSymbols(item: GrokItem, aliasMap: ReadonlyMap<string, string>): Set<string> {
  const syms = new Set<string>();
  for (const t of [...item.tickers, ...item.touches]) {
    const upper = t.trim().toUpperCase();
    if (!upper) continue;
    syms.add(aliasMap.get(upper) ?? upper);
    syms.add(upper);
  }
  return syms;
}

/** Matches fact items (never opinions) against the macro read's event list by holdings and title words. */
export function matchMacroEvents(
  items: readonly GrokItem[],
  events: readonly MacroEvent[],
  aliasMap: ReadonlyMap<string, string> = new Map(),
): MacroFactMatch[] {
  if (!events.length) return [];
  const prepared = events.map(ev => ({
    ev,
    terms: macroTitleTerms(ev.title),
    holdings: new Set(ev.holdings.map(h => {
      const upper = h.trim().toUpperCase();
      return aliasMap.get(upper) ?? upper;
    })),
  }));

  const matches: MacroFactMatch[] = [];
  for (const item of items) {
    if (item.kind !== "fact") continue;
    const tokens = tokenize(`${item.quote} ${item.tickers.join(" ")}`);
    const syms = itemCanonicalSymbols(item, aliasMap);
    const hit: MacroEvent[] = [];
    for (const { ev, terms, holdings } of prepared) {
      const holdingOverlap = [...holdings].some(h => syms.has(h));
      const matchedTerms = terms.filter(t => termMatchesTokens(t, tokens));
      const specificHit = matchedTerms.some(t => SPECIFIC_MACRO_TERMS.has(t));
      const titleHit = terms.length > 0 && matchedTerms.length >= Math.min(2, terms.length);
      if ((holdingOverlap && matchedTerms.length >= 1) || titleHit || specificHit || (holdingOverlap && terms.length === 0)) {
        hit.push(ev);
      }
    }
    if (hit.length) matches.push({ item, events: hit });
  }
  return matches;
}

function storyWords(item: GrokItem): Set<string> {
  const skip = new Set(item.tickers.map(t => t.toLowerCase()));
  const out = new Set<string>();
  for (const tok of tokenize(item.quote)) {
    if (tok.length >= 4 && !STOPWORDS.has(tok) && !skip.has(tok)) out.add(tok);
  }
  return out;
}

function sameStory(a: GrokItem, aWords: ReadonlySet<string>, b: GrokItem, bWords: ReadonlySet<string>): boolean {
  if (a.statusId === b.statusId) return true;
  const aLink = statusLink(a.link)?.link ?? a.link;
  const bLink = statusLink(b.link)?.link ?? b.link;
  if (aLink === bLink) return true;
  if (!aWords.size || !bWords.size) return false;
  let shared = 0;
  for (const w of aWords) if (bWords.has(w)) shared++;
  if (shared >= 3) return true;
  const union = aWords.size + bWords.size - shared;
  return shared >= 2 && union > 0 && shared / union >= 0.35;
}

function trimWords(text: string, maxWords: number): string {
  const clean = text.replace(/[\r\n\s]+/g, " ").replace(/["“”]/g, "").trim();
  const words = clean.split(" ").filter(Boolean);
  if (words.length <= maxWords) return clean;
  return `${words.slice(0, maxWords).join(" ").replace(/[,:;.\-]+$/, "")}…`;
}

function formatLeanCounts(e: CrowdLeanEntry, compact: boolean): string {
  if (e.label === "neutral") return `${e.neutral}`;
  const parts: string[] = [];
  if (e.bullish) parts.push(`${e.bullish} bull`);
  if (e.bearish) parts.push(`${e.bearish} bear`);
  if (e.neutral && !compact) parts.push(`${e.neutral} neutral`);
  return parts.join(", ");
}

function formatLeanDelta(e: CrowdLeanEntry, compact: boolean): string {
  if (!e.previous) return "";
  if (e.previous.label === "quiet") return "; new";
  if (e.previous.label !== e.label) return `; from ${e.previous.label}`;
  if (compact) return "; same";
  if (e.label === "neutral") return e.previous.neutral === e.neutral ? "; steady" : `; was ${e.previous.neutral}`;
  if (e.previous.bullish === e.bullish && e.previous.bearish === e.bearish) return "; steady";
  return `; was ${e.previous.bullish}/${e.previous.bearish}`;
}

function shortMoney(m: number): string {
  return `${m < 0 ? "-" : "+"}$${Math.abs(Math.round(m)).toLocaleString("en-US")}m`;
}

function hardCapWords(text: string, maxWords: number): string {
  if (digestWordCount(text) <= maxWords) return text;
  const lines = text.split("\n");
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    const words = line.trim().split(/\s+/).filter(Boolean);
    if (!words.length) continue;
    if (used + words.length <= maxWords) {
      kept.push(line);
      used += words.length;
    } else {
      const room = maxWords - used;
      const slice = words.slice(0, room);
      // Never leave a truncated URL fragment at the end of a line.
      if (slice.length && /^https?:\/\//i.test(slice[slice.length - 1]!)) slice.pop();
      if (slice.length) kept.push(`${slice.join(" ").replace(/[,:;.\-]+$/, "")}…`);
      break;
    }
  }
  return kept.join("\n");
}

export type DigestInput = {
  record: Pick<GrokRunRecord, "items" | "farside" | "startedAt" | "type">;
  previous?: Pick<GrokRunRecord, "items" | "startedAt">;
  holdings?: readonly DigestHolding[];
  companyAccounts?: readonly CompanyAccount[];
  macroEvents?: readonly MacroEvent[];
};

/**
 * Builds a concise digest (at most 150 words) from a run record:
 * 1. Crowd lean on the six biggest holdings by weight plus bitcoin, with counts and change vs the prior saved read.
 * 2. Two or three posts that matter under the stated priority rule, each with one plain line saying why and its link.
 * 3. Facts (never opinions) touching a holding or matching the macro read's events list.
 */
export function buildGrokXDigest(input: DigestInput): GrokXDigest {
  const items = input.record.items;
  const prevItems = input.previous?.items ?? [];
  const sortedHoldings = [...(input.holdings ?? [])].sort((a, b) => b.weight - a.weight || a.symbol.localeCompare(b.symbol));
  const weightBySymbol = new Map(sortedHoldings.map(h => [h.symbol, h.weight] as const));
  const aliasMap = holdingAliasMap(sortedHoldings);
  const topHoldings = sortedHoldings.slice(0, DIGEST_TOP_HOLDINGS);
  const bigHoldingSet = new Set([...topHoldings.map(h => h.symbol), "BTC"]);

  // 1. Crowd lean on the 6 biggest holdings by weight and on bitcoin (contrarian items stay out of followed lean counts).
  const leanItems = items.filter(i => !i.contrarian);
  const prevLeanItems = prevItems.filter(i => !i.contrarian);
  const hasLeans = runHasLeans(leanItems);
  const prevHasLeans = runHasLeans(prevLeanItems);
  const subjects: { symbol: string; matchKeys: string[] }[] = [
    ...topHoldings.map(h => ({ symbol: h.symbol, matchKeys: [h.symbol, ...(h.aliases ?? [])] })),
    ...(topHoldings.some(h => h.symbol === "BTC") ? [] : [{ symbol: "BTC", matchKeys: ["BTC"] }]),
  ];
  const crowd: CrowdLeanEntry[] = subjects.map(s => {
    const cur = countLean(leanItems, s.matchKeys);
    const prev = prevHasLeans ? countLean(prevLeanItems, s.matchKeys) : undefined;
    return { symbol: s.symbol, ...cur, ...(prev ? { previous: prev } : {}) };
  });

  // 2. Holding facts and macro-event fact matches.
  const matcher = prepareHoldingMatcher(sortedHoldings, input.companyAccounts);
  const clsCache = new Map<GrokItem, HoldingPostClassification>();
  const classify = (item: GrokItem): HoldingPostClassification => {
    let c = clsCache.get(item);
    if (!c) { c = classifyWithMatcher(item, matcher); clsCache.set(item, c); }
    return c;
  };

  const macroMatches = matchMacroEvents(items, input.macroEvents ?? [], aliasMap);
  const macroByStatus = new Map(macroMatches.map(m => [m.item.statusId, m.events] as const));
  const holdingFacts = items.filter(i => {
    if (i.kind !== "fact") return false;
    const c = classify(i);
    return !c.marketWide && c.touched.length > 0;
  });

  // Previous facts index for "not seen in the previous read".
  const prevFacts = prevItems.filter(i => i.kind === "fact").map(item => {
    const c = classifyWithMatcher(item, matcher);
    return {
      item,
      words: storyWords(item),
      holdings: new Set(c.marketWide ? [] : c.touched),
    };
  });
  const prevIds = new Set(prevItems.map(i => i.statusId));
  const seenInPrevious = (item: GrokItem, words: ReadonlySet<string>, holdings: readonly string[]): boolean => {
    if (prevIds.has(item.statusId)) return true;
    if (item.kind !== "fact") return false;
    for (const pf of prevFacts) {
      const shareScope = holdings.length === 0 && pf.holdings.size === 0
        || holdings.some(h => pf.holdings.has(h));
      if (shareScope && sameStory(item, words, pf.item, pf.words)) return true;
    }
    return false;
  };

  // 3. Rank posts under the stated rule:
  //    Tier 1: new facts touching a holding (naming the holding first, then larger holdings)
  //    Tier 2: prior-seen facts touching a holding (naming the holding first, then larger holdings)
  //    Tier 3: facts not seen in the previous read, including market-wide 3+-holding facts (macro matches first)
  //    Tier 4: strongest directional lean on a big holding
  const crowdBySym = new Map(crowd.map(c => [c.symbol, c] as const));
  type Candidate = {
    item: GrokItem;
    tier: 1 | 2 | 3 | 4;
    namesHolding: boolean;
    weight: number;
    macroTitle?: string;
    holding?: string;
    leanStrength: number;
    focused: boolean;
    reason: string;
    words: Set<string>;
  };

  const candidates: Candidate[] = [];
  for (const item of items) {
    const cls = classify(item);
    const bestHolding = cls.bestHolding;
    const weight = bestHolding ? (weightBySymbol.get(bestHolding) ?? 0) : 0;
    const words = storyWords(item);
    const macroTitle = macroByStatus.get(item.statusId)?.[0]?.title;
    const focused = item.tickers.length <= 6;

    if (item.kind === "fact" && !cls.marketWide && bestHolding) {
      const isPrev = seenInPrevious(item, words, cls.touched);
      const tier = isPrev ? 2 : 1;
      const shortMacro = macroTitle ? trimWords(macroTitle, 3) : undefined;
      const reason = shortMacro
        ? `${isPrev ? "holding fact" : "new holding fact"} on ${bestHolding}, macro ${shortMacro}`
        : `${isPrev ? "holding fact" : "new holding fact"} on ${bestHolding}`;
      candidates.push({
        item, tier, namesHolding: cls.namesHolding, weight, macroTitle, holding: bestHolding,
        leanStrength: 0, focused, reason, words,
      });
      continue;
    }

    if (item.kind === "fact" && !seenInPrevious(item, words, [])) {
      const btcBoost = item.tickers.some(t => normalizeLeanKey(t) === "BTC") ? 0.0001 : 0;
      const shortMacro = macroTitle ? trimWords(macroTitle, 3) : undefined;
      const reason = shortMacro ? `new macro fact (${shortMacro})` : "new fact not in prior read";
      candidates.push({
        item, tier: 3, namesHolding: false, weight: btcBoost, macroTitle,
        leanStrength: 0, focused, reason, words,
      });
      continue;
    }

    if (item.lean && !item.contrarian) {
      let bestSym: string | undefined;
      let bestDir: "bullish" | "bearish" | undefined;
      let bestScore = -1;
      let bestW = -1;
      for (const s of subjects) {
        if (!bigHoldingSet.has(s.symbol)) continue;
        const dir = itemLeanForKeys(item, s.matchKeys);
        if (dir !== "bullish" && dir !== "bearish") continue;
        const c = crowdBySym.get(s.symbol);
        const sideCount = c ? (dir === "bullish" ? c.bullish : c.bearish) : 1;
        const oppCount = c ? (dir === "bullish" ? c.bearish : c.bullish) : 0;
        const score = (sideCount - oppCount) * 10 + sideCount;
        const w = weightBySymbol.get(s.symbol) ?? 0;
        if (score > bestScore || (score === bestScore && w > bestW)) {
          bestScore = score;
          bestW = w;
          bestSym = s.symbol;
          bestDir = dir;
        }
      }
      if (bestSym && bestDir) {
        candidates.push({
          item, tier: 4, namesHolding: postNamesSymbol(item, bestSym, matcher), weight: bestW,
          holding: bestSym, leanStrength: bestScore, focused,
          reason: `${bestDir} lean on ${bestSym}`, words,
        });
      }
    }
  }

  candidates.sort((a, b) =>
    a.tier - b.tier
    || (b.namesHolding ? 1 : 0) - (a.namesHolding ? 1 : 0)
    || b.weight - a.weight
    || (b.macroTitle ? 1 : 0) - (a.macroTitle ? 1 : 0)
    || b.leanStrength - a.leanStrength
    || (b.focused ? 1 : 0) - (a.focused ? 1 : 0)
    || b.item.postedAt.localeCompare(a.item.postedAt)
    || a.item.statusId.localeCompare(b.item.statusId));

  // Pick up to 3 distinct-story posts tier by tier; within a tier prefer distinct holdings first so one busy
  // ticker never crowds out other holdings, while never letting a lower tier jump ahead of a higher one.
  const picks: DigestPick[] = [];
  const pickedWords: { item: GrokItem; words: Set<string> }[] = [];
  const pickedHoldings = new Set<string>();
  const pickedIds = new Set<string>();

  const tryPick = (c: Candidate, requireDistinctHolding: boolean) => {
    if (picks.length >= 3 || pickedIds.has(c.item.statusId)) return;
    if (requireDistinctHolding && c.holding && pickedHoldings.has(c.holding)) return;
    if (pickedWords.some(p => sameStory(c.item, c.words, p.item, p.words))) return;
    pickedIds.add(c.item.statusId);
    if (c.holding) pickedHoldings.add(c.holding);
    pickedWords.push({ item: c.item, words: c.words });
    picks.push({
      item: c.item, tier: c.tier, reason: c.reason,
      ...(c.holding ? { holding: c.holding } : {}),
      ...(c.macroTitle ? { macroEvent: c.macroTitle } : {}),
    });
  };
  for (const tier of [1, 2, 3, 4] as const) {
    const group = candidates.filter(c => c.tier === tier);
    for (const c of group) tryPick(c, true);
    for (const c of group) tryPick(c, false);
  }

  // Build headline (first line of digest) and body within 150 words.
  const activeCrowd = crowd.filter(c => c.label !== "quiet");
  const quietCrowd = crowd.filter(c => c.label === "quiet");
  const newestFarside: FarsideRow | undefined = input.record.farside.at(-1);

  const headlineParts: string[] = [];
  if (holdingFacts.length) {
    const syms = [...new Set(holdingFacts.flatMap(i => {
      const c = classify(i);
      return c.named.length ? c.named : c.touched;
    }))]
      .sort((a, b) => (weightBySymbol.get(b) ?? 0) - (weightBySymbol.get(a) ?? 0) || a.localeCompare(b));
    const symList = syms.slice(0, 4).join(", ") + (syms.length > 4 ? ` +${syms.length - 4}` : "");
    headlineParts.push(`${holdingFacts.length} holding ${holdingFacts.length === 1 ? "fact" : "facts"} (${symList})`);
  } else {
    headlineParts.push(`${items.length} ${items.length === 1 ? "post" : "posts"}, no holding facts`);
  }
  if (macroMatches.length) {
    headlineParts.push(`${macroMatches.length} macro ${macroMatches.length === 1 ? "match" : "matches"}`);
  }
  if (!hasLeans && leanItems.length > 0) {
    headlineParts.push("leans missing");
  } else {
    const leanSnips = activeCrowd
      .filter(c => c.label === "bullish" || c.label === "bearish")
      .slice(0, 2)
      .map(c => `${c.symbol} ${c.label}`);
    if (leanSnips.length) headlineParts.push(leanSnips.join(", "));
  }
  if (newestFarside) headlineParts.push(`BTC funds ${shortMoney(newestFarside.totalUsdM)}`);
  const headline = `X digest: ${headlineParts.join("; ")}.`;

  const render = (opts: { maxPicks: number; quoteWords: number; compactLean: boolean; includeQuiet: boolean; maxExtraLinks: number }): string => {
    const shownPicks = picks.slice(0, opts.maxPicks);
    const shownPickIds = new Set(shownPicks.map(p => p.item.statusId));
    const extraMacro = macroMatches.filter(m => !shownPickIds.has(m.item.statusId));
    const extraHoldingFacts = holdingFacts.filter(i => !shownPickIds.has(i.statusId) && !macroByStatus.has(i.statusId));
    const lines: string[] = [headline];

    // Crowd lean line.
    if (!hasLeans) {
      lines.push(leanItems.length
        ? "Crowd lean: missing in this run record (recorded before per-post leans)."
        : items.length
          ? "Crowd lean: no followed posts this run."
          : "Crowd lean: no posts this run.");
    } else {
      const priorTag = prevHasLeans ? "" : " (no prior leans)";
      const activeText = activeCrowd.map(c => `${c.symbol} ${c.label} (${formatLeanCounts(c, opts.compactLean)}${formatLeanDelta(c, opts.compactLean)})`);
      const quietText = opts.includeQuiet && quietCrowd.length
        ? ` Quiet: ${quietCrowd.map(c => c.previous && c.previous.label !== "quiet" ? `${c.symbol} (was ${c.previous.label})` : c.symbol).join(", ")}.`
        : "";
      lines.push(`Crowd lean${priorTag}: ${activeText.length ? activeText.join("; ") : "none"}.${quietText}`);
    }

    // Top 2-3 posts that matter.
    if (shownPicks.length) {
      lines.push(opts.compactLean
        ? "Key posts (holding facts, new facts, strong leans):"
        : "Key posts (holding facts by weight, then new facts, then strong leans):");
      for (const p of shownPicks) {
        lines.push(`- ${p.reason}: ${trimWords(p.item.quote, opts.quoteWords)} ${p.item.link}`);
      }
    }

    // Holding and macro facts accounting.
    const totalImportant = new Set([...holdingFacts.map(i => i.statusId), ...macroMatches.map(m => m.item.statusId)]).size;
    if (totalImportant === 0) {
      lines.push("Holding and macro facts: none.");
    } else if (!extraMacro.length && !extraHoldingFacts.length) {
      lines.push(`Holding and macro facts: all ${totalImportant} listed above.`);
    } else {
      const shownExtra: string[] = [];
      let remainingLinks = opts.maxExtraLinks;
      for (const m of extraMacro) {
        if (remainingLinks <= 0) break;
        const evTitle = trimWords(m.events[0]!.title, 3);
        shownExtra.push(`Macro (${evTitle}): ${trimWords(m.item.quote, Math.max(5, opts.quoteWords - 3))} ${m.item.link}`);
        remainingLinks--;
      }
      const unshownMacro = Math.max(0, extraMacro.length - shownExtra.length);
      let remainingHoldingFacts = extraHoldingFacts;
      if (unshownMacro === 0 && extraHoldingFacts.length > 0 && extraHoldingFacts.length <= remainingLinks) {
        for (const f of extraHoldingFacts) {
          const sym = classify(f).bestHolding ?? "holding";
          shownExtra.push(`Fact (${sym}): ${trimWords(f.quote, Math.max(5, opts.quoteWords - 3))} ${f.link}`);
        }
        remainingHoldingFacts = [];
      }
      if (shownExtra.length) lines.push(...shownExtra.map(s => `- ${s}`));
      const countByHolding = new Map<string, number>();
      for (const f of remainingHoldingFacts) {
        const h = classify(f).bestHolding ?? "other";
        countByHolding.set(h, (countByHolding.get(h) ?? 0) + 1);
      }
      const holdingSummary = [...countByHolding.entries()]
        .sort((a, b) => (weightBySymbol.get(b[0]) ?? 0) - (weightBySymbol.get(a[0]) ?? 0) || b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([h, n]) => `${h} ${n}`)
        .join(", ");
      const tailParts: string[] = [];
      if (remainingHoldingFacts.length) tailParts.push(`${remainingHoldingFacts.length} more holding ${remainingHoldingFacts.length === 1 ? "fact" : "facts"} (${holdingSummary})`);
      if (unshownMacro) tailParts.push(`${unshownMacro} more macro ${unshownMacro === 1 ? "match" : "matches"}`);
      if (tailParts.length) lines.push(`More facts below: ${tailParts.join("; ")}.`);
    }

    return lines.join("\n");
  };

  const attempts = [
    { maxPicks: 3, quoteWords: 12, compactLean: false, includeQuiet: true, maxExtraLinks: 2 },
    { maxPicks: 3, quoteWords: 9, compactLean: true, includeQuiet: true, maxExtraLinks: 1 },
    { maxPicks: 3, quoteWords: 7, compactLean: true, includeQuiet: false, maxExtraLinks: 1 },
    { maxPicks: 3, quoteWords: 5, compactLean: true, includeQuiet: false, maxExtraLinks: 0 },
    { maxPicks: 2, quoteWords: 6, compactLean: true, includeQuiet: false, maxExtraLinks: 0 },
    { maxPicks: 2, quoteWords: 4, compactLean: true, includeQuiet: false, maxExtraLinks: 0 },
  ];
  let text = "";
  let chosenPicks = picks;
  for (const opts of attempts) {
    text = render(opts);
    chosenPicks = picks.slice(0, opts.maxPicks);
    if (digestWordCount(text) <= DIGEST_MAX_WORDS) break;
  }
  text = hardCapWords(text, DIGEST_MAX_WORDS);
  const firstLine = text.split("\n")[0] ?? headline;

  return {
    headline: firstLine,
    text,
    wordCount: digestWordCount(text),
    hasLeans,
    crowd,
    picks: chosenPicks,
    holdingFacts,
    macroMatches,
  };
}

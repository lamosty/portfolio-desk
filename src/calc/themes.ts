import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { cachedDataOnly } from "../data/access";
import { join } from "node:path";
import { config, ownTerms } from "../config";
import { bars, lastSession, type Bar } from "../data/bars";
import { ret, round, sma, snapshot } from "./indicators";

// Sector/theme view: which groups lead or lag, how broad the move is, and where the account sits.
// Theme membership is a plain JSON file (theme key -> tickers, plus optional label/ETF proxy), so
// it can be swapped for any public list without code changes.

import { globalXMembership, themeETFConfig } from "../data/theme-strength-membership";
import { GLOBAL_X_OFF, type HoldingSource } from "../data/etf-holdings";

type MembershipSource = Omit<HoldingSource, "symbols" | "rawFile" | "fundName">;
type Universes = { universes: Record<string, string[]>; universeMeta?: Record<string, { label?: string; etfProxy?: string; scopeNote?: string; sources?: MembershipSource[] }>;
  builtAt?: string; unsupportedThemes?: Record<string, string>; membershipMethod?: string };

const SKIP = new Set(["_theme_etfs", "inverse"]);

export function themesFile(): string | undefined {
  const cfg = config();
  // A present private override always wins, including its existing parse/error behavior.
  if (existsSync(cfg.universesFile)) return cfg.universesFile;
  const generated = join(cfg.dataDir, "sources", "issuer-universes.json");
  return existsSync(generated) ? generated : undefined;
}

export function loadThemes(): Universes {
  const f = themesFile();
  if (!f) return { universes: {} };
  const saved = JSON.parse(readFileSync(f, "utf8")) as Universes & { sources?: HoldingSource[] };
  // An opt-out can precede the next refresh. Leave private overrides alone.
  if (f === join(config().dataDir, "sources", "issuer-universes.json") && !ownTerms("global-x")) {
    const mapping = themeETFConfig();
    if (Array.isArray(saved.sources)) saved.sources = saved.sources.filter(s => !globalXMembership(mapping, "", [s]));
    for (const key of new Set([...Object.keys(saved.universes), ...Object.keys(saved.universeMeta ?? {})])) {
      const meta = saved.universeMeta?.[key];
      if (!globalXMembership(mapping, key, meta?.sources ?? [], meta?.etfProxy)) continue;
      delete saved.universes[key];
      delete saved.universeMeta?.[key];
      (saved.unsupportedThemes ??= {})[key] = GLOBAL_X_OFF;
    }
  }
  return saved;
}

type Stat = { r20: number; r60: number; above50?: boolean; above200?: boolean };

const median = (xs: number[]) => {
  if (!xs.length) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

export function symbolStats(symbols: string[]): Map<string, Stat> {
  const cutoff = lastSession();
  if (cutoff === "unknown") return new Map();
  const out = new Map<string, Stat>();
  for (const s of symbols) {
    const b = bars(s);
    const last = b.at(-1);
    if (!last || last.date !== cutoff || b.length < 61) continue;
    const c = b.map((x) => x.close);
    const r20 = ret(c, 20);
    const r60 = ret(c, 60);
    if (r20 === undefined || r60 === undefined) continue;
    const s50 = sma(c, 50);
    const s200 = sma(c, 200);
    out.set(s, { r20, r60, above50: s50 !== undefined ? last.close > s50 : undefined, above200: s200 !== undefined ? last.close > s200 : undefined });
  }
  return out;
}

export type ThemeObservation = { asOf: string; memberships: Record<string, string[]> };

/** Compare exactly the same members at both endpoints, against the benchmark's sessions.
 * Prior membership, when observed, restricts the basket to the intersection. On a cold start
 * the current basket is restated historically; this is explicit, not a claimed past universe. */
export function themeChanges(members: string[], histories: Map<string, Bar[]>, sessions: string[], lookback: number, priorMembers?: string[]) {
  const asOf = sessions.at(-1);
  const start = sessions.length - 1 - lookback;
  const from = sessions[start];
  const current = [...new Set(members)].sort();
  const basket = current.filter((s) => !priorMembers || priorMembers.includes(s));
  const added = priorMembers ? current.filter((s) => !priorMembers.includes(s)) : [];
  const removed = priorMembers ? [...new Set(priorMembers)].filter((s) => !current.includes(s)).sort() : [];
  const indexed = new Map(basket.map((s) => [s, new Map((histories.get(s) ?? []).map((b) => [b.date, b.close]))]));
  const closes = (s: string, end: number, n: number): number[] | undefined => {
    if (end < n - 1) return undefined;
    const dates = sessions.slice(end - n + 1, end + 1);
    const xs = dates.map((d) => indexed.get(s)?.get(d));
    return xs.every((x) => x !== undefined && Number.isFinite(x) && x > 0) ? xs as number[] : undefined;
  };
  const breadth = (period: number) => {
    const comparable = basket.flatMap((symbol) => {
      const before = closes(symbol, start, period), now = closes(symbol, sessions.length - 1, period);
      return before && now ? [{ symbol, before: before.at(-1)! > sma(before, period)!, now: now.at(-1)! > sma(now, period)! }] : [];
    });
    const n = comparable.length;
    const before = comparable.filter((x) => x.before).length, now = comparable.filter((x) => x.now).length;
    return { denominator: n, constituents: comparable.map((x) => x.symbol), aboveBefore: before, aboveNow: now,
      pctBefore: n ? round(before / n * 100, 1) : undefined, pctNow: n ? round(now / n * 100, 1) : undefined,
      changePp: n ? round((now - before) / n * 100, 1) : undefined,
      newlyAbove: comparable.filter((x) => !x.before && x.now).map((x) => x.symbol),
      newlyBelow: comparable.filter((x) => x.before && !x.now).map((x) => x.symbol),
      excluded: basket.filter((s) => !comparable.some((x) => x.symbol === s)) };
  };
  const highAt = (s: string, i: number): boolean | undefined => {
    const c = closes(s, i, 253);
    return c ? c.at(-1)! > Math.max(...c.slice(0, -1)) : undefined;
  };
  const highsComparable = basket.filter((s) => closes(s, sessions.length - 1, 253 + lookback));
  const newlyMakingHighs = highsComparable.flatMap((symbol) => {
    if (highAt(symbol, start)) return [];
    for (let i = start + 1; i < sessions.length; i++) {
      if (highAt(symbol, i)) return [{ symbol, date: sessions[i]!, close: indexed.get(symbol)!.get(sessions[i]!)! }];
    }
    return [];
  });
  const returns = basket.flatMap((symbol) => {
    const c = closes(symbol, sessions.length - 1, lookback + 1);
    return c ? [{ symbol, returnPct: round((c.at(-1)! / c[0]! - 1) * 100, 1)! }] : [];
  });
  return { from, asOf, sessions: lookback, membershipBasis: priorMembers ? "intersection with observed prior membership" : "current basket restated; prior membership unobserved",
    addedMembers: added, removedMembers: removed, above50d: breadth(50), above200d: breadth(200),
    medianReturnPct: round(median(returns.map((x) => x.returnPct)), 1), returnDenominator: returns.length,
    newlyMakingHighs, highsDenominator: highsComparable.length, highsExcluded: basket.filter((s) => !highsComparable.includes(s)) };
}

export type ThemeRow = {
  theme: string;
  membershipSources?: MembershipSource[];
  scopeNote?: string;
  median20d?: number;
  median60d?: number;
  pctAbove50d?: number;
  pctAbove200d?: number;
  members: number;
  etf?: string;
  etf20d?: number;
  etfTrend?: string;
  leaders: string[];
  laggards: string[];
  changes1w: ReturnType<typeof themeChanges> & { benchmarkReturnPct?: number; medianExcessBenchmarkPp?: number };
  changes4w: ReturnType<typeof themeChanges> & { benchmarkReturnPct?: number; medianExcessBenchmarkPp?: number };
  constituents: string[];
  breadth50dMembers: number;
  breadth200dMembers: number;
  heldWeightPct?: number;
  held?: string[];
};

/** Raw theme returns and breadth; the agent judges their significance. */
export function themeView(heldWeights: Map<string, number> = new Map()): { asOf: string; themes: ThemeRow[]; excludedStale: number; membership?: { builtAt?: string; method?: string; unsupportedThemes?: Record<string, string> } } {
  const u = loadThemes();
  const keys = Object.keys(u.universes).filter((k) => !SKIP.has(k));
  const allMembers = [...new Set(keys.flatMap((k) => u.universes[k] ?? []))];
  const stats = symbolStats(allMembers);
  const sessions = bars(config().benchmark).map((b) => b.date);
  const histories = new Map(allMembers.map((s) => [s, bars(s)]));
  const dir = join(config().dataDir, "cache", "themes");
  if (!cachedDataOnly()) mkdirSync(dir, { recursive: true });
  const prior = (n: number): ThemeObservation | undefined => {
    const date = sessions.at(-1 - n);
    if (!date) return undefined;
    const file = join(dir, `${date}.json`);
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
  };
  const oneWeek = prior(5), fourWeeks = prior(20);

  const rows: ThemeRow[] = keys.map((k) => {
    const members = [...new Set(u.universes[k] ?? [])].filter((s) => stats.has(s));
    const st = members.map((s) => stats.get(s)!);
    const byR20 = [...members].sort((a, b) => stats.get(b)!.r20 - stats.get(a)!.r20);
    const meta = u.universeMeta?.[k];
    const etf = meta?.etfProxy;
    const etfSnap = etf ? snapshot(bars(etf)) : undefined;
    const held = [...new Set(u.universes[k] ?? [])].filter((s) => heldWeights.has(s));
    const withBenchmark = (n: number, prior?: ThemeObservation) => {
      const change = themeChanges(u.universes[k] ?? [], histories, sessions, n, prior?.memberships[k]);
      const bench = ret(bars(config().benchmark).map((b) => b.close), n);
      return { ...change, benchmarkReturnPct: round(bench, 1), medianExcessBenchmarkPp: round((change.medianReturnPct ?? NaN) - (bench ?? NaN), 1) };
    };
    return {
      theme: meta?.label ?? k,
      ...(meta?.sources ? { membershipSources: meta.sources, scopeNote: meta.scopeNote } : {}),
      median20d: round(median(st.map((x) => x.r20)), 1),
      median60d: round(median(st.map((x) => x.r60)), 1),
      pctAbove50d: st.some((x) => x.above50 !== undefined) ? round(st.filter((x) => x.above50).length / st.filter((x) => x.above50 !== undefined).length * 100, 0) : undefined,
      pctAbove200d: st.some((x) => x.above200 !== undefined) ? round(st.filter((x) => x.above200).length / st.filter((x) => x.above200 !== undefined).length * 100, 0) : undefined,
      members: members.length,
      constituents: members,
      breadth50dMembers: st.filter((x) => x.above50 !== undefined).length,
      breadth200dMembers: st.filter((x) => x.above200 !== undefined).length,
      changes1w: withBenchmark(5, oneWeek),
      changes4w: withBenchmark(20, fourWeeks),
      etf,
      etf20d: etfSnap?.chg20d,
      etfTrend: etfSnap?.trend,
      leaders: byR20.slice(0, 3),
      laggards: byR20.slice(-3).reverse(),
      ...(held.length ? { heldWeightPct: round(held.reduce((a, s) => a + (heldWeights.get(s) ?? 0), 0), 1), held } : {}),
    };
  });
  rows.sort((a, b) => (b.median20d ?? -Infinity) - (a.median20d ?? -Infinity));
  const asOf = lastSession();
  if (!cachedDataOnly() && asOf !== "unknown") {
    const file = join(dir, `${asOf}.json`);
    // Keep the first observed basket for a session; intraday edits cannot rewrite that history.
    if (!existsSync(file)) writeFileSync(file, JSON.stringify({ asOf, memberships: Object.fromEntries(keys.map((k) => [k, [...new Set(u.universes[k])].sort()])),
      results: rows.map((r) => ({ theme: r.theme, constituents: r.constituents, pctAbove50d: r.pctAbove50d, pctAbove200d: r.pctAbove200d })) }));
  }
  return { asOf: lastSession(), themes: rows, excludedStale: allMembers.length - stats.size,
    ...(u.builtAt ? { membership: { builtAt: u.builtAt, method: u.membershipMethod, unsupportedThemes: u.unsupportedThemes } } : {}) };
}


/** Keep comparable denominators and opportunity changes; membership lists are on request. */
export function themePresentation(view: ReturnType<typeof themeView>, args: { theme?: string; detail?: boolean; limit?: number; offset?: number } = {}) {
  const rows = args.theme ? view.themes.filter((t) => t.theme.toLowerCase() === args.theme!.toLowerCase()) : view.themes;
  const offset = args.offset ?? 0, limit = args.limit ?? 8;
  const change = (c: ThemeRow["changes1w"]) => {
    const breadth = (b: typeof c.above50d) => {
      const { constituents, excluded, newlyAbove, newlyBelow, ...base } = b;
      return { ...base, excludedCount: excluded.length, newlyAboveCount: newlyAbove.length, newlyBelowCount: newlyBelow.length,
        newlyAbove: newlyAbove.slice(0, 5), newlyBelow: newlyBelow.slice(0, 5) };
    };
    const { addedMembers, removedMembers, highsExcluded, newlyMakingHighs, ...base } = c;
    return { ...base, above50d: breadth(c.above50d), above200d: breadth(c.above200d),
      addedMemberCount: addedMembers.length, removedMemberCount: removedMembers.length, highsExcludedCount: highsExcluded.length,
      newlyMakingHighsCount: newlyMakingHighs.length, newlyMakingHighs: newlyMakingHighs.slice(0, 5) };
  };
  const themes = rows.slice(offset, offset + limit).map((r) => {
    if (args.detail) return r;
    const { constituents, changes1w, changes4w, ...base } = r;
    return { ...base, changes1w: change(changes1w), changes4w: change(changes4w) };
  });
  return { themes, presentation: { detail: args.detail ?? false, totalThemes: view.themes.length, matchingThemes: rows.length, returnedThemes: themes.length,
    offset, limit, nextOffset: offset + themes.length < rows.length ? offset + themes.length : null,
    summarized: args.detail ? "None; full comparable constituent and exclusion lists for returned themes." : "Constituent/exclusion and added/removed member lists replaced by counts; up to five newly above/below and new-high members per period (counts show totals). Comparable denominators, dated breadth changes and membership basis unchanged.",
    request: "Use offset/limit for remaining themes in raw median-return order; sectors({theme:<exact returned label>, detail:true}) returns every constituent, exclusion, membership change and new-high member." } };
}

/** Themes a symbol belongs to (labels). */
export function themesOf(symbol: string): string[] {
  const u = loadThemes();
  return Object.entries(u.universes)
    .filter(([k, members]) => !SKIP.has(k) && members.includes(symbol))
    .map(([k]) => u.universeMeta?.[k]?.label ?? k);
}

/** Raw return ranks, today’s members restated; no blended strength score. */
export function themeRanks(themes:{theme:string;constituents:string[]}[],histories:Map<string,Bar[]>,sessions:string[],trail=false) {
 const indexed=new Map([...histories].map(([s,bs])=>[s,new Map(bs.filter(b=>b.complete!==false).map(b=>[b.date,b.close]))]));
 const at=(offset:number)=>{
  const end=sessions.length-1-offset,window=sessions.slice(end-20,end+1);
  const rows=themes.map(t=>{
   const returns=window.length===21?t.constituents.flatMap(s=>{const by=indexed.get(s),xs=window.map(d=>by?.get(d));return xs.every(x=>x!==undefined&&x>0)?[(xs.at(-1)!/xs[0]!-1)*100]:[];}):[];
   return {theme:t.theme,value:median(returns)};
  }).filter((r):r is {theme:string;value:number}=>r.value!==undefined).sort((a,b)=>b.value-a.value||a.theme.localeCompare(b.theme));
  return new Map(rows.map((r,i)=>[r.theme,{rank:i+1,value:r.value}]));
 };
 const current=at(0),week=at(5),history=trail?Array.from({length:Math.min(20,sessions.length)},(_,i)=>({date:sessions.at(-20+i),ranks:at(19-i)})):[];
 return new Map(themes.map(t=>[t.theme,{rank:current.get(t.theme)?.rank,rank1wAgo:week.get(t.theme)?.rank,rankChange1w:current.has(t.theme)&&week.has(t.theme)?week.get(t.theme)!.rank-current.get(t.theme)!.rank:undefined,rankBasis:'current members restated',...(trail?{rankTrail:history.filter(h=>h.date&&h.ranks.has(t.theme)).map(h=>({date:h.date!,rank:h.ranks.get(t.theme)!.rank}))}:{})}]));
}

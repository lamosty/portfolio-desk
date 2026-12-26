import { BREADTH_WINDOWS, STRENGTH_PARTS, THEME_STRENGTH_METHOD, type StrengthBasket, type StrengthRow, type ThemeStrengthSnapshot } from "./theme-strength";
import type { ThemeStrengthObservation } from "../data/theme-strength-observations";
import { settledUSSessionDate } from "../data/volume";

const round = (n: number, digits = 2) => Math.round(n * 10 ** digits) / 10 ** digits;
const object = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const count = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
export const themeStrengthDate = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v;
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(text);
const unique = (xs: string[]) => new Set(xs).size === xs.length;
/** Object key order is not formula or identity. Array order remains meaningful. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (object(v)) return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  return JSON.stringify(v);
}
const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);
const sameSet = (a: string[], b: string[]) => same([...a].sort(), [...b].sort());
const assert = (ok: unknown) => { if (!ok) throw new Error("Saved theme history is malformed or inconsistent; observed changes are unavailable. No history was changed."); };
const nullableText = (v: unknown) => v === null || text(v);
const memberIdentity = (m: StrengthBasket["members"][number]) => ({ id: m.id, symbol: m.symbol,
  ...(m.identity ? { identity: { sourceSymbol: m.identity.sourceSymbol, venue: m.identity.venue, currency: m.identity.currency, kind: m.identity.kind, status: m.identity.status } } : {}) });
const membership = (b: StrengthBasket) => canonical({ type: b.membershipType, members: b.members.map(memberIdentity).sort((a, c) => a.id.localeCompare(c.id)) });
const eligible = (b: StrengthBasket) => b.rows.filter(r => r.score !== null).map(r => canonical(memberIdentity(r))).sort();

function validateRow(r: unknown): asserts r is StrengthRow {
  assert(object(r)); const row = r as StrengthRow;
  assert(row.close === null || finite(row.close) && row.close > 0);
  assert(object(row.metrics) && object(row.percentiles) && object(row.aboveSma) && object(row.missing) && Object.values(row.missing).every(text));
  assert(STRENGTH_PARTS.every(k => row.metrics[k] === null || finite(row.metrics[k])));
  assert(STRENGTH_PARTS.every(k => row.percentiles[k] === null || finite(row.percentiles[k]) && row.percentiles[k]! >= 0 && row.percentiles[k]! <= 100));
  assert(BREADTH_WINDOWS.every(k => row.aboveSma[k] === null || typeof row.aboveSma[k] === "boolean"));
  if (row.close === null) assert(STRENGTH_PARTS.every(k => row.metrics[k] === null) && BREADTH_WINDOWS.every(k => row.aboveSma[k] === null) && text(row.missing.close));
  else assert(STRENGTH_PARTS.every(k => row.metrics[k] !== null || text(row.missing[k])));
  assert((row.metrics.pctFromSma50 === null) === (row.aboveSma[50] === null) && (row.metrics.pctFromSma200 === null) === (row.aboveSma[200] === null));
  const complete = STRENGTH_PARTS.every(k => finite(row.metrics[k]));
  assert(complete ? finite(row.score) && row.score >= 0 && row.score <= 100 && count(row.rank) && row.rank! > 0 && row.close !== null && STRENGTH_PARTS.every(k => finite(row.percentiles[k]))
    : row.score === null && row.rank === null && STRENGTH_PARTS.every(k => row.percentiles[k] === null));
}

/** Unit 1 protects the immutable files. Reads also verify their internal contracts
 * before using any stored rank or score in a subtraction. Never salvage or skip
 * an invalid observation: that could silently jump across a broken daily pair. */
export function validateThemeStrengthObservation(value: unknown): asserts value is ThemeStrengthObservation {
  assert(object(value) && value.version === 1 && typeof value.observedAt === "string" && /(?:Z|[+-]\d{2}:\d{2})$/.test(value.observedAt) && Number.isFinite(Date.parse(value.observedAt)));
  const o = value as ThemeStrengthObservation, s = o.snapshot;
  assert(object(s) && themeStrengthDate(s.asOfDate) && themeStrengthDate(s.settledThrough) && s.asOfDate! <= s.settledThrough && s.settledThrough <= settledUSSessionDate(o.observedAt));
  assert(object(s.method) && text(s.method.version) && Array.isArray(s.method.parts) && s.method.parts.length === 5
    && sameSet(s.method.parts.map(p => p.name), [...STRENGTH_PARTS]) && s.method.parts.every(p => finite(p.weight) && p.weight > 0)
    && [s.method.formula, s.method.rounding, s.method.windows, s.method.breadth].every(text));
  assert(strings(s.sessions) && s.sessions.length <= 200 && unique(s.sessions) && s.sessions.every(themeStrengthDate) && same(s.sessions, [...s.sessions].sort()) && s.sessions.at(-1) === s.asOfDate);
  assert(text(s.calendarBasis) && strings(s.warnings) && strings(s.comparisonCohort) && unique(s.comparisonCohort) && Array.isArray(s.rankings) && Array.isArray(s.baskets));
  for (const r of s.rankings) { assert(object(r) && text(r.symbol)); validateRow(r); }
  assert(unique(s.rankings.map(r => r.symbol)));
  const ranked = s.rankings.filter(r => r.score !== null).sort((a, b) => b.score! - a.score! || a.symbol.localeCompare(b.symbol));
  assert(ranked.every((r, i) => r.rank === i + 1) && sameSet(s.comparisonCohort, ranked.map(r => r.symbol)));
  const c = s.coverage;
  assert(object(c) && c.inputSymbols === s.rankings.length && c.observedSymbols === s.rankings.filter(r => r.close !== null).length && c.observedSymbols > 0
    && c.rankedSymbols === ranked.length && finite(c.minCoverageFraction) && c.minCoverageFraction > 0 && c.minCoverageFraction <= 1
    && c.selectedCoveragePct === round(c.observedSymbols / c.inputSymbols * 100) && text(c.selection));
  // Only the known formula can be recalculated here. A different, well-formed
  // formula stays readable but cannot produce observed changes in this version.
  if (same(s.method, THEME_STRENGTH_METHOD)) {
    for (const part of STRENGTH_PARTS) {
      const sorted = [...ranked].sort((a, b) => a.metrics[part]! - b.metrics[part]!);
      for (let i = 0; i < sorted.length;) {
        let end = i + 1; while (end < sorted.length && sorted[end]!.metrics[part] === sorted[i]!.metrics[part]) end++;
        const p = sorted.length === 1 ? 50 : (i + end - 1) / 2 / (sorted.length - 1) * 100;
        for (let j = i; j < end; j++) assert(Math.abs(sorted[j]!.percentiles[part]! - p) < 1e-9);
        i = end;
      }
    }
    assert(ranked.every(r => r.score === round(STRENGTH_PARTS.reduce((n, k) => n + r.percentiles[k]!, 0) / 5)));
  }
  const bySymbol = new Map(s.rankings.map(r => [r.symbol, r]));
  for (const b of s.baskets) {
    assert(object(b) && text(b.key) && text(b.label) && ["issuer", "fixed", "desk-curated", "favorites"].includes(b.membershipType)
      && nullableText(b.scopeNote) && nullableText(b.unavailableReason) && strings(b.warnings) && Array.isArray(b.members) && Array.isArray(b.rows) && Array.isArray(b.sources));
    for (const m of b.members) assert(object(m) && text(m.id) && text(m.label) && nullableText(m.symbol) && (m.identity === undefined || object(m.identity)));
    assert(unique(b.members.map(m => m.id)) && b.rows.length === b.members.length && b.memberCount === b.members.length);
    for (const source of b.sources) assert(object(source) && text(source.etf) && themeStrengthDate(source.asOf) && typeof source.sourceUrl === "string" && source.sourceUrl.startsWith("https://") && object(source.excluded) && Object.values(source.excluded).every(count));
    b.rows.forEach((r, i) => {
      validateRow(r); assert(same(memberIdentity(r), memberIdentity(b.members[i]!)));
      const global = r.symbol ? bySymbol.get(r.symbol) : undefined;
      if (r.symbol) assert(global);
      if (global) for (const key of ["rank", "score", "close", "metrics", "percentiles", "aboveSma", "missing"] as const) assert(same(r[key], global[key]));
      else assert(r.rank === null && r.score === null && r.close === null && STRENGTH_PARTS.every(k => r.metrics[k] === null) && BREADTH_WINDOWS.every(k => r.aboveSma[k] === null));
    });
    const rows = b.rows.filter(r => r.score !== null).sort((a, c) => c.score! - a.score! || a.symbol!.localeCompare(c.symbol!));
    const scores = rows.map(r => r.score!).sort((a, c) => a - c), n = scores.length, mid = Math.floor(n / 2);
    assert(b.observedMemberCount === b.rows.filter(r => r.close !== null).length && b.rankedMemberCount === n
      && b.avgScore === (n ? round(scores.reduce((a, c) => a + c, 0) / n) : null)
      && b.medianScore === (n ? round(n % 2 ? scores[mid]! : (scores[mid - 1]! + scores[mid]!) / 2) : null)
      && same(b.leaders, rows.slice(0, 3).map(r => r.symbol)) && same(b.laggards, rows.slice(-3).reverse().map(r => r.symbol)) && object(b.breadth));
    for (const w of BREADTH_WINDOWS) {
      const breadth = b.breadth[w], above = b.rows.filter(r => r.aboveSma[w] === true).length, eligible = b.rows.filter(r => r.aboveSma[w] !== null).length;
      assert(object(breadth) && breadth.above === above && breadth.eligible === eligible && breadth.total === b.memberCount && breadth.pct === (eligible ? round(above / eligible * 100, 1) : null));
    }
  }
  assert(unique(s.baskets.map(b => b.key)));
  const ordered = s.baskets.filter(b => b.avgScore !== null).sort((a, b) => b.avgScore! - a.avgScore! || a.key.localeCompare(b.key));
  assert(ordered.every((b, i) => b.rank === i + 1) && s.baskets.filter(b => b.avgScore === null).every(b => b.rank === null));
  assert(sameSet([...bySymbol.keys()], [...new Set(s.baskets.flatMap(b => b.members.flatMap(m => m.symbol ? [m.symbol] : [])))]));
}

export type StrengthChange = {
  status: "comparable" | "unavailable"; reason: string | null; rankReason: string | null;
  latestDate: string | null; previousDate: string | null;
  latestRank: number | null; previousRank: number | null; rankImprovement: number | null;
  latestScore: number | null; previousScore: number | null; scoreDelta: number | null;
};
export function unavailableStrengthChange(reason: string, latestDate: string | null, previousDate: string | null): StrengthChange {
  return { status: "unavailable", reason, rankReason: reason, latestDate, previousDate, latestRank: null, previousRank: null, rankImprovement: null, latestScore: null, previousScore: null, scoreDelta: null };
}
export function strengthComparisonReason(latest: ThemeStrengthSnapshot, previous: ThemeStrengthSnapshot, scope: "observed" | "current" = "observed"): string | null {
  const between = scope === "current" ? "between the current cache and the latest saved observation" : "between observations";
  if (!same(latest.method, previous.method)) return `The strength formula changed ${between}.`;
  if (!same(latest.method, THEME_STRENGTH_METHOD)) return "The saved strength formula is not supported by this reader.";
  if (!sameSet(latest.comparisonCohort, previous.comparisonCohort)) return `The complete global comparison cohort changed ${between}.`;
  if (!latest.comparisonCohort.length) return "A complete comparison cohort is unavailable in both inputs.";
  return null;
}
function basketReason(latest: StrengthBasket, previous: StrengthBasket | undefined): string | null {
  if (!previous) return "This basket has no prior observation.";
  if (membership(latest) !== membership(previous)) return "Basket membership changed between observations.";
  if (!same(eligible(latest), eligible(previous))) return "The basket's eligible ranked members changed between observations.";
  if (latest.avgScore === null || previous.avgScore === null) return latest.unavailableReason ?? previous.unavailableReason ?? "The basket has no complete ranked members in one or both observations.";
  return null;
}
function change(latest: number, previous: number, latestRank: number | null, previousRank: number | null, latestDate: string, previousDate: string, rankReason: string | null): StrengthChange {
  return { status: "comparable", reason: null, rankReason, latestDate, previousDate, latestRank, previousRank,
    rankImprovement: rankReason || latestRank === null || previousRank === null ? null : previousRank - latestRank,
    latestScore: latest, previousScore: previous, scoreDelta: round(latest - previous) };
}

/** The caller selects adjacent saved sessions, never a mutable recomputation. */
export function compareThemeStrengthObservations(latest: ThemeStrengthObservation, previous?: ThemeStrengthObservation) {
  validateThemeStrengthObservation(latest); if (previous) validateThemeStrengthObservation(previous);
  const l = latest.snapshot, p = previous?.snapshot, latestDate = l.asOfDate!, previousDate = p?.asOfDate ?? null;
  if (previous && previousDate! >= latestDate) throw new Error("Saved theme observation dates must be distinct and ordered.");
  const reason = !p ? "Only one saved observation is available; a later session is required for observed changes."
    : previousDate !== l.sessions.at(-2) ? "The immediately preceding expected session has no saved observation."
    : strengthComparisonReason(l, p);
  const prev = new Map(p?.baskets.map(b => [b.key, b]));
  const rankedBaskets = (s: ThemeStrengthSnapshot) => s.baskets.filter(b => b.rank !== null).map(b => b.key);
  // Another basket can displace this basket's rank even when its own strength is
  // unchanged. Basket score changes and basket rank changes have separate gates.
  const rankReason = !p || !sameSet(rankedBaskets(l), rankedBaskets(p)) ? "The set of ranked baskets changed between observations."
    : l.baskets.filter(b => b.rank !== null).some(b => basketReason(b, prev.get(b.key))) ? "A competing ranked basket changed membership or eligible ranked members." : null;
  return { latestDate, previousDate, latestObservedAt: latest.observedAt, previousObservedAt: previous?.observedAt ?? null,
    comparison: { status: reason ? "unavailable" as const : "comparable" as const, reason, latestCohortCount: l.comparisonCohort.length, previousCohortCount: p?.comparisonCohort.length ?? null },
    baskets: l.baskets.map(b => {
      const old = prev.get(b.key), why = reason ?? basketReason(b, old);
      const basketChange = why ? unavailableStrengthChange(why, latestDate, previousDate) : change(b.avgScore!, old!.avgScore!, b.rank, old!.rank, latestDate, previousDate!, rankReason);
      const oldRows = new Map(old?.rows.map(r => [r.id, r]));
      return { key: b.key, change: basketChange, members: b.rows.map(r => {
        const before = oldRows.get(r.id), missing = why ?? (r.score === null || before?.score == null ? "This member has no complete rank in one or both observations." : null);
        return { id: r.id, change: missing ? unavailableStrengthChange(missing, latestDate, previousDate) : change(r.score!, before!.score!, r.rank, before!.rank, latestDate, previousDate!, null) };
      }) };
    }) };
}

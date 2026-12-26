import { config } from "../config";
import { computeThemeStrength } from "../calc/theme-strength";
import { historyBars } from "./bars";
import { loadThemeStrengthMemberships } from "./theme-strength-membership";

/** Projection only: daily stores and the guarded Favorites reader. This module
 * imports no account, quote, options, broker or provider acquisition path. */
export function buildThemeStrength(now = new Date().toISOString()) {
  const membership = loadThemeStrengthMemberships();
  const symbols = [...new Set(membership.baskets.flatMap(b => b.members.flatMap(m => m.symbol ? [m.symbol] : [])))];
  return { ...computeThemeStrength({ baskets: membership.baskets, histories: new Map(symbols.map(s => [s, historyBars(s)])), calendarBars: historyBars(config().benchmark), now }),
    membershipBuiltAt: membership.builtAt, membershipMethod: membership.membershipMethod, calendarSymbol: config().benchmark };
}

/** Safe to print or publish: never includes Favorites identities, labels, inputs,
 * members, source transcription or security-level prices. */
export function themeStrengthCoverage(snapshot: ReturnType<typeof buildThemeStrength>) {
  return { asOfDate: snapshot.asOfDate, settledThrough: snapshot.settledThrough, membershipBuiltAt: snapshot.membershipBuiltAt,
    formula: snapshot.method.version, calendarSymbol: snapshot.calendarSymbol, calendarBasis: snapshot.calendarBasis,
    coverage: { ...snapshot.coverage, missingSymbols: undefined }, basketSlots: snapshot.baskets.length, warnings: snapshot.warnings,
    baskets: snapshot.baskets.map(b => ({ key: b.key, label: b.label, membershipType: b.membershipType, unavailableReason: b.unavailableReason,
      members: b.memberCount, observed: b.observedMemberCount, ranked: b.rankedMemberCount, breadth: b.breadth,
      sourceDates: b.sources.map(s => ({ fund: s.etf, asOf: s.asOf, ...(s.rawAsOf ? { rawAsOf: s.rawAsOf } : {}), sourceUrl: s.sourceUrl, excluded: s.excluded, ...(s.sourceRows ? { sourceRows: s.sourceRows } : {}) })),
      warnings: b.warnings })) };
}

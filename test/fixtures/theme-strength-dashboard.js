// Entirely synthetic: no private universe, runtime Favorites or account input.
const parts = ["return20dPct", "return60dPct", "return120dPct", "pctFromSma50", "pctFromSma200"];
export const currentReason = "The complete scored cohort changed; current and saved values are not comparable.";
export function dashboardFixture({ view = "current", date, basket, offset = 0, limit = 100, mode = "comparable" } = {}) {
  const observed = view === "observed", one = mode === "one", session = observed ? date || (one ? "2026-11-30" : "2026-12-02") : "2026-11-30";
  const noChange = { status: "unavailable", reason: one ? "Only one saved observation is available; a later session is required for observed changes." : currentReason,
    rankReason: currentReason, latestDate: session, previousDate: observed && !one ? "2026-12-01" : null, latestRank: null, previousRank: null, rankImprovement: null, latestScore: null, previousScore: null, scoreDelta: null };
  const change = observed && !one ? { status: "comparable", reason: null, rankReason: null, latestDate: session, previousDate: "2026-12-01", latestRank: 1, previousRank: 4, rankImprovement: 3, latestScore: 65, previousScore: 61.75, scoreDelta: 3.25 } : noChange;
  const baskets = Array.from({ length: 31 }, (_, n) => {
    const count = n === 0 ? 107 : n === 1 ? 0 : 3;
    return { key: `synthetic-${n}`, label: n === 0 ? "Synthetic broad technology" : n === 1 ? "Synthetic future source" : n === 2 ? "Synthetic curated optics" : `Synthetic theme ${n + 1}`,
      membershipType: n === 2 ? "desk-curated" : "issuer", scopeNote: n === 0 ? "Broad technology proxy; this includes companies outside specialist optical suppliers." : n === 2 ? "Desk-curated optical networking and fiber businesses." : null,
      sources: n === 2 ? [] : [{ issuer: "Synthetic issuer", etf: "SYN", sourceUrl: "https://example.invalid/holdings", asOf: "2026-11-27", retrievedAt: "2026-11-30T12:00:00Z", rawAsOf: "2026-11-30", sourceRows: 120, excluded: { foreign: 10, cash: 3 }, identityPolicy: "Synthetic literal US equity subset." }],
      warnings: n === 3 ? ["Synthetic source refresh failed; retained dated membership."] : [], unavailableReason: n === 1 ? "Synthetic official source is unavailable." : null,
      rank: n === 1 ? null : n === 0 ? 1 : n, avgScore: n === 1 ? null : 65 - n, medianScore: n === 1 ? null : 65 - n,
      memberCount: count, observedMemberCount: n === 0 ? 106 : count, rankedMemberCount: n === 0 ? 105 : count,
      leaders: count ? ["SYNAA", "SYNAB", "SYNAC"] : [], laggards: count ? ["SYNZX", "SYNZY"] : [],
      breadth: Object.fromEntries([10, 20, 50, 100, 200].map((w, i) => [w, { above: count === 107 ? 50 - i * 5 : count ? 1 : 0, eligible: count === 107 ? 100 - i : count, total: count, pct: count === 107 ? +(100 * (50 - i * 5) / (100 - i)).toFixed(1) : count ? 33.3 : null }])),
      change: observed && !one ? { ...change, latestScore: 65 - n, previousScore: 61.75 - n, latestRank: n === 0 ? 1 : n, previousRank: (n === 0 ? 1 : n) + 3, ...(n === 2 ? { rankImprovement: null, rankReason: "A competing basket changed membership." } : {}) } : change };
  });
  const common = { available: true, view, basis: observed ? "immutable_saved_observation" : "current_cached_recomputation", asOfDate: session,
    observedAt: observed ? `${session}T22:30:00Z` : null,
    history: { status: "available", snapshotCount: observed && !one ? 2 : 1, reason: one ? noChange.reason : null, latestDate: observed && !one ? "2026-12-02" : "2026-11-30", previousDate: observed && !one ? "2026-12-01" : null },
    context: { settledThrough: session, calendarBasis: "Verified synthetic US regular sessions", method: { formula: "Equal mean of five percentile parts: 20-, 60- and 120-session returns and distance from the 50- and 200-session averages. Higher is stronger; not a forecast.", rounding: "Tied scores retain deterministic ranks.", windows: "Every expected daily close is required.", breadth: "Above own average among eligible members; total membership retained." },
      coverage: { inputSymbols: 200, observedSymbols: observed && one ? 160 : 180, rankedSymbols: observed && one ? 149 : 173, selectedCoveragePct: observed && one ? 80 : 90, minCoverageFraction: .95, selection: "highest coverage; newest tie" },
      warnings: ["Synthetic fallback: no session meets the requested coverage threshold; selected the highest-coverage session."] },
    comparison: { status: observed && !one ? "comparable" : "unavailable", reason: observed && !one ? null : noChange.reason, latestCohortCount: observed && !one ? 173 : 149, previousCohortCount: observed && !one ? 173 : null },
    changeDates: { previousDate: observed && !one ? "2026-12-01" : null, latestDate: session },
    ...(!observed ? { versusLatestSaved: { savedDate: "2026-11-30", currentCohortCount: 173, savedCohortCount: 149, formulaAndCohortReason: currentReason } } : {}) };
  if (mode === "invalid") {
    common.history = { ...common.history, status: "invalid", reason: "Saved theme history is malformed or unreadable; no observation was skipped or changed." };
    if (observed) return { ...common, available: false, reason: common.history.reason, rows: [], total: 0, returned: 0, offset, limit, nextOffset: null };
  }
  if (date === "2026-12-03") return { ...common, available: false, reason: "No saved observation exists for the requested session.", rows: [], total: 0, returned: 0, offset, limit, nextOffset: null };
  const b = baskets.find(b => b.key === basket);
  const members = b ? Array.from({ length: b.memberCount }, (_, n) => ({ id: `synthetic-member-${n}`, symbol: n === 106 ? null : `SYN${String.fromCharCode(65 + Math.floor(n / 26))}${String.fromCharCode(65 + n % 26)}`,
    label: n === 105 ? "Synthetic incomplete history" : n === 106 ? "Synthetic unrouted identity" : `Synthetic company ${n + 1}`,
    score: n >= 105 ? null : 65, rank: n >= 105 ? null : n + 1, close: n === 106 ? null : 123.45,
    reason: n === 106 ? "Synthetic listing venue is unverified." : "Synthetic business scope explanation.", sourceUrl: "https://example.invalid/company",
    metrics: Object.fromEntries(parts.map((p, i) => [p, n === 106 || n === 105 && [2, 4].includes(i) ? null : [12.34, -5.67, 28.9, 3.21, 14.56][i]])),
    percentiles: Object.fromEntries(parts.map((p, i) => [p, n >= 105 ? null : 55 + i * 5])),
    missing: n === 105 ? { return120dPct: "Missing expected close on 2026-09-11.", pctFromSma200: "Only 140 complete sessions are available." } : n === 106 ? { close: "No verified daily-history route for this identity." } : {},
    aboveSma: { 10: n === 106 ? null : true, 20: n === 106 ? null : false, 50: n === 106 ? null : true, 100: n === 106 ? null : true, 200: n >= 105 ? null : false },
    change: n >= 105 ? { ...noChange, reason: "This member has no complete rank in one or both observations." } : n === 1 && observed && !one ? { ...change, rankImprovement: -1, scoreDelta: -1.5, previousRank: 1, latestRank: 2, previousScore: 66.5, latestScore: 65 } : { ...change, ...(observed && !one ? { latestRank: n + 1, previousRank: n + 4 } : {}) } })) : [];
  const all = b ? members : baskets, rows = all.slice(offset, offset + limit);
  return { ...common, kind: b ? "members" : "basket_summaries", ...(b ? { basket: b } : { sessions: [], comparisonCohort: [] }), rows, total: all.length, returned: rows.length, offset, limit, nextOffset: offset + limit < all.length ? offset + limit : null };
}

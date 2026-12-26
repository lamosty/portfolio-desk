import { ownTerms } from "../config";
import { GLOBAL_X_OFF } from "./etf-holdings";
import { globalXMembership, themeETFConfig } from "./theme-strength-membership";
import { compareThemeStrengthObservations, strengthComparisonReason, themeStrengthDate, unavailableStrengthChange, validateThemeStrengthObservation } from "../calc/theme-strength-history";
import type { ThemeStrengthSnapshot } from "../calc/theme-strength";
import { withCachedData } from "./access";
import { buildThemeStrength } from "./theme-strength";
import { readThemeStrengthObservations, type ThemeStrengthObservation } from "./theme-strength-observations";

export type ThemeStrengthReadArgs = { view?: "current" | "observed"; date?: string; basket?: string; offset?: number; limit?: number };
function argumentsFor(args: ThemeStrengthReadArgs) {
  if (args.view !== undefined && !["current", "observed"].includes(args.view) || args.date !== undefined && (!themeStrengthDate(args.date) || args.view !== "observed")
    || args.basket !== undefined && !/^[a-zA-Z0-9_-]{1,64}$/.test(args.basket)
    || args.offset !== undefined && (!Number.isSafeInteger(args.offset) || args.offset < 0)
    || args.limit !== undefined && (!Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > 100))
    throw new Error("Invalid theme strength arguments. Use current or observed view, an observed date only with observed view, an exact basket key, offset >= 0 and limit 1–100.");
  return { ...args, view: args.view ?? "current", offset: args.offset ?? 0, limit: args.limit ?? (args.basket ? 50 : 10) };
}

/** HTTP and MCP share argument meaning; GET never accepts a refresh/capture knob. */
export function themeStrengthQuery(params: URLSearchParams): ThemeStrengthReadArgs {
  const allowed = new Set(["view", "date", "basket", "offset", "limit"]);
  for (const key of params.keys()) if (!allowed.has(key) || params.getAll(key).length !== 1) throw new Error("Unknown or repeated theme strength argument.");
  const integer = (key: string) => {
    if (!params.has(key)) return undefined;
    const value = params.get(key)!;
    if (!/^\d+$/.test(value)) throw new Error("Theme strength pagination requires whole nonnegative numbers.");
    return Number(value);
  };
  return argumentsFor({ ...(params.has("view") ? { view: params.get("view") as ThemeStrengthReadArgs["view"] } : {}),
    ...(params.has("date") ? { date: params.get("date")! } : {}), ...(params.has("basket") ? { basket: params.get("basket")! } : {}),
    offset: integer("offset"), limit: integer("limit") });
}

type Dependencies = { build?: () => ThemeStrengthSnapshot; read?: () => ThemeStrengthObservation[] };
/** Cache projection only. The current view is explicitly a mutable recomputation;
 * only the observed view subtracts adjacent immutable saved observations. Reads
 * never capture, refresh membership, read accounts or call a provider. */
export function readThemeStrength(args: ThemeStrengthReadArgs = {}, deps: Dependencies = {}) {
  const a = argumentsFor(args);
  return withCachedData(() => {
    let observations: ThemeStrengthObservation[] = [], invalid = false;
    try {
      observations = (deps.read ?? readThemeStrengthObservations)();
      for (let i = 0; i < observations.length; i++) {
        validateThemeStrengthObservation(observations[i]);
        if (i && observations[i - 1]!.snapshot.asOfDate! >= observations[i]!.snapshot.asOfDate!) throw new Error();
      }
    } catch { invalid = true; observations = []; }
    const latest = observations.at(-1), index = a.date ? observations.findIndex(o => o.snapshot.asOfDate === a.date) : observations.length - 1;
    const selected = a.view === "observed" ? observations[index] : undefined;
    const previous = a.view === "observed" ? observations[index - 1] : observations.at(-2);
    // A stored rank includes the whole saved cohort. Removing the basket from
    // the table would still expose its effect on every other percentile.
    const restricted = ownTerms("global-x") ? undefined : themeETFConfig();
    const withheld = (o?: ThemeStrengthObservation) => !!restricted && !!o?.snapshot.baskets.some(b =>
      (b.members.length > 0 || b.sources.length > 0) && globalXMembership(restricted, b.membershipType === "issuer" ? b.key : "", b.sources));
    const previousHeld = withheld(previous), latestHeld = withheld(latest);
    const changes = selected && !withheld(selected) && !previousHeld ? compareThemeStrengthObservations(selected, previous) : undefined;
    const historyReason = invalid ? "Saved theme history is malformed, inconsistent or unreadable; no observation was skipped or changed."
      : !latest ? "No saved theme observations are available."
      : observations.length === 1 ? "Only one saved observation is available; a later session is required for observed changes." : null;
    const history = { status: invalid ? "invalid" : latest ? "available" : "unavailable", reason: historyReason, snapshotCount: invalid ? null : observations.length,
      latestDate: latest?.snapshot.asOfDate ?? null, previousDate: observations.at(-2)?.snapshot.asOfDate ?? null,
      latestObservedAt: latest?.observedAt ?? null, previousObservedAt: observations.at(-2)?.observedAt ?? null };
    const base = { view: a.view, basis: a.view === "observed" ? "immutable_saved_observation" : "current_cached_recomputation", history,
      kind: a.basket ? "members" : "basket_summaries", offset: a.offset, limit: a.limit };
    if (selected && withheld(selected)) return { ...base, available: false, reason: GLOBAL_X_OFF,
      asOfDate: selected.snapshot.asOfDate, observedAt: selected.observedAt, total: 0, returned: 0, nextOffset: null, rows: [] };
    if (a.view === "observed" && !selected) return { ...base, available: false, reason: !invalid && a.date && latest ? "No saved observation exists for the requested session." : historyReason,
      asOfDate: a.date ?? null, observedAt: null, total: 0, returned: 0, nextOffset: null, rows: [] };
    let snapshot: ThemeStrengthSnapshot;
    try { snapshot = selected?.snapshot ?? (deps.build ?? buildThemeStrength)(); }
    catch { throw new Error("Cached theme strength could not be read; no membership refresh, capture or provider request was performed."); }
    const { baskets, rankings: _rankings, sessions, comparisonCohort, ...context } = snapshot;
    const currentReason = (previousHeld || (a.view === "current" && latestHeld)) ? GLOBAL_X_OFF : historyReason ?? "The current cached view is a recomputation. Read observed view for changes between saved sessions.";
    const common = { ...base, available: true, asOfDate: snapshot.asOfDate, observedAt: selected?.observedAt ?? null,
      context, comparison: changes?.comparison ?? { status: "unavailable", reason: currentReason, latestCohortCount: latestHeld ? null : latest?.snapshot.comparisonCohort.length ?? null, previousCohortCount: previousHeld ? null : previous?.snapshot.comparisonCohort.length ?? null },
      changeDates: { latestDate: selected?.snapshot.asOfDate ?? latest?.snapshot.asOfDate ?? null, previousDate: previous?.snapshot.asOfDate ?? null,
        latestObservedAt: selected?.observedAt ?? latest?.observedAt ?? null, previousObservedAt: previous?.observedAt ?? null },
      ...(a.view === "current" ? { versusLatestSaved: { savedDate: latest?.snapshot.asOfDate ?? null, currentCohortCount: comparisonCohort.length,
        savedCohortCount: latestHeld ? null : latest?.snapshot.comparisonCohort.length ?? null, formulaAndCohortReason: latestHeld ? GLOBAL_X_OFF : latest ? strengthComparisonReason(snapshot, latest.snapshot, "current") : historyReason,
        note: "Matching formula and cohort do not establish that repaired cached values equal a saved observation. No current-versus-saved deltas are reported." } } : {}) };
    const summary = (b: ThemeStrengthSnapshot["baskets"][number]) => {
      const { members: _members, rows: _rows, ...s } = b;
      return { ...s, change: changes?.baskets.find(row => row.key === b.key)?.change
        ?? unavailableStrengthChange(currentReason, latest?.snapshot.asOfDate ?? null, previous?.snapshot.asOfDate ?? null) };
    };
    const page = <T>(rows: T[]) => ({ total: rows.length, returned: rows.slice(a.offset, a.offset + a.limit).length,
      nextOffset: a.offset + a.limit < rows.length ? a.offset + a.limit : null, rows: rows.slice(a.offset, a.offset + a.limit) });
    if (a.basket) {
      const basket = baskets.find(b => b.key === a.basket);
      if (!basket) throw new Error("Theme basket not found. Read basket summaries for exact keys.");
      const memberChanges = new Map(changes?.baskets.find(b => b.key === a.basket)?.members.map(m => [m.id, m.change]));
      return { ...common, basket: summary(basket), ...page(basket.rows.map(r => ({ ...r, change: memberChanges.get(r.id)
        ?? unavailableStrengthChange(currentReason, latest?.snapshot.asOfDate ?? null, previous?.snapshot.asOfDate ?? null) }))) };
    }
    // Full expected dates and cohort live once in the summary response; member
    // pages carry only context and the selected basket, never another snapshot.
    return { ...common, sessions, comparisonCohort, ...page(baskets.map(summary)) };
  });
}

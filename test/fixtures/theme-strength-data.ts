import { computeThemeStrength } from "../../src/calc/theme-strength";
import type { ThemeMembership } from "../../src/data/theme-strength-membership";
import type { ThemeStrengthObservation } from "../../src/data/theme-strength-observations";
import { expectedHistorySessions } from "../../src/data/volume";

export const strengthBasket = (key: string, symbols: string[]): ThemeMembership => ({ key, label: `Synthetic ${key}`, membershipType: "fixed", scopeNote: "Synthetic test membership, not a recommendation.",
  sources: [], unavailableReason: null, warnings: [], members: symbols.map(symbol => ({ id: symbol, symbol, label: `Synthetic ${symbol}` })) });

export function strengthObservation(through = "2026-12-01", args: { baskets?: ThemeMembership[]; jolt?: Record<string, number>; missing?: string[]; tied?: boolean } = {}): ThemeStrengthObservation {
  const baskets = args.baskets ?? [strengthBasket("alpha", ["AAA", "BBB"]), strengthBasket("beta", ["CCC"])];
  const dates = expectedHistorySessions([], through, "2026-01-01"), now = `${through}T23:00:00.000Z`;
  const symbols = [...new Set(baskets.flatMap(b => b.members.flatMap(m => m.symbol ? [m.symbol] : [])))].sort();
  const histories = new Map(symbols.map((symbol, n) => [symbol, dates.slice(args.missing?.includes(symbol) ? -40 : 0).map((date, i, xs) => ({ date,
    close: 100 + i * (args.tied ? 1 : n + 1) / 20 + (i === xs.length - 1 ? args.jolt?.[symbol] ?? 0 : 0), complete: true,
    provenance: { source: "synthetic-theme-unit2", currency: "USD", session: "regular", adjustment: "split-adjusted" } }))]));
  const calendarBars = dates.map(date => ({ date, close: 100, complete: true, provenance: { source: "synthetic-calendar", currency: "USD", session: "regular", adjustment: "split-adjusted" } }));
  return { version: 1, observedAt: now, snapshot: computeThemeStrength({ baskets, histories, calendarBars, now }) };
}

export const strengthPair = () => [strengthObservation("2026-12-01", { jolt: { AAA: 80 } }), strengthObservation("2026-12-02", { jolt: { BBB: 100 } })] as const;

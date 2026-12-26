import { expect, test } from "bun:test";
import { compareThemeStrengthObservations, validateThemeStrengthObservation } from "../src/calc/theme-strength-history";
import { strengthBasket, strengthObservation, strengthPair } from "./fixtures/theme-strength-data";

test("one saved session is unavailable; the next uses signed rank and score differences with both dates", () => {
  const [previous, latest] = strengthPair();
  const first = compareThemeStrengthObservations(previous);
  expect(first.previousDate).toBeNull(); expect(first.comparison.reason).toContain("Only one");
  expect(first.baskets.every(b => b.change.scoreDelta === null && b.change.rankImprovement === null)).toBe(true);
  const pair = compareThemeStrengthObservations(latest, previous);
  expect(pair.comparison.status).toBe("comparable"); expect(pair.latestDate).toBe("2026-12-02"); expect(pair.previousDate).toBe("2026-12-01");
  const member = (symbol: string) => pair.baskets.find(b => b.key === "alpha")!.members.find(m => m.id === symbol)!.change;
  expect(member("BBB").rankImprovement).toBeGreaterThan(0); expect(member("BBB").scoreDelta).toBeGreaterThan(0);
  expect(member("AAA").rankImprovement).toBeLessThan(0); expect(member("AAA").scoreDelta).toBeLessThan(0);
  for (const b of pair.baskets) {
    const old = previous.snapshot.baskets.find(x => x.key === b.key)!, current = latest.snapshot.baskets.find(x => x.key === b.key)!;
    expect(b.change.rankImprovement).toBe(old.rank! - current.rank!);
    expect(b.change.scoreDelta).toBe(Math.round((current.avgScore! - old.avgScore!) * 100) / 100);
  }
});

test("ties retain deterministic ranks and zero change, including a singleton cohort", () => {
  const baskets = [strengthBasket("z", ["AAA"]), strengthBasket("a", ["AAA"])];
  const previous = strengthObservation("2026-12-01", { baskets }), latest = strengthObservation("2026-12-02", { baskets });
  const pair = compareThemeStrengthObservations(latest, previous);
  expect(pair.baskets.map(b => [b.key, b.change.latestRank, b.change.scoreDelta, b.change.rankImprovement])).toEqual([["a", 1, 0, 0], ["z", 2, 0, 0]]);
  const members = [strengthBasket("tied", ["BBB", "AAA"])];
  const tied = compareThemeStrengthObservations(strengthObservation("2026-12-02", { baskets: members, tied: true }), strengthObservation("2026-12-01", { baskets: members, tied: true }));
  expect(tied.baskets[0]!.members.map(m => [m.id, m.change.latestRank, m.change.latestScore, m.change.rankImprovement, m.change.scoreDelta])).toEqual([["BBB", 2, 50, 0, 0], ["AAA", 1, 50, 0, 0]]);
});

test("a missing intervening session is unavailable; a weekend needs no extra observation", () => {
  const previous = strengthObservation("2026-12-01"), gap = strengthObservation("2026-12-03");
  expect(compareThemeStrengthObservations(gap, previous).comparison.reason).toContain("preceding expected session has no saved observation");
  const friday = strengthObservation("2026-12-04"), monday = strengthObservation("2026-12-07");
  expect(compareThemeStrengthObservations(monday, friday).comparison.status).toBe("comparable");
  const emptyPrevious = strengthObservation("2026-12-01", { missing: ["AAA", "BBB", "CCC"] });
  const emptyLatest = strengthObservation("2026-12-02", { missing: ["AAA", "BBB", "CCC"] });
  const empty = compareThemeStrengthObservations(emptyLatest, emptyPrevious).comparison;
  expect(empty.status).toBe("unavailable"); expect(empty.reason).toContain("complete comparison cohort");
});

test("changed formula or exact global cohort suppresses every score and rank change", () => {
  const [previous, original] = strengthPair(), latest = structuredClone(original);
  (latest.snapshot.method as { version: string }).version = "different-formula";
  expect(compareThemeStrengthObservations(latest, previous).comparison.reason).toContain("formula changed");
  const changed = strengthObservation("2026-12-02", { baskets: [strengthBasket("alpha", ["AAA", "BBB"]), strengthBasket("beta", ["CCC", "DDD"])] });
  const result = compareThemeStrengthObservations(changed, previous);
  expect(result.comparison.reason).toContain("global comparison cohort changed");
  expect(result.baskets.flatMap(b => [b.change, ...b.members.map(m => m.change)]).every(c => c.scoreDelta === null && c.rankImprovement === null)).toBe(true);
});

test("a changed competing basket suppresses basket rank only; unchanged basket score and member ranks survive", () => {
  const [previous] = strengthPair();
  const latest = strengthObservation("2026-12-02", { baskets: [strengthBasket("alpha", ["AAA", "BBB"]), strengthBasket("beta", ["CCC", "AAA"])], jolt: { BBB: 100 } });
  const result = compareThemeStrengthObservations(latest, previous), alpha = result.baskets.find(b => b.key === "alpha")!, beta = result.baskets.find(b => b.key === "beta")!;
  expect(result.comparison.status).toBe("comparable");
  expect(alpha.change.status).toBe("comparable"); expect(alpha.change.scoreDelta).not.toBeNull();
  expect(alpha.change.rankImprovement).toBeNull(); expect(alpha.change.rankReason).toContain("competing ranked basket");
  expect(alpha.members.every(m => m.change.rankImprovement !== null)).toBe(true);
  expect(beta.change.reason).toContain("membership changed"); expect(beta.change.scoreDelta).toBeNull();
});

test("new ranked basket or changed eligible membership blocks rank comparability", () => {
  const [previous] = strengthPair();
  const newBasket = strengthObservation("2026-12-02", { baskets: [...previous.snapshot.baskets, strengthBasket("new", ["AAA"])] });
  const alpha = compareThemeStrengthObservations(newBasket, previous).baskets.find(b => b.key === "alpha")!.change;
  expect(alpha.scoreDelta).not.toBeNull(); expect(alpha.rankImprovement).toBeNull(); expect(alpha.rankReason).toContain("set of ranked baskets");
  const missing = strengthObservation("2026-12-02", { missing: ["BBB"] });
  expect(compareThemeStrengthObservations(missing, previous).comparison.reason).toContain("cohort changed");
});

test("changed Favorites identity is membership change even when its routed ticker stays the same", () => {
  const basket = strengthBasket("favorites", ["AAA"]); basket.membershipType = "favorites";
  basket.members[0]!.identity = { id: "AAA", label: "Synthetic", sourceSymbol: "AAA", symbol: "AAA", kind: "stock", venue: "US", currency: "USD", status: "supported", reason: "Synthetic" };
  const previous = strengthObservation("2026-12-01", { baskets: [basket] });
  const changed = structuredClone(basket); changed.members[0]!.identity!.venue = "NYSE";
  const latest = strengthObservation("2026-12-02", { baskets: [changed] });
  expect(compareThemeStrengthObservations(latest, previous).baskets[0]!.change.reason).toContain("membership changed");
});

test("malformed, duplicated or inconsistent stored rows never yield plausible observed changes", () => {
  const [, valid] = strengthPair();
  const mutations: ((o: any) => void)[] = [
    o => { o.snapshot.rankings[0].rank = "1"; }, o => { o.snapshot.rankings[0].score = 999; },
    o => { o.snapshot.rankings[0].metrics.return20dPct = null; }, o => { o.snapshot.rankings[0].percentiles.return20dPct = 47; },
    o => { o.snapshot.comparisonCohort.push(o.snapshot.comparisonCohort[0]); }, o => { o.snapshot.comparisonCohort.pop(); },
    o => { o.snapshot.baskets[0].rows[0].score = 12; }, o => { o.snapshot.baskets[0].avgScore = 25; },
    o => { o.snapshot.baskets[0].breadth[50].eligible++; }, o => { o.snapshot.baskets[0].members.pop(); },
    o => { o.snapshot.baskets[0].rank = 20; }, o => { o.snapshot.baskets[0].rows[0].rank = null; },
    o => { o.snapshot.coverage.rankedSymbols++; }, o => { o.snapshot.sessions.reverse(); },
    o => { o.observedAt = "2026-11-01T23:00:00Z"; }, o => { o.snapshot.asOfDate = "2026-02-30"; },
    o => { o.snapshot.baskets.push(o.snapshot.baskets[0]); }, o => { o.snapshot.rankings[0].score = Number.NaN; },
  ];
  for (const mutate of mutations) { const row = structuredClone(valid); mutate(row); expect(() => validateThemeStrengthObservation(row)).toThrow(); }
  expect(() => compareThemeStrengthObservations(valid, valid)).toThrow("distinct and ordered");
});

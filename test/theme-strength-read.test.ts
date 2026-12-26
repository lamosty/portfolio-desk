import { config } from "../src/config";
import { expect, test } from "bun:test";
import { readThemeStrength, themeStrengthQuery } from "../src/data/theme-strength-read";
import { strengthBasket, strengthObservation, strengthPair } from "./fixtures/theme-strength-data";

test("observed reads use immutable history exclusively; current repairs cannot become observed acceleration", () => {
  const [first, second] = strengthPair();
  let builds = 0;
  const repaired = strengthObservation("2026-12-01", { baskets: [strengthBasket("alpha", ["AAA", "BBB", "DDD"]), strengthBasket("beta", ["CCC"])] });
  const deps = { read: () => [first], build: () => { builds++; return repaired.snapshot; } };
  const current = readThemeStrength({}, deps);
  expect(current.basis).toBe("current_cached_recomputation"); expect(current.observedAt).toBeNull();
  expect("versusLatestSaved" in current && current.versusLatestSaved?.formulaAndCohortReason).toContain("cohort changed");
  expect("versusLatestSaved" in current && current.versusLatestSaved?.formulaAndCohortReason).toContain("current cache and the latest saved observation");
  expect(current.rows.every(r => "change" in r && r.change.scoreDelta === null)).toBe(true);
  const stored = readThemeStrength({ view: "observed" }, deps);
  expect(stored.basis).toBe("immutable_saved_observation"); expect(stored.observedAt).toBe(first.observedAt);
  expect("comparisonCohort" in stored && stored.comparisonCohort).toEqual(first.snapshot.comparisonCohort); expect(builds).toBe(1);
  const secondRead = readThemeStrength({ view: "observed" }, { read: () => [first, second], build: () => { throw new Error("Observed view must not build"); } });
  expect(secondRead.available).toBe(true); expect("comparison" in secondRead && secondRead.comparison.status).toBe("comparable");
});

test("latest pair never skips an incompatible intervening session, and an explicit date pins observed pagination", () => {
  const [first] = strengthPair();
  const changed = strengthObservation("2026-12-02", { baskets: [strengthBasket("alpha", ["AAA", "BBB", "DDD"]), strengthBasket("beta", ["CCC"])] });
  const third = strengthObservation("2026-12-03");
  const deps = { read: () => [first, changed, third] };
  const latest = readThemeStrength({ view: "observed" }, deps);
  expect("changeDates" in latest && latest.changeDates).toEqual({ latestDate: "2026-12-03", previousDate: "2026-12-02", latestObservedAt: third.observedAt, previousObservedAt: changed.observedAt });
  expect("comparison" in latest && latest.comparison.reason).toContain("cohort changed");
  const pinned = readThemeStrength({ view: "observed", date: "2026-12-01" }, deps);
  expect(pinned.asOfDate).toBe("2026-12-01"); expect("changeDates" in pinned && pinned.changeDates.previousDate).toBeNull();
});

test("summary and selected-basket pages return every member intact without duplicating snapshots", () => {
  const symbols = Array.from({ length: 137 }, (_, i) => `T${String.fromCharCode(65 + Math.floor(i / 26))}${String.fromCharCode(65 + i % 26)}`);
  const baskets = [strengthBasket("large", symbols), strengthBasket("other", [symbols[0]!])];
  baskets[0]!.members.push({ id: "unsupported", symbol: null, label: "Unsupported synthetic identity", reason: "No verified US route." });
  const observation = strengthObservation("2026-12-01", { baskets, missing: [symbols[1]!] });
  const deps = { read: () => [observation], build: () => { throw new Error("No current build"); } };
  const summary = readThemeStrength({ view: "observed", limit: 1 }, deps);
  expect(summary.total).toBe(2); expect(summary.returned).toBe(1); expect(summary.nextOffset).toBe(1);
  expect(summary.rows.every(r => !("rows" in r) && !("members" in r))).toBe(true);
  const all: any[] = [];
  for (let offset: number | null = 0; offset !== null;) {
    const page = readThemeStrength({ view: "observed", date: "2026-12-01", basket: "large", offset, limit: 33 }, deps);
    expect(page.total).toBe(138); expect(page.returned).toBe(page.rows.length);
    expect("rankings" in page).toBe(false); expect("baskets" in page).toBe(false); expect("sessions" in page).toBe(false); expect("comparisonCohort" in page).toBe(false);
    all.push(...page.rows); offset = page.nextOffset;
  }
  expect(all.map(r => r.id)).toEqual(baskets[0]!.members.map(m => m.id)); expect(new Set(all.map(r => r.id)).size).toBe(138);
  expect(all[0].metrics).toEqual(observation.snapshot.baskets.find(b => b.key === "large")!.rows[0]!.metrics);
  expect(Object.keys(all[0].metrics)).toHaveLength(5); expect(all.at(-1).missing.close).toBe("No verified US route.");
  const end = readThemeStrength({ view: "observed", basket: "large", offset: 500 }, deps);
  expect(end.rows).toEqual([]); expect(end.nextOffset).toBeNull(); expect(end.total).toBe(138);
});

test("missing or malformed history stays unavailable and never falls back to an older compatible pair", () => {
  const [first, second] = strengthPair();
  const missing = readThemeStrength({ view: "observed" }, { read: () => [] }); expect(missing.available).toBe(false); expect(missing.history.status).toBe("unavailable");
  const malformed = structuredClone(first); malformed.snapshot.baskets[0]!.avgScore = 999;
  for (const read of [() => [malformed, second], () => [second, first], () => { throw new Error("PRIVATE PARSER INPUT"); }]) {
    const r = readThemeStrength({ view: "observed" }, { read });
    expect(r.available).toBe(false); expect(r.history.status).toBe("invalid"); expect(JSON.stringify(r)).not.toContain("PRIVATE PARSER INPUT");
  }
  const notFound = readThemeStrength({ view: "observed", date: "2026-11-30" }, { read: () => [first] });
  expect(notFound.available).toBe(false); expect("reason" in notFound && notFound.reason).toContain("requested session");
});

test("invalid pagination, dates, unknown or duplicate query fields are errors", () => {
  for (const query of ["limit=0", "limit=101", "limit=1.5", "offset=-1", "offset=9007199254740992", "view=bad", "date=2026-12-01", "view=observed&date=2026-02-30", "basket=../private", "refresh=true", "limit=1&limit=2"])
    expect(() => themeStrengthQuery(new URLSearchParams(query))).toThrow();
  expect(themeStrengthQuery(new URLSearchParams("view=observed&date=2026-12-01&basket=alpha&offset=2&limit=3")))
    .toEqual({ view: "observed", date: "2026-12-01", basket: "alpha", offset: 2, limit: 3 });
  expect(() => readThemeStrength({ view: "observed", basket: "unknown" }, { read: () => [strengthPair()[0]] })).toThrow("basket not found");
});

test("a disabled mapped basket withholds the affected observed cohort, preserving independent sessions", () => {
  const cfg = config(), before = cfg.ownTermsSources;
  try {
    const basket = (key: string) => ({ ...strengthBasket(key, ["AAA", "BBB", "CCC"]), membershipType: "issuer" as const });
    for (const key of ["ndx", "defense"]) {
      const past = strengthObservation("2026-12-01", { baskets: [basket(key)] });
      const later = strengthObservation("2026-12-02", { baskets: [basket("spx")] });
      const rows = [past, later], original = JSON.stringify(rows), deps = { read: () => rows };
      cfg.ownTermsSources = [];
      const restricted = readThemeStrength({ view: "observed", date: "2026-12-01" }, deps);
      expect(restricted).toMatchObject({ available: false, rows: [] });
      expect(restricted).not.toHaveProperty("comparisonCohort");
      const independent = readThemeStrength({ view: "observed" }, deps);
      expect(independent).toMatchObject({ available: true, comparison: { status: "unavailable" } });
      expect(JSON.stringify(independent)).toContain("global-x");
      cfg.ownTermsSources = ["global-x"];
      expect(readThemeStrength({ view: "observed", date: "2026-12-01" }, deps)).toHaveProperty("comparisonCohort");
      expect(JSON.stringify(rows)).toBe(original);
    }
  } finally { cfg.ownTermsSources = before; }
});

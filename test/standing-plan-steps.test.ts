import { expect, test } from "bun:test";
import { standingPlanSteps, stepBudget, STEP_LIMITS, nativeStepCandidate, type NativeObservation } from "../src/calc/standing-plan-steps";
import { standingPlanScores, standingPlanRow, type PlanRange } from "../src/calc/standing-plans";

const series = (closes: number[]) => closes.map((close, i) => ({ date: new Date(Date.UTC(2032, 0, 1 + i)).toISOString().slice(0, 10), close }));
const TABLE: PlanRange[] = [{ min: 0, max: 25, multiplier: 4 }, { min: 25, max: 50, multiplier: 3 }, { min: 50, max: 75, multiplier: 2 }, { min: 75, max: 100.0000001, instruction: "review a sale" }];
const options = (table: PlanRange[] = TABLE, averageBars = 2, rankBars = 30) => ({ referenceSymbol: "SYNTH", table, averageBars, rankBars,
  products: [{ symbol: "SYNTH", currency: "EUR" }, { symbol: "OTHER", currency: "USD" }], detail: true });
function verify(closes: number[], result: ReturnType<typeof standingPlanSteps>, table = TABLE, n = 2, rank = 30) {
  const bars = series(closes);
  for (const point of result.probeEvidence ?? result.candidates) {
    const actual = standingPlanScores([...bars.slice(0, -1), { ...bars.at(-1)!, close: point.price }], n, rank).at(-1)!;
    expect({ date: point.date, score: point.score, readings: point.readings }).toEqual(actual);
    const row = standingPlanRow(actual.score, table);
    expect(point.rowIndex).toBe(row ? table.indexOf(row) : null);
  }
  expect(result.budget.evaluations).toBeLessThanOrEqual(128);
  expect(new Set(result.probeEvidence?.map(p => p.price)).size).toBe(result.probeEvidence?.length ?? 0);
  expect(JSON.stringify(result)).not.toContain('"reachable":false');
  expect(result.coverage.globalNumericalReachability).toBe("unproven");
}
test("flat history keeps all model rows and forward-verifies corrected literal equality", () => {
  const closes = Array(31).fill(100), result = standingPlanSteps(series(closes), options());
  expect(result.rows).toHaveLength(4); expect(result.products).toHaveLength(2);
  expect(result.currentScore?.score).toBe(50);
  expect(result.candidates.some(p => p.price === 100 && p.score === 50)).toBe(true);
  expect(result.rows[1]?.theoreticalModel.status).toBe("model_unreachable");
  expect(result.rows[2]?.lowerCandidateId).not.toBeNull();
  expect(result.products.every(p => !p.mapping.available)).toBe(true);
  verify(closes, result);
});
test("alternating seeds find the actual 100 and 400 ties and literal score25 belongs to the next row", () => {
  const closes = [...Array.from({ length: 30 }, (_, i) => i % 2 ? 200 : 100), 200];
  const result = standingPlanSteps(series(closes), options());
  expect(result.candidates.some(p => p.price === 100 && p.score === 25 && p.rowIndex === 1)).toBe(true);
  expect(result.probeEvidence?.filter(p => Math.abs(p.price - 400) < .0001).map(p => [p.price, p.score]))
    .toContainEqual([400, 73.33333333333333]);
  verify(closes, result);
});
test("n1 is numerically unavailable despite the authoritative tiny-price counterexample", () => {
  const closes = [...Array(30).fill(100), 1e-20];
  expect(standingPlanScores(series([...Array(30).fill(100), 100]), 1, 30).at(-1)?.score).toBe(50);
  expect(standingPlanScores(series(closes), 1, 30).at(-1)?.score).toBe(98.33333333333333);
  const result = standingPlanSteps(series(closes), options(TABLE, 1));
  expect(result.currentScore?.score).toBe(98.33333333333333);
  expect(result.coverage.numericalBoundaryAvailability).toBe("unavailable");
  expect(result.rows.every(r => r.lowerCandidateId === null && r.upperCandidateId === null)).toBe(true);
  verify(closes, result, TABLE, 1);
});
test("finite ceiling plateau preserves the custom row reached by the real scorer", () => {
  const closes = [1, ...Array(29).fill(1e18), Number.MAX_VALUE];
  const table = [{ min: 0, max: 96, multiplier: 1 }, { min: 96, max: 97, multiplier: 0 }, { min: 97, max: 100.0000001, instruction: "review a sale" as const }];
  const result = standingPlanSteps(series(closes), options(table));
  expect(result.currentScore?.score).toBe(96.66666666666667); expect(result.currentScore?.rowIndex).toBe(1);
  expect(result.rows).toHaveLength(3); verify(closes, result, table);
});
test("rank eviction, partials and observed gaps preserve the original frozen current score", () => {
  const closes = [...Array(31).fill(1), ...Array(31).fill(100)], bars = series(closes);
  const original = standingPlanScores(bars, 2, 30).at(-1)!;
  const result = standingPlanSteps([...bars, { date: "2033-01-01", close: 1000, partial: true }], options());
  expect(result.currentScore?.score).toBe(original.score); expect(result.asOf).toBe(bars.at(-1)!.date);
  const gap = bars.filter((_, i) => i !== 15), gapResult = standingPlanSteps(gap, options());
  expect(gapResult.currentScore?.score).toBe(standingPlanScores(gap, 2, 30).at(-1)?.score);
  verify(closes, result);
});
test("warmup, bad dates, duplicates and input/work limits preserve unavailable identities", () => {
  for (const bars of [series(Array(30).fill(100)), [...series(Array(31).fill(100)), { date: "2032-01-01", close: 100 }],
    [...series(Array(30).fill(100)), { date: "2032-02-31", close: 100 }], series([...Array(30).fill(100), 0])]) {
    const result = standingPlanSteps(bars, options()); expect(result.currentScore).toBeNull();
    expect(result.rows).toHaveLength(4); expect(result.products).toHaveLength(2);
  }
  const input = standingPlanSteps(series(Array(20001).fill(100)), options());
  expect(input.coverage.reason).toBe("input_budget_unavailable"); expect(input.budget.evaluations).toBe(0);
  const work = standingPlanSteps(series(Array(20000).fill(100)), options(TABLE, 2, 10000));
  expect(work.budget.evaluations).toBe(0); expect(work.budget.comparisonWork).toBe(0);
  const budget = { evaluations: 511, comparisonWork: 99999999 };
  expect(standingPlanSteps(series(Array(31).fill(100)), options(), budget).budget.evaluations).toBe(0);
  expect(budget).toEqual({ evaluations: 511, comparisonWork: 99999999 });
});
test("shared invocation and per-plan budgets bound real scorer work and memoize identical prices", () => {
  const shared = stepBudget(), closes = Array.from({ length: 250 }, (_, i) => 100 + Math.sin(i / 4) * 10 + i / 10);
  const table = Array.from({ length: 100 }, (_, i) => ({ min: i, max: i === 99 ? 100.0000001 : i + 1, multiplier: 1 }));
  for (let i = 0; i < 8; i++) {
    const result = standingPlanSteps(series(closes), options(table, 3, 200), shared);
    if (i === 0) expect(result.budget.evaluations).toBe(128);
    expect(result.rows).toHaveLength(100); expect(result.budget.evaluations).toBeLessThanOrEqual(STEP_LIMITS.perPlan);
    expect(shared.evaluations).toBeLessThanOrEqual(512); expect(shared.comparisonWork).toBeLessThanOrEqual(100000000);
    verify(closes, result, table, 3, 200);
  }
  expect(shared.evaluations).toBe(512);
  const invalid = standingPlanSteps(series(closes), options(), { evaluations: -1, comparisonWork: 0 });
  expect(invalid.coverage.reason).toBe("invalid_shared_budget");
});
test("overflow residuals fail closed without improving or overriding scorer arithmetic", () => {
  const bars = series(Array(31).fill(Number.MAX_VALUE));
  const result = standingPlanSteps(bars, options());
  expect(result.currentScore?.score).toBe(standingPlanScores(bars, 2, 30).at(-1)?.score);
  expect(result.coverage.reason).toBe("numerical_model_unavailable");
  expect(result.rows.every(r => r.lowerCandidateId === null && r.upperCandidateId === null)).toBe(true);
});
test("native ratio requires aligned affirmative source/unit/exposure and stays indicative", () => {
  const bars = series(Array(31).fill(100)), date = bars.at(-1)!.date;
  const reference: NativeObservation = { symbol: "SYNTH", date, close: 100, currency: "EUR", unit: "share", source: "synthetic", adjustment: "splits", affirmativeComplete: true };
  const other = { ...reference, symbol: "OTHER", close: 50, currency: "USD" };
  const make = (observation = other, exposure = true) => standingPlanSteps(bars, { ...options(), referenceObservation: reference,
    products: [{ symbol: "SYNTH", currency: "EUR", observation: reference }, { symbol: "OTHER", currency: "USD", observation,
      ...(exposure ? { commonExposure: { referenceSymbol: "SYNTH", source: "synthetic issuer unit witness", verified: true as const } } : {}) }] });
  const good = make(); expect(good.products[1]!.mapping.ratio).toBe(.5);
  expect(nativeStepCandidate(good.products[1]!, good.currentScore!)).toMatchObject({ price: 50, basis: "indicative_frozen_ratio", reason: null });
  expect(make(other, false).products[1]!.mapping.reason).toBe("common_exposure_unavailable");
  for (const bad of [{ ...other, date: "2031-12-01" }, { ...other, affirmativeComplete: false }, { ...other, unit: "contract" }, { ...other, adjustment: "unknown" }]) {
    expect(make(bad).products[1]!.mapping.available).toBe(false);
  }
  const compact = standingPlanSteps(bars, { ...options(), detail: false });
  expect(compact).not.toHaveProperty("probeEvidence"); expect(compact.candidates.length).toBeGreaterThan(0);
});

import { standingPlanRow, standingPlanScores, type PlanBar, type PlanRange } from "./standing-plans";

export const STEP_LIMITS = Object.freeze({ inputRows: 20000, perPlan: 128, perInvocation: 512, comparisonWork: 100000000, perSeed: 12 });
export type StepBudget = { evaluations: number; comparisonWork: number };
export const stepBudget = (): StepBudget => ({ evaluations: 0, comparisonWork: 0 });
export type NativeObservation = { symbol: string; date: string; close: number; currency: string; unit: string;
  source: string; adjustment: string; affirmativeComplete: boolean; identityReason?: string | null };
export type StepProduct = { symbol: string; currency: string; observation?: NativeObservation;
  commonExposure?: { referenceSymbol: string; source: string; verified: true } };
export type LocalStepPoint = { id: number; price: number; date: string; score: number; readings: number; rowIndex: number | null };
type ModelBand = { lower: number; upper: number | null; lowerInclusive: boolean; upperInclusive: boolean };
const validDay = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d;
const positive = (n: number) => Number.isFinite(n) && n > 0;

/** The adjacent IEEE price, never a tolerance in the authoritative scorer. */
function adjacent(n: number, up: boolean) {
  const view = new DataView(new ArrayBuffer(8)); view.setFloat64(0, n);
  view.setBigUint64(0, view.getBigUint64(0) + (up ? 1n : -1n));
  return view.getFloat64(0);
}
function scoreWork(k: number, average: number, rank: number) {
  const l = Math.max(0, k - average + 1), first = Math.min(l, rank);
  // Each sample entry can perform both < and === tests in the unchanged scorer.
  return k + 2 * (first * (first + 1) / 2 + Math.max(0, l - rank) * rank);
}

/** Pure frozen-close display evidence. No returned candidate is an order boundary. */
export function standingPlanSteps(input: PlanBar[], options: { referenceSymbol: string; averageBars: number; rankBars: number;
  table: PlanRange[]; products: StepProduct[]; referenceObservation?: NativeObservation; detail?: boolean }, shared = stepBudget()) {
  const { averageBars: n, rankBars: rank, table } = options;
  const rows = table.map((row, rowIndex) => ({ rowIndex, ...row,
    theoreticalModel: { status: "unavailable" as "unavailable" | "model_unreachable" | "has_geometry", band: null as ModelBand | null },
    lowerCandidateId: null as number | null, upperCandidateId: null as number | null, numericalReason: "history_unavailable" as string | null }));
  const products = options.products.map(product => {
    const r = options.referenceObservation, p = product.observation;
    let reason: string | null = !r || !p ? "source_unavailable" : r.identityReason ?? p.identityReason ?? (!validDay(r.date) || !validDay(p.date) ? "invalid_observation_date"
      : !r.affirmativeComplete || !p.affirmativeComplete ? "completion_unverified"
      : r.date !== p.date ? "unaligned_observations" : p.symbol !== product.symbol || r.symbol !== options.referenceSymbol ? "identity_mismatch"
      : !r.unit || !p.unit || r.unit !== p.unit ? "unit_unavailable_or_incompatible"
      : p.currency !== product.currency || !r.currency ? "currency_mismatch"
      : !r.source || !p.source || !r.adjustment || r.adjustment === "unknown" || r.adjustment !== p.adjustment ? "basis_unavailable_or_incompatible"
      : !positive(r.close) || !positive(p.close) ? "invalid_observation" : null);
    if (!reason && product.symbol !== options.referenceSymbol && (!product.commonExposure?.verified
      || product.commonExposure.referenceSymbol !== options.referenceSymbol || !product.commonExposure.source)) reason = "common_exposure_unavailable";
    const ratio = !reason ? p!.close / r!.close : null;
    if (ratio !== null && !positive(ratio)) reason = "numerical_mapping_unavailable";
    return { symbol: product.symbol, currency: product.currency, unit: p?.unit ?? null,
      mapping: { method: "frozen_observed_ratio_indicative" as const, available: !reason, reason, ratio: reason ? null : ratio,
        reference: r ?? null, product: p ?? null, exposureSource: product.commonExposure?.source ?? null } };
  });
  const points: LocalStepPoint[] = [], memo = new Map<number, LocalStepPoint | undefined>();
  const startEvaluations = shared.evaluations, startWork = shared.comparisonWork;
  let asOf: string | null = null, currentScore: LocalStepPoint | null = null, reason: string | null = null;
  const finish = () => {
    const ids = new Set(rows.flatMap(r => [r.lowerCandidateId, r.upperCandidateId]).filter((id): id is number => id !== null));
    if (currentScore) ids.add(currentScore.id);
    const candidates = points.filter(p => ids.has(p.id));
    return { method: "frozen_last_complete_close_indicative" as const, asOf, referenceSymbol: options.referenceSymbol, currentScore,
      rows, products, candidates, ...(options.detail ? { probeEvidence: points } : {}),
      coverage: { reason, numericalBoundaryAvailability: n === 1 ? "unavailable" : reason ? "unavailable" : "local_observations_only",
        globalNumericalReachability: "unproven" as const, omittedProbeRows: options.detail ? 0 : points.length - candidates.length },
      budget: { limits: STEP_LIMITS, evaluations: shared.evaluations - startEvaluations, comparisonWork: shared.comparisonWork - startWork,
        invocationEvaluations: shared.evaluations, invocationComparisonWork: shared.comparisonWork } };
  };
  const fail = (why: string) => { reason = why; for (const row of rows) row.numericalReason = why; return finish(); };
  if (!Number.isInteger(n) || n < 1 || n > 10000 || !Number.isInteger(rank) || rank < 30 || rank > 10000) return fail("invalid_windows");
  if (![shared.evaluations, shared.comparisonWork].every(v => Number.isSafeInteger(v) && v >= 0)
    || shared.evaluations > STEP_LIMITS.perInvocation || shared.comparisonWork > STEP_LIMITS.comparisonWork) return fail("invalid_shared_budget");
  const bars = input.filter(b => b.complete !== false && b.partial !== true);
  if (bars.length > STEP_LIMITS.inputRows) return fail("input_budget_unavailable");
  let previous = "";
  for (const bar of bars) {
    if (!validDay(bar.date) || bar.date <= previous || !positive(bar.close)) return fail("invalid_history");
    previous = bar.date;
  }
  if (bars.length < n + 29) return fail("insufficient_readings");
  asOf = bars.at(-1)!.date;
  // An aligned mapping must also match the actually frozen scorer endpoint.
  for (const product of products) if (product.mapping.reference && (product.mapping.reference.date !== asOf
    || product.mapping.reference.close !== bars.at(-1)!.close)) {
    product.mapping.available = false; product.mapping.ratio = null; product.mapping.reason = "reference_endpoint_mismatch";
  }
  const work = scoreWork(bars.length, n, rank);
  const evaluate = (price: number): LocalStepPoint | undefined => {
    if (!positive(price)) return;
    if (memo.has(price)) return memo.get(price);
    if (shared.evaluations - startEvaluations >= STEP_LIMITS.perPlan || shared.evaluations >= STEP_LIMITS.perInvocation
      || shared.comparisonWork + work > STEP_LIMITS.comparisonWork) return;
    // Precharge before the real scorer, including failures. Never shift its recurrence origin.
    shared.evaluations++; shared.comparisonWork += work;
    const replacement = bars.slice(); replacement[replacement.length - 1] = { ...bars.at(-1)!, close: price };
    const result = standingPlanScores(replacement, n, rank).at(-1);
    if (!result || !Number.isFinite(result.score)) { memo.set(price, undefined); return; }
    const matched = standingPlanRow(result.score, table);
    const point = { id: points.length, price, ...result, rowIndex: matched ? table.indexOf(matched) : null };
    points.push(point); memo.set(price, point); return point;
  };
  currentScore = evaluate(bars.at(-1)!.close) ?? null;
  if (!currentScore) return fail("forward_budget_exhausted");
  if (n === 1) return fail("average_one_numerical_boundaries_unavailable");

  // This replay constructs theoretical seeds only. Every exposed numerical point uses evaluate().
  let sum = 0;
  const priorResiduals: number[] = [];
  for (let i = 0; i < bars.length - 1; i++) {
    sum += bars[i]!.close;
    if (i >= n) sum -= bars[i - n]!.close;
    if (i >= n - 1) priorResiduals.push(Math.log(bars[i]!.close / (sum / n)));
  }
  const retained = priorResiduals.slice(-(rank - 1));
  let b = 0; for (const bar of bars.slice(-(n), -1)) b += bar.close;
  if (!positive(b) || retained.some(v => !Number.isFinite(v))) return fail("numerical_model_unavailable");
  const sorted = retained.toSorted((a, c) => a - c), sampleN = retained.length + 1;
  const groups: { value: number; below: number; count: number; seed: number | null; tieScore: number }[] = [];
  for (let i = 0; i < sorted.length;) {
    let end = i + 1; while (end < sorted.length && sorted[end] === sorted[i]) end++;
    const value = sorted[i]!, exp = Math.exp(value), denominator = n - exp;
    const seed = value < Math.log(n) && positive(denominator) ? b * exp / denominator : NaN;
    if (value < Math.log(n) && !positive(seed)) return fail("numerical_inverse_unavailable");
    groups.push({ value, below: i, count: end - i, seed: positive(seed) ? seed : null,
      tieScore: (i + (end - i + 1) * .5) / sampleN * 100 }); i = end;
  }
  const addGeometry = (score: number, lower: number, upper: number | null, lowerInclusive: boolean, upperInclusive: boolean) => {
    const found = standingPlanRow(score, table), index = found ? table.indexOf(found) : -1;
    if (index < 0) return;
    const row = rows[index]!, band = row.theoreticalModel.band;
    row.theoreticalModel.status = "has_geometry";
    row.theoreticalModel.band = band ? { ...band, upper, upperInclusive } : { lower, upper, lowerInclusive, upperInclusive };
  };
  for (const row of rows) { row.theoreticalModel.status = "model_unreachable"; row.numericalReason = "no_useful_indicative_candidate"; }
  let lower = 0, below = 0;
  for (const g of groups) {
    if (g.seed === null) continue;
    addGeometry((g.below + .5) / sampleN * 100, lower, g.seed, false, false);
    addGeometry(g.tieScore, g.seed, g.seed, true, true);
    lower = g.seed; below = g.below + g.count;
  }
  addGeometry((below + .5) / sampleN * 100, lower, null, false, false);
  const edgeSeeds = new Set(rows.flatMap(row => row.theoreticalModel.band
    ? [row.theoreticalModel.band.lower, row.theoreticalModel.band.upper].filter((x): x is number => x !== null && x > 0) : []));
  const chosen = groups.filter(g => g.seed !== null && edgeSeeds.has(g.seed)).toSorted((a, c) =>
    Math.abs(a.tieScore - currentScore!.score) - Math.abs(c.tieScore - currentScore!.score) || a.below - c.below);
  const verified = new Map<number, number>();
  const edgeReasons = new Map<number, string>();
  for (const g of chosen) {
    const seed = g.seed!, prices = [seed];
    let down = seed, up = seed;
    for (let i = 0; i < 4; i++) { down = adjacent(down, false); up = adjacent(up, true); prices.push(down, up); }
    const rounded = Math.round(seed);
    if (positive(rounded) && Math.abs(rounded / seed - 1) <= Number.EPSILON * 8) prices.push(rounded);
    prices.push(seed * (1 - 1e-6), seed * (1 + 1e-6));
    const local: LocalStepPoint[] = [];
    for (const price of prices.slice(0, STEP_LIMITS.perSeed)) {
      const point = evaluate(price); if (point) local.push(point);
    }
    const order = [...new Map(local.map(p => [p.price, p])).values()].toSorted((a, c) => a.price - c.price);
    if (order.some((p, i) => i > 0 && p.score < order[i - 1]!.score)) { edgeReasons.set(seed, "unexpected_local_order"); continue; }
    const tie = order.filter(p => p.score === g.tieScore).toSorted((a, c) => Math.abs(a.price - seed) - Math.abs(c.price - seed))[0];
    if (tie) verified.set(seed, tie.id);
    else edgeReasons.set(seed, shared.evaluations >= STEP_LIMITS.perInvocation || shared.evaluations - startEvaluations >= STEP_LIMITS.perPlan
      || shared.comparisonWork + work > STEP_LIMITS.comparisonWork ? "local_probe_budget_exhausted" : "numerical_boundary_unavailable");
  }
  for (const row of rows) {
    const band = row.theoreticalModel.band; if (!band) continue;
    row.lowerCandidateId = verified.get(band.lower) ?? null;
    row.upperCandidateId = band.upper === null ? null : verified.get(band.upper) ?? null;
    const missing = [band.lower, band.upper].filter((x): x is number => x !== null && x > 0 && !verified.has(x));
    row.numericalReason = missing.length ? edgeReasons.get(missing[0]!) ?? "numerical_boundary_unavailable"
      : row.lowerCandidateId !== null || row.upperCandidateId !== null ? null : "unbounded_model_edges";
  }
  return finish();
}

/** Factorized native cells: no numerical certification survives ratio projection. */
export function nativeStepCandidate(product: ReturnType<typeof standingPlanSteps>["products"][number], point: LocalStepPoint | undefined) {
  const price = product.mapping.available && product.mapping.ratio !== null && point ? point.price * product.mapping.ratio : null;
  return { price: price !== null && positive(price) ? price : null, currency: product.currency,
    basis: "indicative_frozen_ratio" as const, reason: product.mapping.reason ?? (!point ? "candidate_unavailable" : price === null || !positive(price) ? "numerical_mapping_unavailable" : null) };
}

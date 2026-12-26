import loadHighs from "highs";

export type BtcDailyClose = { date: string; close: number };
export type BtcBand = { percentile: number; priceUSD: number; interceptCentered: number; slope: number; logDaysCenter: number; observations: number; objective: number; dualityGap: number };
export type BtcBandFit = { fitSunday: string; sundayCloseUSD: number; fittedAt: string; weighted: boolean; bands: BtcBand[] };
const origin = Date.parse("2009-01-03T00:00:00Z");
const logDay = (day: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day) throw new Error("Bitcoin bands: invalid observation date.");
  const days = (Date.parse(day + "T00:00:00Z") - origin) / 864e5;
  if (days <= 0) throw new Error("Bitcoin bands: observation predates the regression origin.");
  return Math.log10(days);
};
let solver: ReturnType<typeof loadHighs> | undefined;
const term = (n: number, variable: string) => `${n < 0 ? "-" : "+"} ${Math.abs(n)} ${variable}`;

/** Standard weighted check-loss regression, solved as the exact dual LP.
 * Dual bounds are w_i(q−1) ≤ a_i ≤ w_i q; intercept and centered slope
 * are minus the equality shadow prices. No repaired crossings or sorting. */
export async function fitBtcBands(input: BtcDailyClose[], fitSunday: string, percentiles: readonly number[], weights?: number[], fittedAt = new Date().toISOString()): Promise<BtcBandFit> {
  const target = logDay(fitSunday);
  if (new Date(fitSunday + "T00:00:00Z").getUTCDay() !== 0) throw new Error("Bitcoin bands: the fit date must be a Sunday.");
  if (weights && (weights.length !== input.length || weights.some(w => !Number.isFinite(w) || w < 0))) throw new Error("Bitcoin bands: observation weights must be finite, nonnegative and aligned with closes.");
  const rows = input.map((r, i) => ({ ...r, w: weights?.[i] ?? 1 })).filter(r => r.date <= fitSunday);
  if (rows.length < 2 || rows.at(-1)?.date !== fitSunday || rows.some((r, i) => !Number.isFinite(r.close) || r.close <= 0 || i > 0 && r.date <= rows[i - 1]!.date)) throw new Error("Bitcoin bands: ordered daily closes through Sunday are required.");
  const anniversary = new Date(rows[0]!.date + "T00:00:00Z"); anniversary.setUTCFullYear(anniversary.getUTCFullYear() + 4);
  if (fitSunday < anniversary.toISOString().slice(0, 10)) throw new Error("Bitcoin bands: at least four years of daily closes are required.");
  if (!percentiles.length || percentiles.some(p => !(p > 0 && p < 100))) throw new Error("Bitcoin bands: percentiles between 0 and 100 are required.");
  if (rows.filter(r => r.w > 0).length < 2) throw new Error("Bitcoin bands: at least two positive observation weights are required.");
  const x = rows.map(r => logDay(r.date)), y = rows.map(r => Math.log10(r.close));
  const center = x.reduce((a, b) => a + b, 0) / x.length, xx = x.map(n => n - center);
  const highs = await (solver ??= loadHighs());
  const bands: BtcBand[] = [];
  for (const percentile of percentiles) {
    const q = percentile / 100;
    const lp = ["Minimize", `obj: ${y.map((n, i) => term(-n, `a${i}`)).join(" ")}`, "Subject To",
      `intercept: ${rows.map((_, i) => `+ a${i}`).join(" ")} = 0`,
      `slope: ${xx.map((n, i) => term(n, `a${i}`)).join(" ")} = 0`, "Bounds",
      ...rows.map((r, i) => `${r.w * (q - 1)} <= a${i} <= ${r.w * q}`), "End"].join("\n");
    // Serial primal simplex avoids a dual-simplex numerical failure seen in the
    // Wasm build on a long price history; the LP is unchanged.
    const result = highs.solve(lp, { output_flag: false, solver: "simplex", simplex_strategy: 4,
      primal_feasibility_tolerance: 1e-9, dual_feasibility_tolerance: 1e-9, time_limit: 60 });
    if (result.Status !== "Optimal" || !("Dual" in result.Rows[0]!) || !("Dual" in result.Rows[1]!)) throw new Error(`Bitcoin bands: the LP for percentile ${percentile} ended with ${result.Status}.`);
    const intercept = -result.Rows[0]!.Dual, slope = -result.Rows[1]!.Dual;
    const objective = rows.reduce((s, r, i) => {
      const residual = y[i]! - intercept - slope * xx[i]!;
      return s + r.w * Math.max(q * residual, (q - 1) * residual);
    }, 0);
    const gap = Math.abs(objective + result.ObjectiveValue);
    const priceUSD = 10 ** (intercept + slope * (target - center));
    if (![priceUSD, objective, gap].every(Number.isFinite) || gap > 1e-5 || priceUSD <= 0) throw new Error("Bitcoin bands: primal and dual objectives disagree.");
    bands.push({ percentile, priceUSD, interceptCentered: intercept, slope, logDaysCenter: center, observations: rows.length, objective, dualityGap: gap });
  }
  return { fitSunday, sundayCloseUSD: rows.at(-1)!.close, fittedAt, weighted: weights !== undefined, bands };
}

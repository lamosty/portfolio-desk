/** A price measure and arithmetic only; the owner decides whether to trade. */
export type PlanBar = { date: string; close: number; complete?: boolean; partial?: boolean };
export type PlanRange = { min: number; max: number; multiplier?: number; instruction?: "review a sale" };
export const scoreDescription = (averageBars: number) => `Price against its own ${averageBars}-bar average, ranked within its own past readings; 0 is the cheapest on that measure, 100 the dearest. This measures price history, not a forecast.`;

/** Windows count observed complete bars, not calendar days: gaps are not filled.
 * The trailing sample includes today's reading and needs 30 readings. */
export function standingPlanScores(input: PlanBar[], averageBars: number, rankBars: number) {
  if (!Number.isInteger(averageBars) || averageBars < 1 || !Number.isInteger(rankBars) || rankBars < 30)
    throw new Error("Invalid standing plan windows.");
  const bars = input.filter(b => b.complete !== false && b.partial !== true);
  let previous = "", sum = 0;
  const residuals: number[] = [], result: { date: string; score: number; readings: number }[] = [];
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i]!;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(b.date) || b.date <= previous || !Number.isFinite(b.close) || b.close <= 0)
      throw new Error("Invalid standing plan price series.");
    previous = b.date; sum += b.close;
    if (i >= averageBars) sum -= bars[i - averageBars]!.close;
    if (i < averageBars - 1) continue;
    const current = Math.log(b.close / (sum / averageBars));
    residuals.push(current);
    const sample = residuals.slice(-rankBars);
    if (sample.length < 30) continue;
    let below = 0, equal = 0;
    for (const value of sample) { if (value < current) below++; else if (value === current) equal++; }
    result.push({ date: b.date, score: (below + equal * 0.5) / sample.length * 100, readings: sample.length });
  }
  return result;
}

/** The table is each plan's own; there is no built-in one.
 * Lower bound inclusive, upper bound exclusive; a boundary belongs to the next row.
 * The final upper bound extends just beyond 100 so the endpoint remains included. */
export function standingPlanRow(score: number, table: PlanRange[]) {
  if (!Number.isFinite(score)) throw new Error("Invalid standing plan score.");
  const bounded = Math.max(0, Math.min(100, score));
  return table.find(r => bounded >= r.min && bounded < r.max) ?? null;
}

export function standingPlanStatus(scheduled: number | null, netAdded: number | null, covered: boolean, doneBand: [number, number]): "bought" | "partly bought" | "not bought" | "unknown" {
  if (!covered || netAdded === null) return "unknown";
  if (netAdded <= 0) return "not bought";
  if (scheduled === null) return "unknown";
  // Excess net additions still mean bought; adherence is reported separately.
  return scheduled === 0 || netAdded >= scheduled * doneBand[0] / 100 ? "bought" : "partly bought";
}

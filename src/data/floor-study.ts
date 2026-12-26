import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { config } from "../config";

const number = z.number().finite().nullable(), count = z.number().int().nonnegative(), rate = z.number().min(0).max(100).nullable();
const stats = z.object({ cases: count, medianReturnPct: number, qqqExcessPp: number, hitRatePct: rate, excessHitRatePct: rate });
const horizon = stats.extend({ random: stats.extend({ repetitions: count }), excessOverRandomPp: number });
const group = z.object({ events: count, fourWeekCases: count, heldRatePct: rate, reclaimedRatePct: rate, horizons: z.object({ "4": horizon, "13": horizon, "26": horizon }) });
const record = z.object({ near: group, broke: group });
export const floorStudySchema = z.object({ version: z.literal(1), studyDate: z.iso.date(), descriptive: z.literal(true), survivorshipBias: z.literal(true),
  universeSymbols: count, horizonWeeks: z.tuple([z.literal(4), z.literal(13), z.literal(26)]), eventSpacingWeeks: z.literal(8),
  method: z.string(), historical: record, live: record });
export type FloorStudySummary = z.infer<typeof floorStudySchema>;
export const floorStudyFile = () => join(config().dataDir, "floor-study", "summary.json");
export function writeFloorStudy(input: unknown, file = floorStudyFile()) {
  const summary = floorStudySchema.parse(input);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 }); chmodSync(dirname(file), 0o700);
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(summary) + "\n", { mode: 0o600, flag: "wx" }); renameSync(temp, file); chmodSync(file, 0o600);
  return summary;
}
export function floorRecord(summary: FloorStudySummary) {
  const near = summary.historical.near, thirteen = near.horizons[13], twentySix = near.horizons[26];
  const measured = [thirteen, twentySix].every(h => h.cases >= 100 && h.excessOverRandomPp !== null && h.excessOverRandomPp > 0);
  const fmt = (v: number | null) => v === null ? "n/a" : `${v >= 0 ? "+" : ""}${v.toFixed(1)}`;
  return `Past near-floor weeks in today's names: held 4 weeks ${near.heldRatePct === null ? "n/a" : `${near.heldRatePct.toFixed(0)}%`} of ${near.fourWeekCases}; 13-week excess vs Nasdaq 100 fund ${fmt(thirteen.qqqExcessPp)} points (${thirteen.cases}), random weeks ${fmt(thirteen.random.qqqExcessPp)}; ${measured ? "measured, not proven" : "no tested edge"}.`;
}
export function readFloorRecord(file = floorStudyFile()) {
  try { return floorRecord(floorStudySchema.parse(JSON.parse(readFileSync(file, "utf8")))); }
  catch { return undefined; }
}

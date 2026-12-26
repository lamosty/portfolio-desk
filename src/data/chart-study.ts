import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as z from "zod/v4";
import { config } from "../config";
import { PATTERNS } from "../calc/chart-patterns";

const nullableNumber = z.number().finite().nullable();
const baseRate = z.object({ cases: z.number().int().nonnegative(), medianReturnPct: nullableNumber, spyExcessPp: nullableNumber, randomExcessPp: nullableNumber, hitRatePct: z.number().min(0).max(100).nullable() });
const levelRate = z.object({ family: z.enum(["fibonacci", "support", "resistance"]), label: z.string().max(20), kind: z.enum(["real", "placebo"]), cases: z.number().int().nonnegative(), turnRatePct: z.number().min(0).max(100).nullable() });
export const chartStudySchema = z.object({ version: z.literal(1), studyDate: z.iso.date(), horizonSessions: z.tuple([z.literal(5), z.literal(20), z.literal(60)]), descriptive: z.literal(true), edgeInferenceEnabled: z.literal(false), directionAdjusted: z.literal(true), survivorshipBias: z.literal(true), patterns: z.record(z.enum(PATTERNS), z.object({ "5": baseRate, "20": baseRate, "60": baseRate })), levelReactions: z.array(levelRate).max(20) });
export type ChartStudySummary = z.infer<typeof chartStudySchema>;
export const chartStudyFile = () => join(config().dataDir, "chart-study", "summary.json");

// Project only the small descriptive fields. Never load the full proof file in a
// live chart request, nor turn resampling dispersion into a probability forecast.
const sourceSchema = z.object({ generatedAt: z.iso.datetime(), summaries: z.array(z.object({ pattern: z.enum(PATTERNS), horizons: z.array(z.object({ sessions: z.number(), nonOverlapping: z.object({ cases: z.number(), directionAdjusted: z.object({ spyExcess: z.object({ medianPct: nullableNumber }), raw: z.object({ medianPct: nullableNumber, hitRatePct: nullableNumber }) }), random: z.object({ medianExcessPct: nullableNumber }) }) })) })), levelReactions: z.object({ groups: z.array(levelRate.omit({ cases: true }).extend({ completedTouches: z.number() })) }) });
export function writeChartStudySummary(input: unknown, file = chartStudyFile()) {
  const study = sourceSchema.parse(input);
  const patterns = Object.fromEntries(study.summaries.map(s => {
    return [s.pattern, Object.fromEntries([5, 20, 60].map(sessions => {
      const h = s.horizons.find(h => h.sessions === sessions)?.nonOverlapping;
      if (!h) throw new Error(`Chart study lacks its ${sessions}-session sample.`);
      return [sessions, { cases: h.cases, medianReturnPct: h.directionAdjusted.raw.medianPct, spyExcessPp: h.directionAdjusted.spyExcess.medianPct, randomExcessPp: h.random.medianExcessPct, hitRatePct: h.directionAdjusted.raw.hitRatePct }];
    }))];
  }));
  const summary = chartStudySchema.parse({ version: 1, studyDate: study.generatedAt.slice(0, 10), horizonSessions: [5, 20, 60], descriptive: true, edgeInferenceEnabled: false, directionAdjusted: true, survivorshipBias: true, patterns,
    levelReactions: study.levelReactions.groups.map(({ completedTouches, ...g }) => ({ ...g, cases: completedTouches })) });
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(summary) + "\n", { mode: 0o600 }); renameSync(temp, file);
  return summary;
}
export function readChartStudySummary(file = chartStudyFile()): { summary: ChartStudySummary; note?: never } | { summary?: never; note: string } {
  try { return { summary: chartStudySchema.parse(JSON.parse(readFileSync(file, "utf8"))) }; }
  catch (error) {
    return { note: (error as NodeJS.ErrnoException).code === "ENOENT" ? "Chart study summary is missing; base rates omitted." : "Chart study summary is unreadable or invalid; base rates omitted." };
  }
}

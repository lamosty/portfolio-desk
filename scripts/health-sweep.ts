#!/usr/bin/env bun
import { config } from "../src/config";
import { healthFindings, saveHealthSweep, sweepHealth, type SummaryHealthInput } from "../src/health-sweep";
import { refreshDiary } from "../src/diary";
import { whatsNew } from "../src/tools/whats-new";

// job-watch captures these lines in its existing lead-only delivery. No transport here.
if (import.meta.main) {
  try { if (!process.env.JOB_WATCH_DRY) refreshDiary(config().dataDir); }
  catch { console.error("Diary could not reconcile its saved calls and fills."); process.exitCode = 1; }
  let summary: SummaryHealthInput;
  try { summary = { projection: (await whatsNew({ peek: true })).projection }; }
  catch (error) { summary = { error }; }
  const now = new Date().toISOString();
  try { for (const line of process.env.JOB_WATCH_DRY ? healthFindings(sweepHealth(config().dataDir, now, undefined, undefined, summary)).lines : saveHealthSweep(config().dataDir, now, summary)) console.log(line); }
  catch { console.error("Health sweep could not compare or save its local evidence."); process.exitCode = 1; }
}

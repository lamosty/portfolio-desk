// What a background job's desk server can read of the owner's agreements and the desk's own records.
// The runner checks this before it starts a model, so a job that cannot read them fails instead of
// finishing as done on guesses; whats_new uses jobStateProjection for its state summary in a job draft.
import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { AGREEMENTS_FILE, readAgreements } from "./agreements";
import { DESK_VIEW_FILE, readDeskView } from "./desk-view";
import { readProjection } from "./projection";
import { rebuildStateFromDisk } from "./state-rebuild";
import { readWeeklyPage } from "./weekly-page";

/** ops/job-run.ts prepare writes baseline.json into every job draft and never into the live data folder. */
export const isJobDraft = (dataDir: string) => existsSync(join(dataDir, "baseline.json"));

/** A draft links its large rebuild inputs (statements, bars, caches), and the rebuild refuses linked folders,
 * so a draft falls back to the projection that prepare copied from the live folder just before the run. */
export function jobStateProjection(dataDir: string, trigger: string) {
  const built = rebuildStateFromDisk(dataDir, { trigger });
  if (built.ok) return built.projection;
  const frozen = isJobDraft(dataDir) ? readProjection(dataDir) : undefined;
  return frozen?.ok ? frozen.data : { unavailable: built.error };
}

/** Each record a job must read, named with its reader's error; empty when all of them read. The warning
 * signs live in the desk view, so its reader stands for both. prepare copies each record that exists, so one
 * absent here is absent from the live folder too (a new installation): that is no read fault, and neither is
 * a weekly page not yet written. A linked or half-copied record still fails. */
export function unreadableJobState(dataDir: string): string[] {
  const failed: string[] = [];
  const present = (name: string) => { try { lstatSync(join(dataDir, name)); return true; } catch { return false; } };
  if (present(AGREEMENTS_FILE)) {
    const agreements = readAgreements(dataDir);
    if (!agreements.ok) failed.push(`agreements (${agreements.error})`);
    const projection = jobStateProjection(dataDir, "job-check");
    if ("unavailable" in projection) failed.push(`state summary (${projection.unavailable})`);
  }
  if (present(DESK_VIEW_FILE)) {
    const view = readDeskView(dataDir);
    if (!view.ok) failed.push(`desk view and warning signs (${view.error})`);
  }
  const weekly = readWeeklyPage(dataDir);
  if (weekly && "unavailable" in weekly) failed.push(`weekly page (${weekly.unavailable})`);
  return failed;
}

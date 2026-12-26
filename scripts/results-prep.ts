import { readFileSync } from "node:fs";
import { join } from "node:path";
import { config, ROOT } from "../src/config";
import { loadPlanSteps } from "../src/store-readers";
import { withCachedData } from "../src/data/access";
import { savedAccountBook } from "../src/data/account-book";
import { companyFor } from "../src/data/sec";
import { createCoploraClient } from "../src/coplora-client";
import { readLadder } from "../src/ladder";
import { candidateNames, resultsPrepArgs, selectBackfill, readResultsConfig, resolveResultsReport, runResultsPrep, tomorrowNewYork, type ResultsCandidate } from "../src/results-prep";

export async function resultsPrepMain(args = process.argv.slice(2)) {
  const { dryRun, backfill, writerEffort } = resultsPrepArgs(args);
  const cfg = config(), root = join(cfg.dataDir, "results-prep");
  const settings = readResultsConfig(root);
  if (backfill !== undefined) settings.cap = backfill;
  if (writerEffort) settings.writer = { ...settings.writer, effort: writerEffort };
  if (!settings.lead && !dryRun) { console.log("No lead conversation configured in desk.config.json lead; nothing started."); return 1; }
  const date = backfill !== undefined ? new Intl.DateTimeFormat("sv-SE", { timeZone: "America/New_York" }).format(Date.now()) : tomorrowNewYork(Date.now()), warnings: string[] = [];
  const { names, readingAt, accountSource } = await withCachedData(async () => {
    const book = savedAccountBook(warnings), snapshot = book?.account;
    if (!snapshot) warnings.push("No saved account reading or end-of-day statement: holding coverage is unavailable; no live broker request was made.");
    const plan = loadPlanSteps();
    if (plan.errors.length) warnings.push("Some Book plan steps could not be read; plan coverage is incomplete.");
    return { names: candidateNames(snapshot, plan.plan), readingAt: snapshot?.fetchedAt, accountSource: book?.kind };
  });
  const candidates: ResultsCandidate[] = [];
  // Sequential calendar reads respect the existing provider budget and pacing.
  for (const [symbol, exposure] of names) {
    if (backfill !== undefined) {
      candidates.push({ symbol, company: cfg.dailyPage?.instruments?.[symbol]?.name ?? symbol, date, timing: "not applicable", dateSource: "standing check", mode: "backfill", holdingWeight: exposure.holdingWeight, stepSize: 0, steps: exposure.steps });
      continue;
    }
    const report = await resolveResultsReport(symbol, [date], exposure.steps, warnings);
    if (!report) continue;
    let company = cfg.dailyPage?.instruments?.[symbol]?.name;
    if (!company) { try { company = await withCachedData(async () => (await companyFor(symbol))?.name); } catch { /* A symbol is an explicit fallback, never a guessed company. */ } }
    candidates.push({ symbol, company: company ?? symbol, ...report, holdingWeight: exposure.holdingWeight,
      stepSize: Math.max(0, ...exposure.steps.map(s => s.sizePctNav ?? 0)), steps: exposure.steps });
  }
  const ladder = backfill !== undefined ? readLadder() : undefined;
  // Let durable state apply the cap after removing covered names, rather than
  // prematurely dropping an existing pair whose rank changed on a rerun.
  const eligible = ladder ? selectBackfill(candidates, ladder, candidates.length).selected : candidates;
  const result = await runResultsPrep({ root, config: settings, candidates: eligible, dryRun, client: createCoploraClient(),
    templates: { writer: readFileSync(join(ROOT, "jobs/results-check.md"), "utf8"), reviewer: readFileSync(join(ROOT, "jobs/results-review.md"), "utf8") } });
  console.log(JSON.stringify({ date, mode: backfill !== undefined ? "backfill" : "results", readingAt, accountSource, warnings: [...warnings, ...(ladder?.flags ?? [])], ...result, skippedOverCap: result.skipped.map(c => c.symbol) }, null, 2));
  return result.pairs.some(p => p.status !== "ready" && p.leadReport?.status !== "done") ? 1 : 0;
}

if (import.meta.main) {
  try { process.exitCode = await resultsPrepMain(); }
  catch { console.error("Results-prep stopped: check private configuration, file permissions and run state. No uncertain start will be repeated."); process.exitCode = 1; }
}

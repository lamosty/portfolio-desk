#!/usr/bin/env bun
// One-time fill of the mining counters of moved coins the old-coin watch saw before it recorded them, so the nearby
// moved-coin sentence has its data. Reads go through the watch's paced sources; each batch is saved under the watch's
// lock like a seed merge, so a stopped run resumes where it saved and never overwrites the live alarm's own writes.
// A coin that cannot be read is skipped, counted by reason in the printed result and left for the next run.
//   bun scripts/old-coin-backfill.ts [--dry-run]   (a dry run prints only counts)
import { join } from "node:path";
import { config } from "../src/config";
import { backfillOldCoinCounters, mergeMovedCounters, oldCoinSources, readOldCoinState, saveOldCoinState } from "../src/old-coin-watch";

if (import.meta.main) {
  const args = process.argv.slice(2), dryRun = args.includes("--dry-run"), merge = args.includes("--merge-counters");
  if (args.some(a => a !== "--dry-run" && a !== "--merge-counters") || merge && dryRun) throw new Error("Usage: old-coin-backfill.ts [--dry-run]");
  const cfg = config(), lock = join(cfg.dataDir, "old-coin-watch.lock");
  const controller = new AbortController(), abort = () => controller.abort();
  process.on("SIGTERM", abort); process.on("SIGINT", abort);
  try {
    if (merge) {
      // Internal: runs under the watch's lock, for a local file write only.
      const found = JSON.parse(await Bun.stdin.text());
      const current = readOldCoinState(cfg.dataDir, new Date().toISOString());
      saveOldCoinState(cfg.dataDir, mergeMovedCounters(current, found));
    } else {
      const state = readOldCoinState(cfg.dataDir, new Date().toISOString());
      const result = await backfillOldCoinCounters({ state, dryRun, signal: controller.signal, sources: oldCoinSources(undefined, true),
        save: async found => {
          // The live watch holds the lock for a few seconds each minute; wait for it rather than drop a batch.
          for (let attempt = 0; ; attempt++) {
            const child = Bun.spawn(["flock", "-w", "30", "-E", "75", lock, process.execPath, import.meta.path, "--merge-counters"],
              { stdin: new TextEncoder().encode(JSON.stringify(found)), stdout: "inherit", stderr: "inherit" });
            const status = await child.exited;
            if (status === 0) return;
            if (status !== 75 || attempt >= 3) throw new Error("Saving the counters failed; rerun to resume from the last saved batch.");
          }
        } });
      console.log(JSON.stringify(result));
      // A skipped coin is left for the next run and does not fail it; a run stopped by failures in a row does.
      if (result.stopped) process.exitCode = 1;
    }
  } catch (e) {
    console.error(e instanceof Error ? e.message : "Old-coin backfill failed; saved batches are kept."); process.exitCode = 1;
  } finally { process.off("SIGTERM", abort); process.off("SIGINT", abort); }
}

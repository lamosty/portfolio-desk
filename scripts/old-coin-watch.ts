#!/usr/bin/env bun
import { join } from "node:path";
import { config } from "../src/config";
import { watchTriageLink } from "../src/level-notify";
import { oldCoinSources, oldCoinLeadTransport, oldCoinTelegramTransport, runOldCoinWatch, seedOldCoinWatch,
  mergeOldCoinWatched, readOldCoinState, saveOldCoinState } from "../src/old-coin-watch";

if (import.meta.main) {
  const args = process.argv.slice(2), dryRun = args.includes("--dry-run"), scanAt = args.indexOf("--scan"), seedAt = args.indexOf("--seed-watch");
  const height = scanAt < 0 ? undefined : args[scanAt + 1];
  const seed = seedAt < 0 ? undefined : args[seedAt + 1];
  if (seedAt >= 0 && (scanAt >= 0 || !seed || !/^\d+-\d+$/.test(seed)))
    throw new Error("Usage: old-coin-watch.ts --seed-watch <from>-<to> [--dry-run]");
  if (scanAt >= 0 && (!dryRun || !height || height !== "tip" && (!/^\d+$/.test(height) || !Number.isSafeInteger(Number(height)))))
    throw new Error("Usage: old-coin-watch.ts [--dry-run [--scan <height|tip>]]");
  const cfg = config();
  const locked = args.includes("--locked"), merge = args.includes("--merge-watch");
  if (merge && (!locked || seed !== undefined || scanAt >= 0 || dryRun)) throw new Error("--merge-watch is an internal locked save operation.");
  if (seed === undefined && !locked) {
    const child = Bun.spawn(["flock", "-n", "-E", "0", join(cfg.dataDir, "old-coin-watch.lock"), process.execPath, import.meta.path, "--locked", ...args], { stdout: "inherit", stderr: "inherit" });
    process.exitCode = await child.exited;
  } else {
    // Fetch seed data without the alarm lock. Only the final merge below takes it, for a local file write.
    const controller = new AbortController(), timer = setTimeout(() => {
      controller.abort();
      if (merge) process.exit(1);
    }, merge ? 5_000 : seed === undefined ? 240_000 : 35_000);
    const abort = () => controller.abort();
    process.on("SIGTERM", abort); process.on("SIGINT", abort);
    try {
      if (merge) {
        const incoming = JSON.parse(await Bun.stdin.text());
        controller.signal.throwIfAborted();
        const current = readOldCoinState(cfg.dataDir, new Date().toISOString());
        saveOldCoinState(cfg.dataDir, mergeOldCoinWatched(current, incoming, Date.now()));
      } else if (seed !== undefined) {
        const result = await seedOldCoinWatch({ root: cfg.dataDir, now: Date.now, signal: controller.signal, dryRun, sources: oldCoinSources(undefined, true),
          save: async state => {
            const child = Bun.spawn(["flock", "-n", "-E", "75", join(cfg.dataDir, "old-coin-watch.lock"), process.execPath, import.meta.path, "--locked", "--merge-watch"],
              { stdin: new TextEncoder().encode(JSON.stringify(state.watched)), stdout: "inherit", stderr: "inherit" });
            const status = await child.exited;
            if (status !== 0) throw new Error(status === 75 ? "Live alarm holds the lock; seed was not saved. Retry this chunk." : "Seed merge failed; retry this chunk.");
          },
        }, seed);
        console.log(JSON.stringify(result));
      } else {
        const sources = oldCoinSources(), scanHeight = height === "tip" ? await sources.tip(controller.signal) : height === undefined ? undefined : Number(height);
        const result = await runOldCoinWatch({ root: cfg.dataDir, now: Date.now, signal: controller.signal, dryRun,
          scanHeight, sources, ruleLine: cfg.oldCoin?.ruleLine,
          telegram: oldCoinTelegramTransport(cfg.lead), lead: oldCoinLeadTransport(cfg.lead, watchTriageLink(cfg)) });
        console.log(JSON.stringify(result, null, dryRun ? 2 : undefined));
        // A failed source or a chain change mid-scan keeps the cursor and is retried next minute; a spell longer than
        // 20 minutes reaches the triage conversation as the blind line. A failed exit here would only feed the job checks every minute.
        if (result.errors.length && dryRun) process.exitCode = 1;
      }
    } catch (e) {
      console.error(e instanceof Error ? e.message : "Old-coin watch failed; retained state was not reset."); process.exitCode = 1;
    } finally { if (timer !== undefined) clearTimeout(timer); process.off("SIGTERM", abort); process.off("SIGINT", abort); }
  }
}

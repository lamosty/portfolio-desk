#!/usr/bin/env bun
import { join } from "node:path";
import { config } from "../src/config";
import { watchTriageLink } from "../src/level-notify";
import { keyRecoveryLeadTransport, runKeyRecoveryWatch } from "../src/key-recovery-watch";

export function keyRecoveryFlags(args: string[]): { dryRun: boolean; locked: boolean } {
  let dryRun = false, locked = false;
  for (const flag of args) {
    if (flag === "--dry-run") dryRun = true;
    else if (flag === "--locked") locked = true;
    else throw new Error("Usage: key-recovery-watch.ts [--dry-run]");
  }
  return { dryRun, locked };
}

if (import.meta.main) {
  const args = process.argv.slice(2), flags = keyRecoveryFlags(args), cfg = config();
  if (!flags.locked) {
    const child = Bun.spawn(["flock", "-n", "-E", "0", join(cfg.dataDir, "key-recovery-watch.lock"), process.execPath, import.meta.path, "--locked", ...args], { stdout: "inherit", stderr: "inherit" });
    process.exitCode = await child.exited;
  } else {
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 240_000), abort = () => controller.abort();
    process.on("SIGTERM", abort); process.on("SIGINT", abort);
    try {
      const result = await runKeyRecoveryWatch({ root: cfg.dataDir, now: Date.now, signal: controller.signal, dryRun: flags.dryRun,
        lead: flags.dryRun ? undefined : keyRecoveryLeadTransport(watchTriageLink(cfg)) });
      if (flags.dryRun) {
        console.log(`Hits: ${result.hits}\n${result.wouldSend.length ? `Would send:\n${result.wouldSend.join("\n\n")}`
          : result.lines.length ? `Queued by wake limit:\n${result.lines.join("\n")}` : "No lead message."}${result.errors.length ? `\n${result.errors.join("\n")}` : ""}`);
      } else console.log(JSON.stringify({ skipped: result.skipped, hits: result.hits, errors: result.errors, delivery: result.delivery }));
      // A source outage gets its own notice line after 30 minutes; don't produce a job failure every scheduled minute.
      if (flags.dryRun && result.errors.length) process.exitCode = 1;
    } catch (e) {
      console.error(e instanceof Error ? e.message : "Key-recovery watch failed; retained state was not reset."); process.exitCode = 1;
    } finally { clearTimeout(timer); process.off("SIGTERM", abort); process.off("SIGINT", abort); }
  }
}

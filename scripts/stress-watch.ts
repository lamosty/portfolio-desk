#!/usr/bin/env bun
import { join } from "node:path";
import { config } from "../src/config";
import { watchTriageLink } from "../src/level-notify";
import { runStressWatch, stressLeadTransport } from "../src/stress-watch";

export function stressFlags(args: string[]): { dryRun: boolean; arm?: "BTC"; locked: boolean } {
  let dryRun = false, locked = false, arm: "BTC" | undefined;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === "--dry-run") dryRun = true;
    else if (flag === "--locked") locked = true;
    else if (flag === "--arm" && args[++i] === "BTC") arm = "BTC";
    else throw new Error("Usage: stress-watch.ts [--dry-run] [--arm BTC]");
  }
  return { dryRun, locked, ...(arm ? { arm } : {}) };
}

if (import.meta.main) {
  const args = process.argv.slice(2), flags = stressFlags(args), cfg = config();
  if (!flags.locked) {
    // The minute run skips quietly when the last one still runs; --arm waits for it, and fails visibly after 60 seconds.
    const child = Bun.spawn(["flock", ...(flags.arm ? ["-w", "60"] : ["-n", "-E", "0"]), join(cfg.dataDir, "stress-watch.lock"), process.execPath, import.meta.path, "--locked", ...args], { stdout: "inherit", stderr: "inherit" });
    process.exitCode = await child.exited;
  } else {
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 50_000), abort = () => controller.abort();
    process.on("SIGTERM", abort); process.on("SIGINT", abort);
    try {
      const result = await runStressWatch({ root: cfg.dataDir, now: Date.now, signal: controller.signal, ...flags, lead: stressLeadTransport(watchTriageLink(cfg)) });
      console.log(flags.dryRun ? `${Object.values(result.snapshots).map(s => s.text).join("\n\n")}\n${result.wouldSend.length ? `Would send:\n${result.wouldSend.join("\n\n")}` : "No lead message."}${result.errors.length ? `\n${result.errors.join("\n")}` : ""}` : JSON.stringify({ errors: result.errors, delivery: result.delivery }));
      if (flags.dryRun && result.errors.length) process.exitCode = 1;
    } catch (e) {
      console.error(e instanceof Error ? e.message : "Stress watch failed; retained state was not reset."); process.exitCode = 1;
    } finally { clearTimeout(timer); process.off("SIGTERM", abort); process.off("SIGINT", abort); }
  }
}

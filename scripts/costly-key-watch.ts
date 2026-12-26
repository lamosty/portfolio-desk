#!/usr/bin/env bun
import { join } from "node:path";
import { config } from "../src/config";
import { watchTriageLink } from "../src/level-notify";
import { costlyKeyLeadTransport, runCostlyKeyWatch } from "../src/costly-key-watch";

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.some(a => a !== "--dry-run" && a !== "--refresh")) throw new Error("Usage: costly-key-watch.ts [--dry-run] [--refresh]");
  const dryRun = args.includes("--dry-run"), cfg = (() => { try { return config(); } catch { throw new Error("Costly-key watch configuration unavailable."); } })();
  if (!dryRun && process.env.DESK_COSTLY_KEY_LOCKED !== "1") {
    const child = Bun.spawn(["flock", "-n", "-E", "0", join(cfg.dataDir, "costly-key-watch.lock"), process.execPath, import.meta.path, ...args],
      { env: { ...process.env, DESK_COSTLY_KEY_LOCKED: "1" }, stdout: "inherit", stderr: "inherit" });
    process.exitCode = await child.exited;
  } else {
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 25 * 60_000), abort = () => controller.abort();
    process.on("SIGTERM", abort); process.on("SIGINT", abort);
    try {
      const result = await runCostlyKeyWatch({ root: cfg.dataDir, signal: controller.signal, dryRun, refresh: args.includes("--refresh"),
        lead: dryRun ? undefined : costlyKeyLeadTransport(watchTriageLink(cfg)) });
      if (dryRun) {
        // Only fresh public chain observations are printed; private labels, saved wakes and extra-file rows stay private.
        console.log(JSON.stringify({ complete: result.complete, list: result.state.listReport,
          publicAddresses: result.state.addresses.filter(r => r.source !== "extra").map(r => ({ address: r.address, kind: r.kind, bits: r.bits,
            ...(r.observedAt !== undefined && r.observedAt >= result.state.lastAttemptAt ? { balance: r.totals?.balance } : {}) })),
          publicSpends: result.state.addresses.filter(r => r.source !== "extra").flatMap(r => r.spends.filter(s => s.firstSeen >= result.state.lastAttemptAt)
            .map(s => ({ address: r.address, ...s }))),
          wouldSend: result.wouldSend ? "Lead message would be sent; its private-state text is withheld." : "No lead message.", errors: result.errors }, null, 2));
      } else console.log(JSON.stringify({ complete: result.complete, delivery: result.delivery, errors: result.errors }));
      if (dryRun && !result.complete) process.exitCode = 1;
    } catch { console.error("Costly-key watch failed; retained state was not reset."); process.exitCode = 1; }
    finally { clearTimeout(timer); process.off("SIGTERM", abort); process.off("SIGINT", abort); }
  }
}

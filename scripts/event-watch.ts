#!/usr/bin/env bun
import { politeExitCode } from "../src/data/polite-http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../src/config";
import { runEventPoll } from "../src/event-watch";
import { levelProcess, levelTransports, watchTriageLink } from "../src/level-notify";
import { saveLevelJson } from "../src/level-watch";

if (import.meta.main) {
  const cfg = config(), root = cfg.dataDir;
  if (!process.argv.includes("--locked")) {
    // Manual invocations and the quiet shell schedule share one OS lock.
    const child = Bun.spawn(["flock", "-n", "-E", "0", join(root, "event-watch.lock"), process.execPath, import.meta.path, "--locked"], { stdout: "inherit", stderr: "inherit" });
    process.exitCode = await child.exited;
  } else {
    const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), 110000);
    process.on("SIGTERM", () => controller.abort()); process.on("SIGINT", () => controller.abort());
    try {
      const channels = (): Record<string, string> => {
        try { return Object.fromEntries((JSON.parse(readFileSync(join(root, "event-watch-state.json"), "utf8")).notices ?? []).flatMap((n: any) => Object.entries(n.channels).map(([c, s]) => [`${n.id} ${c}`, s]))); } catch { return {}; }
      };
      const before = channels();
      const status = await runEventPoll({ root, now: Date.now(), signal: controller.signal,
        send: levelTransports(cfg.lead, join(root, "bin/level-notify.ts"), levelProcess, "event", watchTriageLink(cfg)) });
      const problems = [...status.errors.map(e => `${e.path}: ${e.message}`),
        // Like level-watch, flag only receipts that became bad in this run; an old failed
        // notice stays in the status file but must not turn every weekly run red.
        ...Object.entries(channels()).filter(([k, s]) => s !== before[k] && ["failed", "uncertain", "accepted_without_reply_link"].includes(s))
          .map(([k, s]) => `Event delivery ${k}: ${s}`)];
      if (problems.length) {
        // Completed findings remain in the status file, without failing the schedule.
        console.log(problems.join("\n"));
      } else {
        // Exit 0 closes a quiet or successfully delivered poll silently.
        process.exitCode = 0;
      }
    } catch {
      saveLevelJson(root, "event-watch-status.json", { asOf: new Date().toISOString(),
        errors: [{ path: "event-watch", block: 0, message: "Unexpected event poll failure. Retained state was not reset; no uncertain dispatch will be replayed." }] });
      // Exit 1 marks an unexpected crash, distinct from a known coverage/delivery problem.
      process.exitCode = politeExitCode();
    } finally { clearTimeout(timeout); }
  }
}

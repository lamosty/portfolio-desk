#!/usr/bin/env bun
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config, deskTimeZone } from "../src/config";
import { claimWhyChecks, completeWhyCheck, failWhyCheck, type WhyCheckContext } from "../src/why-check";

// Every state operation shares the gate's short lock; models never hold it.
async function locked(args: string[]) {
  const root = config().dataDir;
  mkdirSync(join(root, "logs"), { recursive: true, mode: 0o700 });
  // A delayed why-read must finish publishing before the night's queue is frozen.
  const child = Bun.spawn(["flock", "-w", "600", join(root, "logs/job-why-read.lock"), "flock", "-w", "30", join(root, "logs/leaders-state.lock"), process.execPath, import.meta.path, ...args], { stdout: "pipe", stderr: "inherit" });
  const [text, status] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  if (status) throw new Error("Price-check state operation failed.");
  return text;
}

if (import.meta.main) {
  const [command = "run", ...args] = process.argv.slice(2), root = config().dataDir;
  if (command === "claim") console.log(JSON.stringify(claimWhyChecks(root, new Date().toISOString())));
  else if (command === "complete") {
    const [job, file, published, terminal] = args;
    completeWhyCheck(root, job!, file!, JSON.parse(published!), terminal!);
  } else if (command === "fail") {
    const [job, file, reason] = args;
    failWhyCheck(root, job!, file!, reason!, new Date().toISOString());
  } else if (command === "run") {
    // Three pairs can finish in 110 minutes. Do not start a late pair that could miss 07:00.
    const zone = deskTimeZone(), clock = new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date());
    if (clock < "01:15" || clock > "04:45") throw new Error(`Price checks start only between 01:15 and 04:45 in the desk's time zone (${zone}).`);
    const batch: WhyCheckContext[] = JSON.parse(await locked(["claim"]));
    const dir = join(root, "logs", "why-checks"); mkdirSync(dir, { recursive: true, mode: 0o700 });
    const results = await Promise.allSettled(batch.map(async (ctx, index) => {
      const file = join(dir, `${ctx.date}-${crypto.randomUUID()}.json`);
      writeFileSync(file, JSON.stringify(ctx) + "\n", { mode: 0o600, flag: "wx" });
      for (const [job, engine, model, effort] of [["why-check", "claude", "opus", "high"], ["why-review", "codex", "gpt-6.1-sol", "xhigh"]]) {
        const child = Bun.spawn(["bash", "scripts/run-job.sh", job!, file], { cwd: join(import.meta.dir, ".."),
          // Separate pairs must not disconnect one another's broker client. The
          // writer exits before the reviewer reuses its pair's ID (220–222).
          env: { ...process.env, DESK_IBKR_CLIENT_ID: String(220 + index), DESK_JOB_ENGINE: engine, DESK_JOB_MODEL: model, DESK_JOB_EFFORT: effort, DESK_JOB_LIMIT_EXIT: "4" }, stdout: "ignore", stderr: "inherit" });
        if (await child.exited) throw new Error("Price-check engine failed; checking stage retained.");
        if (job === "why-check" && !JSON.parse(readFileSync(file, "utf8")).checkNote) throw new Error("Price-check writer did not publish its hand-off.");
      }
    }));
    console.log(JSON.stringify({ pairs: batch.length, failed: results.filter(r => r.status === "rejected").length }));
    if (results.some(r => r.status === "rejected")) process.exitCode = 1;
  } else throw new Error("usage: why-check.ts run | claim | complete <job> <context> <published-json> <terminal> | fail <job> <context> <reason>");
}

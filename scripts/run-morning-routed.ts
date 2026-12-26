#!/usr/bin/env bun
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { ROOT, config } from "../src/config";
import { alarmRoute, allowanceInsufficient, ASTRA_CHOICE, primaryEngine, telegramRoutingSettings, type EngineChoice } from "../src/telegram-routing";
import { readBoardQuota, recheckAstra } from "../src/board-allowance";
import { ALARM_USAGE_SHORT, ALARM_USAGE_UNKNOWN } from "../src/alarm-read";

/** Same Morning brief/publication path for either engine. Quota is sampled once;
 * unknown Claude preserves the scheduled Morning's existing Opus attempt. */
export async function runMorning(context?: string, inputSignal = new AbortController().signal) {
  const deadline = Date.now() + 55 * 60_000, timeout = AbortSignal.timeout(55 * 60_000), signal = AbortSignal.any([inputSignal, timeout]);
  const settings = telegramRoutingSettings(), dataDir = config().dataDir;
  const quota = await readBoardQuota(settings.boardUsageReader, signal);
  const configured = primaryEngine(), opus: EngineChoice = { engine: "claude", model: "opus", effort: configured.engine === "claude" ? configured.effort : null };
  let choice = opus, reason = quota.claude.status === "unknown" ? "usage_unknown_try_primary" : "primary_allowance_available";
  if (allowanceInsufficient(quota.claude, "claude")) {
    const route = alarmRoute(quota.claude, quota.astra);
    if (route !== "astra") return { exitCode: route === "short" ? 4 : 1, text: route === "short" ? ALARM_USAGE_SHORT : ALARM_USAGE_UNKNOWN };
    choice = ASTRA_CHOICE; reason = "board_astra_allowance_available";
  }
  const routeId = randomUUID(), logDir = join(dataDir, "logs");
  mkdirSync(logDir, { recursive: true, mode: 0o700 });
  for (let attempt = 1; attempt <= 2; attempt++) {
    if (signal.aborted) return { exitCode: timeout.aborted ? 124 : 143, text: "" };
    appendFileSync(join(logDir, "morning-routing.jsonl"), JSON.stringify({ routeId, attempt, at: new Date().toISOString(), choice, reason, quota, quotaReads: 1 }) + "\n", { mode: 0o600 });
    // Routed children need the recognized limit exit so the next engine can answer.
    const env = { ...process.env, DESK_JOB_LIMIT_EXIT: "4", DESK_DATA_DIR: dataDir, DESK_MORNING_ROUTE_ID: routeId, DESK_JOB_ENGINE: choice.engine, DESK_JOB_MODEL: choice.model! };
    if (choice.effort) env.DESK_JOB_EFFORT = choice.effort; else delete env.DESK_JOB_EFFORT;
    for (const key of ["DESK_BOARD_USAGE_READER", "DESK_TELEGRAM_USAGE_READER", "DESK_TELEGRAM_ASTRA_USAGE_READER", "DESK_TELEGRAM_FALLBACK_ENGINE", "DESK_TELEGRAM_FALLBACK_MODEL", "DESK_TELEGRAM_FALLBACK_EFFORT"]) delete env[key];
    const remainingSeconds = Math.max(1, Math.floor((deadline - Date.now()) / 1000));
    const child = Bun.spawn(["bash", join(ROOT, "ops/run-engine.sh"), `${remainingSeconds}s`, "bash", join(ROOT, "scripts/run-job.sh"), "morning", ...(context ? [context] : [])], { cwd: ROOT, env, stdout: "pipe", stderr: "ignore" });
    const stop = () => child.kill("SIGTERM");
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    let exitCode: number, text: string;
    try { [exitCode, text] = await Promise.all([child.exited, new Response(child.stdout).text()]); }
    finally { signal.removeEventListener("abort", stop); }
    if (signal.aborted) return { exitCode: timeout.aborted ? 124 : 143, text: "" };
    if (exitCode !== 4) return { exitCode, text: text.trim() };
    let verifiedUsageLimit = false;
    try { verifiedUsageLimit = readFileSync(join(logDir, "runs.jsonl"), "utf8").split("\n").filter(Boolean).some(line => {
      try { const row = JSON.parse(line); return row.morningRouteId === routeId && row.job === "morning" && row.engine === choice.engine && row.exitCode === 4 && row.limitKind === "usage"; } catch { return false; }
    }); } catch { /* Unknown completion is never permission to fall back. */ }
    if (!verifiedUsageLimit) return { exitCode, text: text.trim() };
    if (choice.engine === "codex") return { exitCode: 4, text: allowanceInsufficient(quota.claude, "claude") || attempt === 2 ? ALARM_USAGE_SHORT : ALARM_USAGE_UNKNOWN };
    // run-job has finished, reaped its engine, and retained the limited draft.
    // Validate the original Astra observation again; never fetch another snapshot.
    const route = alarmRoute(quota.claude, recheckAstra(quota.astra), true);
    if (route !== "astra") return { exitCode: route === "short" ? 4 : 1, text: route === "short" ? ALARM_USAGE_SHORT : ALARM_USAGE_UNKNOWN };
    choice = ASTRA_CHOICE; reason = "recognized_usage_limit";
  }
  return { exitCode: 1, text: "Morning route could not finish." };
}

if (import.meta.main) {
  try {
    if (process.argv.length > 3) throw new Error("Too many arguments.");
    const controller = new AbortController();
    process.on("SIGTERM", () => controller.abort()); process.on("SIGINT", () => controller.abort());
    // Serialize the complete route, including its one preflight and any fallback.
    if (process.env.DESK_MORNING_ROUTE_LOCKED !== "1") {
      const logDir = join(config().dataDir, "logs"); mkdirSync(logDir, { recursive: true, mode: 0o700 });
      const child = Bun.spawn(["flock", "--no-fork", "-n", "-E", "73", join(logDir, "morning-route.lock"), process.execPath, import.meta.path, ...process.argv.slice(2)], {
        cwd: ROOT, env: { ...process.env, DESK_MORNING_ROUTE_LOCKED: "1" }, stdout: "inherit", stderr: "ignore",
      });
      const stop = () => child.kill("SIGTERM"); controller.signal.addEventListener("abort", stop, { once: true });
      const code = await child.exited;
      process.exitCode = code === 73 ? 0 : code;
    } else {
      const result = await runMorning(process.argv[2], controller.signal);
      if (result.text) console.log(result.text); process.exitCode = result.exitCode;
    }
  } catch { console.error("Morning route failed; check its installation settings."); process.exitCode = 1; }
}

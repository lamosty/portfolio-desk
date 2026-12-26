#!/usr/bin/env bun
import {
  acquireGrokUsageLock, appendGrokUsageHistory, grokUsageHistoryPath, grokUsageLatestPath,
  grokUsageLockPath, grokUsageReady, grokUsageTmpDir, readGrokUsageViaTmux, writeGrokUsageLatest,
} from "../src/data/grok-usage";

const USAGE = "Grok usage: usage: bun scripts/grok-usage.ts";

function envMs(env: Record<string, string | undefined>, key: string): number | undefined {
  const raw = env[key]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  return Number(raw);
}

export async function main(args = process.argv.slice(2), env: Record<string, string | undefined> = process.env): Promise<number> {
  if (args.length) {
    console.error(USAGE);
    return 2;
  }
  const ready = grokUsageReady(env);
  if (!ready.ok) {
    console.log(ready.line);
    return 0;
  }

  const unlock = await acquireGrokUsageLock(grokUsageLockPath(env), {
    waitMs: envMs(env, "GROK_USAGE_LOCK_WAIT_MS"),
    pollMs: envMs(env, "GROK_USAGE_POLL_MS"),
  });
  if (!unlock) {
    console.log("busy");
    return 0;
  }

  const latestPath = grokUsageLatestPath(env);
  const historyPath = grokUsageHistoryPath(env);
  try {
    const res = await readGrokUsageViaTmux({
      bin: ready.bin,
      tmpParent: grokUsageTmpDir(env),
      env,
      readyTimeoutMs: envMs(env, "GROK_USAGE_READY_TIMEOUT_MS"),
      panelTimeoutMs: envMs(env, "GROK_USAGE_PANEL_TIMEOUT_MS"),
      pollMs: envMs(env, "GROK_USAGE_POLL_MS"),
    });
    if (res.ok) {
      writeGrokUsageLatest(latestPath, res.reading);
      appendGrokUsageHistory(historyPath, res.reading);
      console.log(`Grok usage: ${res.reading.plan} ${res.reading.weeklyPct}% (resets ${res.reading.resetsAt}).`);
      return 0;
    }
    appendGrokUsageHistory(historyPath, { at: new Date().toISOString(), error: res.error });
    if (res.versionRefused) {
      console.log(`Grok usage: skipped: ${res.error}.`);
      return 0;
    }
    console.error(`Grok usage: failed: ${res.error}.`);
    return 1;
  } finally {
    unlock();
  }
}

if (import.meta.main) process.exitCode = await main();

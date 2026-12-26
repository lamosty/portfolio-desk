#!/usr/bin/env bun
import { config, deskTimeZone, type DeskConfig } from "../src/config";
import type { GrokXConfig } from "../src/data/grok-x";
import { isValidForceSymbol, moverNoticeLink, moverSessionGate, runMoverWatch } from "../src/mover-watch";

const USAGE = "Usage: bun scripts/mover-watch.ts [--dry-run] [--force <SYMBOL>]";
const RUN_TIMEOUT_MS = 10 * 60_000;

export function parseMoverArgs(args: string[]): { dryRun: boolean; forceSymbol?: string } | { error: string } {
  let dryRun = false;
  let forceSymbol: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--force") {
      const value = args[++i];
      if (!value || !isValidForceSymbol(value)) return { error: USAGE };
      forceSymbol = value.trim().toUpperCase();
    } else {
      return { error: USAGE };
    }
  }
  return { dryRun, ...(forceSymbol ? { forceSymbol } : {}) };
}

export async function main(args = process.argv.slice(2), now: () => number = Date.now): Promise<number> {
  const parsed = parseMoverArgs(args);
  if ("error" in parsed) {
    console.error(parsed.error);
    return 2;
  }

  const gate = moverSessionGate(now());
  if (!gate.open) {
    console.log(`Mover watch: session closed (${gate.reason}).`);
    return 0;
  }

  const cfg = config();
  const grokConfig = (cfg as DeskConfig & { grokX?: GrokXConfig }).grokX;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RUN_TIMEOUT_MS);
  const stop = () => controller.abort();
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);

  try {
    const result = await runMoverWatch({
      root: cfg.dataDir,
      now,
      signal: controller.signal,
      dryRun: parsed.dryRun,
      forceSymbol: parsed.forceSymbol,
      timeZone: deskTimeZone(),
      grokConfig,
      leadLink: moverNoticeLink(cfg),
    });
    if (result.exitCode !== 0 && !parsed.dryRun) {
      console.error(result.line);
    } else {
      console.log(result.line);
      if (parsed.dryRun && result.message) {
        console.log(result.message);
      }
    }
    return result.exitCode;
  } catch (e) {
    const msg = e instanceof Error && e.message ? e.message.replace(/\s+/g, " ").trim() : "unknown error";
    console.error(`Mover watch failed: ${msg}`);
    return 1;
  } finally {
    clearTimeout(timer);
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
  }
}

if (import.meta.main) {
  process.exitCode = await main();
}

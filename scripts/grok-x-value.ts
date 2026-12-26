#!/usr/bin/env bun
import { config, deskTimeZone } from "../src/config";
import { readGrokXRuns } from "../src/data/grok-x";
import { readGrokUsageHistory } from "../src/data/grok-usage";
import { formatValueReport, markFirstFact, readValueMarks, type ValueEffect } from "../src/data/grok-x-value";

const USAGE = [
  "usage:",
  "  bun scripts/grok-x-value.ts mark <link> --effect changed|confirmed --why \"<one line>\" --by \"<engine / model>\"",
  "  bun scripts/grok-x-value.ts report --from YYYY-MM-DD --to YYYY-MM-DD",
].join("\n");

export function main(args = process.argv.slice(2)): number {
  const cmd = args[0];
  const root = config().dataDir;

  if (cmd === "mark") {
    const link = args[1];
    if (!link || link.startsWith("--")) { console.error(USAGE); return 2; }
    let effect: string | undefined, why: string | undefined, by: string | undefined;
    for (let i = 2; i < args.length; i++) {
      const a = args[i]!;
      if (a === "--effect" && args[i + 1] !== undefined) effect = args[++i];
      else if (a === "--why" && args[i + 1] !== undefined) why = args[++i];
      else if (a === "--by" && args[i + 1] !== undefined) by = args[++i];
      else { console.error(USAGE); return 2; }
    }
    if ((effect !== "changed" && effect !== "confirmed") || !why || !by) {
      console.error(USAGE);
      return 2;
    }
    try {
      const saved = markFirstFact(root, { link, effect: effect as ValueEffect, why, by });
      console.log(`Marked ${saved.effect}: ${saved.link}`);
      return 0;
    } catch (e) {
      console.error(`Grok X value: ${(e as Error).message}`);
      return 1;
    }
  }

  if (cmd === "report") {
    let fromDay: string | undefined, toDay: string | undefined;
    for (let i = 1; i < args.length; i++) {
      const a = args[i]!;
      if (a === "--from" && args[i + 1] !== undefined) fromDay = args[++i];
      else if (a === "--to" && args[i + 1] !== undefined) toDay = args[++i];
      else { console.error(USAGE); return 2; }
    }
    const day = /^\d{4}-\d{2}-\d{2}$/;
    if (!fromDay || !toDay || !day.test(fromDay) || !day.test(toDay) || fromDay > toDay) {
      console.error(USAGE);
      return 2;
    }
    const runs = readGrokXRuns(root);
    const marks = readValueMarks(root);
    const history = readGrokUsageHistory();
    console.log(formatValueReport(runs, marks, history, fromDay, toDay, deskTimeZone()));
    return 0;
  }

  console.error(USAGE);
  return 2;
}

if (import.meta.main) process.exitCode = main();

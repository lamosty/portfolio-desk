#!/usr/bin/env bun
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { config } from "../src/config";
import { watchTriageLink } from "../src/level-notify";
import { politeExitCode } from "../src/data/polite-http";
import { changeResultsExtra, formatResultsNames, probeResults, resultsClock, resultsConfirmationGaps, resultsNames, runResultsWatch, saveResultsNames, validResultsDate } from "../src/results-watch";

export async function resultsWatchMain(args = process.argv.slice(2), signal: AbortSignal = new AbortController().signal) {
  const cfg = config(), root = join(cfg.dataDir, "results-watch");
  const [command, symbol, option, value] = args;
  if (command === "confirmations" && (args.length === 1 || args.length === 3 && symbol === "--days" && /^\d+$/.test(option ?? ""))) {
    console.log(JSON.stringify(await resultsConfirmationGaps(root, resultsClock(Date.now()).date, option === undefined ? 30 : Number(option), signal), null, 2));
    return 0;
  }
  if (!args.length) {
    if (!resultsClock(Date.now()).active) return 0;
    const result = await runResultsWatch({ root, lead: cfg.lead, noticeLink: watchTriageLink(cfg), now: Date.now(), signal });
    if (result.errors.length) console.log(result.errors.join("\n"));
    return result.errors.length ? politeExitCode() : 0;
  }
  if (command === "probe" && args.length === 4 && option === "--out" && symbol && value) {
    const saved = await probeResults(symbol, value, signal); console.log(JSON.stringify(saved, null, 2)); return 0;
  }
  if ((command === "list" || command === "build") && (args.length === 1 || args.length === 3 && symbol === "--date" && option && validResultsDate(option))) {
    const date = option ?? resultsClock(Date.now()).date;
    if (command === "build") await saveResultsNames(root, date, signal);
    console.log(formatResultsNames(await resultsNames(root, date, signal))); return 0;
  }
  if (command === "add" && args.length === 3 && symbol && option && validResultsDate(option) || command === "remove" && args.length === 2 && symbol) {
    await changeResultsExtra(root, symbol!, command === "add" ? option : undefined);
    const date = resultsClock(Date.now()).date;
    console.log(formatResultsNames(await resultsNames(root, date, signal))); return 0;
  }
  throw new Error("Usage: bun scripts/results-watch.ts [build [--date YYYY-MM-DD] | confirmations [--days N] | add <SYMBOL> <YYYY-MM-DD> | remove <SYMBOL> | list [--date YYYY-MM-DD] | probe <SYMBOL> --out <folder>]");
}
if (import.meta.main) {
  const args = process.argv.slice(2), locked = args[0] === "--locked";
  if (!locked && args[0] !== "confirmations") {
    // A slow calendar build must never hold up the two-minute poller.
    const root = join(config().dataDir, "results-watch"); mkdirSync(root, { recursive: true, mode: 0o700 });
    if (!args.length && !resultsClock(Date.now()).active) process.exitCode = 0;
    else {
      const child = Bun.spawn(["flock", "-n", "-E", "0", join(root, args[0] === "build" ? "build.lock" : "watch.lock"), process.execPath, import.meta.path, "--locked", ...args], { stdout: "inherit", stderr: "inherit" });
      process.exitCode = await child.exited;
    }
  } else {
    const commandArgs = locked ? args.slice(1) : args;
    const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), commandArgs[0] === "build" ? 25 * 60_000 : 110_000);
    process.on("SIGTERM", () => controller.abort()); process.on("SIGINT", () => controller.abort());
    try { process.exitCode = await resultsWatchMain(commandArgs, controller.signal); }
    catch (e) {
      console.error(e instanceof Error && e.message.startsWith("Usage:") ? e.message : "Results watch stopped; retained state was not reset. Check source access and saved files.");
      process.exitCode = politeExitCode();
    } finally { clearTimeout(timeout); }
  }
}

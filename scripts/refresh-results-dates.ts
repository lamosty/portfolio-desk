#!/usr/bin/env bun
// Daily refresh of results dates for held US shares and the Book's linked companies.
// Prints counts only: never a symbol or a date. Exit 0 whenever it ran, whatever the provider said.
import { join } from "node:path";
import { config } from "../src/config";
import { earnings } from "../src/data/marketdata";
import { refreshResultsDates, resultsRefreshSymbols } from "../src/results-dates-refresh";

if (import.meta.main) {
  const args = process.argv.slice(2), dryRun = args.includes("--dry-run");
  if (args.some(a => !["--dry-run", "--locked"].includes(a))) { console.error("Usage: refresh-results-dates.ts [--dry-run]"); process.exit(2); }
  const dataDir = config().dataDir;
  if (!args.includes("--locked")) {
    // Its own lock: a second run while one is going exits quietly instead of reading twice.
    const p = Bun.spawn(["flock", "-n", "-E", "0", join(dataDir, "results-dates.lock"), process.execPath, import.meta.path, "--locked", ...args], { stdout: "inherit", stderr: "inherit" });
    process.exitCode = await p.exited;
  } else {
    try {
      const symbols = resultsRefreshSymbols();
      if (dryRun) console.log(JSON.stringify({ dryRun: true, symbols: symbols.length }));
      else {
        const status = await refreshResultsDates(dataDir, symbols, (symbol, opts) => earnings(symbol, opts));
        console.log(JSON.stringify({ symbols: status.symbols, failed: status.failed, credits: status.credits }));
      }
    } catch (e) {
      // The message may come from the Book or the account files; print only that the run failed.
      console.error(`Results dates refresh could not run or save: ${(e as Error).name}`);
      process.exitCode = 1;
    }
  }
}

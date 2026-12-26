#!/usr/bin/env bun
import { join } from "node:path";
import { config } from "../src/config";
import { emptyHolderBook, readHolderBook } from "../src/big-holders";
import { refreshHolderBook } from "../src/data/big-holder-book";
import { refreshHolderFilings, formatHolderFilings } from "../src/data/big-holder-filings";
import { refreshBitcoinFunds, formatBitcoinFunds } from "../src/data/bitcoin-funds";
import { mergeHolderCheck, prepareHolderCheck } from "../src/data/big-holder-refresh";
import { oldCoinSources, readOldCoinState, saveOldCoinState } from "../src/old-coin-watch";

if (import.meta.main) {
  const args = process.argv.slice(2), cfg = config(), dryRun = args.includes("--dry-run"), merge = args.includes("--merge-holders");
  if (args.some(a => !["--dry-run", "--locked", "--merge-holders", "--refresh-book"].includes(a)) || merge && (dryRun || !args.includes("--locked")))
    throw new Error("Usage: big-holders.ts [--dry-run] [--refresh-book]");
  if (!args.includes("--locked")) {
    // This worker has its own lock. Source failures must never occupy the alarm lock.
    const p = Bun.spawn(["flock", "-n", "-E", "0", join(cfg.dataDir, "big-holders.lock"), process.execPath, import.meta.path, "--locked", ...args], { stdout: "inherit", stderr: "inherit" });
    process.exitCode = await p.exited;
  } else {
    const controller = new AbortController(), timer = setTimeout(() => { controller.abort(); if (merge) process.exit(1); }, merge ? 5_000 : 180_000);
    const abort = () => controller.abort(); process.on("SIGTERM", abort); process.on("SIGINT", abort);
    try {
      if (merge) {
        const incoming = JSON.parse(await Bun.stdin.text()); controller.signal.throwIfAborted();
        saveOldCoinState(cfg.dataDir, mergeHolderCheck(readOldCoinState(cfg.dataDir, new Date().toISOString()), readHolderBook(cfg.dataDir), incoming));
      } else {
        const signal = controller.signal, now = Date.now(), errors: string[] = [];
        // SEC attempts are cached for five minutes; fund pages at most once per day.
        const filings = await refreshHolderFilings({ root: cfg.dataDir, now, signal, dryRun });
        let book;
        try { book = readHolderBook(cfg.dataDir); }
        catch { book = emptyHolderBook(new Date(now).toISOString()); }
        if (!book.holders.length || args.includes("--refresh-book") || now - Date.parse(book.refreshedAt) >= 7 * 86_400_000) {
          try { book = await refreshHolderBook({ root: cfg.dataDir, now, signal, dryRun, filings }); }
          catch { errors.push("Wallet sources unavailable; retained prior address book."); }
        }
        const funds = await refreshBitcoinFunds({ root: cfg.dataDir, now, signal, dryRun });
        try {
          const check = await prepareHolderCheck({ book, state: readOldCoinState(cfg.dataDir, new Date(now).toISOString()), sources: oldCoinSources(undefined, true), now, signal });
          if (check && !dryRun) {
            // Same pattern as --seed-watch: only a local compare-and-save takes the alarm lock. The alarm holds that
            // lock for part of every minute, so a no-wait attempt lost most tries; wait up to 20 seconds for it instead.
            // The fetch above is already done, so waiting here never holds the alarm lock during network work.
            const p = Bun.spawn(["flock", "-w", "20", "-E", "75", join(cfg.dataDir, "old-coin-watch.lock"), process.execPath, import.meta.path, "--locked", "--merge-holders"],
              { stdin: new TextEncoder().encode(JSON.stringify(check)), stdout: "inherit", stderr: "inherit" });
            const status = await p.exited;
            if (status !== 0) throw new Error(status === 75 ? "Live alarm holds the lock; wallet re-check will retry." : "Wallet merge failed; retained prior projection.");
          }
        } catch (e) { errors.push(e instanceof Error ? e.message : "Wallet re-check failed; retained prior projection."); }
        console.log(JSON.stringify({ dryRun, holderAddresses: book.addresses.length, exchangeLabels: book.exchanges.length, filings: formatHolderFilings(filings), fundLine: formatBitcoinFunds(funds, now), notes: book.notes, errors }));
        if (errors.length || filings.errors.length) process.exitCode = 1;
      }
    } finally { clearTimeout(timer); process.off("SIGTERM", abort); process.off("SIGINT", abort); }
  }
}

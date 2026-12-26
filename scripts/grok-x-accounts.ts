#!/usr/bin/env bun
import { config, deskTimeZone, type DeskConfig } from "../src/config";
import { GROK_X_DEFAULT_MAX_FOLLOWED, grokXSettings, readGrokXRuns, splitContrarianHandles, type GrokXConfig } from "../src/data/grok-x";
import {
  activeTrialAccounts, addAccountRecord, dropAccountRecord, effectiveFollowedHandles, readGrokAccounts,
  readTrialClaimRows, reviewTrialAccounts, surfacedCandidates, withGrokAccountsLock, writeGrokAccounts,
  type AccountAddedBy, type AccountSide,
} from "../src/data/grok-x-accounts";

const USAGE = [
  "usage:",
  "  bun scripts/grok-x-accounts.ts list",
  "  bun scripts/grok-x-accounts.ts add <handle> --side against|with|mixed --why \"<reason>\" --by surfaced|owner [--sample <link>...] [--status kept]",
  "  bun scripts/grok-x-accounts.ts drop <handle>",
  "  bun scripts/grok-x-accounts.ts candidates",
  "  bun scripts/grok-x-accounts.ts review [--dry-run]",
].join("\n");

function grokConfig(cfg: DeskConfig) {
  const raw = (cfg as DeskConfig & { grokX?: GrokXConfig }).grokX;
  const parsed = grokXSettings(raw).settings;
  const parseList = (v: unknown) => Array.isArray(v)
    ? [...new Set(v.filter((h): h is string => typeof h === "string").map(h => h.trim().replace(/^@/, "")).filter(h => /^[A-Za-z0-9_]{1,15}$/.test(h)))]
    : [];
  const handles = parsed?.handles ?? parseList(raw?.handles);
  const contrarian = parsed?.contrarian ?? parseList(raw?.contrarian);
  const maxFollowed = parsed?.maxFollowed ?? (typeof raw?.maxFollowed === "number" && raw.maxFollowed >= 1 ? Math.floor(raw.maxFollowed) : GROK_X_DEFAULT_MAX_FOLLOWED);
  const pinnedHandles = parsed?.pinnedHandles ?? parseList(raw?.pinnedHandles);
  return { handles, contrarian, pinnedHandles, maxFollowed };
}

export function main(args = process.argv.slice(2)): number {
  const cmd = args[0];
  const cfg = config(), root = cfg.dataDir;
  const { handles: configHandles, contrarian: contrarianConfig, pinnedHandles, maxFollowed } = grokConfig(cfg);

  if (cmd === "list") {
    if (args.length > 1) { console.error(USAGE); return 2; }
    try {
      const accounts = readGrokAccounts(root);
      const followed = effectiveFollowedHandles(configHandles, accounts);
      const { followed: counted, contrarian } = splitContrarianHandles(followed, contrarianConfig);
      const active = activeTrialAccounts(accounts);
      const contrarianTag = contrarian.length ? ` (+${contrarian.length} contrarian)` : "";
      console.log(`Grok X accounts: ${counted.length}/${maxFollowed} followed${contrarianTag}, ${active.length}/5 active trials, ${accounts.length} stored records.`);
      if (!accounts.length) return 0;
      for (const a of accounts) {
        const verdict = a.verdict ? ` | verdict: ${a.verdict.outcome} (${a.verdict.reason})` : "";
        console.log(`- @${a.handle} [${a.status}] side=${a.side} by=${a.addedBy} started=${a.startedAt.slice(0, 10)} review=${a.reviewAt.slice(0, 10)}${verdict}`);
      }
      return 0;
    } catch (e) {
      console.error(`Grok X accounts: ${(e as Error).message}`);
      return 1;
    }
  }

  if (cmd === "add") {
    const handle = args[1];
    if (!handle || handle.startsWith("--")) { console.error(USAGE); return 2; }
    let side: string | undefined, why: string | undefined, by: string | undefined, status: string | undefined;
    const sample: string[] = [];
    for (let i = 2; i < args.length; i++) {
      const a = args[i]!;
      if (a === "--side" && args[i + 1] !== undefined) side = args[++i];
      else if (a === "--why" && args[i + 1] !== undefined) why = args[++i];
      else if (a === "--by" && args[i + 1] !== undefined) by = args[++i];
      else if (a === "--sample" && args[i + 1] !== undefined) sample.push(args[++i]!);
      else if (a === "--status" && args[i + 1] !== undefined) status = args[++i];
      else { console.error(USAGE); return 2; }
    }
    if (!side || !why || (by !== "surfaced" && by !== "owner") || (status !== undefined && status !== "trial" && status !== "kept")) {
      console.error(USAGE);
      return 2;
    }
    try {
      const saved = withGrokAccountsLock(root, () => {
        const current = readGrokAccounts(root);
        const { accounts, record } = addAccountRecord(current, configHandles, {
          handle,
          side: side as AccountSide,
          why,
          addedBy: by as AccountAddedBy,
          sample,
          status: status as "trial" | "kept" | undefined,
        });
        writeGrokAccounts(root, accounts);
        return record;
      });
      console.log(`Added @${saved.handle} (${saved.status}, side ${saved.side}, review ${saved.reviewAt.slice(0, 10)}).`);
      return 0;
    } catch (e) {
      console.error(`Grok X accounts: ${(e as Error).message}`);
      return 1;
    }
  }

  if (cmd === "drop") {
    const handle = args[1];
    if (!handle || handle.startsWith("--") || args.length > 2) { console.error(USAGE); return 2; }
    try {
      const { record: dropped, wasKept } = withGrokAccountsLock(root, () => {
        const current = readGrokAccounts(root);
        const key = handle.trim().replace(/^@/, "").toLowerCase();
        const existing = current.find(a => a.handle.toLowerCase() === key);
        const { accounts, record } = dropAccountRecord(current, handle);
        writeGrokAccounts(root, accounts);
        return { record, wasKept: existing?.status === "kept" };
      });
      const inConfig = configHandles.some(h => h.toLowerCase() === dropped.handle.toLowerCase());
      if (wasKept && inConfig) {
        console.log(`Dropped @${dropped.handle}. Note: @${dropped.handle} is in the private config and stays followed until it is removed from the private config.`);
      } else {
        console.log(`Dropped @${dropped.handle}.`);
      }
      return 0;
    } catch (e) {
      console.error(`Grok X accounts: ${(e as Error).message}`);
      return 1;
    }
  }

  if (cmd === "candidates") {
    if (args.length > 1) { console.error(USAGE); return 2; }
    try {
      const accounts = readGrokAccounts(root);
      const runs = readGrokXRuns(root);
      const top = surfacedCandidates(runs, configHandles, accounts);
      if (!top.length) {
        console.log("Grok X candidates (last 28 days): none.");
        return 0;
      }
      console.log(`Grok X candidates (last 28 days, top ${top.length}):`);
      for (const c of top) {
        console.log(`- @${c.handle}: ${c.factCount} fact post${c.factCount === 1 ? "" : "s"} (${c.totalCount} total) ${c.sample.join(" ")}`);
      }
      return 0;
    } catch (e) {
      console.error(`Grok X accounts: ${(e as Error).message}`);
      return 1;
    }
  }

  if (cmd === "review") {
    let dryRun = false;
    for (let i = 1; i < args.length; i++) {
      if (args[i] === "--dry-run") dryRun = true;
      else { console.error(USAGE); return 2; }
    }
    try {
      const runReview = () => {
        const accounts = readGrokAccounts(root);
        const runs = readGrokXRuns(root);
        const claimRows = readTrialClaimRows(root);
        const res = reviewTrialAccounts({ accounts, configHandles, runs, claimRows, maxFollowed, pinnedHandles, contrarianHandles: contrarianConfig, timeZone: deskTimeZone() });
        if (!dryRun && (res.decisions.length || res.muted.length)) {
          writeGrokAccounts(root, res.accounts);
        }
        return res;
      };
      const res = dryRun ? runReview() : withGrokAccountsLock(root, runReview);
      const prefix = dryRun ? "Grok X review (dry run)" : "Grok X review";
      if (res.capacityIssue) console.error(res.capacityIssue);
      if (!res.decisions.length) {
        if (!res.capacityIssue) console.log(`${prefix}: no trial accounts due for review.`);
        return 0;
      }
      console.log(`${prefix}: ${res.decisions.length} reviewed.`);
      for (const d of res.decisions) {
        console.log(`- @${d.handle}: ${d.outcome} — ${d.verdict.reason}`);
      }
      if (res.muted.length) console.log(`Muted by cap (${maxFollowed}): ${res.muted.map(h => `@${h}`).join(", ")}.`);
      return 0;
    } catch (e) {
      console.error(`Grok X accounts: ${(e as Error).message}`);
      return 1;
    }
  }

  console.error(USAGE);
  return 2;
}

if (import.meta.main) process.exitCode = main();

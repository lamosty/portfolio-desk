#!/usr/bin/env bun
import { join } from "node:path";
import { config, deskTimeZone, type DeskConfig } from "../src/config";
import { writeNote } from "../src/store";
import { savedEarnings } from "../src/data/marketdata";
import { savedAccountBook } from "../src/data/account-book";
import { flexPositions } from "../src/data/flex";
import { readMacroEvents } from "../src/data/macro-events";
import { savedUsShareSymbols, savedValuedHoldingSymbols } from "../src/data/report-dates";
import { sessionClock } from "../src/data/volume";
import { currentWeekUsage } from "../src/data/grok-usage";
import {
  buildGrokXDigest, holdingAliasMap, holdingWeightsFromBook, previousSavedRun, type DigestHolding, type GrokXDigest,
} from "../src/data/grok-x-digest";
import { sendHoldingFactsToTriage, type TriageSendOutcome } from "../src/data/grok-x-triage";
import {
  activeTrialAccounts, effectiveFollowedHandles, excludedCandidateHandles, readGrokAccounts,
  readTrialClaimRows, reviewTrialAccounts, surfacedCandidates, trialSideMap, writeGrokAccounts,
  type GrokAccountRecord,
} from "../src/data/grok-x-accounts";
import {
  discoveryAnswerSchema, discoveryNote, discoveryPrompt, discoveryToAccountRecords,
  opposingAnswerSchema, opposingNote, opposingPrompt, remainingTrialSlots, runSpecialGrok,
  standingViewSummary, validateDiscoveryAnswer, validateOpposingAnswer,
} from "../src/data/grok-x-special";
import {
  acquireGrokXLock, checkSweepStop, checkUsageStop, defaultCanary, ensureGrokXStore, extractFirstFacts, GROK_X_DEFAULT_MAX_FOLLOWED, GROK_X_DEFAULT_SWEEP_GROUP, GROK_X_DEFAULT_SWEEP_STOP_PCT, GROK_X_JOB, grokXAvailability, grokXBatches, grokXDir, grokXNote, grokXPrompt, grokXSettings,
  heldCompanyAccounts, lastSuccessfulRun, lookbackHours, promptTickers, readCompanyAccounts, readGrokXRuns, readX, reportedIds, reportedLinks, reportsAfterClose, resolveGrokBin, grokSignedIn,
  splitContrarianHandles, sweepGroups, writeGrokXRun, type AfterCloseHolding, type GrokRunRecord, type GrokXConfig, type GrokXTask, type GrokXType, type SweepHolding,
} from "../src/data/grok-x";

const USAGE = "Grok X: usage: bun scripts/grok-x.ts [--after-close] [--hours N] [--type morning|afternoon|evening|after-close] [--discover | --opposing] [--stop-at PCT] [--dry-run] [--no-save]";
const TICKER = /^[A-Z][A-Z0-9.-]{0,14}$/;
const ACCOUNT_STORE_UNREADABLE = "account store unreadable; trial and kept accounts not read";

/** Only the holdings' symbols leave the desk (to xAI, on the owner's own Grok account): no weights or amounts. */
function heldTickers(): string[] {
  try { return promptTickers(savedValuedHoldingSymbols()); } catch { return []; }
}
function digestHoldings(cfg: DeskConfig, fallbackTickers: string[]): DigestHolding[] {
  try {
    const fromBook = holdingWeightsFromBook(savedAccountBook(), cfg.dailyPage?.instruments);
    if (fromBook.length) return fromBook;
  } catch { /* Fall back to unweighted tickers below. */ }
  return fallbackTickers.map(symbol => ({ symbol, weight: 0 }));
}
type AccountsLoad = { ok: true; accounts: GrokAccountRecord[] } | { ok: false; error: string };
/** Distinguishes a missing account store (empty list) from an unreadable or invalid one (error naming the file). */
function safeAccounts(root: string): AccountsLoad {
  try { return { ok: true, accounts: readGrokAccounts(root) }; }
  catch (e) { return { ok: false, error: (e as Error).message }; }
}
function usSweepHoldings(): SweepHolding[] {
  let symbols: string[] = [];
  try { symbols = promptTickers(savedUsShareSymbols()); } catch { return []; }
  try {
    const valued = new Set(promptTickers(savedValuedHoldingSymbols()));
    if (valued.size) symbols = symbols.filter(s => valued.has(s));
  } catch { /* Keep US share symbols if valued filter unavailable. */ }
  let names = new Map<string, string>();
  try { names = new Map((flexPositions()?.positions ?? []).map(p => [p.symbol.toUpperCase(), p.description])); } catch { /* Names fall back to tickers. */ }
  return symbols.map(symbol => ({ symbol, name: names.get(symbol)?.trim() || symbol }));
}
function afterCloseHoldings(now: number): AfterCloseHolding[] {
  let symbols: string[] = [];
  try { symbols = savedUsShareSymbols().map(s => s.toUpperCase()).filter(s => TICKER.test(s)); } catch { return []; }
  let names = new Map<string, string>();
  try { names = new Map((flexPositions()?.positions ?? []).map(p => [p.symbol.toUpperCase(), p.description])); } catch { /* Names fall back to tickers. */ }
  return reportsAfterClose(symbols, sessionClock(new Date(now).toISOString()).date, s => savedEarnings(s), s => names.get(s));
}

export type GrokXScriptDeps = {
  buildDigest?: typeof buildGrokXDigest;
  sendTriage?: typeof sendHoldingFactsToTriage;
};

export async function main(args = process.argv.slice(2), deps: GrokXScriptDeps = {}): Promise<number> {
  let farside = false, afterClose = false, dryRun = false, noSave = false, jitter = false, discover = false, opposing = false;
  let hoursFlag: number | undefined, stopAt: number | undefined, typeFlag: GrokXType | undefined;
  const scriptStart = Date.now();
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--farside") farside = true;
    else if (a === "--after-close") afterClose = true;
    else if (a === "--dry-run") dryRun = true;
    else if (a === "--no-save") noSave = true;
    else if (a === "--jitter") jitter = true;
    else if (a === "--discover") discover = true;
    else if (a === "--opposing") opposing = true;
    else if (a === "--type" && ["morning", "afternoon", "evening", "after-close"].includes(args[i + 1] ?? "")) typeFlag = args[++i] as GrokXType;
    else if (a === "--hours" && /^\d{1,3}$/.test(args[i + 1] ?? "") && Number(args[i + 1]) >= 1 && Number(args[i + 1]) <= 168) hoursFlag = Number(args[++i]);
    else if (a === "--stop-at" && /^(?:100(?:\.0+)?|\d{1,2}(?:\.\d+)?)$/.test(args[i + 1] ?? "")) stopAt = Number(args[++i]);
    else { console.error(USAGE); return 2; }
  }
  if ((discover && opposing) || ((discover || opposing) && (typeFlag !== undefined || afterClose || hoursFlag !== undefined))) {
    console.error(USAGE);
    return 2;
  }
  if (farside) console.log("Grok X: --farside is retired; no fund-flow read runs.");
  if (jitter) console.log("Grok X: --jitter is retired; runs start without a random delay.");
  const type: GrokXType = discover ? "discover" : opposing ? "opposing" : (typeFlag ?? "on-demand");
  const cfg = config(), root = cfg.dataDir;
  // The block is private and optional, so its type stays out of the core config file; config() passes unknown keys through.
  const raw = (cfg as DeskConfig & { grokX?: GrokXConfig }).grokX;

  if (dryRun) {
    const { settings, line } = grokXSettings(raw);
    if (!settings) { console.log(line); return 0; }
    const now = Date.now(), runs = readGrokXRuns(root), loaded = safeAccounts(root), tz = deskTimeZone();
    const usageReading = currentWeekUsage(now), usageStop = checkUsageStop(usageReading, stopAt);
    if (discover || opposing) {
      if (!loaded.ok) {
        console.error(`Grok X: ${loaded.error}`);
        return 1;
      }
      const accounts = loaded.accounts;
      const reviewed = reviewTrialAccounts({
        accounts, configHandles: settings.handles, runs, claimRows: readTrialClaimRows(root),
        maxFollowed: settings.maxFollowed ?? GROK_X_DEFAULT_MAX_FOLLOWED, contrarianHandles: settings.contrarian, pinnedHandles: settings.pinnedHandles, now, timeZone: tz,
      });
      if (reviewed.capacityIssue) console.error(reviewed.capacityIssue);
      const view = standingViewSummary(root);
      const top = surfacedCandidates(runs, settings.handles, reviewed.accounts, now, 5);
      if (discover) {
        const { freeSlots, needAgainst } = remainingTrialSlots(reviewed.accounts);
        const excluded = [...excludedCandidateHandles(settings.handles, reviewed.accounts, now)].sort();
        const prompt = freeSlots > 0
          ? discoveryPrompt({ now, standingView: view, freeSlots, needAgainst, candidates: top, excluded })
          : "All 5 trial slots are full; no Grok call would run.\n";
        console.log(`Grok X dry run (discover): nothing run, nothing written.
Program: ${resolveGrokBin(settings.bin) ?? "not found"}; signed in: ${grokSignedIn() ? "yes" : "no"}; model ${settings.model}${settings.reasoningEffort ? `, reasoning effort ${settings.reasoningEffort}` : ""}.
Slots: ${freeSlots} free (need at least ${needAgainst} against); ${reviewed.decisions.length} trial review decision(s) pending.${usageStop.stop ? `\nWeekly usage: would skip (${usageStop.reason}).` : ""}
Store: ${grokXDir(root)}; accounts: ${join(grokXDir(root), "accounts.json")}.
--- discover ---
${prompt}--- end ---`);
        return 0;
      }
      const followed = effectiveFollowedHandles(settings.handles, reviewed.accounts);
      const trials = activeTrialAccounts(reviewed.accounts).map(a => a.handle);
      const pool = [...new Set([...followed, ...trials])];
      const prompt = opposingPrompt({ now, standingView: view, handles: pool });
      console.log(`Grok X dry run (opposing): nothing run, nothing written.
Program: ${resolveGrokBin(settings.bin) ?? "not found"}; signed in: ${grokSignedIn() ? "yes" : "no"}; model ${settings.model}${settings.reasoningEffort ? `, reasoning effort ${settings.reasoningEffort}` : ""}.
Pool: ${followed.length} followed + ${trials.length} trial accounts; ${top.length} surfaced candidate(s).${usageStop.stop ? `\nWeekly usage: would skip (${usageStop.reason}).` : ""}
Store: ${grokXDir(root)}; runs: ${join(grokXDir(root), "runs")}.
--- opposing ---
${prompt}--- end ---`);
      return 0;
    }
    const accounts = loaded.ok ? loaded.accounts : [];
    const accountStoreWarning = loaded.ok ? undefined : ACCOUNT_STORE_UNREADABLE;
    const last = lastSuccessfulRun(runs), hours = hoursFlag ?? lookbackHours(last?.startedAt, now);
    const followedHandles = effectiveFollowedHandles(settings.handles, accounts);
    const { followed: normalFollowedHandles, contrarian: contrarianHandles, ignored: ignoredContrarian } = splitContrarianHandles(followedHandles, settings.contrarian);
    const trialHandles = activeTrialAccounts(accounts).map(a => a.handle);
    const canary = defaultCanary(normalFollowedHandles, runs, settings.canary), tickers = heldTickers();
    const holdings = digestHoldings(cfg, tickers), aliases = holdingAliasMap(holdings);
    const reporting = afterClose ? afterCloseHoldings(now) : [], usDate = sessionClock(new Date(now).toISOString()).date;
    const sweepStopPct = settings.sweepStopPct ?? GROK_X_DEFAULT_SWEEP_STOP_PCT, sweepStop = checkSweepStop(usageReading, sweepStopPct);
    const sweepList = type === "morning" && !sweepStop.skip ? usSweepHoldings() : [];
    const sweepSize = settings.sweepGroupSize ?? GROK_X_DEFAULT_SWEEP_GROUP;
    const companyAccounts = type === "morning" || type === "after-close" ? heldCompanyAccounts(readCompanyAccounts(root), tickers, aliases) : [];
    const usageLine = usageReading
      ? `Weekly usage: ${usageReading.plan} ${usageReading.weeklyPct}% (resets ${usageReading.resetsAt}); sweepStopPct ${sweepStopPct}%${usageStop.stop ? `; would skip (${usageStop.reason})` : type === "morning" && sweepStop.skip ? `; would skip sweep (${sweepStop.reason})` : ""}.\n`
      : `Weekly usage: no reading in the current week; sweepStopPct ${sweepStopPct}%${stopAt !== undefined ? ` (--stop-at ${stopAt}% inactive)` : ""}.\n`;
    const contrarianBatches = contrarianHandles.length ? grokXBatches(contrarianHandles, settings.batchSize) : [];
    const trialBatches = trialHandles.length ? grokXBatches(trialHandles, settings.batchSize, canary) : [];
    const tasks: [string, GrokXTask][] = [
      ...(reporting.length ? [["after-close", { kind: "after-close", holdings: reporting, usDate }] as [string, GrokXTask]] : []),
      ...(companyAccounts.length ? [["company-accounts", { kind: "company-accounts", accounts: companyAccounts }] as [string, GrokXTask]] : []),
      ...grokXBatches(normalFollowedHandles, settings.batchSize, canary).map((handles, i) => [`accounts ${i + 1}`, { kind: "accounts", handles }] as [string, GrokXTask]),
      ...contrarianBatches.map((handles, i) => [contrarianBatches.length === 1 ? "contrarian" : `contrarian ${i + 1}`, { kind: "contrarian", handles }] as [string, GrokXTask]),
      ...trialBatches.map((handles, i) => [trialBatches.length === 1 ? "trial" : `trial ${i + 1}`, { kind: "trial", handles }] as [string, GrokXTask]),
      ...sweepGroups(sweepList, sweepSize).map((holdings, i) => [`sweep ${i + 1}`, { kind: "sweep", holdings }] as [string, GrokXTask]),
      ["topics", { kind: "topics", tickers }]];
    console.log(`Grok X dry run (${type}): nothing run, nothing written.
Program: ${resolveGrokBin(settings.bin) ?? "not found"}; signed in: ${grokSignedIn() ? "yes" : "no"}; model ${settings.model}${settings.reasoningEffort ? `, reasoning effort ${settings.reasoningEffort}` : ""}.
Limits: ${settings.timeoutMs / 60e3} minutes per batch, ${settings.runMs / 60e3} minutes for the read; batches of at most ${settings.batchSize} accounts; canary ${canary ? `@${canary}${settings.canary?.toLowerCase() === canary.toLowerCase() ? "" : " (most items in the stored runs)"}` : "none"}.
${usageLine}${accountStoreWarning ? `Account store: ${accountStoreWarning}.\n` : ""}${ignoredContrarian.length ? `Ignored contrarian handles (not in the effective followed set): ${ignoredContrarian.map(h => `@${h}`).join(", ")}.\n` : ""}${afterClose && !reporting.length ? "After the close: no holding reports tonight, so no results search.\n" : ""}Store: ${grokXDir(root)}; runs: ${join(grokXDir(root), "runs")}; each batch runs in a new empty folder under ${join(grokXDir(root), "tmp")}.
Look-back: ${hours} hours${hoursFlag ? " (from --hours)" : last ? ` (since the last successful run at ${last.startedAt})` : " (no earlier run)"}.
${tasks.map(([name, task]) => `--- ${name} ---\n${grokXPrompt({ now, hours, task })}`).join("")}--- end ---`);
    return 0;
  }

  const ready = grokXAvailability(raw);
  if (!ready.ok) { console.log(ready.line); return 0; }
  ensureGrokXStore(root);
  const unlock = acquireGrokXLock(root);
  if (!unlock) { console.log("Grok X: another run is going; nothing to do."); return 0; }

  // The record's start is the script's start, so its seconds and the read's time limit both include the wait.
  const startedAt = new Date(scriptStart).toISOString(), { settings, bin } = ready, tz = deskTimeZone();
  const record: GrokRunRecord = { version: 1, type, ...(noSave ? { noSave: true as const } : {}), startedAt, finishedAt: startedAt, seconds: 0, model: settings.model,
    ...(settings.reasoningEffort ? { reasoningEffort: settings.reasoningEffort } : {}), exit: null, usage: {}, lookbackHours: 0,
    handleCount: settings.handles.length, tickerCount: 0, flags: { farside: false, afterClose }, items: [], farside: [],
    dropped: { invalid: 0, notStatusLink: 0, alreadyGiven: 0, duplicate: 0, outsideWindow: 0, farsideInvalid: 0, repliesInvalid: 0 } };
  try {
    const usageReading = currentWeekUsage(scriptStart);
    if (usageReading) record.usageReading = usageReading;
    const usageStop = checkUsageStop(usageReading, stopAt);
    if (usageStop.stop) {
      record.skipped = usageStop.reason;
      record.exit = 0;
      record.finishedAt = new Date().toISOString();
      record.seconds = Math.round((Date.now() - scriptStart) / 100) / 10;
      writeGrokXRun(root, record);
      console.log(`Grok X: skipped: ${usageStop.reason}`);
      return 0;
    }
    if (discover || opposing) {
      const loaded = safeAccounts(root);
      if (!loaded.ok) {
        console.error(`Grok X: failed: ${loaded.error}`);
        return 1;
      }
      const runs = readGrokXRuns(root);
      const initialAccounts = loaded.accounts;
      const reviewed = reviewTrialAccounts({
        accounts: initialAccounts, configHandles: settings.handles, runs, claimRows: readTrialClaimRows(root),
        maxFollowed: settings.maxFollowed ?? GROK_X_DEFAULT_MAX_FOLLOWED, contrarianHandles: settings.contrarian, pinnedHandles: settings.pinnedHandles, now: scriptStart, timeZone: tz,
      });
      if (reviewed.capacityIssue) console.error(reviewed.capacityIssue);
      const accounts = reviewed.accounts;
      const reviewChanged = reviewed.decisions.length > 0 || reviewed.muted.length > 0;
      const now = Date.now();
      const view = standingViewSummary(root);
      const top = surfacedCandidates(runs, settings.handles, accounts, now, 5);

      if (discover) {
        const { freeSlots, needAgainst } = remainingTrialSlots(accounts);
        if (freeSlots === 0) {
          if (!noSave && reviewChanged) writeGrokAccounts(root, accounts);
          record.skipped = "all 5 trial slots are full";
          record.exit = 0;
          record.finishedAt = new Date().toISOString();
          record.seconds = Math.round((Date.now() - scriptStart) / 100) / 10;
          writeGrokXRun(root, record);
          console.log(`Grok X discover: skipped: ${record.skipped}.`);
          return 0;
        }
        const excludedSet = excludedCandidateHandles(settings.handles, accounts, now);
        const prompt = discoveryPrompt({ now, standingView: view, freeSlots, needAgainst, candidates: top, excluded: [...excludedSet].sort() });
        const runRes = await runSpecialGrok({
          name: "discover", bin, settings, tmpDir: join(grokXDir(root), "tmp"), prompt, schema: discoveryAnswerSchema(),
        });
        Object.assign(record, {
          finishedAt: new Date().toISOString(),
          seconds: Math.round((Date.now() - scriptStart) / 100) / 10,
          usage: runRes.usage,
          batches: [runRes.batch],
          xSearchesFrom: "session log",
          handleCount: 0,
        });
        if (runRes.skipped) {
          record.exit = 0;
          record.skipped = runRes.skipped;
          writeGrokXRun(root, record);
          console.log(`Grok X discover: skipped: ${runRes.skipped}`);
          return 0;
        }
        if (runRes.error) {
          record.exit = 1;
          throw new Error(runRes.error);
        }
        const validated = validateDiscoveryAnswer(runRes.answer, {
          activeTrials: activeTrialAccounts(accounts),
          excluded: excludedSet,
          surfacedHandles: new Set(top.map(c => c.handle.toLowerCase())),
        });
        runRes.batch.items = validated.accepted.length;
        const addedRecords = discoveryToAccountRecords(validated.accepted, now);
        // Replace any old (>180d dropped) records for newly added handles.
        const addedKeys = new Set(addedRecords.map(a => a.handle.toLowerCase()));
        const nextAccounts = [...accounts.filter(a => !addedKeys.has(a.handle.toLowerCase())), ...addedRecords];
        if (!noSave && (reviewChanged || addedRecords.length > 0)) {
          writeGrokAccounts(root, nextAccounts);
        }
        const note = discoveryNote({
          standingView: view,
          validated,
          reviewDecisions: reviewed.decisions,
          muted: reviewed.muted,
          activeAfter: activeTrialAccounts(nextAccounts).length,
          now: Date.now(),
          timeZone: tz,
        });
        if (!noSave) {
          record.note = writeNote({
            title: note.title, body: note.body, headline: note.headline, source: "background", job: GROK_X_JOB,
            model: `${settings.model} (grok CLI)`, ideaIds: [], symbols: note.symbols, sources: note.sources,
          }).file;
        }
        record.exit = 0;
        writeGrokXRun(root, record);
        console.log(`Grok X discover: ${validated.accepted.length} new trial account(s) in ${record.seconds} s`
          + `${validated.rejected ? `, ${validated.rejected} rejected` : ""}`
          + `${validated.againstShortfall ? `, ${validated.againstShortfall} against slot(s) left open` : ""}`
          + `; ${noSave ? "no-save (account store and note skipped)" : "saved"}.`);
        if (noSave) console.log(JSON.stringify({ review: reviewed.decisions, muted: reviewed.muted, ...validated }, null, 2));
        return 0;
      }

      // Opposing case (--opposing)
      const followed = effectiveFollowedHandles(settings.handles, accounts);
      const trials = activeTrialAccounts(accounts).map(a => a.handle);
      const pool = [...new Set([...followed, ...trials])];
      record.handleCount = pool.length;
      record.lookbackHours = 168;
      const prompt = opposingPrompt({ now, standingView: view, handles: pool });
      const runRes = await runSpecialGrok({
        name: "opposing", bin, settings, tmpDir: join(grokXDir(root), "tmp"), prompt, schema: opposingAnswerSchema(),
      });
      Object.assign(record, {
        finishedAt: new Date().toISOString(),
        seconds: Math.round((Date.now() - scriptStart) / 100) / 10,
        usage: runRes.usage,
        batches: [runRes.batch],
        xSearchesFrom: "session log",
      });
      if (runRes.skipped) {
        record.exit = 0;
        record.skipped = runRes.skipped;
        writeGrokXRun(root, record);
        console.log(`Grok X opposing: skipped: ${runRes.skipped}`);
        return 0;
      }
      if (runRes.error) {
        record.exit = 1;
        throw new Error(runRes.error);
      }
      const opp = validateOpposingAnswer(runRes.answer, now);
      runRes.batch.items = opp.facts.length;
      const note = opposingNote({ standingView: view, opposing: opp, candidates: top, now: Date.now(), timeZone: tz });
      if (!note) {
        const msg = "Opposing case had zero valid facts with own-handle status links in the last 7 days.";
        runRes.batch.error = msg;
        record.exit = 1;
        throw new Error(msg);
      }
      if (!noSave && reviewChanged) {
        writeGrokAccounts(root, accounts);
      }
      if (!noSave) {
        record.note = writeNote({
          title: note.title, body: note.body, headline: note.headline, bookImpact: "none", source: "background", job: GROK_X_JOB,
          model: `${settings.model} (grok CLI)`, ideaIds: [], symbols: note.symbols, sources: note.sources,
        }).file;
      }
      record.exit = 0;
      writeGrokXRun(root, record);
      console.log(`Grok X opposing: ${opp.direction} case with ${opp.facts.length} verified fact(s) and ${opp.earlyConfirmations.length} early confirmation(s) in ${record.seconds} s`
        + `; ${noSave ? "no-save (note skipped)" : "note saved"}.`);
      if (noSave) console.log(JSON.stringify({ opposing: opp, topCandidates: top }, null, 2));
      return 0;
    }

    const sweepStop = type === "morning" ? checkSweepStop(usageReading, settings.sweepStopPct ?? GROK_X_DEFAULT_SWEEP_STOP_PCT) : { skip: false as const };
    if (sweepStop.skip) record.sweepSkipped = sweepStop.reason;
    const runs = readGrokXRuns(root), last = lastSuccessfulRun(runs), hours = hoursFlag ?? lookbackHours(last?.startedAt, scriptStart);
    const loaded = safeAccounts(root);
    const accounts = loaded.ok ? loaded.accounts : [];
    const accountStoreWarning = loaded.ok ? undefined : ACCOUNT_STORE_UNREADABLE;
    if (accountStoreWarning) record.accountStoreWarning = accountStoreWarning;
    const followedHandles = effectiveFollowedHandles(settings.handles, accounts);
    const { followed: normalFollowedHandles, contrarian: contrarianHandles, ignored: ignoredContrarian } = splitContrarianHandles(followedHandles, settings.contrarian);
    if (ignoredContrarian.length) record.ignoredContrarian = ignoredContrarian;
    const trialHandles = activeTrialAccounts(accounts).map(a => a.handle);
    const effectiveSettings = { ...settings, handles: normalFollowedHandles };
    const tickers = heldTickers(), holdings = digestHoldings(cfg, tickers), aliases = holdingAliasMap(holdings);
    const reporting = afterClose ? afterCloseHoldings(scriptStart) : [];
    const sweepList = type === "morning" && !sweepStop.skip ? usSweepHoldings() : [];
    const knownCompanyAccounts = !noSave || type === "morning" || type === "after-close"
      ? heldCompanyAccounts(readCompanyAccounts(root), tickers, aliases)
      : [];
    const companyAccounts = type === "morning" || type === "after-close" ? knownCompanyAccounts : [];
    Object.assign(record, { lookbackHours: hours, handleCount: normalFollowedHandles.length + contrarianHandles.length + trialHandles.length, tickerCount: tickers.length, ...(afterClose ? { afterClose: reporting.map(h => h.symbol) } : {}) });
    const now = Date.now();
    const read = await readX({ bin, settings: effectiveSettings, tmpDir: join(grokXDir(root), "tmp"), now, hours, tickers, start: scriptStart, surfaceAll: type === "on-demand",
      touchTickers: [...new Set([...tickers, ...reporting.map(h => h.symbol), ...sweepList.map(h => h.symbol)])],
      ...(aliases.size ? { aliases } : {}), reported: reportedIds(runs),
      ...(reporting.length ? { afterClose: { holdings: reporting, usDate: sessionClock(new Date(now).toISOString()).date } } : {}),
      ...(companyAccounts.length ? { companyAccounts } : {}),
      contrarianHandles,
      ...(trialHandles.length ? { trialHandles } : {}),
      ...(sweepList.length ? { sweep: sweepList } : {}),
      canary: defaultCanary(normalFollowedHandles, runs, settings.canary) });
    const firstFacts = extractFirstFacts(read.items, reportedLinks(runs));
    Object.assign(record, { finishedAt: new Date().toISOString(), seconds: Math.round((Date.now() - scriptStart) / 100) / 10, exit: read.error ? 1 : 0,
      usage: read.usage, items: read.items, farside: read.farside, dropped: read.dropped, batches: read.batches, xSearchesFrom: "session log", surfaced: read.surfaced, firstFacts,
      ...(read.missed.length ? { missed: read.missed } : {}), ...(read.notDone.length ? { notDone: read.notDone } : {}) });
    if (read.skipped) {
      record.skipped = read.skipped;
      writeGrokXRun(root, record);
      console.log(`Grok X: skipped: ${read.skipped}`);
      return 0;
    }
    if (read.error) throw new Error(read.error);
    let digest: GrokXDigest | undefined;
    if (!noSave) {
      try {
        digest = (deps.buildDigest ?? buildGrokXDigest)({
          record,
          previous: previousSavedRun(runs, record.startedAt),
          holdings,
          companyAccounts: knownCompanyAccounts,
          macroEvents: readMacroEvents(root)?.events ?? [],
        });
      } catch (e) {
        record.digestError = e instanceof Error ? e.message : String(e);
      }
    }
    const note = grokXNote({ items: read.items, farside: read.farside, afterClose: reporting, missed: read.missed, notDone: read.notDone, ...(ignoredContrarian.length ? { ignoredContrarian } : {}), accountStoreWarning, trialSides: trialSideMap(accounts), ...(digest ? { digest } : {}), now: Date.now(), timeZone: tz });
    if (!noSave && note) record.note = writeNote({ title: note.title, body: note.body, headline: note.headline, source: "background", job: GROK_X_JOB,
      model: `${settings.model} (grok CLI)`, ideaIds: [], symbols: note.symbols, sources: note.sources }).file;
    let triage: TriageSendOutcome | undefined;
    if (!noSave) {
      try {
        triage = await (deps.sendTriage ?? sendHoldingFactsToTriage)({
          root, cfg, items: read.items, type, holdings, companyAccounts: knownCompanyAccounts, now: Date.now(),
        });
        if (triage.status === "sent") {
          record.triage = {
            count: triage.sentIds.length,
            delivery: triage.delivery,
            ...(triage.pendingCount ? { pending: triage.pendingCount } : {}),
          };
        } else if (triage.status === "failed") {
          record.triage = {
            count: 0,
            delivery: triage.delivery,
            ...(triage.pendingCount ? { pending: triage.pendingCount } : {}),
          };
        }
      } catch (e) {
        record.triage = { count: 0, delivery: "failed", error: e instanceof Error ? e.message : String(e) };
      }
    }
    writeGrokXRun(root, record);
    const dropped = Object.entries(read.dropped).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(", ");
    const digestNote = record.digestError ? `; digest failed: ${record.digestError}` : "";
    const triageNote = triage?.status === "sent"
      ? `, ${triage.sentIds.length} holding ${triage.sentIds.length === 1 ? "fact" : "facts"} to triage${triage.pendingCount ? ` (${triage.pendingCount} pending)` : ""}`
      : triage?.status === "failed"
        ? `; triage send ${triage.delivery}${triage.pendingCount ? ` (${triage.pendingCount} pending)` : ""}`
        : record.triage?.error
          ? `; triage failed: ${record.triage.error}`
          : "";
    console.log(`Grok X: ${read.items.length} new posts in ${read.seconds} s over ${hours} hours from ${read.batches.length} batches`
      + `${read.farside.length ? `, ${read.farside.length} Farside days` : ""}${firstFacts.length ? `, ${firstFacts.length} first facts` : ""}${digestNote}${triageNote}${dropped ? `; dropped ${dropped}` : ""}`
      + `${read.missed.length ? `; ${read.missed.length} accounts not read` : ""}${accountStoreWarning ? `; ${accountStoreWarning}` : ""}${read.notDone.length ? `; not done: ${read.notDone.join(", ")}` : ""}`
      + `; ${noSave ? "no-save (note and store writes skipped)" : note ? "note saved" : "nothing new, no note"}.`);
    if (noSave) console.log(JSON.stringify({ items: read.items, farside: read.farside, firstFacts }, null, 2));
    for (const b of read.batches.filter(b => b.error)) console.log(`Grok X: ${b.name}: ${b.error}`);
    return 0;
  } catch (e) {
    record.error = (e as Error).message;
    if (record.finishedAt === startedAt) record.finishedAt = new Date().toISOString();
    record.exit ??= 1;
    try { writeGrokXRun(root, record); } catch { /* The reason still reaches the log below. */ }
    console.error(`Grok X: failed: ${record.error}`);
    return 1;
  } finally {
    unlock();
  }
}

if (import.meta.main) process.exitCode = await main();

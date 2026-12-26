#!/usr/bin/env bun
import { politeExitCode } from "../src/data/polite-http";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { config } from "../src/config";
import { fitBtcBands } from "../src/calc/btc-bands";
import { bandPercentiles, bandSteps, type BandTrade } from "../src/calc/btc-band-rule";
import { bandLinesText } from "../src/btc-band-notice";
import { BAND_SOURCE_STOP, bandTradingDates, latestFitSunday, runBtcBandWeek } from "../src/btc-band-runner";
import { standingPlanLedger, type StandingPlan } from "../src/standing-plans";
import { standingPlanIdentity } from "../src/calc/standing-plan-evidence";
import { deskHistoryBars } from "../src/data/bars";
import { establishedAccount, lastAccountReading, savedAccountReadings } from "../src/data/account-readings";
import { flexPositions, flexTrades, savedFlexExecutionEvidence } from "../src/data/flex";
import { bandStatementFile, btcBandAccount, btcBandProducts, parseBtcBandListings, readBtcBandDisplayNames, savedBtcBandLots, withStatementListings } from "../src/data/btc-band-holdings";
import { BTC_DAILY_SOURCE, refreshBtcDaily, savedBtcDaily } from "../src/data/btc-daily";
import { bandRunLock, readBandLedger, saveBandCurrent, saveBandFit, writeBandPrivate } from "../src/data/btc-band-state";
import { writeNote } from "../src/store";
import { bandRunStatus } from "../src/health-sweep";

let recoveredRunLock = false;
function saveRunStatus(status: "waiting" | "error" | "ok", message?: string) {
  const file = join(config().dataDir, "logs", "btc-band-rule-status.json");
  const previous = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
  const detail = [recoveredRunLock ? "Recovered a run lock whose owner was proven not running." : undefined, message].filter(Boolean).join(" ") || undefined;
  writeBandPrivate(file, bandRunStatus(previous, new Date().toISOString(), status, detail));
}

/** The caller schedules this script. It never submits orders or creates alarms.
 * --dry-run prints the complete notice, makes no delivery and writes no state.
 * Simulations only change the signal AFTER fitting the actual daily history. */
export async function main(args = process.argv.slice(2)) {
  recoveredRunLock = false;
  const flags = new Map<string, string>();
  let dryRun = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--dry-run") dryRun = true;
    else if (["--history", "--simulate-close", "--simulate-sale-cash-pct"].includes(arg) && args[i + 1] && !args[i + 1]!.startsWith("--")) flags.set(arg, args[++i]!);
    else throw new Error("Bitcoin band rule: usage: bun scripts/btc-band-rule.ts [--dry-run] [--history file.json] [--simulate-close dollars --simulate-sale-cash-pct percent].");
  }
  if ((flags.size > 0) && !dryRun) throw new Error("Bitcoin band rule: saved-history overrides and simulations require --dry-run.");
  const now = new Date().toISOString(), cfg = config(), dir = join(cfg.dataDir, "btc-band-rule");
  const unlock = dryRun ? () => {} : bandRunLock(dir);
  recoveredRunLock = "recoveredDeadLock" in unlock && unlock.recoveredDeadLock === true;
  try {
    const sunday = latestFitSunday(now), steps = bandSteps(cfg.btcBandRule);
    const rows = flags.has("--history") ? savedBtcDaily(flags.get("--history")!, sunday) : await refreshBtcDaily(sunday);
    const fit = await fitBtcBands(rows, sunday, bandPercentiles(steps), undefined, now);
    if (!dryRun) {
      writeBandPrivate(join(dir, "daily.json"), { source: BTC_DAILY_SOURCE, fetchedAt: now, rows });
      saveBandFit(dir, fit);
    }
    console.log(`Bitcoin band rule: fit ${sunday}; Sunday's close $${Math.round(fit.sundayCloseUSD).toLocaleString("en-US")}. Lines now: ${bandLinesText(fit)}`);
    const statement = flexPositions(), scope = establishedAccount(statement?.account);
    const chosen = btcBandAccount(statement, lastAccountReading(statement?.account), now);
    if (!chosen || !scope || chosen.account.account !== scope) throw new Error(BAND_SOURCE_STOP);
    // A statement position carries no exchange; the notice needs each product's listing.
    const reading = chosen.kind === "statement" ? withStatementListings(chosen.account, parseBtcBandListings(readFileSync(bandStatementFile(), "utf8"), scope)) : chosen.account;
    console.log(chosen.kind === "statement" ? `Bitcoin band rule: holdings from the end-of-day statement of ${reading.fetchedAt}.` : `Bitcoin band rule: holdings from the saved account reading of ${reading.fetchedAt}.`);
    if (reading.netLiquidationAvailable === false || !(reading.netLiquidation > 0)) throw new Error("Bitcoin band rule: saved portfolio value is unavailable; no notice sent.");
    const plans = JSON.parse(readFileSync(join(cfg.dataDir, "standing-plans.json"), "utf8")) as StandingPlan[];
    if (!Array.isArray(plans)) throw new Error("Bitcoin band rule: private standing plans are invalid.");
    const candidates = plans.filter(p => cfg.dailyPage?.planId ? standingPlanIdentity(p).planId === cfg.dailyPage.planId : /bitcoin|\bBTC/i.test(`${p.name} ${p.scoreSymbol}`));
    if (candidates.length !== 1) throw new Error("Bitcoin band rule: a single private bitcoin standing plan is required.");
    const plan = candidates[0]!, planId = standingPlanIdentity(plan).planId;
    const products = btcBandProducts(plan, reading), ledger = readBandLedger(dir, reading.baseCurrency);
    const report = savedFlexExecutionEvidence(), trades: BandTrade[] = [];
    const scoped = report?.valid && report.account === scope && report.baseCurrency === reading.baseCurrency;
    if (scoped) for (const e of report.executions) {
      if (!plan.instruments.some(i => i.symbol === e.symbol && i.currency === e.currency && (i.conId === undefined || i.conId === e.conId)) || e.assetClass !== "STK") continue;
      const rate = e.currency === reading.baseCurrency ? 1 : e.fxRateToBase;
      if (!e.date || !e.side || e.quantity === null || e.price === null || e.quantity <= 0 || e.price <= 0 || !rate || rate <= 0)
        throw new Error("Bitcoin band rule: a matching trade lacks its side, date, quantity, price or execution-day exchange rate; ledger left unchanged.");
      trades.push({ id: e.execId ?? undefined, date: e.date, symbol: e.symbol, currency: e.currency, conId: e.conId ?? undefined, side: e.side, valueBase: e.quantity * e.price * rate });
    }
    const history = flexTrades(plan.firstWeek), readings = savedAccountReadings(statement?.account);
    const weeks = standingPlanLedger(plan, deskHistoryBars(plan.scoreSymbol), { now, history: history?.account === scope ? history : undefined, historyBaseCurrency: statement?.baseCurrency, readings });
    const tradeDates = bandTradingDates(now.slice(0, 10));
    const rate = plan.currency === reading.baseCurrency ? 1 : reading.fx[plan.currency];
    const scheduledByWeek = weeks.filter(w => w.week <= tradeDates.at(-1)! && w.through >= tradeDates[0]!).flatMap(w => {
      if (w.scheduled === null || !rate || rate <= 0) return [];
      // Keep the entire standing-plan week, so a normal purchase before a late
      // notice still uses up the weekly base before any buyback is credited.
      return [{ week: w.week, through: new Date(Date.parse(w.week) + 6 * 864e5).toISOString().slice(0, 10), amountBase: w.scheduled * rate }];
    });
    // Read original lot dates only for a sale signal. Missing lots cannot block
    // the required refit, neutral weeks or a buyback from reconciled sale cash.
    const simulateClose = flags.has("--simulate-close") ? Number(flags.get("--simulate-close")) : undefined;
    const saleSignal = (simulateClose ?? fit.sundayCloseUSD) > fit.bands.find(b => b.percentile === steps.sales.at(-1)!.percentile)!.priceUSD;
    const lotEvidence = saleSignal ? savedBtcBandLots(reading, products, chosen.kind) : undefined;
    if (lotEvidence) console.log(`Bitcoin band rule: original lot dates from ${lotEvidence.source}, dated ${lotEvidence.asOf}.`);
    if (lotEvidence && !dryRun) saveBandFit(dir, fit, { asOf: lotEvidence.asOf, source: lotEvidence.source, readingAt: reading.fetchedAt, changes: lotEvidence.reconciliation });
    const result = await runBtcBandWeek({ now, planId, fit, readingAt: reading.fetchedAt, source: chosen.kind, baseCurrency: reading.baseCurrency, navBase: reading.netLiquidation,
      products, displayNames: readBtcBandDisplayNames(), steps, lots: lotEvidence?.lots, ledger, trades, coveredFrom: scoped ? report.from : null, coveredThrough: scoped ? report.through : null, scheduledByWeek, dryRun,
      simulateClose, simulateSaleCashPct: flags.has("--simulate-sale-cash-pct") ? Number(flags.get("--simulate-sale-cash-pct")) : undefined }, {
      saveLedger: value => writeBandPrivate(join(dir, "ledger.json"), value), saveCurrent: value => saveBandCurrent(dir, value),
      saveNote: (body, fitSunday) => writeNote({ title: `Bitcoin band rule ${fitSunday}`, body, source: "background", job: "btc-band-rule", model: "HiGHS / deterministic agreed rule", ideaIds: [], symbols: products.map(p => p.symbol), sources: [BTC_DAILY_SOURCE] }).file,
      send: async text => {
        const sender = join(homedir(), ".oml-desk", "bin", "telegram-send");
        if (!existsSync(sender)) throw new Error("Private scheduled sender is unavailable.");
        // Do not inherit a button from an interactive conversation. The sender
        // reads credentials privately; neither child output nor errors are logged.
        const child = Bun.spawn([sender], { stdin: new Blob([text]), stdout: "ignore", stderr: "ignore", env: { ...process.env, TELEGRAM_BUTTONS: "" } });
        if (await child.exited !== 0) throw new Error("Private scheduled sender failed.");
      },
    });
    if (dryRun) console.log(`Dry run${simulateClose !== undefined ? " with a synthetic signal close" : ""}${flags.has("--simulate-sale-cash-pct") ? " and synthetic sale cash" : ""}: ${result.notice ?? "no notice; no action is due."}`);
    else console.log(result.duplicate ? "Bitcoin band rule: this Sunday's notice was already sent; no repeat." : result.notice ? "Bitcoin band rule: notice saved and delivered; no order created." : "Bitcoin band rule: fit and history saved; no action and no notice.");
    if (!dryRun) saveRunStatus("ok");
    return result;
  } finally { unlock(); }
}

export function expectedBandStop(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const prefix = "Bitcoin band rule: ";
  const findings = [
    "another run or an unreadable lock owner exists;", "no saved account reading within three days and no end-of-day statement within four days;",
    "saved portfolio value is unavailable;", "the ledger and saved reading have different base currencies;",
    "this Sunday's delivery attempt is unresolved or failed;", "the whole-unit slice is too small for a notice;",
    "the standing weekly amount is unavailable for the buyback window;", "private Telegram sender failed or delivery is uncertain;",
    "a matching trade lacks its side, date, quantity, price or execution-day exchange rate;",
    "a configured holding is ambiguous in the saved reading.", "a saved product mark, quantity or currency conversion is unavailable.",
    "open lots differ from the saved holding by more than 10%;", "the newest lot has no evidenced listing;",
    "original lot dates, listings or quantities do not match the saved holdings.", "no positive bitcoin holdings in the saved reading.",
    "conflicting copies of one execution;", "reconciled sale cash would be negative;",
  ];
  return error.message.startsWith(prefix) && findings.some(reason => error.message.slice(prefix.length).startsWith(reason))
    || ["Bitcoin daily closes: the required UTC close is unavailable.", "Bitcoin daily closes: free source request failed."].includes(error.message);
}

if (import.meta.main) main().catch(error => {
  // Only our static messages may reach job-watch. Parser/provider/process errors
  // can contain private values, so never interpolate arbitrary exception text.
  const message = error instanceof Error && error.message.startsWith("Bitcoin ") ? error.message : "Bitcoin band rule: run failed while reading saved evidence or the free daily source; no automatic retry of an uncertain delivery.";
  try {
    const expected = expectedBandStop(error);
    saveRunStatus(expected ? "waiting" : "error", message);
    console.error(message); process.exitCode = expected ? 0 : politeExitCode();
  } catch { console.error("Bitcoin band rule: could not save its run status."); process.exitCode = 1; }
});

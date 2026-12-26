#!/usr/bin/env bun
import { politeExitCode } from "../src/data/polite-http";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../src/config";
import { agreementsTransitionMessage, ALWAYS_OBSERVED, hasPendingAgreementsTransition, levelSession, runLevelPoll, saveLevelJson, type LevelPollOptions } from "../src/level-watch";
import { agreementsLevelsLoader, agreementsPlanLoader, recoverAgreementsHoldingLevelWatch } from "../src/agreements";
import { levelProcess, levelTransports, watchTriageLink } from "../src/level-notify";
import { runBreadthPoll } from "../src/breadth-watch";
import { runPlayMoneyPoll } from "../src/play-money-watch";

/** These watches run under this job's lock. A lead message that must stay off the owner's
 * phone uses the event adapter header, which explicitly keeps the lead's follow-up off the phone.
 * Breadth's early note goes to the triage conversation when one is set; a lead-only Book row
 * stays with the lead. */
export async function runLevelWatches(o: Omit<LevelPollOptions, "send"> & { lead: string; adapter: string; triage?: string }, processCall = levelProcess) {
  let transition = hasPendingAgreementsTransition(o.root), recoveryError: string | undefined;
  if (transition.pending) {
    // This process runs under the launcher's level-watch.lock, so it finishes the interrupted
    // activation or rollback itself before any read, then polls only if nothing is left pending.
    try { recoverAgreementsHoldingLevelWatch(o.root); }
    catch (e) { recoveryError = e instanceof Error ? e.message : String(e); }
    transition = hasPendingAgreementsTransition(o.root);
  }
  if (transition.pending || recoveryError) {
    const msg = agreementsTransitionMessage(transition, recoveryError)!;
    const checkedAt = new Date(o.now).toISOString();
    const status = await runLevelPoll({ ...o, observed: ALWAYS_OBSERVED, transitionError: recoveryError, send: async () => "failed" });
    return {
      breadth: { checkedAt, error: msg } as Awaited<ReturnType<typeof runBreadthPoll>>,
      playMoney: { checkedAt, error: msg } as Awaited<ReturnType<typeof runPlayMoneyPoll>>,
      status,
    };
  }
  const sources = { loadLevels: o.loadLevels ?? agreementsLevelsLoader(o.root), loadPlan: o.loadPlan ?? agreementsPlanLoader(o.root) };
  const send = levelTransports(o.lead, o.adapter, processCall);
  const breadthLead = levelTransports(o.lead, o.adapter, processCall, "event", o.triage ?? o.lead);
  const quietLead = levelTransports(o.lead, o.adapter, processCall, "event");
  const breadth = await runBreadthPoll({ ...o, send: (channel, notice, signal) =>
    (channel === "lead" ? breadthLead : send)(channel, notice, signal) });
  const playMoney = await runPlayMoneyPoll({ ...o, send });
  const status = await runLevelPoll({ ...o, ...sources, observed: ALWAYS_OBSERVED, send: (channel, notice, signal) =>
    (channel === "lead" && notice.phone === false ? quietLead : send)(channel, notice, signal) });
  return { breadth, playMoney, status };
}

if (import.meta.main) {
  const cfg = config(), root = cfg.dataDir, dryRun = process.argv.includes("--dry-run");
  if (!process.argv.includes("--locked")) {
    // Manual invocations and the timer share the same OS lock. No second server.
    const child = Bun.spawn(["flock", "-n", "-E", "0", join(root, "level-watch.lock"), process.execPath, import.meta.path, "--locked", ...(dryRun ? ["--dry-run"] : [])], { stdout: "inherit", stderr: "inherit" });
    process.exitCode = await child.exited;
  } else {
    const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), 280000);
    process.on("SIGTERM", () => controller.abort()); process.on("SIGINT", () => controller.abort());
    try {
      const now = Date.now();
      const lead = cfg.lead;
      const channels = (): Record<string, string> => {
        try { return Object.fromEntries((JSON.parse(readFileSync(join(root, "level-watch-state.json"), "utf8")).notices ?? []).flatMap((n: any) => Object.entries(n.channels).map(([c, s]) => [`${n.id} ${c}`, s]))); } catch { return {}; }
      };
      const before = channels();
      const { breadth, playMoney, status } = await runLevelWatches({ root, now, clock: Date.now, dryRun, signal: controller.signal,
        lead, triage: watchTriageLink(cfg), adapter: join(root, "bin/level-notify.ts") });
      if (dryRun) console.log(JSON.stringify({ dryRun: true, asOf: status.asOf, coverage: status.coverage, telegram: status.telegramPreview, breadth, playMoney }, null, 2));
      // Findings and uncertain deliveries are saved by the poll, not scheduler crashes.
      const problems = [...status.errors.map(e => `Book levels: ${typeof e === "string" ? e : JSON.stringify(e)}`),
        ...(breadth.error ? [breadth.error] : []),
        ...(playMoney.error ? [playMoney.error] : []),
        ...Object.entries(channels()).filter(([k, s]) => s !== before[k] && (s === "failed" || s === "uncertain" || s === "accepted_without_reply_link")).map(([k, s]) => `delivery ${k}: ${s}`)];
      const session = levelSession(now), weekend = [0, 6].includes(new Date(now).getUTCDay());
      const open = status.coverage.filter(c => c.symbol.endsWith("-USD") || (c.symbol.endsWith("=F") ? !weekend : session.phase !== "closed"));
      if (open.length && open.every(c => c.state === "missing_coverage")) problems.push(`no fresh price for any open market: ${open.map(c => `${c.symbol} (${c.reason})`).join(", ")}`);
      if (problems.length) console.log(problems.join("\n"));
    } catch {
      // Never reset a corrupt/uncertain state to an empty one and resend alarms.
      if (!dryRun) saveLevelJson(root, "level-watch-status.json", { asOf: new Date().toISOString(), error: "Level poll failed; coverage is unknown. Check the Book and retained watcher state. No uncertain dispatch will be replayed." });
      process.exitCode = politeExitCode();
    } finally { clearTimeout(timeout); }
  }
}

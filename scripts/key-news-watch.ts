#!/usr/bin/env bun
import { join } from "node:path";
import { config } from "../src/config";
import { watchTriageLink } from "../src/level-notify";
import { KEY_NEWS_DEFAULT_MINUTES, keyNewsLeadTransport, keyNewsUrgentTransport, runKeyNewsWatch } from "../src/key-news-watch";

export function keyNewsFlags(args: string[]): { dryRun: boolean; locked: boolean } {
  let dryRun = false, locked = false;
  for (const flag of args) {
    if (flag === "--dry-run") dryRun = true;
    else if (flag === "--locked") locked = true;
    else throw new Error("Usage: key-news-watch.ts [--dry-run]");
  }
  return { dryRun, locked };
}

if (import.meta.main) {
  const args = process.argv.slice(2), flags = keyNewsFlags(args), cfg = config();
  if (!flags.locked) {
    const child = Bun.spawn(["flock", "-n", "-E", "0", join(cfg.dataDir, "key-news-watch.lock"), process.execPath, import.meta.path, "--locked", ...args], { stdout: "inherit", stderr: "inherit" });
    process.exitCode = await child.exited;
  } else {
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 120_000), abort = () => controller.abort();
    process.on("SIGTERM", abort); process.on("SIGINT", abort);
    try {
      const result = await runKeyNewsWatch({ root: cfg.dataDir, keyNews: cfg.keyNews, now: Date.now, signal: controller.signal, dryRun: flags.dryRun,
        lead: flags.dryRun ? undefined : keyNewsLeadTransport(watchTriageLink(cfg)),
        // Urgent hits (an attack cost, bitcoin's curve, an emergency release, a Bitcoin Core advisory) go to triage too, marked urgent.
        // Headlines are too often wrong to interrupt the lead conversation unread; triage forwards the few that matter.
        urgent: flags.dryRun ? undefined : keyNewsUrgentTransport(watchTriageLink(cfg)) });
      if (flags.dryRun) {
        const s = result.state, search = result.search, c = result.core, feeds = cfg.keyNews;
        const latest = Math.max(s.lastSuccessAt ?? 0, s.search?.lastSuccessAt ?? 0, s.core?.lastSuccessAt ?? 0);
        console.log([
          !feeds?.headlines ? "Headlines: not configured." : result.error ?? `${feeds.headlines.name}: ${result.headlines} headlines, ${result.fresh} new${result.first ? " (first run: all saved as seen, nobody woken)" : ""}.`,
          !feeds?.search ? "Search: not configured." : !search.asked ? `${search.name}: not asked, its ${feeds.search.everyMinutes ?? KEY_NEWS_DEFAULT_MINUTES} minutes have not passed.`
            : search.error ?? `${search.name}: ${search.headlines} headlines, ${search.fresh} new${search.first ? " (first fetch: all saved as seen, nobody woken)" : ""}.`,
          !c.asked ? "Bitcoin Core: not asked, its 10 minutes have not passed." : c.error ?? (c.unchanged ? "Bitcoin Core: feed not changed since the last full read."
            : `Bitcoin Core: ${c.headlines} items, ${c.fresh} new${c.first ? " (first fetch: all saved as seen, nobody woken)" : ""}${c.pending ? `, ${c.pending} releases waiting for their notes` : ""}.`),
          `Matching the rule in the feed now: ${result.matching.length ? `\n  ${result.matching.join("\n  ")}` : "none"}`,
          `Folded into earlier stories: ${result.folded.length}`,
          `Would save: ${s.seen.length} seen headlines, ${s.stories.length} stories from the last 12 hours, last successful check ${!latest ? "none" : new Date(latest).toISOString()}.`,
          result.wouldSendUrgent.length ? `Would send now, marked urgent:\n${result.wouldSendUrgent.join("\n\n")}` : "No urgent message.",
          result.wouldSend.length ? `Would send:\n${result.wouldSend.join("\n\n")}` : result.lines.length ? `Queued by wake limit:\n${result.lines.join("\n")}` : "No lead message.",
        ].join("\n"));
      } else console.log(JSON.stringify({ first: result.first, headlines: result.headlines, fresh: result.fresh, hits: result.lines.length, urgent: result.urgent.length,
        folded: result.folded.length, search: { asked: result.search.asked, headlines: result.search.headlines, fresh: result.search.fresh,
          ...(result.search.error ? { error: result.search.error } : {}) },
        core: { asked: result.core.asked, ...(result.core.unchanged ? { unchanged: true } : { items: result.core.headlines, fresh: result.core.fresh }),
          ...(result.core.pending ? { pending: result.core.pending } : {}), ...(result.core.error ? { error: result.core.error } : {}) },
        ...(result.error ? { error: result.error } : {}), ...(result.delivery ? { delivery: result.delivery } : {}),
        ...(result.urgentDelivery ? { urgentDelivery: result.urgentDelivery } : {}) }));
      // A feed outage gets its own notice line after 30 minutes; don't produce a job failure every scheduled run.
      if (flags.dryRun && (result.error || result.search.error || result.core.error)) process.exitCode = 1;
    } catch (e) {
      console.error(e instanceof Error ? e.message : "Key-news watch failed; retained state was not reset."); process.exitCode = 1;
    } finally { clearTimeout(timer); process.off("SIGTERM", abort); process.off("SIGINT", abort); }
  }
}

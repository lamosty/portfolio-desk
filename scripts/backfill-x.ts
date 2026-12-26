import { config } from "../src/config";
import { collectX, waitX, xBackfillPlanFromRecords, type XBackfill, type XFeedOptions } from "../src/data/x-feed";
import { guardXSpend, xAllowanceApproval } from "../src/data/x-budget";
import { XFeedStore } from "../src/data/x-feed-store";

export function parseXBackfillArgs(args: string[], now = Date.now()): XBackfill {
  const tail = args.slice(4), dryRun = tail.includes("--dry-run"), originalsOnly = tail.includes("--originals-only"), flags = new Map<string, string>();
  for (let i = 0; i < tail.length; i++) {
    if (["--dry-run", "--originals-only"].includes(tail[i]!)) { if (tail.indexOf(tail[i]!) !== i) throw new Error("X backfill arguments are invalid."); continue; }
    if (!["--archive-id", "--max-spend-usd", "--archive-allowance-approved-by", "--archive-allowance-approved-at"].includes(tail[i]!) || !tail[i + 1] || flags.has(tail[i]!)) throw new Error("X backfill arguments are invalid.");
    flags.set(tail[i]!, tail[++i]!);
  }
  const archiveId = flags.get("--archive-id"), budget = flags.get("--max-spend-usd"), days = Number(args[3]);
  if (args.length < 4 || args[0] !== "--handles" || !args[1] || args[2] !== "--days" || !/^\d+$/.test(args[3]!) || days < 1 || days > (dryRun || archiveId ? 60 : 7)
    || originalsOnly && !archiveId || !!archiveId !== !!budget || archiveId !== undefined && (!/^[A-Za-z0-9_-]{1,80}$/.test(archiveId) || !/^\d+(?:\.\d{1,4})?$/.test(budget!) || Number(budget) <= 0 || Number(budget) > 1000)) throw new Error("X backfill arguments are invalid.");
  const handles = args[1].split(",");
  if (handles.some(h => !/^[A-Za-z0-9_]{1,15}$/.test(h)) || new Set(handles.map(h => h.toLowerCase())).size !== handles.length) throw new Error("X backfill arguments are invalid.");
  return { allowanceApproval:xAllowanceApproval(flags.get("--archive-allowance-approved-by"),flags.get("--archive-allowance-approved-at")), handles, startTime: new Date(now - days * 86400000 + 1000).toISOString(), ...(archiveId ? { archive: { id: archiveId, budgetUsd: Number(budget), allowanceApproval:xAllowanceApproval(flags.get("--archive-allowance-approved-by"),flags.get("--archive-allowance-approved-at")), endTime: new Date(now - 10000).toISOString(), pagesPerHandle: 1, ...(originalsOnly ? { originalsOnly: true } : {}) } } : {}) };
}

/** One explicitly armed history run. Small durable rounds share one allowance;
 * rotation prevents prolific accounts from spending it before quieter names. */
export async function runXArchive(options: XFeedOptions, maximumRequests = 5000) {
  if (!options.backfill?.archive || !Number.isSafeInteger(maximumRequests) || maximumRequests < 1 || maximumRequests > 10000) throw new Error("X archive settings are invalid.");
  const admission=await guardXSpend({dataDir:options.dataDir,kind:"one-off",maximumSpendUsd:0,approval:options.backfill.archive.allowanceApproval,now:options.wallNow?.(),signal:options.signal});
  if(!admission.allowed)return{status:"budget" as const,spendGuard:admission,requests:0,collected:0,rounds:0};
  const start = performance.now(), handles = [...options.backfill.handles], signal = options.signal ?? new AbortController().signal;
  let requests = 0, collected = 0, rounds = 0, imageStalls = 0;
  while (requests < maximumRequests && performance.now() - start < 3600000) {
    options.signal?.throwIfAborted();
    const offset = rounds % handles.length;
    const result = await collectX({ ...options, requestLimit: Math.min(96, maximumRequests - requests), completeCapture: true, backfill: { ...options.backfill, handles: [...handles.slice(offset), ...handles.slice(0, offset)] } });
    requests += result.requests; collected += result.collected; rounds++;
    if (result.retryAfterMs) { await waitX(Math.min(result.retryAfterMs, 60000), signal); continue; }
    if (result.stopReason === "images_pending" && !result.collected) imageStalls++; else imageStalls = 0;
    if (result.status === "complete" || result.stopReason && result.stopReason !== "images_pending" || ["budget", "unavailable", "no_token", "disabled"].includes(result.status)
      || imageStalls >= 3 || result.status !== "busy" && !result.requests && !result.mediaDownloadAttempts) return { ...result, requests, collected, rounds };
    if (result.status === "busy") await waitX(1000, signal);
  }
  return { status: "bounded" as const, requests, collected, rounds };
}

if (import.meta.main) {
  const controller = new AbortController();
  process.on("SIGTERM", () => controller.abort()); process.on("SIGINT", () => controller.abort());
  try {
    const now = Date.now(), backfill = parseXBackfillArgs(process.argv.slice(2), now), cfg = config();
    if (process.argv.includes("--dry-run")) {
      const store = new XFeedStore(cfg.dataDir, true);
      try {
        if (!await store.lock(controller.signal)) throw new Error("X feed is busy.");
        console.log(JSON.stringify(xBackfillPlanFromRecords(store.load(() => controller.signal.throwIfAborted(), false), cfg.xFeed, backfill, now)));
      } finally { await store.close(); }
    } else {
      const options = { completeCapture: true, dataDir: cfg.dataDir, settings: cfg.xFeed, backfill, signal: controller.signal };
      const result = backfill.archive ? await runXArchive(options) : await collectX(options);
      console.log("spendGuard" in result && result.spendGuard ? result.spendGuard.message : JSON.stringify(result));
      if (result.status === "unavailable") process.exitCode = 1;
    }
  } catch { console.error("X backfill settings or collection are unavailable."); process.exitCode = 1; }
}

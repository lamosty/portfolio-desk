import { config } from "../src/config";
import { collectX, type XFeedFailureContext } from "../src/data/x-feed";
import { responseRedactor } from "../src/web/privacy";
import { xCollectorNeedsPerson } from "../src/data/x-feed-status";

export function xFailureLine(error: unknown, context?: XFeedFailureContext, bearer = ""): string {
  // Never print a raw stack: keep only repository source locations, and scrub
  // the message using the existing private env/account redactor before logging.
  for (let depth = 0; depth < 3 && error instanceof Error && error.cause instanceof Error; depth++) error = error.cause;
  let message = error instanceof Error ? error.message || error.name : "Unknown collection error";
  if (bearer) for (const value of new Set([bearer, encodeURI(bearer), encodeURIComponent(bearer)])) message = message.split(value).join("[private]");
  try { message = String(responseRedactor()(message)); }
  catch { message = "Error text withheld because private redaction could not initialize"; }
  message = message.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 512);
  const locations = [...new Set((error instanceof Error ? error.stack ?? "" : "").replaceAll("\\", "/")
    .match(/(?:src\/(?:data\/x-feed(?:-store|-media)?|config|web\/privacy)|scripts\/collect-x)\.ts:\d+:\d+/g) ?? [])].slice(0, 2);
  const stage = context ? ` during ${context.stage}${context.recordSequence !== undefined ? ` at record ${context.recordSequence}` : ""}` : "";
  return `X feed failed${stage}: ${message}; at ${locations.join(" <- ") || "unknown source location"}.`;
}
if (import.meta.main) {
  const controller = new AbortController();
  process.on("SIGTERM", () => controller.abort()); process.on("SIGINT", () => controller.abort());
  try {
    const args = process.argv.slice(2);
    if (args.length && (![2,3].includes(args.length) || args[0] !== "--acknowledge-unknown" || !/^[a-f0-9-]{36}(?:,[a-f0-9-]{36}){0,99}$/.test(args[1]!) || args.length === 3 && args[2] !== "--acknowledge-only")) throw new Error("Unexpected collector arguments.");
    const acknowledgeUnknown = args.length ? args[1]!.split(",") : undefined;
    const acknowledgeOnly = args[2] === "--acknowledge-only";
    let failure: string | undefined;
    const cfg = config(), result = await collectX({ acknowledgeUnknown, acknowledgeOnly, completeCapture: true, dataDir: cfg.dataDir, settings: cfg.xFeed, signal: controller.signal,
      onError: (error, context, bearer) => { failure = xFailureLine(error, context, bearer); } });
    if (result.acknowledgedUnknownRequests) console.log(`X feed acknowledged ${result.acknowledgedUnknownRequests} unknown responses, charged at full holds ($${((result.acknowledgedUnknownUnits ?? 0) / 10000).toFixed(2)}).`);
    if (result.automaticallyAcknowledgedTimeoutRequests) console.log(`X feed automatically acknowledged ${result.automaticallyAcknowledgedTimeoutRequests} timeouts with no response after one hour, charged at full holds ($${((result.automaticallyAcknowledgedTimeoutUnits ?? 0) / 10000).toFixed(2)}).`);
    if (acknowledgeOnly && result.status === "complete") {
      console.log("X feed acknowledgement-only check completed; no collection was started.");
      process.exit(0);
    }
    // Stops needing intervention must be visible to the scheduling runtime.
    const lines: Record<typeof result.status, string> = {
      disabled: "X feed collection is switched off.",
      cadence: "X feed collection skipped because it was checked recently.",
      busy: "X feed collection skipped because another collector is running.",
      no_token: "X feed collection skipped because its provider sign-in is unavailable.",
      budget: `X feed paused at its spending limit after collecting ${result.collected} posts; no further paid requests were made.`,
      bounded: `X feed reached its collection limit after collecting ${result.collected} posts; remaining work waits for the next run.`,
      partial: `X feed collected ${result.collected} posts; some account requests or pages remain incomplete.`,
      complete: `X feed collection completed with ${result.collected} posts collected.`,
      unavailable: "X feed could not run safely; check its private storage and collector runtime.",
    };
    console.log(result.spendGuard?.message ?? failure ?? (result.stopReason === "provider_request_rejected" ? `X feed stopped because the provider rejected its request${result.providerStatus ? ` (HTTP ${result.providerStatus})` : ""}; no further paid requests were made.` : result.stopReason === "pricing_unverified" ? "X feed stopped before paid work because its current provider prices could not be verified." : result.stopReason === "payment_or_credit" ? "X feed stopped because its provider reported a payment or credit error; no further paid request was made." : result.stopReason === "images_pending" ? "X feed saved its paid posts; image capture remains incomplete and will resume before another paid page." : lines[result.status]));
    if (xCollectorNeedsPerson(result)) process.exitCode = 1;
  } catch (error) { console.error(xFailureLine(error)); process.exitCode = 1; }
}

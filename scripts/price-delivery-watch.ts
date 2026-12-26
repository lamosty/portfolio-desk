import { resolve } from "node:path";
import { readJournal } from "../src/idea-journal";
import { alarmIncidentTopic, deliveryMonitorClose, nativeProxyOperation, nativeProxyState, readPriceDeliveryProjection } from "../src/price-delivery";
import { repairPriceBookkeeping } from "../src/price-watch-runner";

/** Installation job-watch seam. Explicit root only; no default private store,
 * config, network, owner context, alarm evaluator, or transport is opened here. */
export async function watchPriceDelivery(args: string[], proxyInput?: unknown) {
  const values = new Map<string, string>();
  let repair = false, nativeProxy = false;
  for (let n = 0; n < args.length; n++) {
    const arg = args[n]!;
    if (arg === "--repair-bookkeeping") { repair = true; continue; }
    if (arg === "--native-proxy-stdin") { nativeProxy = true; continue; }
    if (!["--root", "--now"].includes(arg) || !args[n + 1] || values.has(arg)) throw new Error("Use --root PATH [--now ISO] [--repair-bookkeeping | --native-proxy-stdin].");
    values.set(arg, args[++n]!);
  }
  if (!values.get("--root")) throw new Error("An explicit journal root is required.");
  const root = resolve(values.get("--root")!), now = values.has("--now") ? Date.parse(values.get("--now")!) : Date.now();
  if (!Number.isFinite(now)) throw new Error("Monitoring time must be valid.");
  if (repair && nativeProxy) throw new Error("Choose one explicit mutation operation.");
  if (nativeProxy !== (proxyInput !== undefined)) throw new Error("Native proxy input must be explicit.");
  if (repair) await repairPriceBookkeeping(root, now);
  const proxyOperation = nativeProxy ? await nativeProxyOperation(root, now, proxyInput) : undefined;
  const projection = readPriceDeliveryProjection(readJournal(root), now), rows = projection.rows, incidents = rows.filter(r => r.incident);
  const closeMonitor = deliveryMonitorClose(now);
  return { asOf: new Date(now).toISOString(), closeMonitor, errors: projection.errors, invalidRecords: projection.invalidRecords,
    delivery: rows.map(r => ({ packetKey: r.packet.key, incidentId: r.incidentId, state: r.state, attempts: r.attempts.length, reason: r.reason, retryAt: r.retryAt === undefined ? undefined : new Date(r.retryAt).toISOString(), incident: r.incident, bookkeepingPending: r.bookkeepingPending, nativeProxy: nativeProxyState(r) })),
    incidents: incidents.map(alarmIncidentTopic), proxyOperation,
    route: "native_agent_required_cli_does_not_authenticate_outcomes",
    exitCode: !closeMonitor.calendarKnown || projection.errors.length ? 2 : incidents.length ? 1 : 0 };
}
if (import.meta.main) {
  try {
    let input: unknown;
    if (process.argv.includes("--native-proxy-stdin")) {
      // Bound input while reading, rather than allocating an unbounded stdin body.
      const reader = Bun.stdin.stream().getReader(), chunks: Uint8Array[] = []; let size = 0;
      try {
        while (true) { const next = await reader.read(); if (next.done) break; size += next.value.length; if (size > 32768) throw new Error(); chunks.push(next.value); }
      } finally { reader.releaseLock(); }
      input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    }
    const result = await watchPriceDelivery(process.argv.slice(2), input);
    console.log(JSON.stringify(result, null, 2)); process.exitCode = result.exitCode;
  } catch {
    // Underlying exceptions may include private paths or adapter content.
    console.error("Alarm delivery monitoring failed; delivery health is unknown. Check the journal, lock and trusted route.");
    process.exitCode = 2;
  }
}

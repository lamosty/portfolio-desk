import { z } from "zod";
import { appendJournalRows, readJournal, receipt, requireJournalIntegrity, withJournalLockAsync, type Journal, type Receipt } from "./idea-journal";
import { digest, sessionInstant, type TriggerPacket } from "./price-watch-model";
import { sessionClock, usRegularCloseMinute } from "./data/volume";

// Keep recognized receipt kinds: retained readers must continue suppressing every
// consumed key. Only versioned preparations may be recovered by newer readers.
export const DELIVERY_VERSION = 1;
export const PREPARATION_LEASE_MS = 300_000;
const retryDelays = [30_000, 120_000];
export const deliveryKeys = (r: Receipt): string[] => Array.isArray(r.keys) ? r.keys as string[] : [];
const auxiliary = new Set(["bookkeeping_complete", "incident_resolution", "escalation_intent", "escalation_topic", "escalation_copy", "escalation_failure", "escalation_topic_uncertain", "escalation_copy_intent", "escalation_copy_held", "escalation_copy_uncertain"]);
export type DeliveryProjection = {
  packet: TriggerPacket; incidentId: string; attempts: Receipt[]; preparation?: Receipt; claim?: Receipt; terminal?: Receipt;
  state: "queued" | "preparing" | "dispatching" | "retry_wait" | "recovery_due" | "uncertain" | "incident" | "accepted" | "resolved";
  reason?: string; retryAt?: number; incident: boolean; bookkeepingPending: boolean; history: Receipt[];
};
export function projectPriceDelivery(journal: Journal, now: number): DeliveryProjection[] {
  requireJournalIntegrity(journal);
  return journal.receipts.filter(r => r.journalKind === "enqueue").map(enqueue => {
    const packet = enqueue.packet as TriggerPacket;
    if (!packet || typeof packet.key !== "string" || !packet.key || typeof packet.decision?.symbol !== "string" || !packet.decision.symbol
      || !["trade", "close", "indicative", "interval"].includes(packet.kind) || !Number.isFinite(packet.price) || packet.price <= 0
      || typeof packet.observedAt !== "string" || !Number.isFinite(Date.parse(packet.observedAt)) || typeof packet.expiresAt !== "string" || !Number.isFinite(Date.parse(packet.expiresAt))
      || packet.level !== undefined && (!Number.isFinite(packet.level) || packet.level <= 0)) throw new Error("Alarm enqueue is invalid.");
    const history = journal.receipts.filter(r => deliveryKeys(r).includes(packet.key));
    const attempts = history.filter(r => r.journalKind === "preparation");
    const preparation = attempts.at(-1);
    const claim = history.findLast(r => r.journalKind === "delivery_claim" && (!preparation || r.batchId === preparation.id));
    const terminal = history.findLast(r => r.journalKind === "terminal" && !auxiliary.has(String(r.outcome)) && (!preparation || r.batchId === preparation.id || !r.batchId));
    const accepted = history.findLast(r => r.journalKind === "terminal" && r.outcome === "delivered");
    const result: DeliveryProjection = { packet, incidentId: "alarm-delivery-" + digest(packet.key).slice(0, 24), attempts, preparation, claim, terminal,
      state: "queued", incident: false, bookkeepingPending: false, history };
    if (accepted) {
      result.state = "accepted"; result.terminal = accepted;
      result.bookkeepingPending = accepted.deliveryVersion === DELIVERY_VERSION && !history.some(r => r.outcome === "bookkeeping_complete" && r.batchId === accepted.batchId);
    } else if (history.some(r => r.outcome === "incident_resolution")) result.state = "resolved";
    else if (claim && !terminal) {
      result.state = claim.deliveryVersion === DELIVERY_VERSION && now < Date.parse(String(claim.dispatchDeadlineAt)) ? "dispatching" : "uncertain";
      result.reason = "dispatch_without_receipt";
    }
    else if (terminal || preparation) {
      const supported = preparation?.deliveryVersion === DELIVERY_VERSION;
      const safe = !claim && !terminal && supported || supported && terminal?.deliveryVersion === DELIVERY_VERSION && terminal.retryable === true
        && (terminal.provenNoDispatch === true || terminal.completeTemporaryRejection === true);
      if (!safe) { result.state = claim && terminal?.outcome === "uncertain" ? "uncertain" : "incident"; result.reason = String(terminal?.outcome ?? "legacy_consumed_without_receipt"); }
      else {
        const boundary = terminal ? Date.parse(terminal.at) : Date.parse(String(preparation!.deadlineAt));
        if (!Number.isFinite(boundary)) throw new Error("Alarm preparation deadline is invalid.");
        if (!terminal && now < boundary) result.state = "preparing";
        else if (attempts.length >= 3) { result.state = "incident"; result.reason = "attempts_exhausted"; }
        else {
          const delay = retryDelays[Math.max(0, attempts.length - 1)]!;
          const explicit = terminal?.retryAfterSeconds;
          const retryAt = boundary + Math.max(delay, typeof explicit === "number" ? explicit * 1000 : 0);
          if (terminal?.invalidRetryDelay === true || explicit !== undefined && (!Number.isSafeInteger(explicit) || Number(explicit) < 0)
            || !Number.isSafeInteger(retryAt) || !Number.isFinite(new Date(retryAt).getTime())) {
            result.state = "incident"; result.reason = "invalid_retry_delay";
          } else {
            result.retryAt = retryAt;
            result.state = now >= retryAt ? "recovery_due" : "retry_wait";
            result.reason = terminal ? String(terminal.outcome) : "abandoned_preparation";
          }
        }
      }
    }
    // Expiry/cancellation stop delivery, never erase its unresolved evidence.
    if (!["accepted", "resolved", "uncertain", "dispatching"].includes(result.state) && now >= Date.parse(packet.expiresAt)) { result.state = "incident"; result.reason = "expired_undelivered"; }
    result.incident = ["uncertain", "incident", "recovery_due"].includes(result.state) || result.bookkeepingPending;
    return result;
  });
}

/** Read-only isolation: malformed rows cannot hide earlier known incidents.
 * Mutating/recovery code continues using the strict projection above. */
export function readPriceDeliveryProjection(journal: Journal, now: number) {
  const rows: DeliveryProjection[] = [], invalidRecords: { receiptId: string; reason: string }[] = [];
  for (const enqueue of journal.receipts.filter(r => r.journalKind === "enqueue")) {
    try { rows.push(...projectPriceDelivery({ ...journal, integrity: [], receipts: journal.receipts.filter(r => r.journalKind !== "enqueue" || r === enqueue) }, now)); }
    catch { invalidRecords.push({ receiptId: enqueue.id, reason: "invalid_alarm_delivery_record" }); }
  }
  const errors = journal.integrity.length || invalidRecords.length ? ["Alarm delivery journal needs repair; delivery health is unknown. Known unresolved incidents are retained below."] : [];
  return { rows, errors, invalidRecords };
}

/** Calendar-only monitoring slot. This never evaluates an alarm or fetches prices. */
export function deliveryMonitorClose(now: number) {
  const day = sessionClock(new Date(now).toISOString()).date, minute = usRegularCloseMinute(day);
  if (minute === undefined) return { day, calendarKnown: Number(day.slice(0, 4)) >= 2026 && Number(day.slice(0, 4)) <= 2028, due: false };
  const dueAt = sessionInstant(day, minute + 15);
  return { day, calendarKnown: true, dueAt: new Date(dueAt).toISOString(), due: now >= dueAt };
}

export type AlarmTopic = { key: string; title: string; state: "working" | "needs-you" | "parked" | "done"; note?: string; detail?: string };
const topicShape = z.object({ key: z.string().min(1).max(200), title: z.string().min(1).max(300), state: z.enum(["working", "needs-you", "parked", "done"]), note: z.string().max(8192).optional(), detail: z.string().max(8192).optional() }).strict();
const association = { incidentId: z.string().regex(/^alarm-delivery-[a-f0-9]{24}$/), claimId: z.string().uuid() };
const nativeResult = z.record(z.string(), z.json()).refine(r => (typeof r.ok === "boolean" || r.waiting === true) && (r.waiting === undefined || typeof r.waiting === "boolean"));
const proxyInput = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("claim"), incidentId: association.incidentId, topics: z.array(topicShape).max(1000) }).strict(),
  z.object({ operation: z.literal("topic-result"), ...association, result: nativeResult, readback: topicShape.optional(), reconciled: z.literal(true).optional() }).strict(),
  z.object({ operation: z.literal("copy-intent"), ...association }).strict(),
  z.object({ operation: z.literal("copy-result"), ...association, copyToken: z.string().uuid(), result: nativeResult, reconciled: z.literal(true).optional() }).strict(),
  z.object({ operation: z.literal("failure"), ...association, stage: z.enum(["topic", "copy"]), copyToken: z.string().uuid().optional(), reason: z.enum(["no_response", "call_failed", "capacity_changed", "readback_unavailable"]) }).strict(),
]);
export type NativeProxyInput = z.infer<typeof proxyInput>;
export type NativeToolResult = z.infer<typeof nativeResult>;
export type NativeProxyResult = { incidentId: string; status: string; claimId?: string; copyToken?: string; topic?: AlarmTopic; trust: "reported_by_native_proxy_not_authenticated_by_cli" };
/** In-memory source-test seam only. Production uses native tools in an agent run,
 * then reports their checked outcomes through the bounded CLI protocol below. */
export type NativeAlarmProxy = {
  readTopics(): Promise<AlarmTopic[]>;
  topic(topic: AlarmTopic & { state: "needs-you"; detail: string }): Promise<{ result: NativeToolResult; readback?: AlarmTopic }>;
  copyToLead(input: { key: string; note: string }): Promise<NativeToolResult>;
};
export function alarmIncidentTopic(row: DeliveryProjection): AlarmTopic & { state: "needs-you"; detail: string } {
  const p = row.packet, name = p.decision.symbol;
  const level = p.level === undefined ? [p.decision.entryMin, p.decision.entryMax].filter(v => v !== undefined).join(" to ") : String(p.level);
  return { key: row.incidentId, title: `Now: ${name} alarm delivery needs checking`, state: "needs-you",
    note: `${name} alarm, level ${level || "as agreed"}, observed price ${p.price}, at ${p.observedAt}: this may not have reached you on Telegram. Check delivery before acting or sending it again.`,
    detail: `Delivery needs checking because ${row.reason?.replaceAll("_", " ") ?? "accepted delivery bookkeeping is incomplete"}. The original alarm expires at ${p.expiresAt}.` };
}
export function nativeProxyState(row: DeliveryProjection) {
  const claim = row.history.findLast(r => r.outcome === "escalation_intent");
  const topic = row.history.findLast(r => ["escalation_topic", "escalation_topic_uncertain"].includes(String(r.outcome)));
  const copyIntent = row.history.findLast(r => r.outcome === "escalation_copy_intent");
  const copy = row.history.findLast(r => ["escalation_copy", "escalation_copy_held", "escalation_copy_uncertain"].includes(String(r.outcome)));
  return { claimId: claim?.claimId, copyToken: copyIntent?.copyToken, claimedTopic: claim?.topic,
    status: copy?.outcome === "escalation_copy" ? "copy_delivered" : copy?.outcome === "escalation_copy_held" ? "copy_held" : copyIntent ? "copy_uncertain" : topic?.outcome === "escalation_topic" ? "topic_stored" : claim ? "topic_uncertain" : "unclaimed",
    ...(topic?.nativeResult ? { topicResult: topic.nativeResult } : {}),
    ...(topic?.readback ? { topicReadback: topic.readback } : {}),
    ...(copy?.nativeResult ? { nativeResult: copy.nativeResult } : {}) };
}

/** Critical first-read backstop. Ordinary history/prose cannot displace these
 * rows. Reading never acknowledges delivery or changes any attempt or hold. */
export function alarmDeliverySummary(journal: Journal, now: number, detail = false) {
  // Integrity errors make this a lower-bound reading of complete retained rows,
  // never an all-clear. Keep known incidents visible alongside that error.
  const projection = readPriceDeliveryProjection(journal, now), rows = projection.rows.filter(r => r.incident);
  return { asOf: new Date(now).toISOString(), status: projection.errors.length ? "incomplete" : "complete",
    errors: projection.errors, invalidRecords: projection.invalidRecords,
    integrity: journal.integrity, unresolved: rows.map(row => ({ incidentId: row.incidentId,
      symbol: row.packet.decision.symbol, alarm: row.packet.kind, level: row.packet.level,
      ...(row.packet.level === undefined ? { entryMin: row.packet.decision.entryMin, entryMax: row.packet.decision.entryMax } : {}),
      observedPrice: row.packet.price, observedAt: row.packet.observedAt, expiresAt: row.packet.expiresAt,
      outcome: row.terminal?.outcome ?? row.reason ?? row.state, recoveryState: row.state, recoveryReason: row.reason, attempts: row.attempts.length,
      retryAt: row.retryAt === undefined ? undefined : new Date(row.retryAt).toISOString(), bookkeepingPending: row.bookkeepingPending,
      escalation: nativeProxyState(row).status, telegramWarning: "this may not have reached you on Telegram",
      ...(detail ? { packet: row.packet, history: row.history } : {}) })) };
}
/** This validates association and records a trusted native agent's report. It
 * cannot authenticate stdin, tool identity, account binding, or owner readership.
 * Every possible external call has its own durable intent and an ambiguous hold. */
export async function nativeProxyOperation(root: string, now: number, value: unknown): Promise<NativeProxyResult> {
  const serialized = JSON.stringify(value);
  if (!serialized || Buffer.byteLength(serialized) > 32768) throw new Error("Native proxy operation is too large or missing.");
  const input = proxyInput.parse(value);
  return withJournalLockAsync(root, AbortSignal.timeout(2000), () => {
    const projection = projectPriceDelivery(readJournal(root), now);
    const row = projection.find(r => r.incidentId === input.incidentId);
    if (!row || row.state === "resolved") throw new Error("Native proxy incident association does not match.");
    const topic = alarmIncidentTopic(row), history = row.history;
    const result = (status: string, fields: Partial<NativeProxyResult> = {}): NativeProxyResult => ({ incidentId: row.incidentId, status, ...fields, trust: "reported_by_native_proxy_not_authenticated_by_cli" });
    const append = (outcome: string, fields: Record<string, unknown>) => appendJournalRows(root, [receipt("terminal", { deliveryVersion: DELIVERY_VERSION, keys: [row.packet.key], incidentId: row.incidentId, outcome, ...fields }, now)]);
    if (input.operation === "claim") {
      if (!row.incident) return result("no_current_incident");
      if (history.some(r => r.outcome === "escalation_copy")) return result("already_escalated");
      if (history.some(r => r.outcome === "escalation_intent")) return result("escalation_held");
      if (new Set(input.topics.map(t => t.key)).size !== input.topics.length) throw new Error("Native topic snapshot has duplicate keys.");
      if (input.topics.some(t => t.key === topic.key)) return result("conflicting_topic");
      // Reserve across overlapping monitors. Unknown external outcomes retain
      // their reservation until explicit reconciliation, even after alarm expiry.
      const occupied = new Set(input.topics.filter(t => t.state === "needs-you").map(t => t.key));
      for (const other of projection) if (!other.history.some(r => r.outcome === "incident_resolution") && other.history.some(r => r.outcome === "escalation_intent")) occupied.add(other.incidentId);
      if (occupied.size >= 3) return result("topic_capacity");
      const claimId = crypto.randomUUID();
      append("escalation_intent", { claimId, topic });
      return result("claimed", { claimId, topic });
    }
    const claim = history.findLast(r => r.outcome === "escalation_intent");
    if (!claim || claim.claimId !== input.claimId) throw new Error("Native proxy claim association does not match.");
    // Match the exact topic claimed, not a later projection whose reason changed.
    const expected = topicShape.parse(claim.topic);
    if (input.operation === "failure") {
      if (input.stage === "topic") {
        if (input.copyToken !== undefined) throw new Error("Topic failure cannot name a copy token.");
        if (history.some(r => r.outcome === "escalation_topic" || r.outcome === "escalation_topic_uncertain")) return result("topic_result_already_recorded");
        append("escalation_topic_uncertain", { claimId: input.claimId, failureReason: input.reason });
        return result("topic_uncertain");
      }
      const intent = history.findLast(r => r.outcome === "escalation_copy_intent");
      if (!intent || intent.copyToken !== input.copyToken || intent.claimId !== input.claimId) throw new Error("Native lead-copy association does not match.");
      if (history.some(r => ["escalation_copy", "escalation_copy_held", "escalation_copy_uncertain"].includes(String(r.outcome)))) return result("copy_result_already_recorded");
      append("escalation_copy_uncertain", { claimId: input.claimId, copyToken: input.copyToken, failureReason: input.reason });
      return result("copy_uncertain");
    }
    if (input.operation === "topic-result") {
      const previous = history.findLast(r => ["escalation_topic", "escalation_topic_uncertain"].includes(String(r.outcome)));
      if (previous && (previous.outcome === "escalation_topic" || !input.reconciled)) return result("topic_result_already_recorded");
      const r = input.readback;
      const stored = input.result.ok === true && input.result.waiting !== true && r?.key === expected.key && r.title === expected.title && r.state === "needs-you" && r.note === expected.note && (r.detail === undefined || r.detail === expected.detail);
      append(stored ? "escalation_topic" : "escalation_topic_uncertain", { claimId: input.claimId, nativeResult: input.result, ...(r ? { readback: r } : {}), reconciled: input.reconciled === true });
      return result(stored ? "topic_stored" : "topic_uncertain");
    }
    if (!history.some(r => r.outcome === "escalation_topic" && r.claimId === input.claimId)) throw new Error("Native topic storage must be checked before lead copy.");
    const intent = history.findLast(r => r.outcome === "escalation_copy_intent");
    if (input.operation === "copy-intent") {
      if (intent) return result("copy_held_for_reconciliation");
      const copyToken = crypto.randomUUID();
      append("escalation_copy_intent", { claimId: input.claimId, copyToken });
      return result("copy_claimed", { claimId: input.claimId, copyToken, topic: expected });
    }
    if (!intent || intent.copyToken !== input.copyToken || intent.claimId !== input.claimId) throw new Error("Native lead-copy association does not match.");
    const previous = history.findLast(r => ["escalation_copy", "escalation_copy_held", "escalation_copy_uncertain"].includes(String(r.outcome)));
    if (previous && (previous.outcome === "escalation_copy" || !input.reconciled)) return result("copy_result_already_recorded");
    const held = input.result.waiting === true;
    const delivered = input.result.ok === true && !held;
    append(held ? "escalation_copy_held" : delivered ? "escalation_copy" : "escalation_copy_uncertain", { claimId: input.claimId, copyToken: input.copyToken, nativeResult: input.result, reconciled: input.reconciled === true });
    return result(held ? "copy_held" : delivered ? "copy_delivered" : "copy_uncertain");
  });
}

/** Source-test orchestration only; there is deliberately no shell adapter loader. */
export async function escalatePriceIncidents(root: string, now: number, proxy: NativeAlarmProxy) {
  const results: { key: string; status: string }[] = [];
  for (const row of projectPriceDelivery(readJournal(root), now).filter(r => r.incident)) {
    const claimed = await nativeProxyOperation(root, now, { operation: "claim", incidentId: row.incidentId, topics: await proxy.readTopics() });
    if (claimed.status !== "claimed") { results.push({ key: row.incidentId, status: claimed.status }); continue; }
    const topic = claimed.topic! as AlarmTopic & { state: "needs-you"; detail: string };
    let response: Awaited<ReturnType<NativeAlarmProxy["topic"]>> | undefined;
    try { response = await proxy.topic(topic); } catch { /* No native response to invent. */ }
    const stored = await nativeProxyOperation(root, now, response
      ? { operation: "topic-result", incidentId: row.incidentId, claimId: claimed.claimId, ...response }
      : { operation: "failure", stage: "topic", incidentId: row.incidentId, claimId: claimed.claimId, reason: "call_failed" });
    if (stored.status !== "topic_stored") { results.push({ key: row.incidentId, status: stored.status }); continue; }
    const copy = await nativeProxyOperation(root, now, { operation: "copy-intent", incidentId: row.incidentId, claimId: claimed.claimId });
    if (copy.status !== "copy_claimed") { results.push({ key: row.incidentId, status: copy.status }); continue; }
    let nativeResult: Awaited<ReturnType<NativeAlarmProxy["copyToLead"]>> | undefined;
    try { nativeResult = await proxy.copyToLead({ key: row.incidentId, note: topic.note! }); } catch { /* Preserve uncertain dispatch. */ }
    const recorded = await nativeProxyOperation(root, now, nativeResult
      ? { operation: "copy-result", incidentId: row.incidentId, claimId: claimed.claimId, copyToken: copy.copyToken, result: nativeResult }
      : { operation: "failure", stage: "copy", incidentId: row.incidentId, claimId: claimed.claimId, copyToken: copy.copyToken, reason: "call_failed" });
    results.push({ key: row.incidentId, status: recorded.status });
  }
  return results;
}

/** Explicit reconciliation only; never grants consent or authorizes a resend. */
export async function resolvePriceIncident(root: string, packetKey: string, reason: string, now: number, messageId?: number) {
  if (!reason.trim() || messageId !== undefined && (!Number.isSafeInteger(messageId) || messageId <= 0)) throw new Error("Incident resolution needs a reason and valid evidence.");
  await withJournalLockAsync(root, AbortSignal.timeout(2000), () => {
    const row = projectPriceDelivery(readJournal(root), now).find(r => r.packet.key === packetKey);
    if (!row || !row.incident && (!row.history.some(r => r.outcome === "escalation_intent") || row.history.some(r => r.outcome === "incident_resolution"))) throw new Error("Unresolved alarm incident not found.");
    appendJournalRows(root, [receipt("terminal", { deliveryVersion: DELIVERY_VERSION, keys: [packetKey], outcome: "incident_resolution", reason, ...(messageId === undefined ? {} : { messageId }) }, now)]);
  });
}
